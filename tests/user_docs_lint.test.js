/**
 * tests/user_docs_lint.test.js
 * -----------------------------
 * The documents a customer is handed must be followable.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 *
 * `docs/USABILITY-PLAN.md` T0 found the funnel's first document unfollowable in
 * two ways at once. It told an enterprise IT administrator to `git clone` a
 * **private** repository, and it told them to launch the **2.0.0** installer — a
 * release withdrawn in the archive purge, which `gh` reports as not found.
 *
 * The user manual meanwhile documented a product two releases old: no SSO, no
 * seats, no trials, no agent manifests, no export, no collection. `CLAIMS.md` is
 * reconciled every release; **the manual was reconciled by nobody**, and
 * scanning it against the register found seven statements it does not support.
 *
 * ── WHY THE RULES ARE SHAPED THIS WAY ───────────────────────────────────────
 *
 * Not "does a version string appear" — that would fire on the changelog prose
 * every release. It checks the **thing a reader is told to launch**, which is
 * the failure that actually happened.
 *
 * And the path rule exists because moving `docs/user/` in the same session that
 * added this check broke `scripts/demo_cairn_v2.js`, which the manual tells the
 * reader to run. That was caught by hand. It should not have needed to be.
 */

import {
    installersNamed,
    pathsReferenced,
    checkCapabilities,
    controlCharacters,
    CAPABILITIES,
    UNDOCUMENTED,
} from '../scripts/enforcement/user-docs-lint.mjs';

describe('an installer a reader is told to launch', () => {
    test('is found however the document spells it', () => {
        expect(installersNamed('Launch `CAIRN Trust Fabric Setup 2.0.0.exe`')).toEqual(['2.0.0']);
        expect(installersNamed('run CAIRN-Trust-Fabric-Setup-2.10.0.exe now')).toEqual(['2.10.0']);
    });

    test('and prose about a version is NOT one', () => {
        // The rule that stops this firing on every changelog sentence. A version
        // mentioned is not a file a reader was told to obtain.
        expect(installersNamed('2.9.0 added SSO, and 2.10.0 added collection.')).toEqual([]);
    });
});

describe('a path a document points at', () => {
    test('is picked up from backticks', () => {
        const found = pathsReferenced('see `docs/CLAIMS.md` and `scripts/demo_cairn_v2.js`');
        expect(found).toContain('docs/CLAIMS.md');
        expect(found).toContain('scripts/demo_cairn_v2.js');
    });

    test('a placeholder is an instruction, not a reference', () => {
        // `<install dir>\resources\...` is telling a reader where to look on
        // THEIR machine. Checking it against this repository would be nonsense.
        expect(pathsReferenced('at `docs/<your-name>/thing.md`')).toEqual([]);
        expect(pathsReferenced('at `tools/**/*.mjs`')).toEqual([]);
    });

    test('and prose about a folder is not a path', () => {
        expect(pathsReferenced('put it in the docs folder')).toEqual([]);
    });
});

describe('a shipped capability is documented, or deliberately is not', () => {
    test('THE PROPERTY: a capability absent from the corpus is named', () => {
        const findings = checkCapabilities('a document mentioning nothing at all');
        expect(findings.length).toBeGreaterThan(0);
        expect(findings.every((f) => f.rule === 'undocumented-capability')).toBe(true);
        // Named, so a failure says WHICH capability is missing and when it
        // shipped, rather than that some number of them are.
        expect(findings.some((f) => /'sso' shipped in 2\.9\.0/.test(f.detail))).toBe(true);
    });

    test('an exemption silences it, and only with a reason', () => {
        const caps = [{ id: 'x', since: '9.9.9', terms: [/nowhere/] }];
        expect(
            checkCapabilities('', caps, [{ id: 'x', reason: 'documented in the deployment guide' }]),
        ).toEqual([]);

        // THE FENCE: an exemption with no reason is itself a finding, or the
        // list becomes a way to turn this check off one line at a time.
        const noReason = checkCapabilities('', caps, [{ id: 'x', reason: '' }]);
        expect(noReason.some((f) => f.rule === 'undocumented-without-reason')).toBe(true);
    });

    test('the shipped list is populated and every entry is usable', () => {
        // An empty or malformed list would make the check pass over nothing.
        expect(CAPABILITIES.length).toBeGreaterThan(5);
        for (const c of CAPABILITIES) {
            expect(c.id).toBeTruthy();
            expect(c.since).toMatch(/^\d+\.\d+\.\d+$/);
            expect(c.terms.length).toBeGreaterThan(0);
        }
        for (const u of UNDOCUMENTED) expect(String(u.reason).length).toBeGreaterThan(20);
    });

    test('and the real user documentation satisfies it', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const dir = path.join(process.cwd(), 'docs', 'user');
        const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.md'));
        const corpus = (await Promise.all(files.map((f) => fs.readFile(path.join(dir, f), 'utf8')))).join(
            '\n',
        );
        expect(checkCapabilities(corpus)).toEqual([]);
    });
});

// ── A CONTROL CHARACTER MEANS A LETTER IS MISSING ───────────────────────────
//
// The deployment guide carried a 0x08 where the `b` of `build` should be, and a
// 0x0b where the `v` of `vault` should be — the residue of a shell escape that
// ate the letter it replaced. It read `uild/installer.nsh` and
// `ault/session_token.txt`, and six PowerShell code fences were single backticks
// so they did not render as code at all.
//
// None of that shows in a diff or an editor. This project has produced the same
// corruption twice: a commit message lost two words to backtick substitution on
// 2026-09-04.

describe('control characters in a document a customer reads', () => {
    test('clean prose has none', () => {
        expect(controlCharacters('build/installer.nsh, vault/session_token.txt')).toEqual([]);
        // Tabs and newlines are formatting, not corruption.
        expect(controlCharacters(['a', 'b'].join(String.fromCharCode(9)) + String.fromCharCode(10))).toEqual(
            [],
        );
    });

    test('THE PROPERTY: an eaten letter is found and located', () => {
        // Built from a character code, deliberately. Writing the byte directly
        // put a real 0x08 in this file -- the corruption this test exists to
        // catch, injected into its own test while it was being written, by a
        // shell escape one layer up. Third occurrence of that class here.
        const eaten = 'see ' + String.fromCharCode(8) + 'uild/installer.nsh here';
        const found = controlCharacters(eaten);
        expect(found).toHaveLength(1);
        expect(found[0].code).toBe('0x8');
        // The surrounding text, so a reader sees WHICH word lost a letter
        // rather than being told a byte offset.
        expect(found[0].near).toMatch(/uild\/installer/);
    });

    test('and the real user documentation carries none', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const dir = path.join(process.cwd(), 'docs', 'user');
        const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.md'));
        for (const f of files) {
            const text = await fs.readFile(path.join(dir, f), 'utf8');
            expect({ file: f, found: controlCharacters(text) }).toEqual({ file: f, found: [] });
        }
    });
});
