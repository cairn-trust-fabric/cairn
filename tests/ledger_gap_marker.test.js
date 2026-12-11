/**
 * tests/ledger_gap_marker.test.js
 * -------------------------------
 * Acceptance suite for ADR-0019 §5 — the ledger gap marker.
 *
 * WHAT THE CLAIM IS
 * That a period in which CAIRN was not running is distinguishable, in the
 * exported evidence, from a period in which CAIRN was running and nothing
 * happened. Before this module both produced an identical ledger.
 *
 * WHAT WOULD PASS A BAD VERSION OF THIS SUITE
 * A module that wrote a gap record on every startup unconditionally would pass
 * any test that only asserts "a gap appears after a restart". So the tests that
 * carry the claim are the ones asserting a gap is NOT written:
 *
 *   [2] a first run on a fresh vault claims no gap — there is nothing before it
 *   [6] a second instance beside a live one claims no gap — coverage is continuous
 *
 * and the ones asserting the gap is stated at the right SIZE and with its own
 * uncertainty attached:
 *
 *   [4] an unclean stop is bounded by the heartbeat, not by the last decision
 *   [5] the boundary and its precision travel in the record
 *
 * [4] is the defect this design exists for. A gap derived from the last decision
 * record would silently absorb the dead run's final idle minutes into "observed",
 * which is the §1 pattern one layer in.
 *
 * Runs fully offline against an isolated temp vault — no Ollama, no Docker, no
 * cloud, no timers waited on.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-coverage-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

let cov, ledger, db;

beforeAll(async () => {
    fs.rmSync(TEST_VAULT, { recursive: true, force: true });
    fs.mkdirSync(TEST_VAULT, { recursive: true });
    cov = await import('../src/trust/ledgerCoverage.js');
    ledger = await import('../src/trust/ledgerStore.js');
    db = await import('../src/memory/db.js');
});

afterAll(() => {
    // Close SQLite BEFORE removing the temp vault: Windows will not unlink a file
    // that is still open, and the resulting EPERM is reported as "test suite
    // failed to run" even when every assertion passed. Learned in §56.16.
    try {
        cov._resetForTests();
    } catch {
        /* module may not have loaded */
    }
    try {
        db.closeDb();
    } catch {
        /* module may not have loaded */
    }
    try {
        fs.rmSync(TEST_VAULT, { recursive: true, force: true });
    } catch {
        /* locked; harmless — the OS clears its own temp dir */
    }
});

/** Rows for one decision type, oldest first. */
function recordsOfType(decision) {
    return db
        .getDb()
        .prepare('SELECT * FROM decision_ledger WHERE decision = ? ORDER BY rowid ASC')
        .all(decision)
        .map((r) => ({ ...r, payload: JSON.parse(r.payload || '{}') }));
}

/** Simulate a process ending WITHOUT running any shutdown code. */
function simulateUncleanStop() {
    cov._resetForTests();
}

/** A vault that has never been seen by coverage tracking: ledger, but no sessions. */
function forgetSessions() {
    db.getDb().prepare('DELETE FROM ledger_sessions').run();
}

const iso = (msFromEpoch) => new Date(msFromEpoch).toISOString();

describe('ADR-0019 §5 — coverage is recorded, and gaps are marked', () => {
    test('[1] a run opens coverage and closes it, both in the hash chain', () => {
        const opened = cov.openCoverage({ heartbeat: false });
        expect(opened.runId).toMatch(/^run-/);

        const closed = cov.closeCoverage({ reason: 'test-shutdown' });
        expect(closed).not.toBeNull();
        expect(closed.decision).toBe(cov.COVERAGE_CLOSE);

        // In the chain like everything else — not a side file.
        expect(ledger.verifyChain({ mode: 'full' }).valid).toBe(true);

        const opens = recordsOfType(cov.COVERAGE_OPEN);
        const closes = recordsOfType(cov.COVERAGE_CLOSE);
        expect(opens).toHaveLength(1);
        expect(closes).toHaveLength(1);
        expect(closes[0].payload.runId).toBe(opened.runId);
    });

    test('[2] the FIRST run on a fresh vault claims no gap', () => {
        // The load-bearing negative. Nothing preceded this installation, so a gap
        // back to the epoch would be a false statement about a period before the
        // software existed on the machine.
        const gaps = recordsOfType(cov.LEDGER_GAP);
        expect(gaps).toHaveLength(0);

        const opens = recordsOfType(cov.COVERAGE_OPEN);
        expect(opens[0].payload.precededBy).toBe('genesis');
    });

    test('[2b] a decision written during THIS start is not mistaken for a previous run', () => {
        // REGRESSION. Found by starting the real server, not by this suite.
        //
        // CAIRN appends `VAULT_ADOPTED` during startup, before coverage opens. The
        // first version asked only "does the ledger have a chained row?" and so a
        // brand-new install's first act was to declare a three-second gap across
        // its own boot — an interval it was demonstrably present for.
        //
        // The suite could not catch it: every test fed `classifyPreviousRun` a
        // `lastLedgerAt` directly and none asked where a real one comes from.
        cov._resetForTests();
        forgetSessions(); // no session record — a vault this feature has never seen

        // The shape of a real boot: a decision appended by this process, first.
        ledger.appendDecision({ decision: 'VAULT_ADOPTED', outcome: 'RECORDED', actor: 'test-operator' });

        const opened = cov.openCoverage({ heartbeat: false });
        expect(opened.gap).toBeNull();
        expect(opened.verdict.reason).toBe('genesis');

        cov.closeCoverage({ reason: 'test-shutdown' });
    });

    test('[2c] a row that genuinely predates this process DOES produce a ledger-tail gap', () => {
        // The other side of [2b], and the reason it is here: narrowing that query
        // must not disable the upgrade path. A vault carrying real history from
        // before coverage tracking still has to be marked — once — as of unknown
        // coverage. A fix that silenced [2b] by silencing this too would pass a
        // suite that only tested [2b].
        cov._resetForTests();
        forgetSessions();

        const opened = cov.openCoverage({
            heartbeat: false,
            // As if this process had started after every existing row was written.
            processStartedAt: new Date(Date.now() + 60_000).toISOString(),
        });

        expect(opened.gap).not.toBeNull();
        expect(opened.gap.payload.boundary).toBe(cov.GAP_BOUNDARY.LEDGER_TAIL);
        expect(opened.gap.payload.startIsLowerBound).toBe(true);
        // No precision is claimed, because none is known.
        expect(opened.gap.payload.boundaryPrecisionMs).toBeNull();

        cov.closeCoverage({ reason: 'test-shutdown' });
    });

    test('[3] a restart after a CLEAN shutdown records a gap with an exact start', () => {
        const closes = recordsOfType(cov.COVERAGE_CLOSE);
        const closedAt = closes[closes.length - 1].payload.closedAt;

        cov._resetForTests();
        const opened = cov.openCoverage({ heartbeat: false });

        expect(opened.gap).not.toBeNull();
        const gap = opened.gap.payload;
        expect(gap.boundary).toBe(cov.GAP_BOUNDARY.CLEAN_SHUTDOWN);
        // The instant is known, so it is not padded.
        expect(gap.gapFrom).toBe(closedAt);
        expect(gap.startIsLowerBound).toBe(false);
        expect(gap.boundaryPrecisionMs).toBe(0);

        // A gap is a coverage fact, not a failure — grading it as one would push
        // operators toward hiding ordinary downtime.
        expect(opened.gap.outcome).toBe('NOT_OBSERVED');
        expect(ledger.verifyChain({ mode: 'full' }).valid).toBe(true);

        cov.closeCoverage({ reason: 'test-shutdown' });
    });

    test('[4] an UNCLEAN stop is bounded by the heartbeat, not by the last decision', () => {
        // THE TEST THIS DESIGN EXISTS FOR.
        //
        // A run starts, beats its beacon, then goes on running for a long while
        // producing decisions — and dies without closing. If the gap were derived
        // from the last LEDGER entry it would start far too late and quietly
        // absorb the dead run's final stretch into "observed".
        cov._resetForTests();
        const t0 = Date.now();
        cov.openCoverage({ heartbeat: false, now: iso(t0) });

        const lastBeat = iso(t0 + 60_000);
        cov.beat({ at: lastBeat });

        // A decision recorded AFTER the last beacon, then the process dies.
        ledger.appendDecision({
            decision: 'Tool authorised: read_file',
            outcome: 'EXECUTED',
            actor: 'SID-S-1-5-21-test',
        });
        simulateUncleanStop();

        const restartAt = iso(t0 + 8 * 3600_000);
        const opened = cov.openCoverage({ heartbeat: false, now: restartAt });

        expect(opened.gap).not.toBeNull();
        const gap = opened.gap.payload;
        expect(gap.boundary).toBe(cov.GAP_BOUNDARY.HEARTBEAT);
        expect(gap.gapFrom).toBe(lastBeat);
        expect(gap.gapUntil).toBe(restartAt);
        expect(gap.reason).toBe('previous-run-did-not-close');

        // Stated NO SMALLER than it was: the beacon, which is at or before the
        // moment CAIRN died, never the later decision record.
        expect(gap.startIsLowerBound).toBe(true);
        expect(gap.boundaryPrecisionMs).toBe(cov.HEARTBEAT_MS);
        expect(Date.parse(gap.gapFrom)).toBeLessThanOrEqual(Date.parse(gap.gapUntil));

        cov.closeCoverage({ reason: 'test-shutdown' });
    });

    test('[5] a gap says what it is NOT, and never reconstructs the interval', () => {
        const gaps = recordsOfType(cov.LEDGER_GAP);
        expect(gaps.length).toBeGreaterThan(0);

        for (const g of gaps) {
            // The distinction the ADR turns on, in the record itself rather than
            // only in the rendering — a bundle reader gets the raw row.
            expect(g.reasoning).toMatch(/not observed/i);
            expect(g.reasoning).toMatch(/not a statement that nothing happened/i);
            expect(g.payload.notReconstructed).toMatch(/did not attempt/i);
            expect(g.payload.interpretation).toBeTruthy();
            // Every boundary is one of the three declared kinds; an unlabelled
            // boundary would leave the reader to assume the precise one.
            expect(Object.values(cov.GAP_BOUNDARY)).toContain(g.payload.boundary);
        }
    });

    test('[6] a SECOND instance beside a live one claims no gap', () => {
        // The other load-bearing negative, and the one that matters in practice:
        // the test suite runs against the same repo vault as a live server (§84.4).
        // Coverage is continuous, so inventing a gap here would be a fabrication
        // written into the chain.
        const now = Date.now();
        const verdict = cov.classifyPreviousRun({
            prev: {
                run_id: 'run-live',
                started_at: iso(now - 600_000),
                last_seen_at: iso(now - 5_000),
                closed_at: null,
                // Our own pid: alive by construction, without spawning anything.
                pid: process.pid,
            },
            lastLedgerAt: iso(now - 5_000),
            now: iso(now),
        });

        // `classifyPreviousRun` reports our OWN pid as dead — a recycled pid is a
        // coincidence, not the previous instance. Prove the liveness path with a
        // pid that is genuinely someone else's and genuinely running: the parent
        // process. `pid 1` was tried and is not portable — on Windows it raises
        // ESRCH, so this test passed on Linux and failed here.
        const live = cov.classifyPreviousRun({
            prev: {
                run_id: 'run-live',
                started_at: iso(now - 600_000),
                last_seen_at: iso(now - 5_000),
                closed_at: null,
                pid: process.ppid,
            },
            lastLedgerAt: iso(now - 5_000),
            now: iso(now),
        });

        expect(verdict.gap).toBe(true); // own pid → treated as gone
        expect(live.gap).toBe(false);
        expect(live.reason).toBe('concurrent-instance');
        expect(live.concurrentRunId).toBe('run-live');
    });

    test('[7] a STALE beacon is a gap even if its pid is alive', () => {
        // Pid reuse after a reboot: some unrelated process now holds the number.
        // Liveness needs BOTH a recent beat and a live pid, or a crash-and-reboot
        // would be silently reported as continuous coverage.
        const now = Date.now();
        const verdict = cov.classifyPreviousRun({
            prev: {
                run_id: 'run-old',
                started_at: iso(now - 86_400_000),
                last_seen_at: iso(now - 4 * cov.HEARTBEAT_MS),
                closed_at: null,
                pid: process.ppid,
            },
            lastLedgerAt: iso(now - 4 * cov.HEARTBEAT_MS),
            now: iso(now),
        });

        expect(verdict.gap).toBe(true);
        expect(verdict.boundary).toBe(cov.GAP_BOUNDARY.HEARTBEAT);
    });

    test('[8] a vault with decisions but no session record gets ONE lower-bound gap', () => {
        // The upgrade path: a ledger that predates coverage tracking. The start is
        // the last chained entry, which is a lower bound — CAIRN may have sat idle
        // after it — and the record has to say so rather than imply precision.
        const now = Date.now();
        const verdict = cov.classifyPreviousRun({
            prev: null,
            lastLedgerAt: iso(now - 3_600_000),
            now: iso(now),
        });

        expect(verdict.gap).toBe(true);
        expect(verdict.boundary).toBe(cov.GAP_BOUNDARY.LEDGER_TAIL);
        expect(verdict.startIsLowerBound).toBe(true);
        // Not a number: claiming a precision here would be inventing one.
        expect(verdict.precisionMs).toBeNull();
    });

    test('[9] closeCoverage is idempotent and safe to call twice', () => {
        // It runs from a signal handler that may fire more than once, and from
        // Electron's before-quit alongside it. A second close must not append a
        // second record claiming a second shutdown.
        cov._resetForTests();
        cov.openCoverage({ heartbeat: false });
        const before = recordsOfType(cov.COVERAGE_CLOSE).length;

        expect(cov.closeCoverage({ reason: 'first' })).not.toBeNull();
        expect(cov.closeCoverage({ reason: 'second' })).toBeNull();

        expect(recordsOfType(cov.COVERAGE_CLOSE)).toHaveLength(before + 1);
    });

    test('[10] the summary reports gaps without claiming to be total downtime', () => {
        const summary = cov.coverageSummary();
        expect(summary.gapCount).toBeGreaterThan(0);
        expect(summary.unobservedMs).toBeGreaterThan(0);
        expect(summary.gaps).toHaveLength(summary.gapCount);

        // The limit travels with the number. Without it a reader takes the sum as
        // "CAIRN was down exactly this long", which it cannot know.
        expect(summary.basis).toMatch(/Recorded gaps only/i);
        expect(summary.basis).toMatch(/absence of a gap record/i);
    });

    test('[11] a gap OVERLAPPING a window is returned for that window', () => {
        // The long overnight gap is the one an auditor most wants and the one a
        // naive filter on the record's own timestamp would drop, because the
        // record is written at the far end of the interval it describes.
        const all = cov.listCoverageGaps();
        const g = all.find((x) => x.gapFrom && x.gapUntil);
        expect(g).toBeTruthy();

        const midpoint = iso((Date.parse(g.gapFrom) + Date.parse(g.gapUntil)) / 2);
        const found = cov.listCoverageGaps({ from: midpoint, to: g.gapUntil });
        expect(found.map((x) => x.id)).toContain(g.id);
    });

    test('[12] every coverage record is chained and survives a full verification', () => {
        // The whole point of putting these in the ledger rather than a log file:
        // a gap that could be deleted without trace would be no marker at all.
        const result = ledger.verifyChain({ mode: 'full' });
        expect(result.valid).toBe(true);

        const rows = db
            .getDb()
            .prepare('SELECT COUNT(*) n FROM decision_ledger WHERE decision IN (?,?,?)')
            .get(cov.COVERAGE_OPEN, cov.COVERAGE_CLOSE, cov.LEDGER_GAP);
        expect(rows.n).toBeGreaterThan(3);
    });

    test('[13] deleting a gap record breaks the chain, and the break is localised', () => {
        // The claim is tamper-EVIDENT, so it is only worth anything if removal is
        // detected. Without this test the suite would pass against a module that
        // wrote gaps nobody could rely on.
        const gaps = recordsOfType(cov.LEDGER_GAP);
        const victim = gaps[0];

        db.getDb().prepare('DELETE FROM decision_ledger WHERE id = ?').run(victim.id);

        const result = ledger.verifyChain({ mode: 'full' });
        expect(result.valid).toBe(false);
        expect(result.brokenAt).toBeTruthy();
    });
});
