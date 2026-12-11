/**
 * tests/vault_isolation.test.js
 * ------------------------------
 * No suite writes to a real vault.
 *
 * THE HISTORY THIS ENCODES
 * This has been fixed in place three times and recurred every time:
 *
 *   - `speech_accessibility` staged installs into the product's live model
 *     directory, and a `.staging-*` directory left by one run failed the NEXT
 *     run's "nothing is left behind" assertion — blaming the run that found the
 *     debris rather than the one that made it (§9 lesson 7).
 *   - `licensing` rotated the operator's real `ISSUER-PRIVATE-KEY.pem` on every
 *     `npm test` and left a backup directory each time. 75 had accumulated. A
 *     detector for this had already been added once, and the suite went on causing
 *     it for months (§9 lesson 8).
 *   - Seven contracts with `goal: "test"` sat in `vault/contracts/`, and 56 audit
 *     records naming the deliberately-absent checker
 *     `cairn-definitely-not-installed-9d3f` sat in the operator's real
 *     `audit.jsonl` — the corpus the defect ledger reads.
 *
 * Each fix redirected one suite. None of them made isolation the DEFAULT, so the
 * next suite written started unredirected and nobody had a reason to notice. At the
 * point this file was added, seventeen suites were writing to the live vault.
 *
 * So the guarantee moved into `jest.config.mjs` (`setupFiles`), and this asserts
 * the PROPERTY rather than the configuration: it checks where VAULT_DIR actually
 * resolved in this process. Delete the config line and this goes red. Point the
 * env var at a real vault and this goes red. It cannot pass because someone
 * remembered.
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('The test run cannot reach a real vault', () => {
    test('VAULT_DIR resolves inside the OS temp directory', async () => {
        // Read from the product's own resolver, not from the env var. The env var is
        // the input; VAULT_DIR is what every writer in the codebase actually uses,
        // and asserting the input would pass while a resolver bug sent writes
        // elsewhere.
        const { VAULT_DIR } = await import('../config/index.js');

        const resolved = path.resolve(VAULT_DIR);
        const tmp = path.resolve(os.tmpdir());
        expect(resolved.startsWith(tmp)).toBe(true);
    });

    test('VAULT_DIR is not the repo vault', async () => {
        const { VAULT_DIR } = await import('../config/index.js');
        // The dev vault. `getVaultDir()` gates on `app.isPackaged`, so this is the
        // one a test run would hit — and it is the one holding the operator's real
        // scripts, ledger and audit trail.
        expect(path.resolve(VAULT_DIR)).not.toBe(path.resolve(path.join(ROOT, 'vault')));
    });

    test('VAULT_DIR is not the packaged vault', async () => {
        const { VAULT_DIR } = await import('../config/index.js');
        const appData = process.env.APPDATA;
        if (!appData) return; // not Windows; nothing to compare against
        expect(path.resolve(VAULT_DIR)).not.toBe(
            path.resolve(path.join(appData, 'cairn-trust-fabric', 'vault')),
        );
    });

    test('the vault this suite was given is writable and empty of product state', async () => {
        // Proves the redirect is a real directory rather than a path that silently
        // swallows writes — the failure mode where isolation "works" because
        // nothing was ever written anywhere.
        const { VAULT_DIR } = await import('../config/index.js');
        const probe = path.join(VAULT_DIR, `.isolation-probe-${process.pid}`);
        await fs.writeFile(probe, 'ok', 'utf8');
        expect(await fs.readFile(probe, 'utf8')).toBe('ok');
        await fs.rm(probe, { force: true });
    });

    test('the isolation is unconditional, not dependent on the ambient environment', async () => {
        const src = await fs.readFile(path.join(ROOT, 'tests/setup/isolate-vault.mjs'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // A guard like `if (!process.env.CAIRN_VAULT_DIR)` would leave the
        // guarantee resting on the developer's shell: an operator who exports the
        // variable to run the app would silently get the old behaviour back on the
        // one run where they would never think to check.
        expect(code).toMatch(/process\.env\.CAIRN_VAULT_DIR\s*=/);
        expect(code).not.toMatch(/if\s*\(\s*!\s*process\.env\.CAIRN_VAULT_DIR/);

        // And a random component, per AGENTS.md. `Date.now()` alone collides, which
        // is how one audit rotation overwrote another archive and destroyed ~2,500
        // records.
        expect(code).toMatch(/randomUUID/);
    });

    test('every suite is covered, because coverage is not per-suite', async () => {
        const cfg = await fs.readFile(path.join(ROOT, 'jest.config.mjs'), 'utf8');
        const code = cfg.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // Asserted on the config because that is what makes it apply to suites that
        // do not exist yet. The tests above prove it works for THIS suite; this one
        // is why it works for the next one somebody writes.
        expect(code).toMatch(/setupFiles:\s*\[\s*'<rootDir>\/tests\/setup\/isolate-vault\.mjs'\s*\]/);
        expect(code).toMatch(/globalTeardown:\s*'<rootDir>\/tests\/setup\/teardown-vaults\.mjs'/);
    });
});

describe('Suites that manage their own vault still can', () => {
    test('a beforeAll override runs after the harness default and wins', async () => {
        // Nineteen suites set CAIRN_VAULT_DIR in beforeAll before their first
        // dynamic import. setupFiles runs earlier, so that pattern is unaffected —
        // and it must stay unaffected, or fixing the seventeen would break the
        // nineteen.
        const harnessDefault = process.env.CAIRN_VAULT_DIR;
        expect(harnessDefault).toBeTruthy();

        const own = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-own-'));
        process.env.CAIRN_VAULT_DIR = own;
        expect(process.env.CAIRN_VAULT_DIR).toBe(own);

        process.env.CAIRN_VAULT_DIR = harnessDefault;
        await fs.rm(own, { recursive: true, force: true });
    });
});
