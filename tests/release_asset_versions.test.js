/**
 * tests/release_asset_versions.test.js
 * ------------------------------------
 * A new release artefact must not retrospectively fail every old release.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 *
 * `check-release-assets.js` derives the expected asset list from the checklist's
 * `gh release create` block. That is right — one source of truth, and the block
 * is what a human follows — but it made the list TIMELESS. Adding a ninth
 * artefact would have failed all 22 published releases, because **2.1.0 does not
 * carry a file invented in 2026-09-19 and never will.**
 *
 * The cost of not solving it was concrete: `docs/EVALUATE.md` promised a
 * two-minute evaluation and opened with `docker compose up --build` / `npm ci`,
 * both of which need a source checkout **nobody outside this project has** —
 * `docs/CLAIMS.md` says so itself. The page could not be followed by the reader
 * it was written for, and the reason it stayed that way was that shipping the fix
 * would have turned the archive red.
 *
 * So `INTRODUCED_IN` records when each artefact first shipped. This file holds
 * the two halves together: the map and the block must agree, and the boundary
 * must be exactly where it says it is.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { assetAppliesTo, INTRODUCED_IN } from '../scripts/check-release-assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let checklist;
let signer;
beforeAll(async () => {
    checklist = await fs.readFile(path.join(ROOT, 'docs', 'RELEASE-CHECKLIST.md'), 'utf8');
    signer = await fs.readFile(path.join(ROOT, 'scripts', 'release-sign.js'), 'utf8');
});

describe('the boundary is where it says it is', () => {
    test('evaluate.mjs is expected from 2.10.5 and not before', () => {
        expect(assetAppliesTo('evaluate.mjs', '2.10.4')).toBe(false);
        expect(assetAppliesTo('evaluate.mjs', '2.10.5')).toBe(true);
        expect(assetAppliesTo('evaluate.mjs', '2.11.0')).toBe(true);
        expect(assetAppliesTo('evaluate.mjs', '3.0.0')).toBe(true);
        // The oldest release in the archive, which is the case that mattered.
        expect(assetAppliesTo('evaluate.mjs', '2.1.0')).toBe(false);
    });

    test('an artefact not in the map is expected of every release', () => {
        for (const tag of ['2.1.0', '2.5.1', '2.10.4', '9.9.9']) {
            expect(assetAppliesTo('verify-release.cjs', tag)).toBe(true);
            expect(assetAppliesTo('SHA256SUMS.txt', tag)).toBe(true);
        }
    });

    test('an unparseable tag keeps the expectation rather than dropping it', () => {
        // Dropping an expectation is the failure direction that passes silently,
        // so a tag this cannot read must not be a way to lose a required file.
        expect(assetAppliesTo('evaluate.mjs', 'nightly')).toBe(true);
    });
});

describe('the map and the checklist cannot drift apart', () => {
    test('every artefact in the map is actually in the upload block', () => {
        // A stale entry would silently excuse an artefact nobody uploads any more
        // — the suppression-outliving-its-cause pattern, one file over.
        const block = checklist.match(/gh release create[\s\S]*?```/)?.[0] ?? '';
        expect(block).toMatch(/gh release create/);
        for (const name of Object.keys(INTRODUCED_IN)) {
            expect(block).toContain(name);
        }
    });

    test('the checklist explains the rule, because a human follows it', () => {
        expect(checklist).toMatch(/INTRODUCED_IN/);
        expect(checklist).toMatch(/version-aware/i);
    });
});

describe('what the checklist names, the signer actually produces', () => {
    test('release-sign.js copies evaluate.mjs into dist', () => {
        // The list and the thing that fills it are different files, and the list
        // passing says nothing about the artefact existing. This is the half that
        // would otherwise be discovered by `gh release create` failing at upload.
        expect(signer).toMatch(/evaluate\.mjs/);
        expect(signer).toMatch(/copyFile\(\s*\n?\s*path\.join\(ROOT, 'scripts', 'evaluate\.mjs'\)/);
    });

    test('the probe it ships imports nothing, so it runs from an unzipped folder', async () => {
        // It is copied out of the repository and run somewhere with no
        // node_modules and no package.json. An import would make it fail there
        // and only there — the same trap `.cjs` on the verifier exists for.
        const probe = await fs.readFile(path.join(ROOT, 'scripts', 'evaluate.mjs'), 'utf8');
        expect(probe).not.toMatch(/^\s*import\s/m);
        expect(probe).not.toMatch(/\brequire\s*\(/);
    });
});
