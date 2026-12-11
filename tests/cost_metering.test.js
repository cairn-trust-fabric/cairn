/**
 * tests/cost_metering.test.js
 * ----------------------------
 * Acceptance suite for ADR-0010 Phase 0: cost is measured, attributed and
 * disclosed — and an unmeasured cost is reported as unmeasured.
 *
 * THE FAILURE THIS SUITE EXISTS TO PREVENT. Returning 0 for a model that is
 * simply absent from the price sheet. It would look harmless: a small number in a
 * quiet corner of the terminal. But it understates every rollup built on top, it
 * is indistinguishable from a genuinely free local call, and nothing anywhere
 * would report a problem. That is the same shape as the upgrade panel printing
 * "28.2 t/s" for a model nothing had benchmarked, arriving through the finance
 * surface instead of the performance one — and money is the surface where a
 * confidently wrong number is most likely to be acted on.
 *
 * The distinction the whole module turns on:
 *
 *   - local execution      -> cost 0, measured: true   (a real zero)
 *   - model not on sheet   -> cost null, measured: false (an absent measurement)
 *
 * These must never collapse into each other.
 *
 * Runs fully offline. No provider is contacted; only the price sheet is read.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-cost-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

// One million of each token makes the arithmetic checkable by eye: the cost in
// currency equals the per-million rate.
const MTOK = { inputTokens: 1_000_000, outputTokens: 1_000_000 };

let meter;

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    meter = await import('../src/economics/meter.js');
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('an unmeasured cost is never reported as zero', () => {
    test('a model absent from the price sheet yields null with a reason', async () => {
        const r = await meter.costOf('gemini', 'some-unreleased-model', MTOK);

        expect(r.measured).toBe(false);
        expect(r.cost).toBeNull();
        // Not 0, not undefined, not NaN. Each of those would survive arithmetic
        // and silently understate a total.
        expect(r.cost).not.toBe(0);
        expect(r.reason).toMatch(/not on the price sheet/i);
    });

    test('an unknown provider yields null with a reason', async () => {
        const r = await meter.costOf('some-new-provider', 'whatever', MTOK);
        expect(r.measured).toBe(false);
        expect(r.cost).toBeNull();
        expect(r.reason).toMatch(/no prices on the sheet/i);
    });

    test('a call with no usage metadata is unmeasured, not free', async () => {
        // Providers omit usage on blocked or streamed responses. The call still
        // happened and still cost money; what is missing is the measurement.
        const r = await meter.costOf('gemini', 'gemini-2.5-pro', null);
        expect(r.measured).toBe(false);
        expect(r.cost).toBeNull();
        expect(r.reason).toMatch(/no token usage/i);
    });

    test('unmeasured costs display as "not priced", never as a currency figure', async () => {
        const r = await meter.costOf('gemini', 'some-unreleased-model', MTOK);
        expect(meter.formatCost(r)).toBe('not priced');
        expect(meter.formatCost(r)).not.toMatch(/0\.0/);
    });

    test('local execution is a MEASURED zero, and is distinguishable from unpriced', async () => {
        const local = await meter.costOf('local', 'llama3.2:1b', MTOK);
        const unpriced = await meter.costOf('gemini', 'not-a-model', MTOK);

        expect(local.measured).toBe(true);
        expect(local.cost).toBe(0);
        expect(unpriced.measured).toBe(false);

        // The pair that must never be confused: same apparent cheapness, entirely
        // different epistemic status.
        expect(meter.formatCost(local)).not.toBe(meter.formatCost(unpriced));
    });
});

describe('prices are data, and the sheet date travels with the figure', () => {
    test('a listed model prices at the sheet rate', async () => {
        const r = await meter.costOf('gemini', 'gemini-2.5-pro', MTOK);
        expect(r.measured).toBe(true);
        // 1.25 in + 10.00 out per million.
        expect(r.cost).toBeCloseTo(11.25, 6);
    });

    test('every measured figure carries the price-sheet date it came from', async () => {
        const sheet = await meter.loadPriceSheet();
        const r = await meter.costOf('gemini', 'gemini-2.5-pro', MTOK);
        expect(typeof sheet.asOf).toBe('string');
        expect(r.asOf).toBe(sheet.asOf);
    });

    test('sheet age is computable, so staleness can be disclosed', async () => {
        const sheet = await meter.loadPriceSheet();
        expect(typeof meter.priceSheetAgeDays(sheet)).toBe('number');
        expect(meter.priceSheetAgeDays({ asOf: null })).toBeNull();
        expect(meter.priceSheetAgeDays(null)).toBeNull();
    });
});

describe('versioned model names are matched without overbilling', () => {
    test('a dated suffix prices from its base entry, and says so', async () => {
        // Providers append release dates to model strings. Refusing to match them
        // would mark most real traffic unpriced; matching silently would hide that
        // an approximation was used.
        const r = await meter.costOf('anthropic', 'claude-sonnet-4-5-20250929', MTOK);
        expect(r.measured).toBe(true);
        expect(r.cost).toBeCloseTo(18.0, 6);
        expect(r.reason).toMatch(/priced using/i);
    });

    test('longest-prefix matching: gpt-4o-mini is not billed at gpt-4o rates', async () => {
        // The specific trap in prefix matching. `gpt-4o-mini` starts with `gpt-4o`,
        // so a first-match implementation bills it at roughly 16x its real rate and
        // the operator has no way to see that from the total.
        const mini = await meter.costOf('openai', 'gpt-4o-mini', MTOK);
        const full = await meter.costOf('openai', 'gpt-4o', MTOK);

        expect(mini.cost).toBeCloseTo(0.75, 6);
        expect(full.cost).toBeCloseTo(12.5, 6);
        expect(mini.cost).toBeLessThan(full.cost);
    });
});

describe('spend is attributed, and totals disclose what they exclude', () => {
    test('a metered call is recorded with its attribution', async () => {
        const priced = await meter.recordSpend({
            traceId: 'trace-cost-1',
            pillar: 'PATH',
            provider: 'gemini',
            model: 'gemini-2.5-pro',
            usage: { inputTokens: 1000, outputTokens: 500 },
            purpose: 'routing',
        });

        expect(priced.measured).toBe(true);

        const spend = await meter.spendSince(Date.now() - 60_000);
        expect(spend.found).toBe(true);
        expect(spend.measuredCalls).toBeGreaterThan(0);
        expect(Object.keys(spend.byPillar)).toContain('PATH');
        expect(Object.keys(spend.byModel)).toContain('gemini:gemini-2.5-pro');
    });

    test('unpriced calls are counted separately, not folded into the total', async () => {
        const before = await meter.spendSince(Date.now() - 60_000);

        await meter.recordSpend({
            traceId: 'trace-cost-2',
            pillar: 'FORGE',
            provider: 'gemini',
            model: 'model-with-no-price',
            usage: { inputTokens: 9_000_000, outputTokens: 9_000_000 },
            purpose: 'generation',
        });

        const after = await meter.spendSince(Date.now() - 60_000);

        // A very large unpriced call must not move the total by a penny...
        expect(after.total).toBeCloseTo(before.total, 6);
        // ...and must not vanish either. Silently dropping it would present an
        // understated total as complete.
        expect(after.unpricedCalls).toBe(before.unpricedCalls + 1);
    });

    test('metering never throws, whatever it is handed', async () => {
        // A metering failure must not take down the call it was measuring. Phase 0
        // is observation; observation that can break execution is not worth having.
        await expect(
            meter.recordSpend({ provider: undefined, model: undefined, usage: 'nonsense' }),
        ).resolves.toBeDefined();
    });
});
