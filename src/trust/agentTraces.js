/**
 * src/trust/agentTraces.js
 * -------------------------
 * Coding-agent sessions recorded by `tools/cairn-trace`, for the console.
 *
 * ── A SEPARATE RECORD, AND SHOWN AS ONE ─────────────────────────────────────
 *
 * CAIRN's own ledger holds actions that passed its gate. These did not: an agent
 * ran its own tools and a hook wrote down what the agent's host reported. Mixing
 * the two in one list would lend the second the standing of the first. So
 * nothing here is copied into the ledger, and the console says which is which.
 *
 * Reads only. The record belongs to the recorder.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import {
    checkFoundProblem,
    checkSession,
    readTrace,
    toCalls,
    toSessions,
    traceDir,
    verifyTrace,
} from '../../tools/cairn-trace/cairn-trace.mjs';

const TOOL = path
    .join(path.dirname(fileURLToPath(import.meta.url)), '../../tools/cairn-trace/cairn-trace.mjs')
    // A terminal cannot open a path inside the archive; the unpacked copy is beside it.
    .replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');

const SESSIONS_SHOWN = 50;
const CALLS_SHOWN = 500;

export function agentTraces() {
    const trace = readTrace(traceDir());
    const v = verifyTrace(trace);
    const sessions = toSessions(trace.records).reverse();
    return {
        install: `node "${TOOL}" install --write`,
        file: trace.file,
        records: v.count,
        state: v.empty ? 'empty' : v.ok ? 'unchanged' : 'changed',
        problems: v.problems.slice(0, 10).map((p) => p.what),
        head: v.head,
        totalSessions: sessions.length,
        sessions: sessions
            .slice(0, SESSIONS_SHOWN)
            .map(({ id, host, cwd, model, first, last, calls, failed, noOutcome, closed }) => ({
                id,
                host,
                cwd,
                model,
                first,
                last,
                calls,
                failed,
                noOutcome,
                closed,
            })),
    };
}

/** One session with its calls, compared against the agent's transcript now rather than from a stored answer. */
export function agentTraceSession(id) {
    const { records } = readTrace(traceDir());
    const own = records.filter((r) => r.session === id);
    if (!own.length) return null;
    const check = checkSession(records, id);
    const calls = toCalls(own);
    return {
        id,
        check: { ...check, disagrees: checkFoundProblem(check) },
        totalCalls: calls.length,
        calls: calls.slice(-CALLS_SHOWN).reverse(),
    };
}
