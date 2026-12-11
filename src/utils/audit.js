import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
// Static, not `await import(...)` inside the write path. A dynamic import on
// every audit record is a promise resolution per call on one of the hottest
// paths in the product, and under Jest it throws after environment teardown —
// so the first version of this turned a late audit write into a console warning
// claiming redaction was unavailable when nothing was wrong with it.
// No cycle exists to justify the dynamic form: config/index.js imports nothing
// from src/, and secretStore.js imports only config.
import { redactSecrets } from '../security/secretStore.js';

const AUDIT_FILE = path.join(VAULT_DIR, 'audit.jsonl');
const ARCHIVE_DIR = path.join(VAULT_DIR, 'audit');
const MAX_LINES = 2000;
const PRUNE_THRESHOLD = 2500; // Only prune when it exceeds this to avoid thrashing
let currentLines = -1;

/**
 * Initializes the audit log and calculates current lines.
 */
async function initAuditLog() {
    try {
        await fs.mkdir(path.dirname(AUDIT_FILE), { recursive: true });
        const content = await fs.readFile(AUDIT_FILE, 'utf8');
        currentLines = content.split('\n').filter((l) => l.trim()).length;
    } catch (e) {
        // ENOENT is the ordinary "no log yet", and zero is the true count.
        // Anything else means a log exists whose length we do not know, and
        // `currentLines` drives ROTATION: claiming zero makes the threshold
        // fire up to PRUNE_THRESHOLD appends late, on the subsystem whose
        // rotation exists so that records are not lost. The count is still
        // zeroed -- there is nothing better to set it to -- but the audit log
        // failing to read itself at start-up is not something to find out
        // about later from a missing archive.
        currentLines = 0;
        if (e.code !== 'ENOENT') {
            console.error(
                `[AUDIT] Could not read ${AUDIT_FILE} at start-up (${e.message}). ` +
                    `Rotation accounting restarts from zero, so the next rotation may be late.`,
            );
        }
    }
}

/**
 * Rotates the audit log once it exceeds PRUNE_THRESHOLD.
 *
 * ── ASSESSMENT FINDING H-2 ───────────────────────────────────────────────────
 * This function used to DELETE. It read the log, kept the last 2,000 lines, and
 * wrote them back — silently and permanently destroying every older record, in
 * the subsystem whose entire purpose is to retain records. An audit trail with a
 * 2,000-line ceiling cannot answer "what happened last Tuesday", which is the
 * only question anyone ever asks it.
 *
 * It now ROTATES: the current file is moved aside to
 * vault/audit/audit-<ISO timestamp>.jsonl and a fresh one started. Nothing is
 * discarded. getSessionTrace() reads the archives too, so rotation is invisible
 * to callers rather than being a hole they have to know about.
 *
 * Retention is a deliberate decision, not an accident of a hardcoded constant:
 * CAIRN_AUDIT_RETENTION_DAYS may prune archives by age, but it is unset by
 * default, so out of the box the answer to "how long do we keep audit data" is
 * "all of it".
 */
// Rotation is invoked fire-and-forget from the write path, so two appends
// crossing the threshold together can both enter it. The first version of this
// function did exactly that: both calls computed the same millisecond timestamp,
// produced the same archive filename, and the second fs.rename() overwrote the
// first archive — destroying ~2,500 records. That is precisely the data loss H-2
// exists to prevent, reintroduced by the fix for it, and it was caught by the
// zero-loss regression test rather than by reading the code.
//
// Two defences, because either alone is insufficient:
//   1. An in-flight guard, so only one rotation runs at a time.
//   2. A collision-proof archive name, so even a concurrent rotation in the same
// millisecond cannot target an existing file.
let _rotating = false;

async function rotateLogIfNeeded() {
    if (_rotating) return;
    if (currentLines < 0) await initAuditLog();
    if (currentLines <= PRUNE_THRESHOLD) return;

    _rotating = true;
    try {
        await fs.mkdir(ARCHIVE_DIR, { recursive: true });

        // Re-check under the guard: another rotation may have completed while we
        // were awaiting mkdir, in which case there is nothing left to rotate.
        if (currentLines <= PRUNE_THRESHOLD) return;

        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        let archivePath = path.join(ARCHIVE_DIR, `audit-${stamp}.jsonl`);
        let n = 1;
        // Never rename onto an existing archive.
        for (;;) {
            try {
                await fs.access(archivePath);
            } catch {
                break;
            }
            archivePath = path.join(ARCHIVE_DIR, `audit-${stamp}-${n++}.jsonl`);
        }

        await fs.rename(AUDIT_FILE, archivePath);
        // Deliberately NOT re-creating the file with writeFile('') here: an append
        // landing in the window between rename and truncate would be silently
        // erased by the truncate. fs.appendFile creates the file if it is missing,
        // so leaving it absent is both simpler and lossless.
        currentLines = 0;

        console.log(
            `[AUDIT] Rotated ${PRUNE_THRESHOLD}+ records to ${path.basename(archivePath)} (nothing deleted).`,
        );
        await applyRetentionPolicy();
    } catch (e) {
        console.error('[AUDIT] Failed to rotate audit log:', e);
    } finally {
        _rotating = false;
    }
}

/** Age-based archive pruning. Disabled unless explicitly configured. */
async function applyRetentionPolicy() {
    const days = parseInt(process.env.CAIRN_AUDIT_RETENTION_DAYS || '', 10);
    if (!Number.isFinite(days) || days <= 0) return;

    const cutoff = Date.now() - days * 86400000;
    try {
        for (const f of await fs.readdir(ARCHIVE_DIR)) {
            if (!f.startsWith('audit-') || !f.endsWith('.jsonl')) continue;
            const full = path.join(ARCHIVE_DIR, f);
            const st = await fs.stat(full);
            if (st.mtimeMs < cutoff) {
                await fs.unlink(full);
                console.log(`[AUDIT] Retention policy (${days}d) removed archive ${f}.`);
            }
        }
    } catch {
        /* archive dir may not exist yet */
    }
}

/**
 * Logs a system event to the audit ledger.
 * Architected as JSONL to allow trivial shipping to Kafka/SIEM systems.
 *
 * @param {string} sessionId - The conversation/session ID this event belongs to.
 * @param {string} category - 'orchestrator' | 'fleet' | 'memory' | 'agent'
 * @param {string} decision - Short description of the decision (e.g. 'Routed to Local', 'Queued Model')
 * @param {string} rationale - Why the decision was made
 * @param {object} metadata - Any additional context
 */
export function logAudit(sessionId, category, decision, rationale, metadata = {}, pillarName = null) {
    // Registered as ONE call, not as the append inside it — see `_inFlight`.
    const call = _logAudit(sessionId, category, decision, rationale, metadata, pillarName);
    _inFlight.add(call);
    return call.finally(() => _inFlight.delete(call));
}

async function _logAudit(sessionId, category, decision, rationale, metadata = {}, pillarName = null) {
    if (currentLines < 0) await initAuditLog();

    let session = sessionId;
    let cat = category;
    let dec = decision;
    let rat = rationale;
    let meta = metadata;
    let pil = pillarName;

    // Support 2-argument signature: logAudit(actionName, payloadObj)
    if (typeof sessionId === 'string' && typeof category === 'object' && decision === undefined) {
        dec = sessionId;
        meta = category;
        session = meta.sessionId || meta.traceId || 'system';
        cat = meta.category || 'pillar';
        rat = meta.rationale || meta.instruction || meta.errors?.join('; ') || `Executed action: ${dec}`;
        pil = meta.pillar || null;
    }

    // Determine pillar name
    let pillar = 'SYSTEM';
    if (pil) {
        pillar = pil.toUpperCase();
    } else if (meta && meta.pillar) {
        pillar = meta.pillar.toUpperCase();
    } else if (typeof cat === 'string') {
        const cLower = cat.toLowerCase();
        if (['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge'].includes(cLower)) {
            pillar = cLower.toUpperCase();
        } else if (cLower === 'orchestrator') {
            pillar = 'PATH';
        } else if (cLower === 'fleet') {
            pillar = 'BEACON';
        } else if (cLower === 'agent') {
            pillar = 'FORGE';
        }
    }

    const entry = {
        timestamp: new Date().toISOString(),
        sessionId: session || 'system',
        pillar,
        category: cat || 'system',
        decision: dec || 'System Action',
        rationale: rat || 'Action completed under platform trust rules.',
        metadata: meta || {},
    };

    // ── REDACT BEFORE THE RECORD IS DURABLE ─────────────────────────────────
    // Applied to the SERIALISED line rather than to individual fields, because a
    // credential does not arrive in a field called `password`. It arrives inside
    // `metadata` — a tool's arguments, a connector's config, an error string that
    // quoted the request that failed — and a field-by-field redactor has to
    // enumerate the shapes those take. Redacting the JSON text covers every field
    // that exists now and every field anyone adds later.
    //
    // Safe against corrupting the JSON: the replacement is `[REDACTED:<KEY>]`,
    // which contains no quote, backslash or control character, so the string
    // stays a valid JSON string value.
    //
    // ── WHY HERE AND NOT AT THE CALLERS ─────────────────────────────────────
    // `logAudit` has hundreds of call sites. Redacting at any of them is the
    // per-route guard pattern this codebase has watched fail repeatedly — the
    // orchestrator's disclosures were attached per route twice and missed a route
    // both times. This is the layer every record reaches.
    //
    // A failure to redact must not lose the record: an audit trail that drops
    // entries when a security helper is unavailable has traded a confidentiality
    // risk for an integrity one, and integrity is the property this file exists
    // for. So the raw line is written if redaction throws, and the failure is
    // reported rather than swallowed.
    let line = JSON.stringify(entry) + '\n';
    try {
        line = await redactSecrets(line);
    } catch (e) {
        console.warn(`[AUDIT] Secret redaction unavailable, record written unredacted: ${e.message}`);
    }

    try {
        await fs.appendFile(AUDIT_FILE, line, 'utf8');
        currentLines++;

        // Lazy rotation (H-2: rotate, never delete)
        if (currentLines > PRUNE_THRESHOLD) {
            rotateLogIfNeeded(); // Fire and forget
        }
    } catch (e) {
        console.error('[AUDIT] Failed to write to audit log:', e);
    }
}

/**
 * `logAudit` calls that have been started and not yet finished.
 *
 * ── WHY THIS IS TRACKED (added 2026-09-17) ──────────────────────────────────
 * Most callers do not await `logAudit`, and they are right not to: an audit write
 * must not sit on the latency of the decision it records. The consequence is that
 * a write can still be in flight when whoever started it has moved on.
 *
 * Under Jest that is a broken run rather than a stray warning. A suite points
 * `CAIRN_VAULT_DIR` at a temp directory, exercises the gate, and deletes the
 * directory in `afterAll` — while an append to `audit.jsonl` inside it is still
 * outstanding. The append fails ENOENT, the `console.error` above runs after Jest
 * has torn that file's console down, and **the whole run exits 1 with every test
 * passed.**
 *
 * That is not hypothetical and it is not new: `tests/setup/close-handles.mjs`
 * carries the same account for `contextDemand`'s debounced write, found in CI on
 * 2026-09-05. It recurred on 2026-09-17 through `tests/db_page_cache.test.js`,
 * which is why the fix is here — in the layer every record reaches — rather than
 * an await added to one suite. Whoever adds the next suite has no reason to know.
 *
 * ── WHY THE WHOLE CALL AND NOT THE APPEND (corrected 2026-09-17) ────────────
 * The first version of this tracked the `fs.appendFile` promise, which looked
 * equivalent and is not: `logAudit` awaits `initAuditLog()` and `redactSecrets()`
 * BEFORE it appends, and `redactSecrets` awaits the secret store. A call that is
 * still inside those awaits has started no append, so a drain saw an empty set
 * and returned, and the append landed after teardown exactly as before.
 *
 * **It passed on Windows and failed on the Linux runner** — the fix was verified
 * on the machine whose timing hid the bug, which is the same mistake as the defect
 * it was fixing. `logAudit` is therefore a thin synchronous wrapper that registers
 * the call itself, so the set is non-empty from the instant a caller invokes it.
 * `tests/handle_hygiene.test.js` now asserts the record is ON DISK after a drain
 * with no await of the call, which is the property; the earlier test awaited the
 * call afterwards and would have passed against the broken version.
 */
const _inFlight = new Set();

/**
 * Wait for every started audit write to land. Test-harness only.
 *
 * Deliberately not a public API: production has nothing to drain for. It exists
 * so `tests/setup/close-handles.mjs` can let the writes finish BEFORE a suite
 * removes the vault they are being written into, which is what turns an ENOENT
 * after teardown back into an ordinary successful append.
 */
export async function _drainPendingWrites() {
    // A settled write can start another (rotation), so drain until quiet rather
    // than awaiting one snapshot of the set.
    while (_inFlight.size) {
        await Promise.allSettled([..._inFlight]);
    }
}

/**
 * Retrieves the audit trace for a specific session, WITH what it could not read.
 *
 * ── WHY THE GAPS COME BACK WITH THE EVENTS ───────────────────────────────────
 * This function used to return a bare array. Three failures were swallowed on
 * the way to it, and a caller holding the array could not tell a session with
 * four events from a session with four hundred of which it managed to read four:
 *
 *   1. An unreadable ARCHIVE DIRECTORY was `/* no archives yet *\/`. ENOENT
 *      really does mean that; EACCES and ENOTDIR do not, and they took every
 *      rotated archive out of the trace with nothing saying so. Rotation exists
 *      here precisely so that a trace spanning a boundary stays whole, and this
 *      quietly undid it.
 *   2. An unreadable FILE was `continue`d. `AUDIT_FILE` is always in that list,
 *      so on a node that has never rotated, one unreadable file is the whole
 *      trace.
 *   3. A malformed LINE was skipped uncounted. One is ordinary; a thousand is a
 *      corrupt audit stream, and the difference was invisible.
 *
 * This is the same defect `exportEvidenceBundle` carried, found the same way and
 * fixed the same way — see `tests/evidence_bundle_audit_gaps.test.js`. The
 * INSTANCE was fixed there on 2026-09-20 and the CLASS stayed open, which is the
 * shape this project has now recorded ten times. Parsing every catch under
 * `src/` is what found this one.
 *
 * `getSessionTrace` below still returns the plain array, because a caller that
 * only wants the events should not have to care. A caller that REPORTS A COUNT
 * must use this one — `getDecisionChain` does.
 *
 * @param {string} sessionId
 * @returns {Promise<{events: Array, archivesRead: boolean, archiveError: string|null,
 *                    filesSkipped: Array<{file: string, error: string}>, malformedLines: number}>}
 */
export async function readSessionTrace(sessionId) {
    // Reads the live log AND every rotated archive, so a trace that spans a
    // rotation boundary is still returned whole. If this only read the current
    // file, rotation would have merely converted "data destroyed" into "data
    // present but unreachable" — an improvement on disk and no improvement at all
    // to anyone actually trying to audit something.
    const files = [];
    let archivesRead = true;
    let archiveError = null;
    try {
        for (const f of (await fs.readdir(ARCHIVE_DIR)).sort()) {
            if (f.startsWith('audit-') && f.endsWith('.jsonl')) files.push(path.join(ARCHIVE_DIR, f));
        }
    } catch (e) {
        // ENOENT is the ordinary "nothing has rotated yet" and is not a gap.
        // Anything else means archives exist and could not be listed, which is.
        if (e.code !== 'ENOENT') {
            archivesRead = false;
            archiveError = e.message;
        }
    }
    files.push(AUDIT_FILE);

    const events = [];
    const filesSkipped = [];
    let malformedLines = 0;
    for (const file of files) {
        let content;
        try {
            content = await fs.readFile(file, 'utf8');
        } catch (e) {
            // Named, not counted. "Which file, and why" is the first thing
            // anyone asks about a hole in an audit trail.
            filesSkipped.push({ file: path.basename(file), error: e.message });
            continue;
        }
        for (const line of content.split('\n')) {
            if (!line.trim()) continue;
            try {
                const e = JSON.parse(line);
                if (e && e.sessionId === sessionId) events.push(e);
            } catch {
                // Skipped, and now counted: keep the rest, but say how much of
                // the stream did not parse.
                malformedLines += 1;
            }
        }
    }
    return { events, archivesRead, archiveError, filesSkipped, malformedLines };
}

/**
 * Retrieves the audit trace for a specific session.
 *
 * The events alone. Use `readSessionTrace` if you are going to report a COUNT,
 * or state that a trace is empty — this array cannot tell you whether it is
 * short because little happened or because little could be read.
 *
 * @param {string} sessionId
 * @returns {Promise<Array>} Array of audit event objects
 */
export async function getSessionTrace(sessionId) {
    return (await readSessionTrace(sessionId)).events;
}

/** Archive inventory — used to show retention status rather than assert it. */
export async function getAuditArchives() {
    try {
        const out = [];
        for (const f of (await fs.readdir(ARCHIVE_DIR)).sort()) {
            if (!f.startsWith('audit-') || !f.endsWith('.jsonl')) continue;
            const st = await fs.stat(path.join(ARCHIVE_DIR, f));
            out.push({ file: f, bytes: st.size, rotatedAt: st.mtime.toISOString() });
        }
        return out;
    } catch {
        return [];
    }
}
