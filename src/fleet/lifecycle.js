// src/fleet/lifecycle.js
//
// Governs WHEN the fleet harness runs. There are exactly three legitimate
// triggers, and this module exists specifically so a fourth one (a
// background poll, a forgotten interval, an accidental re-trigger) can't
// quietly creep back in the way the old 60-second setInterval did.
//
//   1. Fresh install  — no vault/fleet_config.json exists yet, or it has
// zero benchmark data for any model. Run the FULL harness once
//      (speed + correctness across the whole fleet).
//
//   2. Every app start — NOT a full re-benchmark. A cheap staleness pass:
// refresh the model registry, ask Gemini (web-grounded) whether
// anything materially better has been released since we last checked,
// and benchmark ONLY models that have never been benchmarked at all
//      (e.g. pulled since the last full run). Fast, bounded, non-blocking.
//
//   3. Manual — the "Run Capability Benchmark" button. Unchanged: runs the
// full harness on demand. See src/fleet/benchmark.js.
//
// Nothing in this file runs on a timer. If you're tempted to add one,
// that's almost certainly trigger 2 in disguise — make the boot-time check
// smarter instead of polling forever in the background.

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR, MODEL_REGISTRY, OWNER_NAME } from '../../config/index.js';
import { runFleetHarness } from './harness.js';
import { refreshModels, getBestModelForCapability, getRejectedPillarOverrides } from './index.js';
import { baseForModel, endpointForUrl, LOCAL_ENDPOINT_ID } from './inferenceEndpoint.js';
import { getHardwareProfile } from '../hardware/index.js';

const FLEET_PATH = path.join(VAULT_DIR, 'fleet_config.json');

async function hasAnyBenchmarkData() {
    try {
        const raw = await fs.readFile(FLEET_PATH, 'utf8');
        const fleetConfig = JSON.parse(raw);
        return Object.values(fleetConfig).some(
            (m) => m && m.benchmarks && (m.benchmarks.tps || m.benchmarks.total),
        );
    } catch {
        return false;
    }
}

function log(broadcastMsg, message) {
    console.log(`[Lifecycle] ${message}`);
    if (broadcastMsg) broadcastMsg({ type: 'log', message: `[Startup] ${message}` });
}

/**
 * Trigger 1 + 2, called once from server.js at boot. Decides which of the
 * two applies and runs it. Does not block the server from accepting
 * requests — callers should fire this and let it run in the background.
 */
export async function verifyAndRecoverFleetRoles(broadcastMsg) {
    await refreshModels();

    if (!MODEL_REGISTRY || Object.keys(MODEL_REGISTRY).length === 0) {
        console.warn(
            '\x1b[33m[FLEET VERIFICATION] Ollama registry empty or offline. Preserving configured overrides.\x1b[0m',
        );
        return {};
    }

    const pillars = ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible'];
    const unallocatedPillars = [];
    const allocations = {};

    for (const pillar of pillars) {
        const best = getBestModelForCapability(pillar);
        if (best) {
            allocations[pillar] = best;
        } else {
            unallocatedPillars.push(pillar);
        }
    }

    if (unallocatedPillars.length > 0) {
        console.warn(
            `\x1b[33m[RECOVERY] Warning: ${unallocatedPillars.length} pillar role(s) [${unallocatedPillars.join(', ')}] were unallocated on boot.\x1b[0m`,
        );
        console.log('\x1b[36m[RECOVERY] Undertaking automated hardware-driven recovery...\x1b[0m');

        const hardware = await getHardwareProfile();
        for (const pillar of unallocatedPillars) {
            const recoveredModel = getBestModelForCapability(pillar);
            if (recoveredModel) allocations[pillar] = recoveredModel;
        }

        const msgText = `Hey ${OWNER_NAME}, I noticed some of our Enterprise Pillar roles were unallocated on launch. I've undertaken automated recovery based on your host hardware (${hardware.effectiveMemoryGB}GB RAM) and set:\n- CAIRN: ${allocations.cairn}\n- PATH: ${allocations.path}\n- BEACON: ${allocations.beacon}\n- COMPASS: ${allocations.compass}\n- ATLAS: ${allocations.atlas}\n- FORGE: ${allocations.forge}\n- CRUCIBLE: ${allocations.crucible || allocations.forge}`;

        log(broadcastMsg, msgText);
        if (broadcastMsg) {
            broadcastMsg({ type: 'status', stage: 'fleet_recovery', message: msgText });
        }
    } else {
        console.log(
            '\x1b[32m[FLEET VERIFICATION] All Enterprise Pillar roles fully allocated on launch.\x1b[0m',
        );
        console.log(
            ` CAIRN:   ${allocations.cairn} | PATH: ${allocations.path} | BEACON: ${allocations.beacon}`,
        );
        console.log(
            ` COMPASS: ${allocations.compass} | ATLAS: ${allocations.atlas} | FORGE: ${allocations.forge} | CRUCIBLE: ${allocations.crucible || allocations.forge}`,
        );
    }

    // ── "FULLY ALLOCATED" MUST NOT MEAN "ALLOCATED AS CONFIGURED" ───────────
    // The banner above prints what each pillar RESOLVED to. When an override or
    // pin was set aside for failing the pillar's contract, those two differ, and
    // a green "fully allocated" line over a silently substituted fleet is the
    // shape that gets read as agreement. Both lines are printed at boot for the
    // same reason /status prints them: the operator chose that model and is owed
    // the news that it was not used.
    for (const r of getRejectedPillarOverrides()) {
        const msgText =
            `Heads up ${OWNER_NAME} — ${r.role.toUpperCase()} is set to '${r.model}' (${r.source}), and I am not using it. ` +
            `${r.reason} I have fallen back to the best installed model that does meet the requirement. ` +
            `Change it in Settings > Model Fleet when you get a chance.`;
        log(broadcastMsg, msgText);
        if (broadcastMsg) broadcastMsg({ type: 'status', stage: 'fleet_recovery', message: msgText });
    }

    return allocations;
}

export async function runBootFleetCheck(broadcastMsg) {
    await verifyAndRecoverFleetRoles(broadcastMsg);
    const isFirstInstall = !(await hasAnyBenchmarkData());

    if (isFirstInstall) {
        log(
            broadcastMsg,
            'No benchmark data found — this looks like a fresh install. Running the full fleet harness once...',
        );
        await runFleetHarness(broadcastMsg);
        log(broadcastMsg, 'Initial fleet benchmark complete.');

        // Force the SOTA web assessment immediately on fresh install —
        // bypass the 7-day gate so first-time users always see live
        // recommendations on first open, not a blank panel.
        try {
            const { runWeeklyFleetAssessment } = await import('./fleetAssessor.js');
            await runWeeklyFleetAssessment(broadcastMsg, true /* force */);
        } catch (e) {
            console.warn('[Lifecycle] SOTA assessment skipped after fresh install:', e.message);
        }
        return { mode: 'full-install-benchmark' };
    }

    log(broadcastMsg, 'Verifying fleet relevance...');
    return runStalenessCheck(broadcastMsg);
}

/**
 * Installed models with no benchmark data at all, split by whose hardware runs them.
 *
 * ── WHY THE SPLIT, AND WHY THE BOOT CHECK ONLY TAKES ONE HALF ───────────────
 *
 * Benchmarking a model that has never been measured is cheap and obviously right
 * for a 4GB model on this machine. It is neither for an 81GB model on a shared
 * accelerator: the run takes minutes, it loads the model into memory CAIRN does
 * not own, and it happens at every app start with nobody having asked for it.
 *
 * This is the argument ADR-0022 §7 already makes about discovery — *"it runs
 * when a person presses a button and never on a timer or at startup"* — and the
 * one applied to the VRAM flush and the unload sweep in §9.3a. This was the
 * third place it belonged and the second time it was missed.
 *
 * Observed on a live install: with the accelerator's 122B correctly judged
 * feasible for the first time, boot began an 81GB benchmark over the LAN, the
 * console fell silent for minutes, and the operator reported that **CAIRN did
 * not start.** It had started — `/api/health` answered in under five seconds and
 * the window loaded — but nothing said what it was doing, and a product that is
 * working silently for ten minutes is indistinguishable from one that is hung.
 *
 * Exported so `/api/system/health` reports the same set from the same rule
 * rather than a second copy of the filter.
 */
export function untestedModels() {
    const untested = Object.entries(MODEL_REGISTRY)
        .filter(([name]) => !name.toLowerCase().includes('embed'))
        .filter(([, meta]) => !meta.benchmarks || (!meta.benchmarks.tps && !meta.benchmarks.total))
        .map(([name]) => name);

    const here = [];
    const elsewhere = [];
    for (const name of untested) {
        const host = endpointForUrl(baseForModel(name))?.id || LOCAL_ENDPOINT_ID;
        (host === LOCAL_ENDPOINT_ID ? here : elsewhere).push(name);
    }
    return { here, elsewhere, all: untested };
}

/**
 * Trigger 2 on its own: a cheap "is everything still relevant" pass.
 * Explicitly NOT a full re-benchmark — see module comment.
 */
export async function runStalenessCheck(broadcastMsg) {
    // Cheap: re-sync the registry against whatever Ollama actually has
    // installed right now, and re-apply role scoring from EXISTING
    // benchmark data. No model inference happens here.
    await refreshModels();

    const { here, elsewhere } = untestedModels();

    if (here.length > 0) {
        log(
            broadcastMsg,
            `${here.length} model(s) on this machine have no benchmark data yet (${here.join(', ')}) — benchmarking just those, not the full fleet.`,
        );
        await runFleetHarness(broadcastMsg, null, { onlyModels: here });
    } else if (elsewhere.length === 0) {
        log(broadcastMsg, 'All installed models already have benchmark data. Skipping re-benchmark.');
    }

    // ── AND THE ONES ON SOMEBODY ELSE'S HARDWARE ARE NOT STARTED HERE ───────
    //
    // Named rather than skipped. A silent skip is what this replaced, and it was
    // the worse of the two failures: `isHardwareFeasible()` refused a model on
    // the accelerator because of THIS desktop's RAM, so the model never got
    // benchmarked, this check re-queued it at the next start, and it refused it
    // again — for ever, invisibly.
    if (elsewhere.length > 0) {
        log(
            broadcastMsg,
            `${elsewhere.length} model(s) have no benchmark data and run on another host (${elsewhere.join(', ')}). ` +
                `CAIRN will not start that automatically: benchmarking an accelerator's largest model loads it ` +
                `into memory CAIRN does not own, and a machine you share is not one to start minutes of work on ` +
                `without being asked. Use "Run Capability Benchmark" when the host is free.`,
        );
    }

    // Delegated to src/fleet/fleetAssessor.js (single persisted 7-day decision-maker)
    try {
        const { runWeeklyFleetAssessment } = await import('./fleetAssessor.js');
        await runWeeklyFleetAssessment(broadcastMsg, false);
    } catch (e) {
        console.warn('[Lifecycle] Frontier recommendation check skipped:', e.message);
    }

    return { mode: 'staleness-check', modelsBenchmarked: here.length, deferredToOperator: elsewhere };
}
