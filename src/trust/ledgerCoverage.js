/**
 * src/trust/ledgerCoverage.js
 * ---------------------------
 * ADR-0019 §5 — the ledger gap marker.
 *
 * WHAT WAS WRONG
 * The decision ledger records what CAIRN did. It has never recorded when CAIRN
 * was not there to do anything. So a quiet stretch of ledger means two entirely
 * different things — "nothing happened" and "CAIRN was off" — and nothing in the
 * evidence bundle tells them apart. ADR-0019 §5 names that the most dangerous
 * form the product's core defect pattern can take:
 *
 *   "Without the marker, a quiet ledger means 'nothing happened' and 'CAIRN was
 *    off' identically ... the evidence bundle's silence would be
 *    indistinguishable from a clean run."
 *
 * For a product whose proposition IS the evidence trail, a silence that cannot
 * be told from a clean run is the worst defect available.
 *
 * WHAT THIS DOES
 * Records coverage — the intervals CAIRN was present and observing — as records
 * in the same hash chain as everything else:
 *
 *   LEDGER_COVERAGE_OPEN   a run began; observation starts here
 *   LEDGER_COVERAGE_CLOSE  a run ended cleanly; observation stops here
 *   LEDGER_GAP             an interval CAIRN cannot speak for
 *
 * A gap is a FACT ABOUT COVERAGE, not a failure and not an accusation. An
 * operator who turns their laptop off overnight has produced a fourteen-hour
 * gap, and that is ordinary. The record says **not observed**. It must never be
 * read, rendered or worded as "nothing happened", because CAIRN does not know
 * that and cannot find out.
 *
 * WHY A CLEAN-SHUTDOWN RECORD IS NOT ENOUGH ON ITS OWN
 * The interesting terminations are exactly the ones that run no shutdown code:
 * SIGKILL, a panic, a power cut, a laptop lid on a dying battery. If the gap
 * boundary came only from a close record, the case where an operator most needs
 * to know CAIRN stopped is the one case that would leave no trace — and worse,
 * the preceding run's final minutes would be silently absorbed into "observed",
 * because the ledger's last decision record is not the moment CAIRN died.
 *
 * So a running instance leaves a **heartbeat**: `ledger_sessions.last_seen_at`,
 * rewritten every HEARTBEAT_MS. After an unclean stop the next start knows CAIRN
 * was alive at `last_seen_at` and knows nothing after it. The gap begins there.
 *
 * That deliberately OVER-states the gap, by up to one heartbeat interval: CAIRN
 * may have gone on running for another 59 seconds before it died. Over-stating
 * is the only safe direction — claiming coverage of an interval no record covers
 * would be the §1 pattern again, one layer in. The record says which boundary it
 * used and how precise that boundary is, so the reader is not left to guess.
 *
 * WHY THE BEACON IS NOT IN THE HASH CHAIN
 * `ledger_sessions` is mutable by design — the heartbeat overwrites a column
 * once a minute — and an append-only chain cannot hold a row that changes. The
 * alternative, a chain append per heartbeat, would write ~1,440 records a day
 * saying nothing but "still here" and would drown the trail it exists to protect.
 *
 * The consequence, stated rather than buried: **the beacon itself carries no
 * integrity.** Anyone with write access to the vault can edit `last_seen_at` and
 * shrink the next gap CAIRN writes. What they cannot do is alter a gap already
 * written — that IS in the chain, and removing it breaks every record after it.
 * The exposure is therefore bounded to gaps not yet computed, under the same
 * host-write threat model that makes the ledger tamper-EVIDENT and never
 * tamper-proof (ADR-0006).
 *
 * WHAT THIS DOES NOT DO
 * It does not reconstruct the gap. There is no attempt to read syslog, the
 * Windows event log or file mtimes to guess what happened while CAIRN was down.
 * The whole value of the marker is that the interval is marked UNOBSERVED; a
 * reconstruction would replace a known unknown with a plausible fiction — the
 * failure this module exists to prevent, wearing a helpful expression.
 */

import { randomUUID } from 'node:crypto';
import { appendDecision, initLedger } from './ledgerStore.js';
import { getDb } from '../memory/db.js';
import { buildIdentity } from '../version.js';

/** How often a running instance rewrites its liveness beacon. */
export const HEARTBEAT_MS = 60_000;

/**
 * How stale a beacon may be before the run behind it is presumed gone.
 *
 * Three intervals, not one: a machine under load, a suspended laptop or a long
 * synchronous sandbox verification can each delay a timer past its due moment,
 * and declaring a still-running instance dead would write a gap over an interval
 * that WAS observed. That error is worse than the reverse — it is a false
 * statement in the chain, rather than an over-cautious one.
 */
export const LIVENESS_WINDOW_MS = HEARTBEAT_MS * 3;

export const COVERAGE_OPEN = 'LEDGER_COVERAGE_OPEN';
export const COVERAGE_CLOSE = 'LEDGER_COVERAGE_CLOSE';
export const LEDGER_GAP = 'LEDGER_GAP';

/**
 * How the START of a gap was determined. Carried in every gap record, because
 * "CAIRN was off from 14:02" means something different depending on whether
 * 14:02 is a shutdown timestamp or the last tick of a once-a-minute beacon.
 */
export const GAP_BOUNDARY = {
    /** The previous run wrote a close record. The instant is exact. */
    CLEAN_SHUTDOWN: 'clean-shutdown',
    /** The previous run died without closing. Start is its last heartbeat. */
    HEARTBEAT: 'heartbeat',
    /** No session record at all — a vault older than this feature. Start is the
     *  last chained ledger entry, a LOWER BOUND on when CAIRN stopped. */
    LEDGER_TAIL: 'ledger-tail',
};

/** Rows written before the chain migration. Mirrors ledgerStore's LEGACY_MARKER. */
const LEGACY_MARKER = 'legacy-unchained';

/**
 * When THIS process started.
 *
 * ── WHY THIS EXISTS, FOUND BY RUNNING THE PRODUCT ───────────────────────────
 * The first version of `lastChainedTimestamp` asked "does the ledger have any
 * chained row?" and treated a yes as evidence of a previous run. On the very
 * first start against a genuinely fresh vault, CAIRN wrote a spurious three-second
 * gap — because `VAULT_ADOPTED` is appended during startup, by this same process,
 * before coverage opens. A brand-new install's first act was to declare an
 * interval it could not speak for, in the interval it was booting.
 *
 * Every test passed. The suite fed `classifyPreviousRun` a `lastLedgerAt` and
 * never asked where a real one comes from, so it could not see this.
 *
 * A row written after this process began cannot be evidence of a previous run.
 * Process start is the honest cutoff and does not depend on module import order,
 * which is what a "module load time" constant would have quietly relied on.
 */
const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();

let _table = false;
let _timer = null;
let _run = null;

function initCoverage() {
    initLedger();
    if (_table) return;
    // Deliberately not chained, and deliberately not a column on decision_ledger:
    // this is working state for a running process. The reasoning is in the header.
    getDb().exec(`
        CREATE TABLE IF NOT EXISTS ledger_sessions (
            run_id       TEXT PRIMARY KEY,
            started_at   TEXT NOT NULL,
            last_seen_at TEXT NOT NULL,
            closed_at    TEXT,
            close_reason TEXT,
            pid          INTEGER,
            build        TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_seen ON ledger_sessions(last_seen_at);
    `);
    _table = true;
}

/**
 * Is a process with this pid running?
 *
 * `kill(pid, 0)` sends no signal and only tests existence. EPERM means the
 * process exists and belongs to someone else, which still answers the question.
 * Our OWN pid is reported dead: a recycled pid on a fresh process is a
 * coincidence, not the previous instance, and treating it as alive would suppress
 * a real gap.
 */
function pidAlive(pid) {
    if (!pid || pid === process.pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

function latestSession(db) {
    return db
        .prepare('SELECT * FROM ledger_sessions ORDER BY datetime(started_at) DESC, rowid DESC LIMIT 1')
        .get();
}

/**
 * The tail of the chain AS IT STOOD BEFORE THIS PROCESS STARTED. Used only when
 * there is no session record to read.
 *
 * The `timestamp < ?` clause is the whole point — see PROCESS_STARTED_AT. Without
 * it, decisions this process appends during its own startup read as a previous
 * run, and a fresh install marks a gap across its own boot.
 */
function lastChainedTimestamp(db, before = PROCESS_STARTED_AT) {
    const row = db
        .prepare(
            'SELECT timestamp FROM decision_ledger WHERE prev_hash != ? AND timestamp < ? ORDER BY rowid DESC LIMIT 1',
        )
        .get(LEGACY_MARKER, before);
    return row?.timestamp || null;
}

function ms(from, to) {
    const a = Date.parse(from);
    const b = Date.parse(to);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return Math.max(0, b - a);
}

function safeParse(s) {
    try {
        return JSON.parse(s || '{}');
    } catch {
        return {};
    }
}

/** Human duration, for the record's own reasoning line. */
export function formatDuration(msValue) {
    if (msValue == null) return 'an unknown interval';
    const s = Math.round(msValue / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ${m % 60}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/**
 * Decide what the previous run leaves us able to say.
 *
 * Pure — it takes the beacon row and the clock and returns a verdict — so the
 * classification is testable without starting and killing real processes. Every
 * branch that could produce a false gap is a branch worth a test.
 */
export function classifyPreviousRun({ prev, lastLedgerAt, now, livenessWindowMs = LIVENESS_WINDOW_MS }) {
    if (!prev) {
        if (!lastLedgerAt) {
            // Nothing preceded this. Coverage begins here; inventing a gap back
            // to the epoch would be a false statement about a period before the
            // software existed on this machine.
            return { gap: false, reason: 'genesis' };
        }
        return {
            gap: true,
            boundary: GAP_BOUNDARY.LEDGER_TAIL,
            from: lastLedgerAt,
            startIsLowerBound: true,
            precisionMs: null,
            reason: 'no-session-record',
        };
    }

    if (prev.closed_at) {
        return {
            gap: true,
            boundary: GAP_BOUNDARY.CLEAN_SHUTDOWN,
            from: prev.closed_at,
            startIsLowerBound: false,
            precisionMs: 0,
            reason: prev.close_reason || 'clean-shutdown',
        };
    }

    // An open beacon. Either another instance is running right now, or the
    // previous one died without closing.
    const stale = ms(prev.last_seen_at, now);
    if (stale !== null && stale <= livenessWindowMs && pidAlive(prev.pid)) {
        // A second instance against the same vault. Coverage is continuous — this
        // process starting does not create a hole — so a gap here would be a
        // fabrication, and a noisy one for anyone running the app beside a suite.
        return { gap: false, reason: 'concurrent-instance', concurrentRunId: prev.run_id };
    }

    return {
        gap: true,
        boundary: GAP_BOUNDARY.HEARTBEAT,
        from: prev.last_seen_at,
        startIsLowerBound: true,
        precisionMs: HEARTBEAT_MS,
        reason: 'previous-run-did-not-close',
    };
}

function interpretation(boundary) {
    if (boundary === GAP_BOUNDARY.CLEAN_SHUTDOWN) {
        return 'CAIRN recorded its own shutdown, so the start of this interval is exact.';
    }
    if (boundary === GAP_BOUNDARY.HEARTBEAT) {
        return (
            'The previous run ended without recording a shutdown. The start of this interval is its ' +
            `last liveness beacon, so CAIRN may have continued running for up to ${HEARTBEAT_MS / 1000}s ` +
            'beyond it. The interval is therefore stated no smaller than it was.'
        );
    }
    return (
        'No session record preceded this run — this vault predates coverage tracking, or its session ' +
        'table was removed. The start is the last chained ledger entry, which is a LOWER BOUND: CAIRN ' +
        'may have run, idle, for some time after it. This can occur at most once per vault.'
    );
}

/**
 * Called once at startup, before anything can produce a decision.
 *
 * Writes the gap record (when there is one) and then the open record, in that
 * order, so the chain reads as a timeline: the hole, then the resumption.
 */
export function openCoverage({
    heartbeat = true,
    now = new Date().toISOString(),
    // Injected for the same reason `now` is: the ledger-tail path only triggers
    // on rows older than the process, which no test can produce by waiting.
    processStartedAt = PROCESS_STARTED_AT,
} = {}) {
    initCoverage();
    const db = getDb();

    const prev = latestSession(db);
    const verdict = classifyPreviousRun({
        prev,
        lastLedgerAt: lastChainedTimestamp(db, processStartedAt),
        now,
    });

    let gapRecord = null;
    if (verdict.gap) {
        const durationMs = ms(verdict.from, now);
        gapRecord = appendDecision({
            decision: LEDGER_GAP,
            // Not 'FAILED'. A gap is a statement about what CAIRN can attest to,
            // and grading it as a failure would push operators toward hiding
            // ordinary downtime rather than recording it.
            outcome: 'NOT_OBSERVED',
            actor: 'cairn:lifecycle',
            reasoning:
                `CAIRN was not running between ${verdict.from} and ${now} ` +
                `(${formatDuration(durationMs)}). Activity in this interval, if any, was not observed ` +
                `and is not recorded. This is a statement about coverage, not a statement that ` +
                `nothing happened.`,
            trustScore: 1.0,
            // Confidence is about the BOUNDARY, not about the fact of the gap.
            // The gap is certain; where exactly it began may not be.
            confidence: verdict.boundary === GAP_BOUNDARY.CLEAN_SHUTDOWN ? 1.0 : 0.5,
            payload: {
                kind: 'coverage-gap',
                gapFrom: verdict.from,
                gapUntil: now,
                durationMs,
                boundary: verdict.boundary,
                startIsLowerBound: verdict.startIsLowerBound,
                boundaryPrecisionMs: verdict.precisionMs,
                reason: verdict.reason,
                previousRunId: prev?.run_id ?? null,
                previousRunBuild: prev?.build ? safeParse(prev.build) : null,
                interpretation: interpretation(verdict.boundary),
                notReconstructed:
                    'CAIRN did not attempt to determine what occurred during this interval. An ' +
                    'unobserved interval is reported as unobserved.',
            },
        });
    }

    // ── A RUN ID MUST ACTUALLY BE UNIQUE ────────────────────────────────
    //
    // This was `run-${Date.now()}-${pid}`. Both parts are constant within a
    // millisecond in one process, so two opens in the same millisecond produce
    // the SAME id — and `ledger_sessions.run_id` is UNIQUE, so the second one
    // throws and the caller sees a database error instead of a coverage record.
    //
    // It failed in CI on 2026-09-03 and passed on the re-run, which is what an
    // identifier that is unique *most* of the time looks like from the outside.
    // The clock and the pid are kept because they make the id READABLE — the
    // random suffix is what makes it unique, and the two jobs are separate.
    const runId = `run-${Date.now().toString(36)}-${process.pid.toString(36)}-${randomUUID().slice(0, 8)}`;
    db.prepare(
        `INSERT INTO ledger_sessions
             (run_id, started_at, last_seen_at, closed_at, close_reason, pid, build)
         VALUES (?,?,?,NULL,NULL,?,?)`,
    ).run(runId, now, now, process.pid, JSON.stringify(buildIdentity()));

    const openRecord = appendDecision({
        decision: COVERAGE_OPEN,
        outcome: 'OBSERVING',
        actor: 'cairn:lifecycle',
        reasoning:
            `CAIRN started at ${now}. Decisions from this point are observed and recorded until a ` +
            `matching ${COVERAGE_CLOSE} or, failing that, the ${LEDGER_GAP} written by the next start.`,
        payload: {
            kind: 'coverage-open',
            runId,
            startedAt: now,
            pid: process.pid,
            heartbeatMs: HEARTBEAT_MS,
            precededBy: verdict.gap ? LEDGER_GAP : verdict.reason,
            gapId: gapRecord?.id ?? null,
            concurrentRunId: verdict.concurrentRunId ?? null,
        },
    });

    _run = { runId, startedAt: now, closed: false };
    if (heartbeat) startHeartbeat();

    return { runId, gap: gapRecord, open: openRecord, verdict };
}

/** Rewrite the beacon. Exported so a test can age it without waiting a minute. */
export function beat({ at = new Date().toISOString() } = {}) {
    if (!_run || _run.closed) return null;
    initCoverage();
    getDb().prepare('UPDATE ledger_sessions SET last_seen_at = ? WHERE run_id = ?').run(at, _run.runId);
    return at;
}

function startHeartbeat() {
    stopHeartbeat();
    _timer = setInterval(() => {
        try {
            beat();
        } catch (e) {
            // A beacon that cannot be written must not take the process with it.
            // The cost of failing here is a gap stated larger than it was — the
            // safe direction, and exactly what the boundary field already says.
            console.error('[Coverage] heartbeat skipped:', e.message);
        }
    }, HEARTBEAT_MS);
    // Unref'd: this timer must never be the reason a process stays alive. A
    // headless CAIRN that refused to exit because it was busy recording that it
    // existed would be an absurd way to earn a gap record.
    _timer.unref?.();
}

function stopHeartbeat() {
    if (_timer) clearInterval(_timer);
    _timer = null;
}

/**
 * Called on clean shutdown. Idempotent, synchronous, and safe inside a signal
 * handler — better-sqlite3 writes synchronously, so the record is durable before
 * `process.exit()` runs.
 */
export function closeCoverage({ reason = 'clean-shutdown', now = new Date().toISOString() } = {}) {
    if (!_run || _run.closed) return null;
    stopHeartbeat();
    try {
        initCoverage();
        getDb()
            .prepare(
                'UPDATE ledger_sessions SET closed_at = ?, last_seen_at = ?, close_reason = ? WHERE run_id = ?',
            )
            .run(now, now, reason, _run.runId);

        const rec = appendDecision({
            decision: COVERAGE_CLOSE,
            outcome: 'OBSERVED',
            actor: 'cairn:lifecycle',
            reasoning:
                `CAIRN stopped at ${now} (${reason}). The interval from ${_run.startedAt} to here was ` +
                `observed. Anything after it is not, until the next ${COVERAGE_OPEN}.`,
            payload: {
                kind: 'coverage-close',
                runId: _run.runId,
                startedAt: _run.startedAt,
                closedAt: now,
                observedMs: ms(_run.startedAt, now),
                reason,
            },
        });
        _run.closed = true;
        return rec;
    } catch (e) {
        // Shutdown must complete. A missing close record is not silence: the next
        // start finds an open beacon and writes the gap from the last heartbeat,
        // which is precisely the unclean-stop path this design already handles.
        console.error('[Coverage] close record not written:', e.message);
        _run.closed = true;
        return null;
    }
}

/** The current run, for the API surface and the UI. Null before openCoverage. */
export function currentRun() {
    return _run ? { ..._run } : null;
}

/**
 * Every gap recorded in a window, oldest first, read back out of the chain.
 *
 * Reads the LEDGER records rather than the session table on purpose: the chain
 * is the tamper-evident copy, and an auditor asking "when was this thing not
 * watching" should be answered from the artefact they can verify themselves.
 */
export function listCoverageGaps({ from = null, to = null, limit = 500 } = {}) {
    initCoverage();
    const rows = getDb()
        .prepare(
            'SELECT id, timestamp, reasoning, payload FROM decision_ledger WHERE decision = ? ORDER BY rowid ASC LIMIT ?',
        )
        .all(LEDGER_GAP, limit);

    return rows
        .map((r) => ({ id: r.id, recordedAt: r.timestamp, reasoning: r.reasoning, ...safeParse(r.payload) }))
        .filter((g) => {
            // A gap OVERLAPPING the window belongs in it. Filtering on the record's
            // own timestamp instead would drop the gap that ended just inside a
            // window and started before it — the longest and most relevant one.
            if (from && g.gapUntil && g.gapUntil < from) return false;
            if (to && g.gapFrom && g.gapFrom > to) return false;
            return true;
        });
}

/**
 * The coverage answer for a window: what CAIRN can and cannot speak for.
 *
 * `unobservedMs` is a sum of RECORDED gaps and is not presented as the complete
 * downtime of the window. It cannot be: a vault whose session table was deleted
 * loses gaps that were never written, and this counts only what is in the chain.
 * The limit is carried in `basis` so the number is not read as more than it is.
 */
export function coverageSummary({ from = null, to = null } = {}) {
    const gaps = listCoverageGaps({ from, to });
    return {
        gaps,
        gapCount: gaps.length,
        unobservedMs: gaps.reduce((n, g) => n + (g.durationMs || 0), 0),
        currentRun: currentRun(),
        heartbeatMs: HEARTBEAT_MS,
        basis:
            'Recorded gaps only. Each is an interval CAIRN was not running and therefore did not ' +
            'observe; none is a claim that nothing happened during it. Gaps whose boundary is ' +
            '"heartbeat" or "ledger-tail" are stated no smaller than they were — see each record. ' +
            'The absence of a gap record evidences coverage only from the first LEDGER_COVERAGE_OPEN ' +
            'onward.',
    };
}

/** Test seam: forget the in-process run without touching the database. */
export function _resetForTests() {
    stopHeartbeat();
    _run = null;
    _table = false;
}
