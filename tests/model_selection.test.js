/**
 * tests/model_selection.test.js
 * ------------------------------
 * Acceptance suite for automatic cloud model selection.
 *
 * WHY THIS EXISTS
 * CAIRN shipped `gemini-1.5-flash` as a hardcoded default. Google withdrew it from
 * generateContent and every routing call 404'd on every install, reported to the
 * user as "the cloud provider could not be reached" — false in a way that cost most
 * of a day to unpick. Replacing the constant with a newer one only resets the clock
 * on the same failure.
 *
 * So the model is now chosen from what the key can actually reach, and these tests
 * pin the ranking rules. Each of them encodes a decision that a naive
 * "pick the highest number" would get wrong, and every one of those mistakes looks
 * correct until the day it doesn't.
 */

import { rankModels, compareVersions, selectBestModel, parseModelName } from '../src/utils/modelSelection.js';

const top = (list, opts = { prefer: 'flash' }) => rankModels(list, opts)[0];

describe('version comparison is numeric, not lexical', () => {
    test('3.10 outranks 3.6', () => {
        // The trap: as strings, "3.10" < "3.6". A string sort looks right for years
        // and then silently starts choosing the OLDER model at the first x.10.
        expect('3.10' < '3.6').toBe(true);
        expect(compareVersions([3, 10], [3, 6])).toBeLessThan(0);
        expect(top(['gemini-3.6-flash', 'gemini-3.10-flash'])).toBe('gemini-3.10-flash');
    });

    test('major bumps outrank minor ones', () => {
        expect(top(['gemini-3.9-flash', 'gemini-4.0-flash'])).toBe('gemini-4.0-flash');
    });
});

describe('newer generation beats older, including across lite variants', () => {
    test('3.6 flash beats 3.5 flash-lite', () => {
        expect(top(['gemini-3.5-flash-lite', 'gemini-3.6-flash'])).toBe('gemini-3.6-flash');
    });

    test('at the SAME version, full beats lite', () => {
        expect(top(['gemini-3.6-flash-lite', 'gemini-3.6-flash'])).toBe('gemini-3.6-flash');
    });

    test('version outranks the lite distinction — a stated trade-off', () => {
        // Newer-generation lite is preferred over older-generation full, because
        // this model does short JSON classification rather than long-form
        // reasoning. This is a judgement, not a fact; it is pinned here so that
        // reversing it has to be deliberate rather than accidental.
        expect(top(['gemini-3.5-flash', 'gemini-3.6-flash-lite'])).toBe('gemini-3.6-flash-lite');
    });
});

describe('stability is preferred over novelty', () => {
    test('a higher-numbered preview does NOT win', () => {
        // Preview and experimental builds usually carry the highest version, so
        // "newest" on its own reliably selects the least stable thing available —
        // the opposite of a sane default.
        const list = ['gemini-3.6-flash', 'gemini-3.7-flash-preview', 'gemini-3.7-flash-exp'];
        expect(top(list)).toBe('gemini-3.6-flash');
    });

    test('previews are selectable when explicitly allowed', () => {
        const list = ['gemini-3.6-flash', 'gemini-3.7-flash-preview'];
        expect(top(list, { prefer: 'flash', allowPreview: true })).toBe('gemini-3.7-flash-preview');
    });

    test('the unsuffixed alias beats a pinned revision', () => {
        // "gemini-2.0-flash" tracks the current build; "-001" is frozen and will be
        // retired while the alias keeps working. Preferring the higher number picks
        // the option with the shorter remaining life.
        const ranked = rankModels(['gemini-2.0-flash-001', 'gemini-2.0-flash']);
        expect(ranked[0]).toBe('gemini-2.0-flash');
    });
});

describe('only models that can do the job are considered', () => {
    test('embedding, imagen and tuning entries are excluded', () => {
        const ranked = rankModels([
            'text-embedding-004',
            'imagen-3.0-generate-002',
            'gemini-2.5-flash',
            'gemini-1.5-pro-tuning',
        ]);
        expect(ranked).toEqual(['gemini-2.5-flash']);
    });

    test('tier preference is a default, not a verdict', () => {
        const list = ['gemini-3.6-flash', 'gemini-3.6-pro'];
        // Flash for routing: short, frequent, cheap. Pro remains one parameter away.
        expect(top(list, { prefer: 'flash' })).toBe('gemini-3.6-flash');
        expect(top(list, { prefer: 'pro' })).toBe('gemini-3.6-pro');
    });
});

describe('selection is verified, never assumed', () => {
    const LIST = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];

    test('takes the top candidate when it genuinely answers', async () => {
        const res = await selectBestModel(LIST, async () => ({ ok: true }));
        expect(res.model).toBe('gemini-2.5-flash');
        expect(res.reason).toMatch(/confirmed by a live request/);
    });

    test('falls through when the top candidate 404s', async () => {
        // Exactly what happened in production: the model was listed, and still
        // refused generateContent. Listing is not proof.
        const res = await selectBestModel(LIST, async (m) => ({
            ok: m !== 'gemini-2.5-flash',
            reason: '404 not found',
        }));
        expect(res.model).toBe('gemini-2.5-flash-lite');
        expect(res.tried[0]).toMatchObject({ model: 'gemini-2.5-flash', ok: false });
        expect(res.reason).toMatch(/higher-ranked option/);
    });

    test('returns null rather than guessing when nothing answers', async () => {
        const res = await selectBestModel(LIST, async () => ({ ok: false, reason: 'dead' }));
        expect(res.model).toBeNull();
        // Bounded: three failures means something systemic, and walking the whole
        // list to discover that is neither fast nor free.
        expect(res.tried).toHaveLength(3);
    });

    test('an empty listing is reported honestly', async () => {
        const res = await selectBestModel([], async () => ({ ok: true }));
        expect(res.model).toBeNull();
        expect(res.reason).toMatch(/No usable models/);
    });
});

describe('name parsing', () => {
    test('extracts version, tier and flags', () => {
        expect(parseModelName('gemini-2.5-flash-lite')).toMatchObject({
            version: [2, 5],
            tier: 'flash',
            isLite: true,
            isPreview: false,
        });
        expect(parseModelName('gemini-3.0-pro-exp')).toMatchObject({
            version: [3, 0],
            tier: 'pro',
            isPreview: true,
        });
    });
});
