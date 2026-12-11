#!/usr/bin/env node
/**
 * scripts/quarantine-benchmarks.js
 * ---------------------------------
 * Move throughput figures that cannot be measurements out of the way, without
 * destroying them.
 *
 * WHY THIS EXISTS
 * `runSpeedProbe` divided generated tokens by host wall clock, which includes the
 * cold weight load and the FleetQueue wait. On 2026-08-14 that wrote five models
 * into `vault/fleet_config.json` between 0.48 and 1.11 tokens/sec, including a 1B
 * at 0.79 on a host where an 8B had measured 30. Those figures were displayed
 * beside the pillars they backed and multiplied into `getBestModelForCapability`'s score.
 *
 * The producer is fixed and a plausibility bound now sits in front of it, but
 * neither of those touches numbers already on disk. This does.
 *
 * WHY QUARANTINE AND NOT DELETE
 * The values are evidence about a defect, and an operator who sees a benchmark
 * vanish with no trace has been given a different mystery. `tps` becomes null so
 * the panel renders "not benchmarked" and the score contribution disappears;
 * `tpsQuarantined` keeps the number and `tpsRejectedReason` says why. A backup of
 * the whole file is written first, because this edits the live vault.
 *
 * Run with --dry-run to see what would change without writing anything.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../config/index.js';
import {
    isPlausibleTps,
    findImplausibleCohort,
    benchmarkIsCurrent,
    GRADER_VERSION,
} from '../src/fleet/benchmarkPlausibility.js';

const FLEET_PATH = path.join(VAULT_DIR, 'fleet_config.json');
const dryRun = process.argv.includes('--dry-run');

async function main() {
    let raw;
    try {
        raw = await fs.readFile(FLEET_PATH, 'utf8');
    } catch (e) {
        console.error(`Could not read ${FLEET_PATH}: ${e.message}`);
        process.exitCode = 1;
        return;
    }

    const config = JSON.parse(raw);

    // Two independent checks. The first catches a figure that could not be a rate
    // at all; the second catches a set of figures that cannot all be true at once,
    // which is what the real defect looked like — no single value was absurd.
    const reasons = new Map();

    for (const [model, meta] of Object.entries(config)) {
        const tps = meta?.benchmarks?.tps;
        if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) continue;
        const check = isPlausibleTps(tps);
        if (!check.ok) reasons.set(model, check.reason);
    }

    for (const flagged of findImplausibleCohort(config)) {
        if (!reasons.has(flagged.model)) reasons.set(flagged.model, flagged.reason);
    }

    // ── AND A RESULT THE CURRENT GRADER DID NOT PRODUCE ─────────────────────
    // Separate from the two checks above, and reported separately, because it is
    // a different kind of doubt. Those say "this number cannot be right". This
    // says "this number may well have been right, for a benchmark that no longer
    // exists" — the harness gained real tool-argument capture on 2026-08-10 and
    // the suite changed size the same day.
    //
    // Listed rather than rewritten. `getBestModelForCapability` already ignores these, so
    // nothing is ranked on them; blanking them here would destroy the only record
    // of what the older grader measured, for no gain.
    const superseded = Object.entries(config)
        .filter(([, meta]) => meta?.benchmarks && !benchmarkIsCurrent(meta.benchmarks))
        .map(([model, meta]) => ({ model, at: meta.benchmarks.lastRun || 'unknown date' }));

    if (superseded.length) {
        console.log(
            `
${superseded.length} model(s) carry a result from an earlier grader (current version ${GRADER_VERSION}).`,
        );
        console.log(
            'These are already ignored when ranking models. Re-run the fleet benchmark to replace them:',
        );
        for (const { model, at } of superseded) console.log(`  ${model}  (recorded ${at})`);
        console.log('');
    }

    if (reasons.size === 0) {
        console.log('No implausible throughput figures found. Nothing to quarantine.');
        return;
    }

    console.log(`${reasons.size} model(s) carry a throughput figure that cannot be a measurement:\n`);
    for (const [model, reason] of reasons) {
        console.log(`  ${model}`);
        console.log(`    ${reason}\n`);
    }

    if (dryRun) {
        console.log('--dry-run: nothing was written.');
        return;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(VAULT_DIR, `fleet_config-prequarantine-${stamp}.json`);
    await fs.writeFile(backup, raw, 'utf8');

    for (const [model, reason] of reasons) {
        const b = config[model].benchmarks;
        b.tpsQuarantined = b.tps;
        b.tps = null;
        b.tpsBasis = null;
        b.tpsRejectedReason = reason;
        b.quarantinedAt = new Date().toISOString();
    }

    await fs.writeFile(FLEET_PATH, JSON.stringify(config, null, 2), 'utf8');
    console.log(`Backup written to ${path.basename(backup)}`);
    console.log(`${reasons.size} figure(s) quarantined. Re-run the capability benchmark to replace them.`);
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
