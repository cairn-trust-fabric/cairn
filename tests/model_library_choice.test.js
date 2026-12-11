/**
 * tests/model_library_choice.test.js
 *
 * The model library recommends; it does not restrict.
 *
 * ── WHAT IT DID ────────────────────────────────────────────────────────────
 * `resolveModelForHost` returned a single `chosen` build, and the panel gave a
 * download control to that build ALONE. Every other build in the list was
 * greyed-out text reading "runs here" or an exclusion reason, with no way to
 * act on it.
 *
 * That turned guidance into permission. An operator with a second GPU arriving,
 * or staging a model for another machine, or wanting to compare a larger build
 * against the safe one, had no route — and none of those are CAIRN's call.
 *
 * The rule this pins: **the recommendation is a strong default and never a
 * gate.** Every build the panel lists must remain installable, with its own
 * consequence stated on its own row.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { resolveModelForHost } from '../src/fleet/modelAdvisor.js';
import { selectVariantForHost, PLACEMENT } from '../src/fleet/modelLibrary.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'ollama-muse-glimmer-tags.html');

/** A 10 GB card in a 24 GB machine — no build of a 30B dense model fits the GPU. */
const SMALL_CARD = {
    platformTags: ['nvidia'],
    vramGB: 10,
    systemMemoryGB: 24,
    headroomGB: 24,
    isUnifiedMemory: false,
    hostMeasured: true,
};

const BIG_BOX = {
    platformTags: ['nvidia'],
    vramGB: 80,
    systemMemoryGB: 128,
    headroomGB: 128,
    isUnifiedMemory: false,
    hostMeasured: true,
};

async function resolve(host) {
    const html = await fs.readFile(FIXTURE, 'utf8');
    const fetchImpl = async () => ({ ok: true, status: 200, text: async () => html });
    return resolveModelForHost('muse-glimmer', host, { fetchImpl });
}

describe('a recommendation is always offered', () => {
    test('when a build fits the GPU, it is both chosen and recommended', async () => {
        const r = await resolve(BIG_BOX);
        expect(r.chosen).not.toBeNull();
        expect(r.recommended.tag).toBe(r.chosen.tag);
    });

    test('when nothing fits the GPU, the smallest runnable build is still recommended', async () => {
        // The panel used to show only an error here and offer no control at all,
        // which on a 10 GB card meant every current dense model was uninstallable.
        const r = await resolve(SMALL_CARD);
        expect(r.chosen).toBeNull();
        expect(r.bestEffort).not.toBeNull();
        expect(r.recommended.tag).toBe(r.bestEffort.tag);
    });

    test('the recommendation carries the size the operator will actually download', async () => {
        const r = await resolve(SMALL_CARD);
        expect(typeof r.recommended.sizeGB).toBe('number');
        expect(r.recommended.sizeGB).toBeGreaterThan(0);
    });
});

describe('every build stays installable', () => {
    test('builds that do not fit are still returned, not filtered out', async () => {
        const r = await resolve(SMALL_CARD);
        expect(r.variants.length).toBeGreaterThan(5);
        // Including ones that exceed the machine entirely.
        expect(r.variants.some((v) => v.placement === PLACEMENT.TOO_LARGE)).toBe(true);
    });

    test('each build states its own consequence rather than being hidden', async () => {
        const r = await resolve(SMALL_CARD);
        for (const v of r.variants) {
            if (v.placement === PLACEMENT.GPU) continue;
            // A build that will not run well must say why, on its own row —
            // otherwise excluding it looks arbitrary and including it looks safe.
            expect(typeof v.reason === 'string' && v.reason.length > 0).toBe(true);
        }
    });

    test('a spilling build names the consequence, not just the shortfall', async () => {
        const r = await resolve(SMALL_CARD);
        const spill = r.variants.find((v) => v.placement === PLACEMENT.SPILL);
        expect(spill).toBeDefined();
        expect(spill.reason).toMatch(/CPU|dense|tokens per second/i);
    });
});

describe('context length is per build, not per model', () => {
    test('every variant carries its own context length', async () => {
        // It was a single value keyed to the chosen build, so selecting any other
        // build showed a window belonging to a different one.
        const r = await resolve(SMALL_CARD);
        expect(r.variants.every((v) => 'contextLength' in v)).toBe(true);
    });

    test('the top-level contextLength describes the recommendation', async () => {
        const r = await resolve(SMALL_CARD);
        const rec = r.variants.find((v) => v.tag === r.recommended.tag);
        expect(r.contextLength).toBe(rec.contextLength);
    });
});

describe('selectVariantForHost keeps the two states distinct', () => {
    const variants = [
        { tag: '30b-q4_K_M', sizeGB: 18 },
        { tag: '30b-q8_0', sizeGB: 31 },
    ];

    test('a best-effort offer is never presented as a clean fit', () => {
        const r = selectVariantForHost(variants, SMALL_CARD);
        // `chosen` stays null so nothing downstream treats this as a fit; the
        // offer travels separately and carries its reason.
        expect(r.chosen).toBeNull();
        expect(r.bestEffort).not.toBeNull();
        expect(r.reason).toMatch(/not recommended/i);
    });

    test('the smallest spilling build is offered, not the largest', () => {
        // "Largest that fits" is right when things fit. When nothing does, the
        // least-bad option is the smallest, not the most capable.
        const r = selectVariantForHost(variants, SMALL_CARD);
        expect(r.bestEffort.tag).toBe('30b-q4_K_M');
    });
});
