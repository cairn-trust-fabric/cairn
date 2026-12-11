/**
 * tests/licence_mint_guard.test.js
 *
 * A licence that verifies and grants nothing is worse than a licence that fails
 * to mint.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * Probed against the running server on 2026-08-23, not reasoned about:
 *
 *     POST /api/licensing/generate {"edition":"banana","licensee":"Probe Ltd"}
 *     -> 200 {"success":true, ..., "inspection":{"valid":true,"signatureVerified":true}}
 *        saved to D:\CAIRN Customer License\probe-ltd-licence.json
 *
 * It signed it. It saved it to the customer licence directory. It reported
 * `valid: true` — because `inspectLicence` checks the SIGNATURE, and the
 * signature was perfectly good. At the customer site `loadLicence` would then
 * meet an edition it did not recognise and **fall back to COMMUNITY**.
 *
 * So a typo in one field produced a cryptographically valid licence that granted
 * nothing, and every surface on both sides called it valid. Sell someone
 * Enterprise, mistype it, and the customer runs on the free tier while their
 * licence file passes every check either party knows how to run.
 *
 * Two more from the same probe:
 *
 *     POST {"edition":"enterprise"}   -> minted, licensee "Acme Corp"
 *     POST {}                         -> minted, community, "Acme Corp"
 *
 * `licensee` defaulted to a placeholder. An unattributable licence cannot be
 * supported or revoked — the standalone tool had refused this for as long as it
 * had existed, and said why; the live path defaulted instead.
 *
 * ── AND THE MINT THAT VALIDATED WAS THE ONE THAT NEVER RAN ──────────────────
 * `src/api/server.js` carried a second, better implementation of all of this. It
 * validated the licensee and refused to issue in a packaged build. It was
 * unreachable: `app.use('/api/licensing', licensingRouter)` is registered earlier
 * in the same file, so Express answered from the router every time.
 *
 * Proven by the probe rather than by reading route order — "Acme Corp" is the
 * ROUTER's default, and the copy in server.js refuses a missing licensee, so it
 * demonstrably was not the code answering. 147 lines across six endpoints,
 * removed 2026-08-23.
 */

import fs from 'fs/promises';

const { assertMintable, SELLABLE_EDITIONS, RETIRED_EDITIONS, EDITION, FEATURES } =
    await import('../src/licensing/licenseManager.js');

describe('an edition that cannot be honoured cannot be minted', () => {
    test.each(SELLABLE_EDITIONS)('%s mints', (ed) => {
        expect(assertMintable(ed)).toBe(ed);
    });

    test('an unrecognised edition is refused, and the message says why it matters', () => {
        // Not just "invalid": the message has to explain that the failure mode is
        // a silent downgrade, or whoever typed it will assume a syntax problem.
        expect(() => assertMintable('banana')).toThrow(/is not an edition/i);
        expect(() => assertMintable('banana')).toThrow(/COMMUNITY/);
        expect(() => assertMintable('banana')).toThrow(/community, team, enterprise, partner, oem/);
    });

    test('a retired edition is refused, and names what to issue instead', () => {
        expect(() => assertMintable('sovereign')).toThrow(/retired/i);
        expect(() => assertMintable('sovereign')).toThrow(/Issue enterprise instead/);
    });

    test('there is no default edition', () => {
        // It used to default to COMMUNITY, so a malformed request minted a free
        // licence and returned success.
        for (const empty of ['', null, undefined, '   ']) {
            expect(() => assertMintable(empty)).toThrow(/edition is required/i);
        }
    });

    test('case and whitespace are normalised rather than rejected', () => {
        expect(assertMintable('  Enterprise  ')).toBe('enterprise');
        expect(assertMintable('ENTERPRISE')).toBe('enterprise');
    });

    test('every mintable edition actually has entitlements to grant', () => {
        // The property underneath all of the above: mintable implies honourable.
        for (const ed of SELLABLE_EDITIONS) {
            expect(FEATURES[ed]).toBeDefined();
            expect(FEATURES[ed].size).toBeGreaterThan(0);
        }
    });

    test('mintable and honourable are different lists, and retired is the gap', () => {
        const honourable = Object.keys(FEATURES);
        for (const ed of SELLABLE_EDITIONS) expect(honourable).toContain(ed);
        for (const ed of Object.keys(RETIRED_EDITIONS)) {
            expect(honourable).toContain(ed); // still honoured
            expect(SELLABLE_EDITIONS).not.toContain(ed); // no longer minted
        }
    });
});

describe('every minting surface uses the guard', () => {
    // Three surfaces mint licences: the in-app router, the standalone licence
    // server, and the CLI. Each derived its choices from `Object.values(EDITION)`
    // -- the list of what may be HONOURED -- which is why retiring Sovereign on
    // the tier pages left all three still issuing it.
    // Named per surface, not as a disjunction. The first version of this test
    // accepted "calls assertMintable OR mentions SELLABLE_EDITIONS", and the
    // router mentions SELLABLE_EDITIONS in /info for LABELLING -- so deleting the
    // guard from the mint path left it green. Found by mutation.
    const SURFACES = [
        { label: 'in-app router', path: '../src/api/licensingRouter.js', requires: 'guard' },
        { label: 'standalone licence server', path: '../tools/licence-server.js', requires: 'guard' },
        { label: 'licence CLI', path: '../tools/license-cli.js', requires: 'sellable-picker' },
    ];

    test.each(SURFACES)('$label refuses an unmintable edition', async ({ path: p, requires }) => {
        const src = await fs.readFile(new URL(p, import.meta.url), 'utf8');
        const code = src
            .split('\n')
            .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
            .join('\n');

        if (requires === 'guard') {
            // An endpoint takes whatever it is sent, so it must CALL the guard.
            expect(code).toMatch(/assertMintable\s*\(/);
        } else {
            // A picker cannot be sent anything, so offering only sellable
            // editions IS the guard.
            expect(code).toMatch(/choices:\s*SELLABLE_EDITIONS/);
        }
    });

    test('no surface builds a mint picker from every edition', async () => {
        // The specific expression that caused this. `Object.values(EDITION)` is
        // fine for DESCRIBING; it is wrong for OFFERING.
        for (const { path: p } of SURFACES) {
            const src = await fs.readFile(new URL(p, import.meta.url), 'utf8');
            const code = src
                .split('\n')
                .filter((l) => !l.trim().startsWith('//'))
                .join('\n');
            expect(code).not.toMatch(/choices:\s*Object\.values\(EDITION\)/);
        }
    });
});

describe('the mint verifies before it saves', () => {
    test('the router checks inspection.valid and refuses on failure', async () => {
        // It used to save the licence, inspect it, and return the inspection
        // WITHOUT LOOKING AT IT -- so a mismatched keypair wrote an invalid
        // licence to the customer directory and handed it over with the evidence
        // sitting unread in the response body.
        const src = await fs.readFile(new URL('../src/api/licensingRouter.js', import.meta.url), 'utf8');
        const code = src
            .split('\n')
            .filter((l) => !l.trim().startsWith('//'))
            .join('\n');

        expect(code).toMatch(/if\s*\(\s*!inspection\.valid\s*\)/);

        // And the check must come BEFORE the save, or it is not a check.
        expect(code.indexOf('!inspection.valid')).toBeLessThan(
            code.indexOf('saveMintedCustomerLicense(signedLicence)'),
        );
    });

    test('the router requires a licensee', async () => {
        const src = await fs.readFile(new URL('../src/api/licensingRouter.js', import.meta.url), 'utf8');
        const code = src
            .split('\n')
            .filter((l) => !l.trim().startsWith('//'))
            .join('\n');
        expect(code).not.toMatch(/licensee\s*=\s*['"]Acme Corp['"]/);
        expect(code).toMatch(/licensee is required/i);
    });
});

describe('the dead licensing endpoints are gone', () => {
    test('server.js no longer duplicates routes the router already serves', async () => {
        // Six endpoints that could never run, because the router is mounted
        // earlier in the same file. They were the BETTER implementations, which is
        // what made them dangerous: fixing a licensing bug there changed nothing.
        const src = await fs.readFile(new URL('../src/api/server.js', import.meta.url), 'utf8');
        const router = await fs.readFile(new URL('../src/api/licensingRouter.js', import.meta.url), 'utf8');

        const routerPaths = [...router.matchAll(/licensingRouter\.(?:get|post)\('\/([a-z-]+)'/g)].map(
            (m) => m[1],
        );
        expect(routerPaths.length).toBeGreaterThan(0);

        const shadowed = routerPaths.filter((p) =>
            new RegExp(`app\\.(?:get|post)\\('/api/licensing/${p}'`).test(src),
        );
        expect(shadowed).toEqual([]);
    });
});
