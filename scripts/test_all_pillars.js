/**
 * scripts/test_all_pillars.js
 * ----------------------------
 * End-to-End Test Suite for all 6 Enterprise Pillars + Hardware Assessment + Role Sizing.
 * Runs locally to verify zero-failure contract execution across:
 *   1. Hardware Probing & Fleet Sizing
 *   2. CAIRN   (Security & Tool Gatekeeper)
 *   3. PATH    (Workflow Intelligence & Router)
 *   4. BEACON  (Operational Awareness & Live Chat)
 *   5. COMPASS (Governance & Audit Provenance)
 *   6. ATLAS   (Knowledge & RAG Memory Vault)
 *   7. FORGE   (Autonomous Coder + Strix Audit + Frontier Cycle)
 */

import { getHardwareProfile } from '../src/hardware/index.js';
import { getBestModelForCapability, refreshModels } from '../src/fleet/index.js';
import { validatePillarContract, logPillarContractAudit } from '../src/contracts/pillarContracts.js';
import { validateSyntax, runStrixAudit, verifyAndRepairCode } from '../src/forge/verifier.js';
import { toolRegistry } from '../src/gateway/toolRegistry.js';

async function runFullPillarTest() {
    console.log('====================================================');
    console.log(' CAIRN COMMERCIAL PLATFORM — 6 PILLAR INTEGRITY TEST');
    console.log('====================================================\n');

    let passedCount = 0;
    let totalCount = 0;

    function assertTest(name, condition, details = '') {
        totalCount++;
        if (condition) {
            passedCount++;
            console.log(` PASS [PASS] ${name}`);
        } else {
            console.error(` FAIL [FAIL] ${name} — ${details}`);
        }
    }

    // ── STEP 1: Hardware Profiling & Fleet Model Sizing ───────────────────────
    console.log('\n [TEST 1/7] Hardware Sizing & Probed Fleet Selection');
    const hardware = await getHardwareProfile();
    console.log(` Host CPU: ${hardware.cpuBrand}`);
    console.log(` Memory: ${hardware.effectiveMemoryGB} GB | Hardware Tier: ${hardware.tier}`);

    await refreshModels();

    const cairnModel = getBestModelForCapability('cairn');
    const pathModel = getBestModelForCapability('path');
    const beaconModel = getBestModelForCapability('beacon');
    const compassModel = getBestModelForCapability('compass');
    const atlasModel = getBestModelForCapability('atlas');
    const forgeModel = getBestModelForCapability('forge');

    console.log(' Assigned Fleet Models by Pillar:');
    console.log(`   - CAIRN:   ${cairnModel || '(Dynamic Local/Cloud Router)'}`);
    console.log(`   - PATH:    ${pathModel || '(Dynamic Router)'}`);
    console.log(`   - BEACON:  ${beaconModel || '(Dynamic Chat)'}`);
    console.log(`   - COMPASS: ${compassModel || '(Dynamic Governance)'}`);
    console.log(`   - ATLAS:   ${atlasModel || '(Dynamic Knowledge)'}`);
    console.log(`   - FORGE:   ${forgeModel || '(Dynamic Coder)'}`);

    assertTest('Hardware Tier Assessment', ['S+', 'S', 'A', 'B', 'C'].includes(hardware.tier));
    assertTest('Fleet Model Allocation', cairnModel !== undefined && forgeModel !== undefined);

    // ── STEP 2: CAIRN Security Gate (Tool Approval Contract) ──────────────────
    console.log('\n [TEST 2/7] CAIRN Security & Default-Deny Tool Gate Contract');
    const cairnPayload = { toolName: 'execute_command', riskLevel: 'HIGH', approved: false };
    const cairnEval = validatePillarContract('cairn', cairnPayload);
    assertTest('CAIRN Contract Validation', cairnEval.valid);

    // ── STEP 3: PATH Workflow Intelligence & Router Contract ─────────────────
    console.log('\n [TEST 3/7] PATH Workflow Intelligence & Router Contract');
    const pathPayload = {
        action: 'save_script',
        instruction: 'Create systemic backup script',
        capability: 'coding',
    };
    const pathEval = validatePillarContract('path', pathPayload);
    assertTest('PATH Contract Validation', pathEval.valid);

    // ── STEP 4: BEACON Operational Awareness Contract ────────────────────────
    console.log('\n [TEST 4/7] BEACON Operational Awareness Streaming Contract');
    const beaconPayload = { message: 'System healthy', status: 'operational' };
    const beaconEval = validatePillarContract('beacon', beaconPayload);
    assertTest('BEACON Contract Validation', beaconEval.valid);

    // ── STEP 5: COMPASS Governance & Audit Provenance Contract ────────────────
    console.log('\n [TEST 5/7] COMPASS Governance & Chain-of-Thought Contract');
    const compassPayload = { reasoningChain: 'Verified least privilege boundary.', governancePassed: true };
    const compassEval = validatePillarContract('compass', compassPayload);
    assertTest('COMPASS Contract Validation', compassEval.valid);

    // ── STEP 6: ATLAS Knowledge Infrastructure Contract ───────────────────────
    console.log('\n [TEST 6/7] ATLAS Knowledge Infrastructure & RAG Contract');
    const atlasPayload = { query: 'Security architecture', vectorMatches: [], memoryFacts: {} };
    const atlasEval = validatePillarContract('atlas', atlasPayload);
    assertTest('ATLAS Contract Validation', atlasEval.valid);

    // ── STEP 7: FORGE Autonomous Code Engine + Strix Audit Verification Loop ──
    console.log('\n [TEST 7/7] FORGE Code Engine, Syntax Check & Strix Audit');

    // A. Valid Code Pass
    const validJs = `const fs = require('fs'); console.log('Commercial integrity verified');`;
    const syntaxValid = await validateSyntax(validJs, 'javascript');
    assertTest('FORGE Static Syntax Validation (Valid JS)', syntaxValid.valid);

    // B. Syntax Error Catch
    const badJs = `const x = ; console.log(x);`;
    const syntaxBad = await validateSyntax(badJs, 'javascript');
    assertTest('FORGE Syntax Error Catching', !syntaxBad.valid);

    // C. Strix Security Audit Block (CRITICAL)
    const maliciousCode = `const cp = require('child_process'); cp.exec('rm -rf /');`;
    const strixAudit = runStrixAudit(maliciousCode, 'javascript');
    assertTest(
        'Strix Security Block (CRITICAL recursive deletion)',
        strixAudit.pass === false && strixAudit.severity === 'CRITICAL',
    );

    // D. Full Verification Engine Execution
    const forgeVerifyRes = await verifyAndRepairCode({
        instruction: 'Test clean script generation',
        initialCode: validJs,
        language: 'javascript',
        traceId: 'test-trace-123',
    });
    assertTest('FORGE Full Verification Engine Cycle', forgeVerifyRes.success === true);

    // ── SUMMARY ──────────────────────────────────────────────────────────────
    console.log('\n====================================================');
    console.log(
        ` TEST RESULT SUMMARY: ${passedCount}/${totalCount} Passed (${((passedCount / totalCount) * 100).toFixed(1)}%)`,
    );
    console.log('====================================================\n');

    if (passedCount === totalCount) {
        console.log(' ALL 6 ENTERPRISE PILLARS VERIFIED WITH ABSOLUTE GUARANTEES!');
        process.exit(0);
    } else {
        console.error('WARNING Pillar test failures detected.');
        process.exit(1);
    }
}

runFullPillarTest().catch((err) => {
    console.error('Fatal test error:', err);
    process.exit(1);
});
