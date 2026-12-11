/**
 * tests/setup_wizard_strings.test.js
 * ----------------------------------
 * The wizard's own sentences, and the one function that renders the tile which
 * had two copies.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 *
 * Walking the Setup wizard on 2026-09-18 — the first time anyone had — produced
 * four defects in three screens, and not one of them was reachable by any check
 * in the tree. `check-site-claims.js` held five surfaces to `docs/CLAIMS.md` and
 * every one was marketing; `readable()` strips `<script>`, and this wizard is a
 * single-file app whose every sentence lives in a template literal inside one.
 *
 * The sixth surface (`npm run check:ui`) now reads that prose and two new rules
 * govern it. This file holds the two things a rule cannot:
 *
 *  1. **The accelerator tile is ONE function.** The `nullGB` defect was not a
 *     wrong sentence, it was a second copy of a correct decision: step 1 guarded
 *     `vramGB` with `Number.isFinite` and step 3 re-typed the interpolation
 *     without the guard. A machine with no accelerator read "None" on one screen
 *     and the literal string "nullGB" on the next. `src/version.js` states the
 *     rule that broke: *null means "not recorded" and must never be rendered as
 *     a value.*
 *
 *  2. **The claims rules are actually applied to this file**, so the surface
 *     cannot be quietly dropped from `CLAIM_SURFACES` or the dispatch.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { scanDocument, readableAppUi, CLAIM_SURFACES } from '../scripts/check-site-claims.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WIZARD = path.join(ROOT, 'public', 'setup.html');

let html;
beforeAll(async () => {
    html = await fs.readFile(WIZARD, 'utf8');
});

describe('the accelerator tile is one decision, not two', () => {
    test('there is exactly one place that decides what the tile shows', () => {
        const declarations = html.match(/function acceleratorTile\s*\(/g) || [];
        expect(declarations).toHaveLength(1);
    });

    test('no template interpolates vramGB outside the finite guard', () => {
        // THE REGRESSION. `${profile.vramGB}GB` with no finite check is exactly
        // what rendered "nullGB" on step 3 in 2.10.2.
        expect(html).not.toMatch(/\$\{\s*profile\.vramGB\s*\}/);

        // The one remaining interpolation must sit inside acceleratorTile, and
        // that function must test the value before rendering it. Asserted by
        // containment rather than by a lookahead: the guard comes BEFORE the
        // interpolation, which is why the first version of this test failed
        // against correct code.
        const fn = html.slice(html.indexOf('function acceleratorTile'));
        const body = fn.slice(0, fn.indexOf('\n            }') + 1);
        const interpolations = html.match(/\$\{\s*\w+\.vramGB\s*\}/g) || [];
        expect(interpolations).toHaveLength(1);
        expect(body).toMatch(/Number\.isFinite\(/);
        expect(body).toMatch(/\$\{\s*p\.vramGB\s*\}/);
    });

    test('both hardware strips call the shared function', () => {
        const calls = html.match(/acceleratorTile\s*\(/g) || [];
        // One declaration plus at least one call from each strip.
        expect(calls.length).toBeGreaterThanOrEqual(3);
    });

    test('it is declared where both strips can see it', () => {
        // Nested inside renderHwCard, the step-3 strip would throw a
        // ReferenceError — the same class of defect as the missing `os` import
        // this sitting also fixed. Assert it is a sibling, not a child.
        const decl = html.indexOf('function acceleratorTile');
        const renderHwCard = html.indexOf('function renderHwCard');
        expect(decl).toBeGreaterThan(-1);
        expect(renderHwCard).toBeGreaterThan(-1);
        expect(decl).toBeLessThan(renderHwCard);
    });
});

describe('the wizard says only what the register supports', () => {
    test('the claims rules run over it and it passes', () => {
        const hits = scanDocument('public/setup.html', html);
        expect(hits.map((h) => `${h.rule}: ${h.matched}`)).toEqual([]);
    });

    test('the reader actually reads it, so a pass is not vacuous', () => {
        // §56.4 — a documented check printed ALL LIBRARIES RESOLVED over an empty
        // container. A pass here must mean prose was extracted from inside the
        // <script>, not that the reader found nothing to object to.
        const text = readableAppUi(html);
        expect(text.length).toBeGreaterThan(2000);
        expect(text).toMatch(/Offline Mode/i);
        expect(text).toMatch(/prerequisite|Prerequisite/);
    });

    test('the four sentences the walk found are gone', () => {
        const text = readableAppUi(html);
        expect(text).not.toMatch(/never transmitted externally/i);
        expect(text).not.toMatch(/3-model local fleet/i);
        // Gemini may still be credited, but only where a key was actually given.
        expect(html).toMatch(/state\.offlineMode\s*\?/);
    });

    test('the product UI is a declared surface, so it cannot be dropped silently', () => {
        const ids = CLAIM_SURFACES.map((s) => s.id);
        expect(ids).toContain('product-ui');
        const surface = CLAIM_SURFACES.find((s) => s.id === 'product-ui');
        // It lives in THIS repository, so a change to it must trigger the
        // workflow that reads it — the reason docs/user carries one too.
        expect(surface.triggerPath).toBe('public/**');
    });
});

/**
 * ── THE 2.10.9 WALK (HANDOVER §148.4) ──────────────────────────────────────
 *
 * Two findings on a clean Windows Sandbox in Offline Mode:
 *
 *  - Step 4 said the baseline model was "Always Installed" and ensured CAIRN
 *    could operate "immediately after setup", with "guaranteed operation" in the
 *    step description — while step 1 had just reported Ollama MISSING and step 6
 *    went on to report that same model's download failed. One panel
 *    contradicting another is the class no claims rule catches, so it is held
 *    here: the banner must consult step 1's result.
 *
 *  - The CPU cell was a label over a blank: the sandbox reported an empty brand
 *    and both hardware strips printed it raw.
 */
describe('step 4 does not promise what step 1 has just ruled out', () => {
    test('the unconditional promises are gone from what a person reads', () => {
        const text = readableAppUi(html);
        expect(text).not.toMatch(/Always Installed/i);
        expect(text).not.toMatch(/guaranteed operation/i);
        expect(text).not.toMatch(/immediately after setup/i);
    });

    test('the baseline banner consults the same Ollama check as step 1', () => {
        const banner = html.slice(html.indexOf('CAIRN Baseline Model'), html.indexOf('id="fleetCards"'));
        expect(banner).toMatch(/ollamaIsMissing\(\)/);
        expect(banner).toMatch(/Ollama was not found on this machine/);
        // And step 1 uses the same function, so the two cannot disagree.
        expect(html).toMatch(/const ollamaMissing = ollamaIsMissing\(data\.prereqs\)/);
        expect(html.match(/function ollamaIsMissing\(/g)).toHaveLength(1);
    });

    // The 2.10.13 walk: with Ollama missing, every card still said "Will
    // Download" beneath the banner saying nothing could be downloaded.
    test('a card never promises a download that Ollama is missing for', () => {
        const start = html.indexOf('function fleetCardStatus(');
        expect(start).toBeGreaterThan(-1);
        const src = html.slice(start, html.indexOf('\n            }\n', start) + 14);
        const fleetCardStatus = new Function(`${src}; return fleetCardStatus;`)();

        expect(fleetCardStatus(false, true).label).toBe('Needs Ollama');
        expect(fleetCardStatus(false, true).label).not.toMatch(/download/i);
        // POSITIVE CONTROLS: the other two states are unchanged.
        expect(fleetCardStatus(false, false).label).toBe('Will Download');
        expect(fleetCardStatus(true, true).label).toBe('Already Installed');
        expect(fleetCardStatus(true, false).label).toBe('Already Installed');
    });

    test('the cards ask the same Ollama check as the banner, and nothing else decides their label', () => {
        const cards = html.slice(html.indexOf('id="fleetCards"'), html.indexOf('id="feedbackSection"'));
        expect(cards).toMatch(/fleetCardStatus\([^;]*,\s*ollamaIsMissing\(\)\s*\)/);
        expect(cards).not.toMatch(/Will Download|Already Installed/);
        expect(html).toMatch(/\.status-unavailable\s*\{/);
    });
});

describe('the CPU cell never renders a blank as a value', () => {
    test('both hardware strips fall back to "not established"', () => {
        expect(html).not.toMatch(/>\$\{profile\.cpuBrand\}<\/div>/);
        expect(html.match(/\$\{profile\.cpuBrand \|\| 'not established'\}/g)).toHaveLength(2);
    });
});
