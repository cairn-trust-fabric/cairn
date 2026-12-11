/**
 * tests/readme_version.test.js
 * ----------------------------
 * The README names the version this repository actually is.
 *
 * ── WHY THIS EXISTS (2026-09-19) ────────────────────────────────────────────
 *
 * The first outside review opened the README and read:
 *
 *     # CAIRN Trust Fabric (v2.1.0)
 *
 * against a product that is 2.10.6 in `package.json`, in `dist/`, and in every
 * git tag. **Nine releases stale on line 1 of the first file anyone opens.**
 *
 * It drifted because nothing read it. `scripts/check-version-surfaces.js`
 * checks five PUBLISHED surfaces, and the README it fetches over `RAW` is the
 * DISTRIBUTION repository's, not this one. So the file a developer, an
 * evaluator or a reviewer lands on first was the one surface carrying a version
 * with no gate behind it.
 *
 * Correcting the number alone would have restarted the same clock at 2.10.7,
 * which is the defect this project keeps recording: a rule stated and not
 * enforced. So the number is now derived from `package.json` by a test rather
 * than remembered by a person.
 *
 * It asserts the version is CORRECT rather than merely present, because
 * "present" was true the whole time it was wrong.
 */

import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';

const README = fileURLToPath(new URL('../README.md', import.meta.url));
const PKG = fileURLToPath(new URL('../package.json', import.meta.url));

describe('the README names this version', () => {
    let firstLine;
    let version;

    beforeAll(async () => {
        firstLine = (await readFile(README, 'utf8')).split('\n')[0];
        version = JSON.parse(await readFile(PKG, 'utf8')).version;
    });

    test('package.json carries a version at all, so the comparison is not vacuous', () => {
        expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    });

    test('THE PROPERTY: the title names the version in package.json', () => {
        expect(firstLine).toContain(`v${version}`);
    });

    test('and it names exactly one version, so a stale one cannot hide beside it', () => {
        // `(v2.1.0)` sitting next to a correct one would satisfy a "contains"
        // check while still being wrong on the line somebody reads.
        const found = firstLine.match(/v\d+\.\d+\.\d+/g) || [];
        expect(found).toEqual([`v${version}`]);
    });
});
