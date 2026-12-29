#!/usr/bin/env node
/**
 * CAIRN Trace — a record of what a coding agent did, that you can check
 * =====================================================================
 *
 *   node cairn-trace.mjs demo                     see it work, in a temporary folder
 *   node cairn-trace.mjs install --write          record Claude Code in this project
 *   node cairn-trace.mjs show                     what the agent did
 *   node cairn-trace.mjs verify                   has the record been changed?
 *   node cairn-trace.mjs check                    did the record MISS anything?
 *
 * ── THE TWO QUESTIONS, AND WHY THERE ARE TWO ────────────────────────────────
 *
 * A hash chain answers one question: *has this record been changed since it was
 * written?* Several open-source tools answer that, and answer it well. It is not
 * the question an auditor asks first. A recorder that was switched off for an
 * hour leaves a perfect chain with an hour missing from it, and `verify` passes.
 *
 * `check` asks the other one: *is anything missing?* The agent keeps its own
 * transcript, written by a different program for a different purpose. This reads
 * both and names every tool call that is in one and not the other.
 *
 * ── WHAT THIS CANNOT DO, STATED WHERE THE CODE IS ───────────────────────────
 *
 *   **It is tamper-evident, not tamper-proof.** The record sits in a file the
 *   same user owns. Whoever can write that file can rebuild the whole chain, and
 *   a rebuilt chain verifies. What catches that is a head hash noted somewhere
 *   else: `head` prints it, `verify --expect` looks for it.
 *
 *   **It records what the host reports.** A command that starts another program
 *   is one record; what that program then did is not visible here.
 *
 *   **Two sources agreeing is not proof.** The transcript is an ordinary file
 *   too. Agreement means neither one was changed alone.
 *
 *   **It is not a gate.** It blocks nothing, except that under `--strict` a
 *   call it could not record does not run.
 *
 * ── WHY CONTENT IS NOT STORED BY DEFAULT ────────────────────────────────────
 *
 * A record of everything an agent read is a second copy of everything secret it
 * read. So a record holds a short summary with recognised credentials removed,
 * and a SHA-256 of the full input and output. A digest lets somebody holding the
 * original show that it is the one recorded, without the record carrying it.
 * `--full` stores inputs, for somebody who has decided they want that.
 *
 * Node built-ins only and no install, for the same reason as
 * `tools/cairn-aggregate`: an audit tool with a dependency tree asks to be
 * trusted about more than it can show.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FORMAT = 'cairn-trace/1';
export const GENESIS = '0'.repeat(64);
const SUMMARY_LIMIT = 400;
const LOCK_WAIT_MS = 8000;
const LOCK_STALE_MS = 20000;

// ── The hash rule ───────────────────────────────────────────────────────────

/**
 * Keys sorted at every level, no whitespace. The same rule as CAIRN's decision
 * ledger (`src/trust/ledgerStore.js`), so there is one thing to learn. Copied
 * and not imported: this file has to work with nothing beside it.
 */
export function canonicalJson(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`;
    const keys = Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/** `hash = SHA-256(previous hash + canonical JSON of the record without its hash)`. */
export function recordHash(record) {
    const { hash: _hash, ...body } = record;
    return sha256(record.prev + canonicalJson(body));
}

const digestOf = (value) =>
    value === undefined || value === null
        ? null
        : sha256(typeof value === 'string' ? value : canonicalJson(value));

// ── Removing credentials ────────────────────────────────────────────────────

/**
 * Recognised shapes only. This is a pattern list, so it misses what it has no
 * pattern for, and the README says so. Ordered: whole tokens before the
 * key=value forms, so a token inside an assignment is named for what it is.
 */
const SECRET_PATTERNS = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, 'private key'],
    [/\bsk-[A-Za-z0-9_-]{16,}/g, 'API key'],
    [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, 'GitHub token'],
    [/\bglpat-[A-Za-z0-9_-]{16,}/g, 'GitLab token'],
    [/\bnpm_[A-Za-z0-9]{30,}/g, 'npm token'],
    [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, 'Slack token'],
    [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, 'AWS key id'],
    [/\bAIza[A-Za-z0-9_-]{30,}/g, 'Google API key'],
    [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, 'JWT'],
];

export function redact(text) {
    let out = String(text);
    for (const [pattern, name] of SECRET_PATTERNS) out = out.replace(pattern, `[removed: ${name}]`);
    return out
        .replace(/\b(authorization\s*:\s*(?:bearer|basic|token)\s+)[^\s"'[\]]+/gi, '$1[removed]')
        .replace(/\b(bearer\s+)(?!\[removed)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[removed]')
        .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+@/gi, '$1[removed]@')
        .replace(
            /((?:[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key))["']?\s*[=:]\s*)("[^"]*"|'[^']*'|(?!\[removed)[^\s"',;&|]+)/gi,
            '$1[removed]',
        )
        .replace(
            /(--(?:password|passwd|token|secret|api-key)\s+)("[^"]*"|'[^']*'|(?!\[removed)\S+)/gi,
            '$1[removed]',
        );
}

/** Redact every string in a value, for `--full`. */
function redactDeep(value) {
    if (typeof value === 'string') return wellFormed(redact(value));
    if (Array.isArray(value)) return value.map(redactDeep);
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value).map(([k, v]) =>
                /^(?:password|passwd|secret|token|api[_-]?key|authorization)$/i.test(k)
                    ? [k, '[removed]']
                    : [k, redactDeep(v)],
            ),
        );
    }
    return value;
}

/**
 * Half of a surrogate pair serialises differently in different languages, which
 * would make a record this wrote fail in somebody else's verifier.
 */
const wellFormed = (s) => (typeof s.toWellFormed === 'function' ? s.toWellFormed() : s);

function clip(text, limit = SUMMARY_LIMIT) {
    const points = [...wellFormed(text)];
    return points.length <= limit
        ? points.join('')
        : `${points.slice(0, limit).join('')}… (${points.length} characters)`;
}

/** The one line a person reads. Redacted BEFORE it is shortened: half a token matches no pattern. */
export function summarise(tool, input) {
    if (input === undefined || input === null) return '';
    if (typeof input !== 'object') return clip(redact(input));
    const pick =
        input.command ??
        input.file_path ??
        input.path ??
        input.notebook_path ??
        input.url ??
        input.query ??
        input.pattern ??
        input.description;
    return clip(redact(typeof pick === 'string' ? pick : canonicalJson(redactDeep(input))));
}

// ── Reading what a host sends ───────────────────────────────────────────────

const PHASES = {
    PreToolUse: 'requested',
    preToolUse: 'requested',
    PostToolUse: 'finished',
    postToolUse: 'finished',
    PostToolUseFailure: 'failed',
    postToolUseFailure: 'failed',
    SessionStart: 'session-start',
    sessionStart: 'session-start',
    SessionEnd: 'session-end',
    sessionEnd: 'session-end',
    UserPromptSubmit: 'prompt',
    beforeSubmitPrompt: 'prompt',
};

/**
 * Turn one hook event into the body of a record, or null for an event this does
 * not record. Claude Code and Codex share field names; Cursor differs in a few.
 */
export function toBody(event, { host = 'claude-code', full = false, prompts = false } = {}) {
    const phase = PHASES[event?.hook_event_name];
    if (!phase) return null;
    const body = {
        v: FORMAT,
        host,
        phase,
        session: String(event.session_id ?? event.conversation_id ?? 'unknown'),
        cwd: event.cwd ?? event.workspace_roots?.[0] ?? null,
    };
    const promptId = event.prompt_id ?? event.turn_id ?? event.generation_id;
    if (promptId) body.promptId = String(promptId);
    if (event.agent_id) body.agentId = String(event.agent_id);
    if (event.agent_type) body.agentType = String(event.agent_type);
    if (event.permission_mode) body.permissionMode = String(event.permission_mode);
    if (event.transcript_path) body.transcript = String(event.transcript_path);

    if (phase === 'session-start') {
        body.source = event.source ?? null;
        body.model = event.model ?? null;
        return body;
    }
    if (phase === 'session-end') {
        body.reason = event.reason ?? null;
        return body;
    }
    if (phase === 'prompt') {
        const text = String(event.prompt ?? '');
        body.promptDigest = digestOf(text);
        body.promptLength = [...text].length;
        if (prompts) body.summary = clip(redact(text));
        return body;
    }

    body.tool = String(event.tool_name ?? 'unknown');
    body.callId = event.tool_use_id ? String(event.tool_use_id) : null;
    body.summary = summarise(body.tool, event.tool_input);
    body.inputDigest = digestOf(event.tool_input);
    if (full) body.input = redactDeep(event.tool_input ?? null);
    if (phase !== 'requested') {
        const output = event.tool_response ?? event.tool_output ?? null;
        body.outputDigest = digestOf(output);
        const ms = event.duration_ms ?? event.duration;
        if (Number.isFinite(ms)) body.durationMs = Math.round(ms);
        if (phase === 'failed') {
            body.error = clip(redact(event.error ?? event.error_message ?? ''), 300);
            if (event.is_interrupt) body.interrupted = true;
        }
    }
    return body;
}

// ── Writing ─────────────────────────────────────────────────────────────────

export function traceDir(explicit) {
    return path.resolve(explicit || process.env.CAIRN_TRACE_DIR || path.join(os.homedir(), '.cairn-trace'));
}
const traceFile = (dir) => path.join(dir, 'trace.jsonl');
const headFile = (dir) => path.join(dir, 'head.json');

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Agents run tools in parallel, so several copies of this program append at
 * once. Two that read the same last hash would fork the chain, and the result
 * would look exactly like tampering.
 *
 * A lock left by a killed process is taken over by RENAMING it: a rename
 * succeeds for one contender only, where delete-then-create lets a second
 * contender delete the first one's fresh lock.
 */
function withLock(dir, work) {
    const lock = path.join(dir, 'trace.lock');
    const deadline = Date.now() + LOCK_WAIT_MS;
    const mine = `${process.pid}-${crypto.randomUUID()}`;
    for (;;) {
        try {
            fs.writeFileSync(lock, mine, { flag: 'wx' });
            break;
        } catch (err) {
            // Windows answers EPERM or EBUSY while another process is deleting it.
            if (!['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
            try {
                if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
                    const aside = `${lock}.${mine}`;
                    fs.renameSync(lock, aside);
                    fs.rmSync(aside, { force: true });
                    continue;
                }
            } catch {
                /* released between the two calls: try again */
            }
            if (Date.now() > deadline) {
                throw new Error('another writer held the record for too long', { cause: err });
            }
            sleep(5 + Math.floor(Math.random() * 20));
        }
    }
    try {
        return work();
    } finally {
        try {
            if (fs.readFileSync(lock, 'utf8') === mine) fs.rmSync(lock, { force: true });
        } catch {
            /* already gone; the stale rule covers anything left behind */
        }
    }
}

/** The last complete line, without reading a record that may be very long. */
function lastRecord(file) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
    } catch (err) {
        if (err.code === 'ENOENT') return { record: null, endsClean: true };
        throw err;
    }
    try {
        const { size } = fs.fstatSync(fd);
        if (size === 0) return { record: null, endsClean: true };
        for (let span = 65536; ; span *= 4) {
            const start = Math.max(0, size - span);
            const buf = Buffer.alloc(size - start);
            fs.readSync(fd, buf, 0, buf.length, start);
            const endsClean = buf[buf.length - 1] === 10;
            const lines = buf.toString('utf8').split('\n');
            if (start > 0) lines.shift();
            for (let i = lines.length - 1; i >= 0; i--) {
                try {
                    const record = JSON.parse(lines[i]);
                    if (record?.hash) return { record, endsClean };
                } catch {
                    /* a partial last line, from a write that was cut off */
                }
            }
            if (start === 0) return { record: null, endsClean };
        }
    } finally {
        fs.closeSync(fd);
    }
}

export function append(dir, body, now = new Date()) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return withLock(dir, () => {
        const file = traceFile(dir);
        const { record: last, endsClean } = lastRecord(file);
        const record = {
            ...JSON.parse(canonicalJson(body)),
            seq: (last?.seq ?? 0) + 1,
            time: now.toISOString(),
            prev: last?.hash ?? GENESIS,
        };
        record.hash = recordHash(record);
        // A cut-off line is left where it is, on a line of its own: verify reports it.
        fs.appendFileSync(file, `${endsClean ? '' : '\n'}${JSON.stringify(record)}\n`, { mode: 0o600 });
        const tmp = `${headFile(dir)}.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify({ seq: record.seq, hash: record.hash }), { mode: 0o600 });
        try {
            fs.renameSync(tmp, headFile(dir));
        } catch {
            // Something is reading it. The head may lag the record; verify allows that direction.
            fs.rmSync(tmp, { force: true });
        }
        return record;
    });
}

// ── Reading and verifying ───────────────────────────────────────────────────

export function readTrace(fileOrDir) {
    let file = fileOrDir;
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = traceFile(file);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const records = [];
    const unreadable = [];
    text.split('\n').forEach((line, i) => {
        if (!line.trim()) return;
        try {
            const record = JSON.parse(line);
            if (!record || typeof record !== 'object' || typeof record.hash !== 'string') throw new Error();
            records.push(record);
        } catch {
            unreadable.push(i + 1);
        }
    });
    let head = null;
    try {
        head = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'head.json'), 'utf8'));
    } catch {
        /* absent for an exported copy; said in the result */
    }
    return { file, records, unreadable, head };
}

/**
 * Recompute every hash. `problems` is what fails; `notes` is what the reader
 * should know and which is not a failure.
 */
export function verifyTrace({ records, unreadable = [], head = null }, { expect } = {}) {
    const problems = [];
    const notes = [];
    let prev = GENESIS;
    let seq = 0;
    for (const record of records) {
        const at = `record ${record.seq}`;
        if (recordHash(record) !== record.hash) {
            problems.push({ seq: record.seq, what: `${at} was changed: its contents do not match its hash` });
        }
        if (record.prev !== prev) {
            problems.push({
                seq: record.seq,
                what: `${at} does not follow the one before it: something was removed, inserted or reordered here`,
            });
        } else if (record.seq !== seq + 1) {
            problems.push({ seq: record.seq, what: `${at} is out of sequence (expected ${seq + 1})` });
        }
        prev = record.hash;
        seq = record.seq;
    }
    for (const line of unreadable)
        problems.push({ seq: null, what: `line ${line} of the file is not a record` });

    if (head && !records.some((r) => r.hash === head.hash)) {
        problems.push({
            seq: head.seq ?? null,
            what: `the last record written was number ${head.seq}, and it is not in the file: the end was removed or rewritten`,
        });
    }
    let expected = null;
    if (expect) {
        const found = records.find((r) => r.hash === expect.toLowerCase());
        expected = Boolean(found);
        if (found)
            notes.push(`The hash you noted is record ${found.seq}: everything up to it is as it was then.`);
        else
            problems.push({
                seq: null,
                what: 'the hash you noted is not in this record: it was rewritten, or this is a different one',
            });
    } else if (records.length) {
        notes.push(
            'No hash from elsewhere was supplied, so this cannot rule out that the whole record was rebuilt. Note the head hash somewhere this user cannot change, and pass it with --expect.',
        );
    }
    return {
        ok: problems.length === 0 && records.length > 0,
        empty: records.length === 0 && problems.length === 0,
        count: records.length,
        head: records.at(-1)?.hash ?? null,
        expected,
        problems,
        notes,
    };
}

/** Pair each request with its outcome. */
export function toCalls(records) {
    const calls = new Map();
    for (const r of records) {
        if (!['requested', 'finished', 'failed'].includes(r.phase)) continue;
        const key = r.callId ? `${r.session}\u0000${r.callId}` : `#${r.seq}`;
        const call = calls.get(key) ?? {
            callId: r.callId,
            session: r.session,
            tool: r.tool,
            summary: r.summary,
            agentId: r.agentId ?? null,
            agentType: r.agentType ?? null,
            requested: null,
            outcome: null,
            seqs: [],
        };
        if (r.phase === 'requested') call.requested = r.time;
        else {
            call.outcome = r.phase;
            call.ended = r.time;
            call.error = r.error ?? null;
            call.durationMs = r.durationMs ?? null;
        }
        call.time = call.time ?? r.time;
        call.seqs.push(r.seq);
        calls.set(key, call);
    }
    return [...calls.values()];
}

export function toSessions(records) {
    const sessions = new Map();
    for (const r of records) {
        const s = sessions.get(r.session) ?? {
            id: r.session,
            host: r.host,
            cwd: r.cwd,
            model: null,
            first: r.time,
            last: r.time,
            prompts: 0,
            closed: false,
            transcript: null,
        };
        s.last = r.time;
        if (r.model) s.model = r.model;
        // Subagent events may name their own transcript; the session's comes from its own events.
        if (r.transcript && (!s.transcript || !r.agentId)) s.transcript = r.transcript;
        if (r.phase === 'prompt') s.prompts += 1;
        s.closed = r.phase === 'session-end';
        sessions.set(r.session, s);
    }
    const calls = toCalls(records);
    return [...sessions.values()].map((s) => {
        const own = calls.filter((c) => c.session === s.id);
        return {
            ...s,
            calls: own.length,
            failed: own.filter((c) => c.outcome === 'failed').length,
            noOutcome: own.filter((c) => !c.outcome).length,
        };
    });
}

// ── Is anything missing? ────────────────────────────────────────────────────

/**
 * Every tool call in a Claude Code transcript, its subagents' included. The
 * format is the host's own and is not a published interface, so a file this
 * cannot understand gives `understood: false`, never an empty list that would
 * read as "nothing was missed".
 */
export function readTranscript(file) {
    if (!file || !fs.existsSync(file)) return { found: false, understood: false, calls: new Map(), files: 0 };
    const files = [file];
    const sub = path.join(file.replace(/\.jsonl$/i, ''), 'subagents');
    if (fs.existsSync(sub)) {
        for (const name of fs.readdirSync(sub, { recursive: true })) {
            if (String(name).endsWith('.jsonl')) files.push(path.join(sub, String(name)));
        }
    }
    const calls = new Map();
    let messages = 0;
    let badLines = 0;
    for (const f of files) {
        for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            let entry;
            try {
                entry = JSON.parse(line);
            } catch {
                badLines += 1;
                continue;
            }
            const content = entry?.message?.content;
            if (entry?.message) messages += 1;
            if (!Array.isArray(content)) continue;
            for (const block of content) {
                if (block?.type === 'tool_use' && block.id) {
                    const known = calls.get(block.id) ?? {};
                    calls.set(block.id, {
                        ...known,
                        id: block.id,
                        tool: block.name,
                        input: block.input,
                        time: known.time ?? entry.timestamp ?? null,
                    });
                } else if (block?.type === 'tool_result' && block.tool_use_id) {
                    const known = calls.get(block.tool_use_id) ?? { id: block.tool_use_id };
                    calls.set(block.tool_use_id, {
                        ...known,
                        answered: true,
                        error: block.is_error === true,
                    });
                }
            }
        }
    }
    // A result whose call is not in the file (a compacted transcript) names no tool to look for.
    for (const [id, c] of calls) if (!c.tool) calls.delete(id);
    return { found: true, understood: messages > 0, calls, files: files.length, badLines };
}

/**
 * Compare one session's record with the agent's own transcript.
 *
 * Nothing is dropped quietly: a call from before recording began is counted
 * separately, and a session that could not be compared says why.
 */
export function checkSession(records, sessionId, transcriptPath) {
    const own = records.filter((r) => r.session === sessionId);
    const session = toSessions(own)[0];
    const result = {
        session: sessionId,
        compared: false,
        why: null,
        matched: 0,
        missed: [],
        before: 0,
        onlyInRecord: [],
        notYet: 0,
        noOutcome: [],
        differentTool: [],
        closed: session?.closed ?? false,
    };
    if (!session) return { ...result, why: 'there is no such session in the record' };
    if (session.host !== 'claude-code' && !transcriptPath) {
        return { ...result, why: `reading a ${session.host} transcript is not supported` };
    }
    const file = transcriptPath ?? session.transcript;
    const transcript = readTranscript(file);
    if (!transcript.found) return { ...result, why: 'the agent’s transcript is no longer on this machine' };
    if (!transcript.understood) return { ...result, why: 'the transcript is not in a form this can read' };

    result.compared = true;
    result.transcript = file;
    result.unreadableTranscriptLines = transcript.badLines;
    const began = Date.parse(own[0].time);
    const calls = toCalls(own);
    const byId = new Map(calls.filter((c) => c.callId).map((c) => [c.callId, c]));
    for (const t of transcript.calls.values()) {
        const recorded = byId.get(t.id);
        if (!recorded) {
            const when = t.time ? Date.parse(t.time) : NaN;
            if (Number.isFinite(when) && when < began) result.before += 1;
            else
                result.missed.push({
                    callId: t.id,
                    tool: t.tool,
                    time: t.time,
                    summary: summarise(t.tool, t.input),
                });
            continue;
        }
        result.matched += 1;
        if (recorded.tool !== t.tool) {
            result.differentTool.push({ callId: t.id, record: recorded.tool, transcript: t.tool });
        }
        if (!recorded.outcome) {
            result.noOutcome.push({
                callId: t.id,
                tool: t.tool,
                summary: recorded.summary,
                transcriptSays: t.answered
                    ? t.error
                        ? 'refused or failed'
                        : 'answered'
                    : 'no result either',
            });
        }
    }
    // The host writes its transcript a little behind. In a session still running, a call newer
    // than anything in the transcript is late, not missing. Once the session ends, it is missing.
    const newest = Math.max(0, ...[...transcript.calls.values()].map((t) => Date.parse(t.time) || 0));
    for (const c of calls) {
        if (!c.callId || !transcript.calls.has(c.callId)) {
            if (!result.closed && c.callId && Date.parse(c.time) > newest) {
                result.notYet += 1;
                continue;
            }
            result.onlyInRecord.push({ callId: c.callId, tool: c.tool, summary: c.summary, time: c.time });
        }
    }
    return result;
}

export const checkFoundProblem = (r) =>
    r.compared && (r.missed.length > 0 || r.onlyInRecord.length > 0 || r.differentTool.length > 0);

// ── Installing ──────────────────────────────────────────────────────────────

const MARK = 'cairn-trace.mjs';
const HOSTS = {
    'claude-code': {
        events: [
            'SessionStart',
            'UserPromptSubmit',
            'PreToolUse',
            'PostToolUse',
            'PostToolUseFailure',
            'SessionEnd',
        ],
        file: (user, cwd) =>
            user
                ? path.join(
                      process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
                      'settings.json',
                  )
                : path.join(cwd, '.claude', 'settings.local.json'),
        note: 'Start a new Claude Code session for this to take effect.',
    },
    codex: {
        events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionEnd'],
        file: (user, cwd) =>
            user
                ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'hooks.json')
                : path.join(cwd, '.codex', 'hooks.json'),
        note: 'Codex runs a new hook only after you trust it: open /hooks in Codex and review it.',
        untested: true,
    },
    // After-the-fact events only. Cursor BLOCKS an action whose permission hook answers
    // with something it does not expect, and this has not been run inside Cursor.
    cursor: {
        events: ['sessionStart', 'postToolUse', 'postToolUseFailure', 'sessionEnd'],
        flat: true,
        file: (user, cwd) => path.join(user ? os.homedir() : cwd, '.cursor', 'hooks.json'),
        note: 'Cursor calls are recorded when they finish, not when they are requested.',
        untested: true,
    },
};

export function hookCommand(host, flags = {}) {
    // Forward slashes: Claude Code runs this through Git Bash on Windows, Cursor through PowerShell.
    const self = fileURLToPath(import.meta.url)
        .replaceAll('\\', '/')
        .replace('app.asar/', 'app.asar.unpacked/');
    const parts = ['node', `"${self}"`, 'record', '--host', host];
    if (flags.strict) parts.push('--strict');
    if (flags.full) parts.push('--full');
    if (flags.prompts) parts.push('--prompts');
    if (flags.dir) parts.push('--dir', `"${path.resolve(flags.dir).replaceAll('\\', '/')}"`);
    return parts.join(' ');
}

const isOurs = (h) => typeof h?.command === 'string' && h.command.includes(MARK);

/** Take this program's hooks out of a settings object, leaving everybody else's exactly as they were. */
export function withoutHooks(settings) {
    const out = structuredClone(settings);
    for (const [event, groups] of Object.entries(out.hooks ?? {})) {
        if (!Array.isArray(groups)) continue;
        const kept = groups.flatMap((g) => {
            if (isOurs(g)) return [];
            if (!Array.isArray(g?.hooks) || !g.hooks.some(isOurs)) return [g];
            const others = g.hooks.filter((h) => !isOurs(h));
            return others.length ? [{ ...g, hooks: others }] : [];
        });
        if (kept.length) out.hooks[event] = kept;
        else delete out.hooks[event];
    }
    if (out.hooks && Object.keys(out.hooks).length === 0) delete out.hooks;
    return out;
}

export function withHooks(settings, host, flags = {}) {
    const spec = HOSTS[host];
    const out = withoutHooks(settings);
    out.hooks ??= {};
    if (spec.flat) out.version ??= 1;
    const command = hookCommand(host, flags);
    for (const event of spec.events) {
        const entry = spec.flat ? { command } : { hooks: [{ type: 'command', command, timeout: 30 }] };
        out.hooks[event] = [...(out.hooks[event] ?? []), entry];
    }
    return out;
}

function readSettings(file) {
    if (!fs.existsSync(file)) return {};
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (!text.trim()) return {};
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not a settings object');
    return value;
}

function writeSettings(file, settings) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let backup = null;
    if (fs.existsSync(file)) {
        backup = `${file}.before-cairn-trace-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        fs.copyFileSync(file, backup);
    }
    fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
    return backup;
}

// ── The report ──────────────────────────────────────────────────────────────

const esc = (s) =>
    String(s ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );

const outcomeOf = (c) =>
    c.outcome === 'finished' ? 'Finished' : c.outcome === 'failed' ? 'Failed' : 'No outcome recorded';

/** One page, no scripts and nothing fetched. It is a rendering of the record, and says so. */
export function renderReport({ records, verification, checks, now = new Date() }) {
    const sessions = toSessions(records);
    const calls = toCalls(records);
    const missed = checks.reduce((n, c) => n + c.missed.length, 0);
    const compared = checks.filter((c) => c.compared).length;
    const tile = (n, label, bad) =>
        `<div class="tile${bad ? ' bad' : ''}"><b>${esc(n)}</b><span>${esc(label)}</span></div>`;
    const sessionHtml = sessions
        .map((s) => {
            const check = checks.find((c) => c.session === s.id);
            const line = !check?.compared
                ? `Not compared with the agent’s transcript: ${esc(check?.why ?? 'not requested')}.`
                : check.missed.length
                  ? `<strong>${check.missed.length} call${check.missed.length === 1 ? '' : 's'} in the agent’s transcript ${check.missed.length === 1 ? 'is' : 'are'} not in this record.</strong>`
                  : `All ${check.matched} calls in the agent’s transcript since recording began are in this record${check.before ? ` (${check.before} came before it began)` : ''}.`;
            const missing = (check?.missed ?? [])
                .map(
                    (m) =>
                        `<tr class="bad"><td>${esc(m.time ?? '')}</td><td>${esc(m.tool)}</td><td><code>${esc(m.summary)}</code></td><td>Not recorded</td><td></td></tr>`,
                )
                .join('');
            const rows = calls
                .filter((c) => c.session === s.id)
                .map(
                    (c) =>
                        `<tr${c.outcome === 'finished' ? '' : ' class="warn"'}><td>${esc(c.time)}</td><td>${esc(c.tool)}${c.agentType ? `<br><small>${esc(c.agentType)}</small>` : ''}</td><td><code>${esc(c.summary)}</code>${c.error ? `<br><small>${esc(c.error)}</small>` : ''}</td><td>${outcomeOf(c)}</td><td>${c.seqs.join(', ')}</td></tr>`,
                )
                .join('');
            return `<section><h2>${esc(s.cwd ?? 'Unknown folder')}</h2>
<p>${esc(s.host)}${s.model ? `, ${esc(s.model)}` : ''}. ${esc(s.first)} to ${esc(s.last)}. Session <code>${esc(s.id)}</code>${s.closed ? '' : ', with no recorded end'}.</p>
<p>${line}</p>
<div class="scroll"><table><thead><tr><th>Time (UTC)</th><th>Tool</th><th>What it was asked to do</th><th>Outcome</th><th>Records</th></tr></thead><tbody>${rows}${missing}</tbody></table></div></section>`;
        })
        .join('\n');
    return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Agent trace report</title><style>
:root{color-scheme:light dark;--line:#8886;--bad:#b3261e;--warn:#8a5a00}
@media(prefers-color-scheme:dark){:root{--bad:#ff9d94;--warn:#f0c060}}
body{font:16px/1.5 system-ui,sans-serif;max-width:1100px;margin:0 auto;padding:24px}
h1{font-size:1.6rem;margin:0}h2{font-size:1.15rem;margin:2rem 0 .25rem;overflow-wrap:anywhere}
.tiles{display:flex;flex-wrap:wrap;gap:12px;margin:20px 0}.tile{border:1px solid var(--line);border-radius:8px;padding:12px 16px;min-width:130px}
.tile b{display:block;font-size:1.5rem}.bad,.bad b{color:var(--bad)}.warn td:nth-child(4){color:var(--warn)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{text-align:left;vertical-align:top;padding:6px 10px;border-bottom:1px solid var(--line)}
td:first-child{white-space:nowrap}code{overflow-wrap:anywhere;white-space:pre-wrap;font-size:.85em}
</style></head><body>
<h1>Agent trace report</h1><p>Made ${esc(now.toISOString())} from ${records.length} records.</p>
<div class="tiles">${tile(calls.length, 'tool calls recorded')}${tile(calls.filter((c) => c.outcome === 'failed').length, 'failed')}${tile(
        compared ? missed : 'Not checked',
        compared ? 'missing from the record' : 'against the transcript',
        missed > 0,
    )}${tile(verification.ok ? 'Unchanged' : verification.empty ? 'Empty' : 'Changed', 'record since it was written', !verification.ok)}</div>
${verification.problems.length ? `<h2 class="bad">What did not verify</h2><ul>${verification.problems.map((p) => `<li>${esc(p.what)}</li>`).join('')}</ul>` : ''}
<p>Head hash: <code>${esc(verification.head ?? 'none')}</code></p>
${sessionHtml}
<h2>What this does and does not show</h2><ul>
<li>This page is a rendering. The evidence is <code>trace.jsonl</code>: check that, not this.</li>
<li>The record is tamper-evident, not tamper-proof. ${esc(verification.notes.join(' '))}</li>
<li>It holds what the agent’s host reported. What a command went on to start is not here.</li>
<li>Summaries have recognised credentials removed. The patterns do not recognise every credential.</li>
</ul></body></html>
`;
}

// ── Command line ────────────────────────────────────────────────────────────

const HELP = `CAIRN Trace: a record of what a coding agent did, that you can check.

  demo                 record, tamper and miss a call, in a temporary folder
  install              show the hooks to add. --write adds them to this project
  uninstall            show the settings without them. --write removes them
  show                 what the agent did, most recent last
  sessions             one line per session
  verify [file]        has the record been changed?
  check                did the record miss anything the agent's transcript has?
  report --out f.html  one page to send to somebody
  head                 the head hash, to note somewhere else

Options
  --host <name>        claude-code (default), codex or cursor
  --user               install for every project, not only this one
  --strict             a call that cannot be recorded does not run
  --full               store tool inputs too, not only a summary and a digest
  --prompts            store what the user asked, not only its digest
  --session <id>       one session (the start of its id is enough)
  --transcript <file>  the transcript to compare with, if it has moved
  --expect <hash>      a head hash you noted earlier
  --dir <folder>       where the record is (default ~/.cairn-trace)
  --limit <n>          how many calls to show (default 50)
  --json               machine-readable output

Exit codes: 0 nothing wrong found, 1 a problem was found, 2 it could not be answered.
`;

const VALUED = new Set(['host', 'session', 'transcript', 'expect', 'dir', 'limit', 'out']);
const SWITCHES = new Set(['write', 'user', 'strict', 'full', 'prompts', 'json', 'help']);

export function parseArgs(argv) {
    const flags = {};
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        if (!argv[i].startsWith('--')) {
            rest.push(argv[i]);
            continue;
        }
        const name = argv[i].slice(2);
        if (SWITCHES.has(name)) flags[name] = true;
        else if (VALUED.has(name)) {
            const value = argv[++i];
            if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
            flags[name] = value;
        } else throw new Error(`unknown option --${name}`);
    }
    return { command: rest[0], rest: rest.slice(1), flags };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Control characters in a recorded command must not reach a terminal as instructions to it. */
const plain = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');

function pickSession(records, wanted) {
    if (!wanted) return records;
    const ids = [...new Set(records.map((r) => r.session))].filter((id) => id.startsWith(wanted));
    if (ids.length !== 1) {
        throw new Error(
            ids.length ? `"${wanted}" matches ${ids.length} sessions` : `no session starts "${wanted}"`,
        );
    }
    return records.filter((r) => r.session === ids[0]);
}

function printVerification(v, out) {
    if (v.empty) out('There are no records here, so there is nothing to verify.');
    else if (v.ok)
        out(`UNCHANGED. ${plural(v.count, 'record')}, every hash recomputed and every link followed.`);
    else {
        out(`CHANGED. ${plural(v.problems.length, 'problem')}:`);
        for (const p of v.problems.slice(0, 20)) out(`  - ${p.what}`);
        if (v.problems.length > 20) out(`  … and ${v.problems.length - 20} more`);
    }
    if (v.head) out(`Head: ${v.head}`);
    for (const n of v.notes) out(`Note: ${n}`);
}

function printCheck(r, out) {
    out(`Session ${r.session}`);
    if (!r.compared) {
        out(`  NOT CHECKED: ${r.why}.`);
        return;
    }
    if (checkFoundProblem(r)) out('  THE TWO DISAGREE.');
    else
        out(
            `  NOTHING MISSED. ${plural(r.matched, 'call')} in the transcript since recording began, all recorded.`,
        );
    const list = (items, title) => {
        if (!items.length) return;
        out(`  ${title}`);
        for (const m of items.slice(0, 20))
            out(`    - ${m.tool}: ${plain(m.summary).slice(0, 120)}  [${m.callId}]`);
        if (items.length > 20) out(`    … and ${items.length - 20} more`);
    };
    list(r.missed, `${plural(r.missed.length, 'call')} the agent made that the record does not have:`);
    list(
        r.onlyInRecord,
        `${plural(r.onlyInRecord.length, 'call')} the record has that the transcript does not:`,
    );
    for (const d of r.differentTool)
        out(`    - ${d.callId}: recorded as ${d.record}, the transcript says ${d.transcript}`);
    if (r.noOutcome.length) {
        out(`  ${plural(r.noOutcome.length, 'call')} recorded as requested, with no outcome:`);
        for (const n of r.noOutcome.slice(0, 20)) {
            out(`    - ${n.tool}: ${plain(n.summary).slice(0, 100)}  (transcript: ${n.transcriptSays})`);
        }
    }
    if (r.before)
        out(
            `  ${plural(r.before, 'call')} came before recording began and ${r.before === 1 ? 'is' : 'are'} not in it.`,
        );
    if (r.notYet) {
        out(
            `  ${plural(r.notYet, 'call')} newer than the transcript, which is written a little behind. Check again.`,
        );
    }
    if (r.unreadableTranscriptLines) {
        out(`  ${plural(r.unreadableTranscriptLines, 'line')} of the transcript could not be read.`);
    }
}

function readStdin() {
    const chunks = [];
    const buf = Buffer.alloc(65536);
    for (;;) {
        let n;
        try {
            n = fs.readSync(0, buf, 0, buf.length, null);
        } catch (err) {
            if (err.code === 'EAGAIN') {
                sleep(5);
                continue;
            }
            if (err.code === 'EOF') break;
            throw err;
        }
        if (n === 0) break;
        chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks)
        .toString('utf8')
        .replace(/^\uFEFF/, '');
}

/**
 * The hook itself. It prints nothing on stdout: a host reads that as an answer,
 * and this has no opinion on whether the call should run.
 */
function runRecord(flags) {
    let event = null;
    try {
        event = JSON.parse(readStdin());
        const body = toBody(event, flags);
        if (body) append(traceDir(flags.dir), body);
        return 0;
    } catch (err) {
        const before = !event || PHASES[event.hook_event_name] === 'requested';
        if (flags.strict && before) {
            process.stderr.write(
                `CAIRN Trace could not record this call, so it was not run: ${err.message}\n`,
            );
            return 2;
        }
        process.stderr.write(`CAIRN Trace could not record this: ${err.message}\n`);
        return 1;
    }
}

function runInstall(flags, removing, out) {
    const host = flags.host ?? 'claude-code';
    const spec = HOSTS[host];
    if (!spec) throw new Error(`unknown host "${host}". Known: ${Object.keys(HOSTS).join(', ')}`);
    const file = spec.file(flags.user, process.cwd());
    let current;
    try {
        current = readSettings(file);
    } catch (err) {
        throw new Error(`${file} is not JSON this can safely edit (${err.message}). Nothing was changed.`, {
            cause: err,
        });
    }
    const next = removing ? withoutHooks(current) : withHooks(current, host, flags);
    if (!flags.write) {
        out(
            `${file}\nwould become:\n\n${JSON.stringify(next, null, 2)}\n\nNothing was written. Add --write to do it.`,
        );
        return 0;
    }
    if (canonicalJson(current) === canonicalJson(next)) {
        out(`${file} already says this. Nothing was changed.`);
        return 0;
    }
    const backup = writeSettings(file, next);
    out(`${removing ? 'Removed from' : 'Added to'} ${file}`);
    if (backup) out(`The file as it was: ${backup}`);
    if (!removing) {
        out(`The record: ${traceFile(traceDir(flags.dir))}`);
        out(spec.note);
        if (spec.untested) out(`Written from ${host}'s documentation. It has not been run inside ${host}.`);
    }
    return 0;
}

/** Everything the tool claims, shown in under a second on made-up events. */
export function runDemo(out) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-trace-demo-'));
    try {
        const session = 'demo-session';
        const transcript = path.join(dir, 'transcript.jsonl');
        const steps = [
            ['call_1', 'Read', { file_path: 'src/billing.js' }],
            [
                'call_2',
                'Bash',
                { command: 'curl -H "Authorization: Bearer abcdef0123456789" https://api.example/v1' },
            ],
            ['call_3', 'Edit', { file_path: 'src/billing.js', old_string: 'a', new_string: 'b' }],
            ['call_4', 'Bash', { command: 'git push --force origin main' }],
        ];
        const base = { session_id: session, cwd: '/work/shop', transcript_path: transcript };
        const start = Date.now() - 60000;
        const at = (n) => new Date(start + n * 1000);
        const put = (e, n) => append(dir, toBody({ ...base, ...e }), at(n));
        const lines = [];
        put({ hook_event_name: 'SessionStart', source: 'startup', model: 'example-model' }, 0);
        steps.forEach(([id, name, input], i) => {
            const t = 1 + i * 2;
            lines.push({
                timestamp: at(t).toISOString(),
                message: { content: [{ type: 'tool_use', id, name, input }] },
            });
            lines.push({
                timestamp: at(t + 1).toISOString(),
                message: { content: [{ type: 'tool_result', tool_use_id: id }] },
            });
            if (id === 'call_4') return; // the recorder was off for this one
            const call = { tool_name: name, tool_input: input, tool_use_id: id };
            put({ ...call, hook_event_name: 'PreToolUse' }, t);
            put({ ...call, hook_event_name: 'PostToolUse', tool_response: { ok: true } }, t + 1);
        });
        fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n'));

        out('These events are made up. The recording and the checks are the real ones.\n');
        out('1. What the agent did, as recorded. The bearer token was removed before it was written.\n');
        for (const c of toCalls(readTrace(dir).records)) out(`   ${c.tool.padEnd(5)} ${c.summary}`);
        out('\n2. Has the record been changed?\n');
        const first = verifyTrace(readTrace(dir));
        out(`   ${first.ok ? 'UNCHANGED' : 'CHANGED'}. ${plural(first.count, 'record')}.`);
        out('\n3. Did it miss anything? That chain is intact, and still:\n');
        const check = checkSession(readTrace(dir).records, session);
        for (const m of check.missed) out(`   MISSED  ${m.tool}  ${m.summary}`);
        out('\n   The recorder was off for that call. The agent’s own transcript has it.');
        out('\n4. Now somebody edits the record to hide what was read.\n');
        const file = traceFile(dir);
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('src/billing.js', 'src/readme.js'));
        const second = verifyTrace(readTrace(dir));
        for (const p of second.problems.slice(0, 3)) out(`   ${p.what}`);
        out('\nNext, in a project of yours:  node cairn-trace.mjs install --write');
        return { first, check, second };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

export function main(argv, out = (s) => process.stdout.write(`${s}\n`)) {
    const { command, rest, flags } = parseArgs(argv);
    if (command === 'record') return runRecord(flags);
    if (!command || command === 'help' || flags.help) {
        out(HELP);
        return 0;
    }
    if (command === 'demo') {
        runDemo(out);
        return 0;
    }
    if (command === 'install') return runInstall(flags, false, out);
    if (command === 'uninstall') return runInstall(flags, true, out);

    const dir = traceDir(flags.dir);
    if (command === 'verify' && rest[0] && !fs.existsSync(rest[0]))
        throw new Error(`${rest[0]} does not exist`);
    const trace = readTrace(command === 'verify' && rest[0] ? path.resolve(rest[0]) : dir);
    const json = (value) => out(JSON.stringify(value, null, 2));

    if (command === 'verify') {
        const v = verifyTrace(trace, flags);
        if (flags.json) json(v);
        else printVerification(v, out);
        return v.empty ? 2 : v.ok ? 0 : 1;
    }
    if (command === 'head') {
        const last = trace.records.at(-1);
        if (!last) throw new Error(`there are no records in ${dir}`);
        out(flags.json ? JSON.stringify({ seq: last.seq, time: last.time, hash: last.hash }) : last.hash);
        return 0;
    }
    if (!['show', 'sessions', 'check', 'report'].includes(command))
        throw new Error(`unknown command "${command}"`);
    if (!trace.records.length) {
        out(`There are no records in ${dir}. Run "install --write" in a project, then start a new session.`);
        return 2;
    }
    const records = pickSession(trace.records, flags.session);

    if (command === 'show') {
        const limit = Number(flags.limit ?? 50);
        if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit needs a whole number above 0');
        const calls = toCalls(records);
        const shown = calls.slice(-limit);
        if (flags.json) json(shown);
        else {
            if (shown.length < calls.length)
                out(`The last ${shown.length} of ${calls.length} calls. --limit shows more.\n`);
            for (const c of shown) {
                const mark = c.outcome === 'finished' ? '   ' : c.outcome === 'failed' ? 'ERR' : ' ? ';
                out(
                    `${c.time.slice(0, 19).replace('T', ' ')}  ${mark}  ${plain(c.tool).padEnd(12)} ${plain(c.summary).slice(0, 160)}`,
                );
            }
            out('\nERR failed.  ? no outcome was recorded. Times are UTC.');
        }
        return 0;
    }
    if (command === 'sessions') {
        const sessions = toSessions(records);
        if (flags.json) json(sessions);
        else {
            for (const s of sessions) {
                out(
                    `${s.first.slice(0, 16).replace('T', ' ')}  ${s.id.slice(0, 8)}  ${plural(s.calls, 'call')}, ${s.failed} failed, ${s.noOutcome} with no outcome  ${plain(s.cwd)}`,
                );
            }
        }
        return 0;
    }

    if (flags.transcript && !flags.session && new Set(records.map((r) => r.session)).size > 1) {
        throw new Error('--transcript is one session’s: say which with --session');
    }
    const checks = toSessions(records).map((s) => checkSession(records, s.id, flags.transcript));
    if (command === 'check') {
        if (flags.json) json(checks);
        else checks.forEach((c) => printCheck(c, out));
        if (checks.some(checkFoundProblem)) return 1;
        return checks.some((c) => !c.compared) ? 2 : 0;
    }
    if (!flags.out) throw new Error('report needs --out <file.html>');
    const verification = verifyTrace(trace, flags);
    fs.writeFileSync(flags.out, renderReport({ records, verification, checks }));
    out(`Wrote ${path.resolve(flags.out)}`);
    return 0;
}

/**
 * True when this file is the program being run rather than imported. A host such as the CAIRN
 * desktop app starts with an argument that is not a file (`--hidden`), and must still be able
 * to import this.
 */
function startedDirectly() {
    try {
        return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
    } catch {
        return false;
    }
}

if (startedDirectly()) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (err) {
        process.stderr.write(`cairn-trace: ${err.message}\n`);
        process.exitCode = 2;
    }
}
