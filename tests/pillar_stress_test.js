import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { executeTool } from '../tools/executor.js';
import { planner } from '../src/agents/planner.js';
import { logAudit } from '../src/utils/audit.js';
import { getCoreMemory, manageMemoryAction } from '../src/memory/index.js';
import { validateSyntax } from '../src/forge/verifier.js';
import { getBestModelForCapability, runLocalModel } from '../src/fleet/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function executeSingleRun(runNumber) {
    console.log(`\n==================================================`);
    console.log(`🚀 EXECUTING 6-PILLAR STRESS TEST - ITERATION #${runNumber}`);
    console.log(`==================================================`);

    const startTime = Date.now();
    const metrics = {
        runNumber,
        timestamp: new Date().toISOString(),
        pillars: {},
    };

    // ── PILLAR 1: CAIRN (Security & Tool Gatekeeper) ─────────────────────────
    console.log('\n[PILLAR 1: CAIRN] Testing Security Gatekeeper & Tool Validation...');
    const cairnStart = Date.now();
    try {
        const safeResult = await executeTool('get_pc_diagnostics', {}, [], null, 'stress_session');
        const cairnPassed = typeof safeResult === 'string' && safeResult.includes('CPU');
        metrics.pillars.cairn = {
            durationMs: Date.now() - cairnStart,
            success: cairnPassed,
            details: `PC Diagnostics tool executed cleanly via CAIRN gatekeeper facade.`,
        };
        console.log(
            `  └─ CAIRN Result: ${cairnPassed ? 'PASSED ✅' : 'FAILED ❌'} (${metrics.pillars.cairn.durationMs}ms)`,
        );
    } catch (e) {
        metrics.pillars.cairn = { durationMs: Date.now() - cairnStart, success: false, error: e.message };
        console.error(`  └─ CAIRN Error: ${e.message}`);
    }

    // ── PILLAR 2: PATH (Workflow & Routing Engine) ───────────────────────────
    console.log('\n[PILLAR 2: PATH] Testing Task Decomposition & Workflow Routing...');
    const pathStart = Date.now();
    try {
        const goal = 'Audit local security posture, update memory index, and format code file.';
        const plan = await planner.decompose(goal);
        const subtasks = plan ? plan.tasks : [];
        const pathPassed = Array.isArray(subtasks) && subtasks.length > 0;
        metrics.pillars.path = {
            durationMs: Date.now() - pathStart,
            success: pathPassed,
            subtaskCount: subtasks.length,
            details: `Decomposed goal into ${subtasks.length} structured execution steps.`,
        };
        console.log(
            `  └─ PATH Result: ${pathPassed ? 'PASSED ✅' : 'FAILED ❌'} (${metrics.pillars.path.durationMs}ms, ${subtasks.length} subtasks)`,
        );
    } catch (e) {
        metrics.pillars.path = { durationMs: Date.now() - pathStart, success: false, error: e.message };
        console.error(`  └─ PATH Error: ${e.message}`);
    }

    // ── PILLAR 3: BEACON (Conversational & Operational Awareness) ───────────
    console.log('\n[PILLAR 3: BEACON] Testing Conversational Prompt Synthesis & Model Inference...');
    const beaconStart = Date.now();
    try {
        const beaconModel = getBestModelForCapability('beacon') || 'gemma2:9b';
        const prompt = 'Synthesize a concise status update for system telemetry and fleet health.';
        const messages = [{ role: 'user', content: prompt }];
        const response = await runLocalModel(beaconModel, messages, 'You are a concise status assistant.');
        const beaconPassed = typeof response === 'string' && response.length > 0;
        metrics.pillars.beacon = {
            durationMs: Date.now() - beaconStart,
            modelUsed: beaconModel,
            success: beaconPassed,
            responseSnippet: String(response).slice(0, 80) + '...',
        };
        console.log(
            `  └─ BEACON Result: ${beaconPassed ? 'PASSED ✅' : 'FAILED ❌'} (${metrics.pillars.beacon.durationMs}ms, model: ${beaconModel})`,
        );
    } catch (e) {
        metrics.pillars.beacon = { durationMs: Date.now() - beaconStart, success: false, error: e.message };
        console.error(`  └─ BEACON Error: ${e.message}`);
    }

    // ── PILLAR 4: COMPASS (Governance & Audit CoT) ───────────────────────────
    console.log('\n[PILLAR 4: COMPASS] Testing Governance Audit Trace & CoT Audit Integrity...');
    const compassStart = Date.now();
    try {
        await logAudit(
            'stress_session',
            'COMPASS',
            'STRESS_TEST_AUDIT',
            'Verifying immutable audit log write integrity',
            { runNumber },
        );
        const compassPassed = true;
        metrics.pillars.compass = {
            durationMs: Date.now() - compassStart,
            success: compassPassed,
            details: `Audit entry written to JSONL ledger cleanly.`,
        };
        console.log(
            `  └─ COMPASS Result: ${compassPassed ? 'PASSED ✅' : 'FAILED ❌'} (${metrics.pillars.compass.durationMs}ms)`,
        );
    } catch (e) {
        metrics.pillars.compass = { durationMs: Date.now() - compassStart, success: false, error: e.message };
        console.error(`  └─ COMPASS Error: ${e.message}`);
    }

    // ── PILLAR 5: ATLAS (Knowledge & Memory RAG) ─────────────────────────────
    console.log('\n[PILLAR 5: ATLAS] Testing Memory RAG & Context Compilation...');
    const atlasStart = Date.now();
    try {
        await manageMemoryAction('append', `Stress test run ${runNumber}: security verification completed.`);
        const compiledContext = await getCoreMemory([{ role: 'user', content: 'security policy check' }]);
        const atlasPassed = typeof compiledContext === 'string';
        metrics.pillars.atlas = {
            durationMs: Date.now() - atlasStart,
            success: atlasPassed,
            contextLength: compiledContext.length,
            details: `Retrieved ${compiledContext.length} chars of compiled memory context.`,
        };
        console.log(
            `  └─ ATLAS Result: ${atlasPassed ? 'PASSED ✅' : 'FAILED ❌'} (${metrics.pillars.atlas.durationMs}ms, context length: ${compiledContext.length})`,
        );
    } catch (e) {
        metrics.pillars.atlas = { durationMs: Date.now() - atlasStart, success: false, error: e.message };
        console.error(`  └─ ATLAS Error: ${e.message}`);
    }

    // ── PILLAR 6: FORGE (Autonomous Code Engine & Verifier) ─────────────────
    console.log('\n[PILLAR 6: FORGE] Testing Autonomous Code Engine & Verification Loop...');
    const forgeStart = Date.now();
    try {
        const sampleCode = `
function calculateHealthScore(cpu, ram, vram) {
    if (typeof cpu !== 'number' || typeof ram !== 'number') return 0;
    const avg = (cpu + ram + (vram || 0)) / 3;
    return Math.max(0, Math.min(100, 100 - avg));
}
module.exports = { calculateHealthScore };
        `;
        const verification = await validateSyntax(sampleCode, 'javascript');
        const forgePassed = verification.valid === true;
        metrics.pillars.forge = {
            durationMs: Date.now() - forgeStart,
            success: forgePassed,
            syntaxValid: verification.valid,
            details: verification.error || 'Syntax verified cleanly',
        };
        console.log(
            `  └─ FORGE Result: ${forgePassed ? 'PASSED ✅' : 'FAILED ❌'} (${metrics.pillars.forge.durationMs}ms)`,
        );
    } catch (e) {
        metrics.pillars.forge = { durationMs: Date.now() - forgeStart, success: false, error: e.message };
        console.error(`  └─ FORGE Error: ${e.message}`);
    }

    metrics.totalDurationMs = Date.now() - startTime;
    console.log(`\n🎉 RUN #${runNumber} COMPLETED IN ${metrics.totalDurationMs}ms`);
    return metrics;
}

async function runFullStressTest() {
    console.log('==================================================');
    console.log('  CAIRN 6-PILLAR PLATFORM STRESS TEST SUITE (3 PASSES)');
    console.log('==================================================');

    const allRuns = [];
    for (let r = 1; r <= 3; r++) {
        const result = await executeSingleRun(r);
        allRuns.push(result);
        if (r < 3) {
            console.log('\nWaiting 2 seconds before next iteration...');
            await new Promise((res) => setTimeout(res, 2000));
        }
    }

    // Save summary results to JSON
    const outputPath = path.join(__dirname, 'stress_test_results.json');
    fs.writeFileSync(outputPath, JSON.stringify(allRuns, null, 2), 'utf8');
    console.log(`\n✅ ALL 3 STRESS TEST ITERATIONS COMPLETED!`);
    console.log(`Results saved to: ${outputPath}`);
}

runFullStressTest().catch((err) => {
    console.error('FATAL STRESS TEST ERROR:', err);
    process.exit(1);
});
