/**
 * tests/price_discovery.test.js
 * ------------------------------
 * Acceptance suite for automatic price discovery.
 *
 * WHAT THIS FEATURE IS. CAIRN knows the provider and model the operator
 * configured, and it has a cloud model with web grounding. So when a model is
 * missing from the price sheet it looks the rate up itself rather than asking.
 *
 * WHY IT IS DANGEROUS, AND WHAT THESE TESTS GUARD. A rate retrieved by a language
 * model is a CLAIM, not a measurement and not something the operator confirmed.
 * A model asked for a number will always produce one. Without bounds checking and
 * provenance this feature would be the most sophisticated fabrication path in the
 * codebase: an invented figure, rendered identically to a real one, in the surface
 * where a wrong number is most likely to be acted on.
 *
 * So the suite is mostly about the difference between a retrieved rate and a
 * confirmed one surviving all the way to the display, and about failure leaving
 * the model unpriced rather than guessed.
 *
 * Runs fully offline. No provider is contacted — the discovery query is exercised
 * only through its no-key path, and discovered rates are staged directly into the
 * sheet.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-pricedisc-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

const MTOK = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
const SHEET = () => path.join(TEST_VAULT, 'pricing.json');

let meter;
let discovery;

/** Stage a sheet and force the meter to re-read it. */
async function writeSheet(sheet) {
    await fs.writeFile(SHEET(), JSON.stringify(sheet, null, 2), 'utf8');
    await meter.loadPriceSheet({ force: true });
}

const baseSheet = () => ({
    asOf: '2026-08-04',
    currency: 'USD',
    providers: { gemini: { 'gemini-2.5-pro': { inPerMTok: 1.25, outPerMTok: 10.0 } } },
    discovered: {
        gemini: {
            'gemini-3.6-flash': {
                inPerMTok: 0.5,
                outPerMTok: 2.0,
                currency: 'USD',
                source: 'discovered',
                discoveredAt: '2026-08-04T10:00:00Z',
                sourceUrl: 'https://ai.google.dev/pricing',
                viaModel: 'gemini-3.6-flash',
            },
        },
    },
});

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    meter = await import('../src/economics/meter.js');
    discovery = await import('../src/economics/priceDiscovery.js');
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

beforeEach(async () => {
    await writeSheet(baseSheet());
});

describe('a discovered rate is never mistaken for a confirmed one', () => {
    test('a discovered rate prices the call and is labelled as discovered', async () => {
        const r = await meter.costOf('gemini', 'gemini-3.6-flash', MTOK);

        expect(r.measured).toBe(true);
        expect(r.cost).toBeCloseTo(2.5, 6);
        // The arithmetic is exact; the provenance is what differs.
        expect(r.rateSource).toBe('discovered');
        expect(r.reason).toMatch(/not operator-confirmed/i);
    });

    test('the citation travels with the figure', async () => {
        const r = await meter.costOf('gemini', 'gemini-3.6-flash', MTOK);
        // A retrieved rate the operator cannot check is worse than no rate: they
        // have a number and no way to falsify it.
        expect(r.sourceUrl).toBe('https://ai.google.dev/pricing');
    });

    test('the display distinguishes the two at a glance', async () => {
        const discovered = await meter.costOf('gemini', 'gemini-3.6-flash', MTOK);
        const confirmed = await meter.costOf('gemini', 'gemini-2.5-pro', MTOK);

        expect(meter.formatCost(discovered).endsWith('~')).toBe(true);
        expect(meter.formatCost(confirmed).endsWith('~')).toBe(false);
        expect(meter.formatCost(discovered)).not.toBe(meter.formatCost(confirmed));
    });

    test('an operator rate always wins over a discovered one for the same model', async () => {
        // Discovery fills gaps. It does not correct the operator, and it must not
        // silently replace a rate they set deliberately.
        const sheet = baseSheet();
        sheet.providers.gemini['gemini-3.6-flash'] = { inPerMTok: 9, outPerMTok: 9 };
        await writeSheet(sheet);

        const r = await meter.costOf('gemini', 'gemini-3.6-flash', MTOK);
        expect(r.cost).toBeCloseTo(18, 6);
        expect(r.rateSource).toBe('operator');
    });
});

describe('failure leaves a model unpriced, never guessed', () => {
    test('a model on neither sheet stays unpriced', async () => {
        const r = await meter.costOf('gemini', 'no-such-model-anywhere', MTOK);
        expect(r.measured).toBe(false);
        expect(r.cost).toBeNull();
    });

    test('discovery without an API key reports why and finds nothing', async () => {
        const r = await discovery.queryProviderPricing('gemini', 'anything', {
            apiKey: null,
            cloudModel: 'gemini-2.5-pro',
        });
        expect(r.found).toBe(false);
        expect(r.reason).toMatch(/no cloud API key/i);
    });

    test('discovery is skipped for a model that already has an operator rate', async () => {
        const r = await discovery.discoverAndPersist('gemini', 'gemini-2.5-pro', {
            apiKey: 'unused-because-it-should-not-get-that-far',
            cloudModel: 'gemini-2.5-pro',
        });
        expect(r.attempted).toBe(false);
        expect(r.reason).toMatch(/already priced/i);
    });

    test('a recent failed attempt is not retried immediately', async () => {
        // Without this, a wrong model string fires a paid, grounded cloud search on
        // every metered call — spending money to discover the price of spending
        // money.
        const sheet = baseSheet();
        sheet.discoveryFailures = {
            'gemini:ghost-model': { attemptedAt: new Date().toISOString(), reason: 'not found' },
        };
        await writeSheet(sheet);

        expect(discovery.attemptedRecently(sheet, 'gemini', 'ghost-model')).toBe(true);

        const r = await discovery.discoverAndPersist('gemini', 'ghost-model', {
            apiKey: 'should-not-be-used',
            cloudModel: 'gemini-2.5-pro',
        });
        expect(r.attempted).toBe(false);
        expect(r.reason).toMatch(/attempted recently/i);
    });

    test('an attempt from long ago is retried', async () => {
        const sheet = baseSheet();
        const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
        sheet.discoveryFailures = { 'gemini:stale-model': { attemptedAt: old, reason: 'not found' } };
        expect(discovery.attemptedRecently(sheet, 'gemini', 'stale-model')).toBe(false);
    });
});

describe('spend reporting exposes how much rests on retrieved rates', () => {
    test('calls priced from a discovered rate are counted separately', async () => {
        await meter.recordSpend({
            traceId: 'disc-1',
            pillar: 'PATH',
            provider: 'gemini',
            model: 'gemini-3.6-flash',
            usage: { inputTokens: 1000, outputTokens: 500 },
            purpose: 'routing',
        });
        await meter.recordSpend({
            traceId: 'disc-2',
            pillar: 'FORGE',
            provider: 'gemini',
            model: 'gemini-2.5-pro',
            usage: { inputTokens: 1000, outputTokens: 500 },
            purpose: 'generation',
        });

        const spend = await meter.spendSince(Date.now() - 60_000);

        expect(spend.measuredCalls).toBe(2);
        // A total that does not say how much of it rests on unverified rates
        // presents retrieved and confirmed inputs as equivalent.
        expect(spend.discoveredRateCalls).toBe(1);
    });
});

describe('platform correctness', () => {
    test('no source or test file builds a filesystem path from URL.pathname', async () => {
        // `new URL(import.meta.url).pathname` yields "/C:/Users/..." on Windows, so
        // every path derived from it is wrong — while working perfectly on Linux,
        // which is why it passes review and fails on the operator's machine. It has
        // now done exactly that once. `fileURLToPath` is the only correct form.
        const { fileURLToPath } = await import('url');
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

        const offenders = [];
        for (const dir of ['src/economics', 'tests']) {
            const full = path.join(root, dir);
            for (const entry of await fs.readdir(full)) {
                if (!entry.endsWith('.js')) continue;
                const text = await fs.readFile(path.join(full, entry), 'utf8');
                for (const line of text.split('\n')) {
                    if (/^\s*(\/\/|\*)/.test(line)) continue; // comments explain the trap
                    if (/new URL\(import\.meta\.url\)\.pathname/.test(line)) {
                        offenders.push(`${dir}/${entry}`);
                    }
                }
            }
        }

        expect(offenders).toEqual([]);
    });
});
