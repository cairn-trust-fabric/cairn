/**
 * tests/validation_page_hash.test.js
 * -----------------------------------
 * `check:releases` holds the distribution's validation/README.md to the release
 * it names. Found 2026-12-14: the page quoted 2.10.17's .deb SHA-256 through
 * 2.10.18 and 2.11.0, so a reader verifying a correct download got a mismatch.
 */

import { validationPageProblems } from '../scripts/check-site-claims.js';

const H1 = 'c9811551c0f70340c00143ced683f7aaa8860995e8f446ebc5f9fa1a1ee59980';
const H2 = '41b01538235e914d606148d1388b40f41aee0103d85b6f0beccfce2d0fe2b59f';

const page = (version, hash) =>
    `**Written:** 2026-09-16 · **Revised:** 2026-12-14 · **Applies to:** CAIRN Trust Fabric ${version}\n\n` +
    `The \`.deb\` used for the published result below has SHA-256\n\`${hash}\`.\n`;
const sums = (version, hash) =>
    `d713fd925575fd8e8f0877db55b810ceb6504f09bc3966e74ed756b0c1c670c0  CAIRN-Trust-Fabric-${version}.AppImage\n` +
    `${hash}  cairn-trust-fabric_${version}_amd64.deb\n`;

test("a page quoting its release's .deb hash holds", () => {
    expect(
        validationPageProblems({ readme: page('2.11.0', H1), latestTag: '2.11.0', sums: sums('2.11.0', H1) }),
    ).toEqual([]);
});

test('the 2026-12-14 defect: a stale hash is a mismatch, and says so', () => {
    const p = validationPageProblems({
        readme: page('2.11.0', H2),
        latestTag: '2.11.0',
        sums: sums('2.11.0', H1),
    });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/mismatch/);
});

test('naming a release newer than the latest published is allowed (a draft is being cut)', () => {
    expect(
        validationPageProblems({ readme: page('2.11.1', H1), latestTag: '2.11.0', sums: sums('2.11.1', H1) }),
    ).toEqual([]);
});

test('naming an older release than the latest published fails', () => {
    const p = validationPageProblems({
        readme: page('2.10.18', H1),
        latestTag: '2.11.0',
        sums: sums('2.10.18', H1),
    });
    expect(p.join(' ')).toMatch(/older than the latest release 2\.11\.0/);
});

test('missing pieces are problems, not passes', () => {
    expect(validationPageProblems({ readme: 'no header', latestTag: '2.11.0', sums: '' })[0]).toMatch(
        /Applies to/,
    );
    expect(
        validationPageProblems({ readme: page('2.11.0', H1), latestTag: '2.11.0', sums: null }).join(' '),
    ).toMatch(/no SHA256SUMS/);
    expect(
        validationPageProblems({
            readme: page('2.11.0', H1).replace(/SHA-256\n`[0-9a-f]+`/, 'a hash'),
            latestTag: '2.11.0',
            sums: sums('2.11.0', H1),
        }).join(' '),
    ).toMatch(/exactly one/);
});
