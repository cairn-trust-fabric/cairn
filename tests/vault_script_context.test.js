/**
 * tests/vault_script_context.test.js
 * -----------------------------------
 * A script the operator names is put in front of the answering model.
 *
 * ── THE OBSERVED FAILURE, 2026-08-20, PACKAGED BUILD ────────────────────────
 *
 *     Operator:  Explain what sandbox_probe.ps1 does and when I would run it
 *     CAIRN:     I cannot provide details about specific scripts in your
 *                automation vault without access to that system.
 *
 * `sandbox_probe.ps1` was in the vault, readable, and listed in the index the
 * router is given. The answering prompt advertises an Automation Vault and was
 * handed nothing from it, so the model refused on grounds of access it had.
 *
 * §25's pattern — the invitation with no handler — and CONDUCT_RULES' "do it, do
 * not describe it" broken by the product rather than by the model.
 *
 * ── WHAT THESE TESTS ARE FOR ────────────────────────────────────────────────
 *
 * They cannot assert that a model stops refusing; that is model behaviour and
 * this suite is hermetic. They assert the thing that was actually missing: that
 * the contents reach the context deterministically, and that the helper does not
 * go looking for files nobody asked about. A confidently wrong explanation of a
 * script the operator is about to run would be worse than the refusal it
 * replaces.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `vaultctx-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { namedVaultScripts, renderVaultScriptContext, vaultScriptContextFor } =
    await import('../src/orchestrator/vaultScriptContext.js');

const SCRIPTS = () => path.join(SUITE_VAULT, 'scripts');

const PROBE = `# sandbox_probe.ps1 — reports whether container isolation is available
$docker = docker info --format "{{.ServerVersion}}" 2>$null
Write-Output "docker: $docker"
`;

beforeAll(async () => {
    await fs.mkdir(SCRIPTS(), { recursive: true });
    await fs.writeFile(path.join(SCRIPTS(), 'sandbox_probe.ps1'), PROBE, 'utf8');
    await fs.writeFile(path.join(SCRIPTS(), 'fib.py'), 'print(1)\n', 'utf8');
    await fs.writeFile(path.join(SCRIPTS(), 'dns_latency_check.ps1'), 'Test-Connection 1.1.1.1\n', 'utf8');
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the operator names a script', () => {
    test('the exact prompt that failed now yields the file contents', async () => {
        const found = await namedVaultScripts('Explain what sandbox_probe.ps1 does and when I would run it');

        expect(found).toHaveLength(1);
        expect(found[0].name).toBe('sandbox_probe.ps1');
        expect(found[0].content).toContain('docker info');
        expect(found[0].bytes).toBeGreaterThan(0);
    });

    test('the name without its extension matches too', async () => {
        // Operators write both, and the extension is not the interesting part of
        // the question.
        const found = await namedVaultScripts('what does sandbox_probe do?');
        expect(found.map((f) => f.name)).toEqual(['sandbox_probe.ps1']);
    });

    test('the rendered block tells the model it already has the file', async () => {
        const block = await vaultScriptContextFor('explain sandbox_probe.ps1');

        expect(block).toContain('sandbox_probe.ps1');
        expect(block).toContain('docker info');
        expect(block).toMatch(/verbatim from the vault/);
        // The refusal that was observed, named so it cannot be repeated by
        // omission.
        expect(block).toMatch(/Do not say you lack access to the vault/);
        expect(block).toMatch(/do not tell the operator to open the file themselves/);
    });

    test('two named scripts both arrive', async () => {
        const found = await namedVaultScripts('compare sandbox_probe.ps1 with dns_latency_check.ps1');
        expect(found.map((f) => f.name).sort()).toEqual(['dns_latency_check.ps1', 'sandbox_probe.ps1']);
    });
});

describe('it does not go looking', () => {
    // A helper that guessed which file was meant would eventually explain the
    // wrong one confidently. Each of these is a way that could happen.

    test('a message naming nothing returns nothing', async () => {
        expect(await namedVaultScripts('what is the weather like?')).toEqual([]);
        expect(await vaultScriptContextFor('what is the weather like?')).toBe('');
    });

    test('a script that does not exist is not invented', async () => {
        expect(await namedVaultScripts('explain deploy_to_prod.ps1')).toEqual([]);
    });

    test('a short stem is not matched inside a longer word', async () => {
        // `fib.py` must not be dragged in by "fibonacci".
        const found = await namedVaultScripts('write me a fibonacci function');
        expect(found).toEqual([]);
    });

    test('an empty or absent message is handled without reading anything', async () => {
        expect(await namedVaultScripts('')).toEqual([]);
        expect(await namedVaultScripts(null)).toEqual([]);
        expect(await namedVaultScripts(undefined)).toEqual([]);
    });

    test('no vault at all is the ordinary case, not an error', async () => {
        const previous = process.env.CAIRN_VAULT_DIR;
        process.env.CAIRN_VAULT_DIR = path.join(os.tmpdir(), `absent-${randomUUID().slice(0, 8)}`);
        try {
            expect(await namedVaultScripts('explain sandbox_probe.ps1')).toEqual([]);
        } finally {
            process.env.CAIRN_VAULT_DIR = previous;
        }
    });
});

describe('bounded, and honest about it', () => {
    test('a large script is truncated and the truncation is stated', async () => {
        const big = '# big\n' + 'Write-Output "x"\n'.repeat(2000);
        await fs.writeFile(path.join(SCRIPTS(), 'big_report.ps1'), big, 'utf8');

        const found = await namedVaultScripts('explain big_report.ps1');
        expect(found[0].truncated).toBe(true);
        expect(found[0].content.length).toBeLessThan(big.length);

        const block = renderVaultScriptContext(found);
        // Silence about truncation would let the model describe a script it had
        // only seen the first half of, with nothing marking the difference.
        expect(block).toMatch(/truncated at \d+ characters of \d+ bytes/);
        expect(block).toMatch(/say so if the answer depends on the rest/);

        await fs.rm(path.join(SCRIPTS(), 'big_report.ps1'), { force: true });
    });

    test('a named script that cannot be read says so rather than going quiet', async () => {
        // Skipping it silently would reproduce the original defect: the model
        // refuses, and nobody can tell whether the file was absent or unreadable.
        const block = renderVaultScriptContext([
            { name: 'locked.ps1', bytes: null, truncated: false, content: null, error: 'EACCES' },
        ]);

        expect(block).toMatch(/PRESENT IN THE VAULT BUT COULD NOT BE READ/);
        expect(block).toContain('EACCES');
    });

    test('rendering nothing produces an empty string, so callers can append it blindly', () => {
        expect(renderVaultScriptContext([])).toBe('');
        expect(renderVaultScriptContext(null)).toBe('');
        expect(renderVaultScriptContext(undefined)).toBe('');
    });
});
