/**
 * tests/ratchet.js — the autoresearch ratchet.
 *
 * ── WHY THIS FILE NO LONGER TOUCHES THE LIVE VAULT (2026-08-16) ──────────────
 *
 * It used to sweep candidate values by writing each one into
 * `VAULT_DIR/tunables.json` — the real one — and restoring the original at the
 * end of `main()`. There was no `finally`. Interrupt the run, or let anything
 * between the last write and the restore throw, and the operator's live
 * configuration keeps whatever the sweep last wrote.
 *
 * That is exactly what happened. `MAX_TURNS: 3` — the first candidate in the
 * sweep — sat in the live vault and capped every agent loop at three turns. The
 * code default was 8, the config default 10, ADR-0015's telemetry example printed
 * "Turn 2/8", and none of them were in force. The degraded agent outcomes that
 * followed were recorded against the MODELS.
 *
 * `tests/setup/isolate-vault.mjs` did not protect against this, because that runs
 * as a Jest `setupFiles` hook and this is a standalone script. The isolation was
 * real and this file was simply outside it.
 *
 * Two changes, and the first is the one that matters:
 *
 *   1. The sweep writes into a TEMPORARY vault. The live one is never opened for
 *      writing at all, so no failure mode of this script can alter it — which is
 *      a stronger guarantee than restoring correctly, because it does not depend
 *      on this script behaving well.
 *   2. The restore is in a `finally` anyway, for the temp directory's cleanup.
 *
 * A proposal is still written to the live vault for the operator to review. That
 * is the intended output and it changes nothing on its own.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import util from 'util';

const execPromise = util.promisify(exec);
import { ROOT_DIR, VAULT_DIR } from '../config/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CAPABILITY_HARNESS_PATH = path.join(ROOT_DIR, 'tests', 'capability_harness.js');

/**
 * A scratch vault for the sweep. The harness is run with CAIRN_VAULT_DIR pointed
 * here, so every write it makes — tunables, telemetry, audit — lands in a
 * directory that is deleted afterwards.
 */
let sweepVaultDir = null;

async function makeSweepVault() {
    sweepVaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-ratchet-'));
    return sweepVaultDir;
}

async function writeTunables(tunables) {
    if (!sweepVaultDir) throw new Error('The sweep vault was not created; refusing to write tunables.');
    await fs.writeFile(path.join(sweepVaultDir, 'tunables.json'), JSON.stringify(tunables, null, 2), 'utf8');
}

async function runHarness() {
    try {
        const { stdout } = await execPromise(`node "${CAPABILITY_HARNESS_PATH}"`, {
            cwd: ROOT_DIR,
            // The child resolves VAULT_DIR from this variable (config/index.js
            // line 28), so the whole harness run — tunables, telemetry, audit —
            // is confined to the scratch directory.
            env: { ...process.env, CAIRN_VAULT_DIR: sweepVaultDir },
        });
        return stdout;
    } catch (e) {
        return e.stdout || e.stderr || e.message;
    }
}

function parseScore(stdout) {
    // Parse "Overall: X/Y (Z%)" from the capability_harness output
    const match = stdout.match(/Overall:\s*(\d+)\/(\d+)\s*\(([\d\.]+)\%\)/);
    if (match) {
        return parseFloat(match[3]);
    }
    return 0;
}

async function notifyUser() {
    try {
        const token = await fs.readFile(path.join(VAULT_DIR, 'session_token.txt'), 'utf8');
        await fetch('http://localhost:3000/api/daemon/notify', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-jarvis-auth': token.trim(),
            },
            body: JSON.stringify({
                title: 'Autoresearch Ratchet',
                message: 'A new hyper-parameter tuning proposal is ready for review.',
            }),
        });
    } catch (e) {
        console.error('Failed to notify user:', e);
    }
}

/**
 * The parameter under test.
 *
 * It was `MAX_TURNS`, which no longer exists — the agent loop stops on observed
 * progress rather than on a turn count. `PILLAR_TIME_BUDGET_MS` is the remaining
 * tunable that genuinely trades quality against latency on local hardware, and it
 * is the one worth sweeping.
 */
const PARAMETER = 'PILLAR_TIME_BUDGET_MS';
const CANDIDATES = [45_000, 90_000, 180_000];

async function main() {
    console.log('Starting Autoresearch Ratchet...');

    // The operator's current value, read but never written back — this script no
    // longer writes to the live vault at all.
    let baseline = { [PARAMETER]: 90_000 };
    try {
        const raw = await fs.readFile(path.join(VAULT_DIR, 'tunables.json'), 'utf8');
        baseline = { ...baseline, ...JSON.parse(raw) };
    } catch {
        /* absent is fine; the default above stands */
    }

    console.log(`Baseline ${PARAMETER}: ${baseline[PARAMETER]}`);

    await makeSweepVault();
    console.log(`Sweeping in a scratch vault. The live vault is not written to.`);

    const results = [];
    try {
        for (const val of CANDIDATES) {
            console.log(`\nTesting ${PARAMETER} = ${val}...`);
            await writeTunables({ ...baseline, [PARAMETER]: val });

            const startTime = Date.now();
            const stdout = await runHarness();
            const duration = Date.now() - startTime;

            const score = parseScore(stdout);
            console.log(`  -> Score: ${score}%, Time: ${duration}ms`);
            results.push({ val, score, duration });
        }

        // Lowest value achieving the top score: a budget that buys nothing is
        // latency the operator pays for on every turn.
        const maxScore = Math.max(...results.map((r) => r.score));
        const optimal = results
            .filter((r) => r.score === maxScore)
            .reduce((prev, curr) => (curr.val < prev.val ? curr : prev));

        console.log(`\nOptimal ${PARAMETER}: ${optimal.val} (score ${optimal.score}%)`);

        const proposal = {
            timestamp: new Date().toISOString(),
            parameter: PARAMETER,
            current: baseline[PARAMETER],
            proposed: { [PARAMETER]: optimal.val },
            reason: `Across [${CANDIDATES.join(', ')}], ${optimal.val}ms reached the highest pass rate (${optimal.score}%) at the lowest latency.`,
            testResults: results,
            // Stated in the proposal itself so an operator reading it later knows
            // the sweep did not run against their configuration.
            measuredIn: 'an isolated scratch vault, not the live one',
        };

        // The proposal IS written to the live vault. That is this script's output
        // and it changes nothing on its own — applying it remains a decision.
        const proposalPath = path.join(VAULT_DIR, 'ratchet_proposal.json');
        await fs.writeFile(proposalPath, JSON.stringify(proposal, null, 2), 'utf8');
        console.log(`Proposal saved to ${proposalPath}`);
        await notifyUser();
    } finally {
        // In a `finally` because the absence of one is what left MAX_TURNS: 3 in
        // the operator's vault for days. Here it only removes a temp directory —
        // the isolation above is what actually protects the live configuration,
        // and this is the second line of defence rather than the first.
        if (sweepVaultDir) {
            await fs.rm(sweepVaultDir, { recursive: true, force: true }).catch(() => {});
        }
    }
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
