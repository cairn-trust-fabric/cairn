/**
 * scripts/enforcement/boot-check.mjs
 * ----------------------------------
 * E1d — start the real server and look at what it actually did.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * Two defects on 2026-08-31 survived a full green suite and died within thirty
 * seconds of starting the product:
 *
 *   §85.6  a brand-new install wrote a coverage gap across its own boot, because
 *          `VAULT_ADOPTED` is appended during startup by the same process
 *   §86    the evidence bundle could not be verified by its own instructions
 *
 * Both had the same shape. **Every test fed a function a fixture and asserted the
 * function; nothing asserted the code that builds the fixture.** A unit test
 * cannot see a defect that lives in the wiring between startup steps, because a
 * unit test never starts up.
 *
 * §72.5, said in the handover for weeks: *"the defects worth finding are the ones
 * the suite is not shaped to find."* This is the shape it was missing.
 *
 * ── WHY IT IS NOT A JEST TEST ───────────────────────────────────────────────
 *
 * `npm test` runs 2,733 tests in twelve seconds. Booting a server twice costs
 * about a minute, and a suite that takes six times longer is a suite people stop
 * running locally. It gets its own command and its own CI job, so the fast suite
 * stays fast and this stays honest.
 *
 * ── WHAT IT ASSERTS, AND WHY EACH ONE ───────────────────────────────────────
 *
 * Run 1, against a vault that has never existed:
 *   - the server reaches the point of answering HTTP at all
 *   - it writes LEDGER_COVERAGE_OPEN
 *   - it writes NO gap. This is §85.6 exactly, and it is the assertion that
 *     would have failed before that fix
 *   - the chain verifies
 *
 * Then a hard kill — no shutdown code runs, which is the termination that matters.
 *
 * Run 2, same vault:
 *   - a LEDGER_GAP is written, bounded by the heartbeat rather than by the last
 *     decision record
 *   - it does not claim to know what happened during the gap
 *   - the chain still verifies across the restart
 *
 * Usage:  node scripts/enforcement/boot-check.mjs
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = process.env.BOOT_CHECK_PORT || '3197';
const VAULT = path.join(os.tmpdir(), `cairn-bootcheck-${process.pid}-${Date.now()}`);

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
    if (ok) {
        pass++;
        console.log(`  PASS  ${label}`);
    } else {
        fail++;
        console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Start the headless server. Resolves once it answers, or rejects on timeout. */
async function startServer(label) {
    const child = spawn(process.execPath, [path.join(ROOT, 'src/server-entry.js')], {
        cwd: ROOT,
        env: { ...process.env, CAIRN_VAULT_DIR: VAULT, PORT },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let log = '';
    child.stdout.on('data', (d) => (log += d));
    child.stderr.on('data', (d) => (log += d));

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`${label}: server exited early\n${log.slice(-2000)}`);
        try {
            // Any HTTP answer means it is listening. 403 from an entitlement gate
            // is a perfectly good "it is up" — asserting 200 would make this check
            // depend on a licence tier, which is not what it is testing.
            const res = await fetch(`http://127.0.0.1:${PORT}/api/trust/coverage`);
            if (res.status) return { child, log: () => log, res };
        } catch {
            /* not listening yet */
        }
        await sleep(1000);
    }
    throw new Error(`${label}: server did not answer within 90s\n${log.slice(-2000)}`);
}

/**
 * Wait until coverage has actually opened, rather than sleeping and hoping.
 *
 * ── WHY THIS IS NOT A `sleep(2000)` ─────────────────────────────────────────
 * It was, and it was flaky. Answering HTTP is not the same event as having opened
 * coverage: on a genuinely fresh vault the boot also runs the full fleet harness,
 * which pushed `openCoverage()` about three seconds past the point where the
 * server started replying. The check then hard-killed the process before the
 * record existed and reported "coverage was opened — 0 open record(s)" against a
 * product that was working correctly.
 *
 * **A flaky enforcement check is worse than none**, for the reason E1c's regex bug
 * already taught: output known to be unreliable gets ignored, including on the day
 * it is right. So this waits for the condition it is about to assert, and fails
 * loudly on timeout rather than racing.
 */
async function waitForCoverageOpen(timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`http://127.0.0.1:${PORT}/api/trust/coverage`);
            if (res.ok) {
                const body = await res.json();
                if (body?.currentRun?.runId) return body;
            }
        } catch {
            /* still starting */
        }
        await sleep(1000);
    }
    return null;
}

/** SIGKILL equivalent. No shutdown handler runs — the termination that matters. */
function hardKill(child) {
    return new Promise((resolve) => {
        child.once('exit', () => resolve());
        if (process.platform === 'win32') {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
            child.kill('SIGKILL');
        }
        setTimeout(resolve, 8000);
    });
}

/** Read the ledger directly. The API would be CAIRN reporting on CAIRN. */
async function readLedger() {
    const prev = process.env.CAIRN_VAULT_DIR;
    process.env.CAIRN_VAULT_DIR = VAULT;
    const { getDb, initDb, closeDb } = await import(
        `${new URL('../../src/memory/db.js', import.meta.url).href}`
    );
    initDb();
    const rows = getDb()
        .prepare('SELECT id, timestamp, decision, outcome, payload FROM decision_ledger ORDER BY rowid ASC')
        .all()
        .map((r) => ({ ...r, payload: JSON.parse(r.payload || '{}') }));
    const { verifyChain } = await import(
        `${new URL('../../src/trust/ledgerStore.js', import.meta.url).href}`
    );
    const chain = verifyChain({ mode: 'full' });
    closeDb();
    process.env.CAIRN_VAULT_DIR = prev;
    return { rows, chain };
}

async function main() {
    fs.rmSync(VAULT, { recursive: true, force: true });
    fs.mkdirSync(VAULT, { recursive: true });
    console.log(`\nVault: ${VAULT}\nPort:  ${PORT}\n`);

    // ── RUN 1 — a vault that has never existed ───────────────────────────────
    console.log('run 1 — first boot against a fresh vault');
    const first = await startServer('run 1');
    check('the server answers HTTP', Number.isInteger(first.res.status), `status ${first.res.status}`);
    const cov1 = await waitForCoverageOpen();
    check('coverage opened within the timeout', cov1 !== null, 'timed out waiting for currentRun');
    await hardKill(first.child);

    let { rows, chain } = await readLedger();
    const opens = rows.filter((r) => r.decision === 'LEDGER_COVERAGE_OPEN');
    let gaps = rows.filter((r) => r.decision === 'LEDGER_GAP');

    check('coverage was opened', opens.length === 1, `${opens.length} open record(s)`);
    // §85.6 — the assertion that would have failed before that fix.
    check(
        'a FRESH install claims no coverage gap across its own boot',
        gaps.length === 0,
        gaps.length
            ? `${gaps.length} spurious gap: ${gaps[0].payload.boundary} ${gaps[0].payload.gapFrom}`
            : '',
    );
    check('the chain verifies after run 1', chain.valid, chain.reason);

    // ── RUN 2 — after a termination that ran no shutdown code ────────────────
    console.log('\nrun 2 — restart after a hard kill');
    const second = await startServer('run 2');
    check('the server answers HTTP again', Number.isInteger(second.res.status));
    const cov2 = await waitForCoverageOpen();
    check('coverage opened again within the timeout', cov2 !== null, 'timed out waiting for currentRun');
    await hardKill(second.child);

    ({ rows, chain } = await readLedger());
    gaps = rows.filter((r) => r.decision === 'LEDGER_GAP');

    check('the unclean stop produced a gap', gaps.length === 1, `${gaps.length} gap(s)`);
    if (gaps.length) {
        const g = gaps[0].payload;
        check(
            'bounded by the heartbeat, not the last decision record',
            g.boundary === 'heartbeat',
            g.boundary,
        );
        check('it declares its own imprecision', g.startIsLowerBound === true);
        check('it does not claim to know what happened', /did not attempt/i.test(g.notReconstructed || ''));
        check('it is recorded as NOT_OBSERVED, never as a failure', gaps[0].outcome === 'NOT_OBSERVED');
    }
    check('the chain verifies across the restart', chain.valid, chain.reason);
    check(
        'coverage was opened on both runs',
        rows.filter((r) => r.decision === 'LEDGER_COVERAGE_OPEN').length === 2,
    );

    console.log(`\n${pass} passed, ${fail} failed\n`);
}

main()
    .catch((e) => {
        console.error(`\nBOOT CHECK ERROR: ${e.message}\n`);
        fail++;
    })
    .finally(() => {
        try {
            fs.rmSync(VAULT, { recursive: true, force: true });
        } catch {
            /* locked on Windows; the OS clears its own temp dir */
        }
        process.exit(fail ? 1 : 0);
    });
