/**
 * tests/budget.test.js
 * --------------------
 * Verification of Phase 1 Cloud Spend Budgets & Gateway Usage Limits (ADR-0010).
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-budget-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

beforeAll(async () => {
    await fs.mkdir(TEST_VAULT, { recursive: true });
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('Phase 1 Cloud Spend Budgets & Gateway Usage Limits', () => {
    test('Default budget has no ceilings and allows cloud egress', async () => {
        const { loadBudgetConfig, checkBudget } = await import('../src/economics/budget.js');
        const config = await loadBudgetConfig();
        expect(config.dailyLimitUSD).toBeNull();
        expect(config.monthlyLimitUSD).toBeNull();
        expect(config.actionOnExceeded).toBe('fallback_to_local');

        const result = await checkBudget({ provider: 'gemini', model: 'gemini-1.5-flash' });
        expect(result.allowed).toBe(true);
        expect(result.warning).toBeNull();
    });

    test('Local Ollama execution is unconditionally permitted without token spend', async () => {
        const { saveBudgetConfig, checkBudget } = await import('../src/economics/budget.js');
        await saveBudgetConfig({ dailyLimitUSD: 0.0001, monthlyLimitUSD: 0.0001 });

        const localResult = await checkBudget({ provider: 'local', model: 'deepseek-r1:8b' });
        expect(localResult.allowed).toBe(true);
        expect(localResult.currentSpend).toBe(0);
    });

    test('Saving and loading budget configuration persists in vault/budget.json', async () => {
        const { saveBudgetConfig, loadBudgetConfig } = await import('../src/economics/budget.js');
        await saveBudgetConfig({
            dailyLimitUSD: 5.0,
            monthlyLimitUSD: 50.0,
            softAlertThresholdPercent: 75,
            actionOnExceeded: 'block',
        });

        const loaded = await loadBudgetConfig();
        expect(loaded.dailyLimitUSD).toBe(5.0);
        expect(loaded.monthlyLimitUSD).toBe(50.0);
        expect(loaded.softAlertThresholdPercent).toBe(75);
        expect(loaded.actionOnExceeded).toBe('block');
    });

    test('Spend accumulation calculates daily and monthly ledger costs accurately', async () => {
        const { initLedger, appendDecision } = await import('../src/trust/ledgerStore.js');
        const { calculateSpend } = await import('../src/economics/budget.js');

        initLedger();

        // Append two measured cloud spend decisions for today
        const now = new Date();
        appendDecision({
            traceId: 'trace-budget-1',
            actor: 'compass',
            decision: 'CLOUD_SPEND',
            outcome: 'MEASURED',
            reasoning: 'generation via gemini:gemini-1.5-flash',
            payload: {
                provider: 'gemini',
                model: 'gemini-1.5-flash',
                cost: 1.25,
                currency: 'USD',
                measured: true,
            },
        });

        appendDecision({
            traceId: 'trace-budget-2',
            actor: 'path',
            decision: 'CLOUD_SPEND',
            outcome: 'MEASURED',
            reasoning: 'routing via anthropic:claude-3-5-sonnet',
            payload: {
                provider: 'anthropic',
                model: 'claude-3-5-sonnet',
                cost: 0.75,
                currency: 'USD',
                measured: true,
            },
        });

        const spend = await calculateSpend({ now });
        expect(spend.dailySpend).toBeGreaterThanOrEqual(2.0);
        expect(spend.monthlySpend).toBeGreaterThanOrEqual(2.0);
    });

    test('Hard daily limit breach refuses cloud egress and discloses limit reason', async () => {
        const { saveBudgetConfig, checkBudget } = await import('../src/economics/budget.js');
        // Set daily ceiling lower than existing spend ($2.00)
        await saveBudgetConfig({ dailyLimitUSD: 1.5, actionOnExceeded: 'fallback_to_local' });

        const result = await checkBudget({ provider: 'gemini', model: 'gemini-1.5-flash' });
        expect(result.allowed).toBe(false);
        expect(result.limitType).toBe('daily');
        expect(result.action).toBe('fallback_to_local');
        expect(result.reason).toMatch(/Daily cloud spend limit of \$1\.50 reached/);
    });

    test('Soft warning fires when spend reaches the configured threshold percentage', async () => {
        const { saveBudgetConfig, checkBudget } = await import('../src/economics/budget.js');
        // Spend is ~$2.00. Set limit to $2.50 with 70% threshold (2.0 / 2.5 = 80% >= 70%)
        await saveBudgetConfig({
            dailyLimitUSD: 2.5,
            softAlertThresholdPercent: 70,
            actionOnExceeded: 'fallback_to_local',
        });

        const result = await checkBudget({ provider: 'gemini', model: 'gemini-1.5-flash' });
        expect(result.allowed).toBe(true);
        expect(result.warning).toMatch(/Daily cloud spend is at/);
    });
});
