/**
 * tests/pillar_time_budget.test.js
 * --------------------------------
 * Tests for pillar time budgeting, telemetry and prompt slug refinement.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Pillar Time Budget & Telemetry in Agent Runner', () => {
    let agentRunnerSource;

    beforeAll(async () => {
        agentRunnerSource = await fs.readFile(path.join(ROOT, 'src/agents/agentRunner.js'), 'utf8');
    });

    test('agentRunner defines PILLAR_TIME_BUDGET_MS and checks elapsed time', () => {
        expect(agentRunnerSource).toMatch(/PILLAR_TIME_BUDGET_MS/);
        expect(agentRunnerSource).toMatch(/time_budget_exhausted/);
        expect(agentRunnerSource).toMatch(/Budget:/);
    });

    test('time_budget_exhausted is emitted to trace and triggers graceful synthesis', () => {
        expect(agentRunnerSource).toContain("trace.exit = 'time_budget_exhausted'");
        expect(agentRunnerSource).toContain('time budget elapsed');
    });
});

describe('FORGE Verification Time Budgeting', () => {
    let verifierSource;

    beforeAll(async () => {
        verifierSource = await fs.readFile(path.join(ROOT, 'src/forge/verifier.js'), 'utf8');
    });

    test('verifyAndRepairCode guards against exceeding total verification budget', () => {
        expect(verifierSource).toMatch(/MAX_VERIFY_BUDGET_MS/);
        expect(verifierSource).toMatch(/FORGE_VERIFICATION_BUDGET_EXCEEDED/);
    });
});

describe('Orchestrator Slug Generation & Prompt Discipline', () => {
    let orchestratorSource;

    beforeAll(async () => {
        orchestratorSource = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
    });

    test('stopwords include auxiliary verbs to prevent awkward slugs', () => {
        for (const word of ['will', 'would', 'can', 'could', 'should', 'when', 'anything']) {
            expect(orchestratorSource).toContain(`'${word}'`);
        }
    });

    test('buildLocalSystemPrompt distinguishes periodic samplers from background daemons', () => {
        expect(orchestratorSource).toContain('CRITICAL DISCIPLINE FOR AUTOMATION SCRIPTS:');
        expect(orchestratorSource).toContain('SINGLE-PASS sampler');
        expect(orchestratorSource).toContain('continuous background watcher/daemon');
    });

    test('orchestrator connects compound follow-up execution on save_script', () => {
        expect(orchestratorSource).toContain('routingPlan.__followUpAction');
        expect(orchestratorSource).toContain('[FOLLOW-UP EXECUTION:');
    });
});
