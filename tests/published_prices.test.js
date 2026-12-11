/**
 * tests/published_prices.test.js
 * -------------------------------
 * Reading providers' pricing pages without inventing a number.
 *
 * The fixtures in tests/fixtures/pricing/ are REAL page content captured on
 * 2026-08-09. Every hazard asserted below was found in them, not imagined:
 *
 *   - Google prints free and paid side by side: `| Input price | Free of charge
 *     | $1.50 |`. A parser taking the first cell reports every cloud call as
 *     FREE, and zero is a measurement — the exact distinction `costOf` exists to
 *     preserve.
 *   - Google publishes `### Standard` and `### Batch` per model at $1.50 and
 *     $0.75. Reading the wrong one is a silent 2x error.
 *   - Anthropic lists Claude Sonnet 5 TWICE — "$2/$10 through August 31, 2026"
 *     and "$3/$15 starting September 1, 2026". Correct today, wrong next month.
 *   - Google publishes `$0.039 per image` for an image model. The first version
 *     of this parser read that as a per-million-token rate: a plausible number,
 *     inside bounds, wrong by orders of magnitude. Bounds ask "is this sensible";
 *     the question was "is this the right KIND of number".
 *
 * Runs fully offline against the fixtures. No network.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_VAULT = path.join(os.tmpdir(), `cairn-prices-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

const fixture = (name) => fs.readFile(path.join(ROOT, 'tests/fixtures/pricing', name), 'utf8');

beforeAll(async () => {
    await fs.mkdir(TEST_VAULT, { recursive: true });
});
afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('The free tier column can never become a rate', () => {
    test('Google rates come from the paid column, never the free one', async () => {
        const { parseGemini } = await import('../src/economics/publishedPrices.js');
        const { rates } = parseGemini(await fixture('gemini.md'));
        const flash = rates.find((r) => r.displayName === 'Gemini 3.6 Flash');
        expect(flash).toBeDefined();
        // The page's free column for this model says "Free of charge".
        expect(flash.inPerMTok).toBe(1.5);
        expect(flash.outPerMTok).toBe(7.5);
    });

    test('zero is outside plausible bounds, so a free cell yields nothing', async () => {
        const { isPlausibleRate } = await import('../src/economics/publishedPrices.js');
        expect(isPlausibleRate(0)).toBe(false);
        // And a rate that IS real stays acceptable at both extremes.
        expect(isPlausibleRate(0.075)).toBe(true);
        expect(isPlausibleRate(75)).toBe(true);
    });

    test('no parsed rate is ever zero', async () => {
        const { parseGemini, parseAnthropic, parseOpenAI } =
            await import('../src/economics/publishedPrices.js');
        const all = [
            ...parseGemini(await fixture('gemini.md')).rates,
            ...parseAnthropic(await fixture('anthropic.md')).rates,
            ...parseOpenAI(await fixture('openai.md')).rates,
        ];
        expect(all.length).toBeGreaterThan(5);
        for (const r of all) {
            expect({ m: r.displayName || r.modelId, in: r.inPerMTok > 0, out: r.outPerMTok > 0 }).toEqual({
                m: r.displayName || r.modelId,
                in: true,
                out: true,
            });
        }
    });
});

describe('A rate in the wrong unit is refused, not converted', () => {
    test('"$0.039 per image" does not become a token rate', async () => {
        const { parseGemini } = await import('../src/economics/publishedPrices.js');
        const md = [
            '## Test Image Model',
            '### Standard',
            '|  | Free Tier | Paid Tier, per 1M tokens in USD |',
            '| --- | --- | --- |',
            '| Input price | Not available | $0.30 (text / image) |',
            '| Output price | Not available | $0.039 per image\\* |',
        ].join('\n');
        const { rates, unparsed } = parseGemini(md);
        expect(rates).toEqual([]);
        expect(unparsed[0].reason).toMatch(/outside plausible bounds or absent/);
    });

    test('per-search and per-hour cells are refused too', async () => {
        const { parseGemini } = await import('../src/economics/publishedPrices.js');
        const md = [
            '## Test Model',
            '### Standard',
            '|  | Free Tier | Paid Tier, per 1M tokens in USD |',
            '| --- | --- | --- |',
            '| Input price | Not available | $14 per 1,000 requests |',
            '| Output price | Not available | $1.00 / 1,000,000 tokens per hour |',
        ].join('\n');
        expect(parseGemini(md).rates).toEqual([]);
    });
});

describe('Batch tables are never read as standard rates', () => {
    test('Google batch prices do not appear', async () => {
        const { parseGemini } = await import('../src/economics/publishedPrices.js');
        const { rates } = parseGemini(await fixture('gemini.md'));
        const flash = rates.find((r) => r.displayName === 'Gemini 3.6 Flash');
        // The Batch section for this model publishes 0.75 / 3.75 — exactly half.
        expect(flash.inPerMTok).not.toBe(0.75);
        expect(flash.basis).toMatch(/Standard/);
    });

    test('Anthropic batch table is excluded entirely', async () => {
        const { parseAnthropic } = await import('../src/economics/publishedPrices.js');
        const { rates } = parseAnthropic(await fixture('anthropic.md'), { now: new Date('2026-08-09') });
        // Opus 5 is in both tables: $5/$25 standard, $2.50/$12.50 batch. One entry
        // only, and it is the standard one.
        const opus = rates.filter((r) => r.displayName === 'Claude Opus 5');
        expect(opus).toHaveLength(1);
        expect(opus[0].inPerMTok).toBe(5);
    });
});

describe('Date-qualified rows resolve against today, not against position', () => {
    test('before the cutover, the introductory rate applies', async () => {
        const { parseAnthropic } = await import('../src/economics/publishedPrices.js');
        const { rates } = parseAnthropic(await fixture('anthropic.md'), { now: new Date('2026-08-09') });
        const s5 = rates.filter((r) => r.displayName === 'Claude Sonnet 5');
        expect(s5).toHaveLength(1);
        expect([s5[0].inPerMTok, s5[0].outPerMTok]).toEqual([2, 10]);
    });

    test('after the cutover, the standard rate applies', async () => {
        const { parseAnthropic } = await import('../src/economics/publishedPrices.js');
        const { rates } = parseAnthropic(await fixture('anthropic.md'), { now: new Date('2026-09-15') });
        const s5 = rates.filter((r) => r.displayName === 'Claude Sonnet 5');
        expect(s5).toHaveLength(1);
        expect([s5[0].inPerMTok, s5[0].outPerMTok]).toEqual([3, 15]);
        // The date qualifier does not survive into the name.
        expect(s5[0].displayName).not.toMatch(/starting|through/);
    });
});

describe('A model binding CAIRN is unsure of says so', () => {
    test('an API id published on the page is confident', async () => {
        const { suggestModelId } = await import('../src/economics/priceWatch.js');
        const r = suggestModelId({ modelId: 'gpt-5.6-sol' });
        expect(r).toMatchObject({ modelId: 'gpt-5.6-sol', confident: true });
    });

    test('a marketing name is a suggestion, not a binding', async () => {
        // Attaching a real price to the WRONG model is worse than having no
        // price: it looks correct until the invoice.
        const { suggestModelId } = await import('../src/economics/priceWatch.js');
        const r = suggestModelId({ displayName: 'Claude Opus 5' }, []);
        expect(r.modelId).toBe('claude-opus-5');
        expect(r.confident).toBe(false);
        expect(r.basis).toMatch(/does not print API ids/);
    });

    test('matching a model already on the sheet is confident', async () => {
        const { suggestModelId } = await import('../src/economics/priceWatch.js');
        const r = suggestModelId({ displayName: 'Gemini 2.5 Pro' }, ['gemini-2.5-pro']);
        expect(r).toMatchObject({ modelId: 'gemini-2.5-pro', confident: true });
    });
});

describe('The watcher proposes and never writes', () => {
    const fakeFetch = (files) => async (url) => ({
        ok: true,
        text: async () => fs.readFile(path.join(ROOT, 'tests/fixtures/pricing', files(url)), 'utf8'),
    });
    const route = (url) =>
        url.includes('ai.google') ? 'gemini.md' : url.includes('claude.com') ? 'anthropic.md' : 'openai.md';

    test('a check produces proposals and touches no price sheet', async () => {
        const { checkPublishedPrices } = await import('../src/economics/priceWatch.js');
        const before = await fs.readFile(path.join(ROOT, 'src/economics/pricing.json'), 'utf8');

        const report = await checkPublishedPrices({
            now: new Date('2026-08-09'),
            fetchImpl: fakeFetch(route),
        });
        expect(report.proposals.length).toBeGreaterThan(0);

        // The bundled sheet is byte-identical, and no vault sheet was created.
        expect(await fs.readFile(path.join(ROOT, 'src/economics/pricing.json'), 'utf8')).toBe(before);
        await expect(fs.access(path.join(TEST_VAULT, 'pricing.json'))).rejects.toThrow();
    });

    test('the model missing from the sheet is the one it finds', async () => {
        // The actual complaint: gemini-3.6-flash is what the operator runs and it
        // is not on the 2026-08-04 sheet, so every call reported no cost.
        const { checkPublishedPrices } = await import('../src/economics/priceWatch.js');
        const report = await checkPublishedPrices({
            now: new Date('2026-08-09'),
            fetchImpl: fakeFetch(route),
        });
        const flash = report.proposals.find((p) => p.modelId === 'gemini-3.6-flash');
        expect(flash).toBeDefined();
        expect(flash.kind).toBe('new');
        expect(flash.proposed).toEqual({ inPerMTok: 1.5, outPerMTok: 7.5 });
        expect(flash.sourceUrl).toMatch(/ai\.google\.dev/);
    });

    test('a source that cannot be read is reported, not skipped', async () => {
        // An unreachable page and a page with no changes must not look the same.
        const { checkPublishedPrices } = await import('../src/economics/priceWatch.js');
        const report = await checkPublishedPrices({
            now: new Date('2026-08-09'),
            fetchImpl: async () => ({ ok: false, status: 503 }),
        });
        expect(report.proposals).toEqual([]);
        expect(report.sources.every((s) => !s.ok)).toBe(true);
        expect(report.sources[0].reason).toMatch(/HTTP 503/);
    });

    test('a page that parses to nothing is a broken parser, not a free provider', async () => {
        const { fetchPublishedPrices } = await import('../src/economics/publishedPrices.js');
        const r = await fetchPublishedPrices('gemini', {
            fetchImpl: async () => ({ ok: true, text: async () => 'x'.repeat(2000) }),
        });
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/layout has probably changed/);
    });

    test('accepting writes the vault sheet with provenance, and only that rate', async () => {
        const { checkPublishedPrices, writeProposals, acceptProposal } =
            await import('../src/economics/priceWatch.js');
        const report = await checkPublishedPrices({
            now: new Date('2026-08-09'),
            fetchImpl: fakeFetch(route),
        });
        await writeProposals(report);

        const r = await acceptProposal(
            { provider: 'gemini', modelId: 'gemini-3.6-flash' },
            { now: new Date('2026-08-09') },
        );
        expect(r.accepted).toBe(true);

        const sheet = JSON.parse(await fs.readFile(path.join(TEST_VAULT, 'pricing.json'), 'utf8'));
        expect(sheet.providers.gemini['gemini-3.6-flash']).toMatchObject({
            inPerMTok: 1.5,
            outPerMTok: 7.5,
            source: 'published',
        });
        // Provenance travels with the rate, so a later reader can tell a
        // published figure from a typed one from an LLM-discovered one.
        expect(sheet.providers.gemini['gemini-3.6-flash'].sourceUrl).toMatch(/ai\.google\.dev/);
        expect(sheet.asOf).toBe('2026-08-09');

        // Accepting one proposal does not accept the rest.
        const { readProposals } = await import('../src/economics/priceWatch.js');
        const left = await readProposals();
        expect(left.proposals.some((p) => p.modelId === 'gemini-3.6-flash')).toBe(false);
        expect(left.proposals.length).toBeGreaterThan(0);
    });
});

describe('The weekly cadence survives a restart', () => {
    test('the last-check time is written to the vault, not held in memory', async () => {
        // fleetAssessor's weekly cadence was broken by an in-memory timestamp
        // that reset on every restart, so "weekly" fired on nearly every boot.
        const src = await fs.readFile(path.join(ROOT, 'src/economics/priceWatch.js'), 'utf8');
        expect(src).toMatch(/price_watch_state\.json/);
        expect(src).toMatch(/VAULT_DIR/);

        const { recordCheck, shouldCheckNow } = await import('../src/economics/priceWatch.js');
        await recordCheck({ now: new Date('2026-08-09') });
        expect(await shouldCheckNow({ now: new Date('2026-08-11') })).toMatchObject({ due: false });
        expect(await shouldCheckNow({ now: new Date('2026-08-20') })).toMatchObject({ due: true });
    });

    test('no recorded check means due, rather than never', async () => {
        const { shouldCheckNow } = await import('../src/economics/priceWatch.js');
        await fs.rm(path.join(TEST_VAULT, 'price_watch_state.json'), { force: true });
        const r = await shouldCheckNow({ now: new Date('2026-08-09') });
        expect(r.due).toBe(true);
        expect(r.reason).toMatch(/no check has been recorded/);
    });
});

describe('Nothing here can write a price without a human', () => {
    test('no automatic path reaches the sheet', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src/economics/priceWatch.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        // The only writer of pricing.json is acceptProposal.
        const writers = [...code.matchAll(/writeFile\(\s*vaultSheetPath/g)];
        expect(writers).toHaveLength(1);
        const accept = code.slice(code.indexOf('export async function acceptProposal'));
        expect(accept).toContain('vaultSheetPath');
        // And the weekly job does not call it.
        const weekly = code.slice(code.indexOf('export async function runWeeklyPriceCheck'));
        expect(weekly).not.toContain('acceptProposal');
    });

    test('no tool exposes the price watcher to an agent', async () => {
        const defs = await fs.readFile(path.join(ROOT, 'tools/definitions.js'), 'utf8');
        const exec = await fs.readFile(path.join(ROOT, 'tools/executor.js'), 'utf8');
        for (const src of [defs, exec]) {
            expect(src).not.toMatch(/acceptProposal|priceWatch/);
        }
    });
});

describe('A rendered HTML pricing page still parses', () => {
    // ── FOUND BY AN OPERATOR ─────────────────────────────────────────────────
    // The panel reported "gemini pricing page could not be read: the page was
    // fetched but no rates could be parsed — the layout has probably changed."
    // Correct, honest, and true for an unknown length of time.
    //
    // The cause was not layout: Google's page now answers `text/html` to an
    // `Accept: text/markdown` request. 240 KB of HTML containing twelve pipe
    // characters, against parsers that read markdown tables. The fixture below
    // is a slice of the live page, captured 2026-08-12.
    //
    // Normalising rather than rewriting the parsers is deliberate — their value
    // is the four hazards they encode (free-tier columns, batch tables at half
    // price, date-qualified rows, per-image rates), and rewriting them against
    // HTML would put all four back in play to fix a transport change.
    let fixture;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
        fixture = await fs.readFile(path.join(DIR, 'gemini-pricing.html'), 'utf8');
    });

    test('rates parse out of the real HTML', async () => {
        const { htmlToPriceMarkdown, parseGemini } = await import('../src/economics/publishedPrices.js');
        const { rates } = parseGemini(htmlToPriceMarkdown(fixture));
        expect(rates.length).toBeGreaterThanOrEqual(3);
        const flash = rates.find((r) => r.modelId === 'gemini-3.6-flash');
        // The operator's configured model, unpriced since the sheet was written.
        expect(flash.inPerMTok).toBe(1.5);
        expect(flash.outPerMTok).toBe(7.5);
    });

    test('the paid column is taken, never the free-tier one', async () => {
        const { htmlToPriceMarkdown, parseGemini } = await import('../src/economics/publishedPrices.js');
        const md = htmlToPriceMarkdown(fixture);
        // The hazard the parsers were built for survives normalisation: every
        // row here reads "Free of charge" in the middle column.
        expect(md).toMatch(/Free of charge/);
        const { rates } = parseGemini(md);
        for (const r of rates) {
            expect(r.inPerMTok).toBeGreaterThan(0);
            expect(r.outPerMTok).toBeGreaterThan(0);
        }
    });

    test('a multi-line cell does not become two cells', async () => {
        const { htmlToPriceMarkdown } = await import('../src/economics/publishedPrices.js');
        // The context-caching cell carries "$0.15<br>$1.00 / 1,000,000 tokens per
        // hour (storage price)". Splitting on <br> would offer a storage price as
        // though it were a token price.
        const md = htmlToPriceMarkdown(fixture);
        const caching = md.split('\n').filter((l) => /Context caching price/.test(l));
        expect(caching.length).toBeGreaterThan(0);
        for (const line of caching) expect(line.split('|').length).toBeLessThanOrEqual(5);
    });

    test('the API id is read from the page, never inferred from the name', async () => {
        const { htmlToPriceMarkdown, parseGemini } = await import('../src/economics/publishedPrices.js');
        const { rates } = parseGemini(htmlToPriceMarkdown(fixture));
        // Published beside the heading, so this is a measurement. suggestModelId
        // exists precisely because turning "Gemini 3.6 Flash" into an id would
        // not be, and Anthropic's page still carries no ids at all.
        expect(rates.find((r) => r.displayName === 'Gemini 3.6 Flash').modelId).toBe('gemini-3.6-flash');
    });

    test('markdown input is returned untouched', async () => {
        const { htmlToPriceMarkdown } = await import('../src/economics/publishedPrices.js');
        // Applied unconditionally in the fetch path, so it must cost nothing on a
        // provider that still serves markdown.
        const md = '## Gemini 3.6 Flash\n### Standard\n| Input price | Free | $1.50 |';
        expect(htmlToPriceMarkdown(md)).toBe(md);
    });

    test('date-qualified promotional cells in Google tables parse accurately by date', async () => {
        const { parseGemini } = await import('../src/economics/publishedPrices.js');
        const md = [
            '## Gemini 3.6 Flash',
            '#id: gemini-3.6-flash',
            '### Standard',
            '|  | Free Tier | Paid Tier, per 1M tokens in USD |',
            '| --- | --- | --- |',
            '| Input price | Free of charge | $0.75 through December 31, 2026. $1.50 starting January 1, 2027. |',
            '| Output price (including thinking tokens) | Free of charge | $3.75 through December 31, 2026. $7.50 starting January 1, 2027. |',
        ].join('\n');

        const rate2026 = parseGemini(md, { now: new Date('2026-08-14') }).rates[0];
        expect(rate2026.inPerMTok).toBe(0.75);
        expect(rate2026.outPerMTok).toBe(3.75);
        expect(rate2026.modelId).toBe('gemini-3.6-flash');

        const rate2027 = parseGemini(md, { now: new Date('2027-01-15') }).rates[0];
        expect(rate2027.inPerMTok).toBe(1.5);
        expect(rate2027.outPerMTok).toBe(7.5);
    });

    test('Google HTML subtitles with italics/paragraphs extract API ID cleanly', async () => {
        const { htmlToPriceMarkdown, parseGemini } = await import('../src/economics/publishedPrices.js');
        const html = [
            '<h2>Gemini 3.6 Flash</h2>',
            '<p><i>gemini-3.6-flash</i></p>',
            '<h3>Standard</h3>',
            '<table>',
            '<tr><td>Input price</td><td>Free of charge</td><td>$0.75 through December 31, 2026. $1.50 starting January 1, 2027.</td></tr>',
            '<tr><td>Output price</td><td>Free of charge</td><td>$3.75 through December 31, 2026. $7.50 starting January 1, 2027.</td></tr>',
            '</table>',
        ].join('\n');

        const { rates } = parseGemini(htmlToPriceMarkdown(html), { now: new Date('2026-08-14') });
        expect(rates.length).toBe(1);
        expect(rates[0].modelId).toBe('gemini-3.6-flash');
        expect(rates[0].inPerMTok).toBe(0.75);
        expect(rates[0].outPerMTok).toBe(3.75);
    });
});
