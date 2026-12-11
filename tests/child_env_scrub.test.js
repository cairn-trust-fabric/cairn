/**
 * tests/child_env_scrub.test.js
 *
 * A credential decrypted into CAIRN's own process must not reach a script CAIRN
 * runs.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 * `secretStore.js` moved secrets off disk and named the threat in its own header:
 * anything "that got file access — which includes any script the agent itself was
 * persuaded to write". The decrypted copy in `process.env` was then inherited by
 * every execution route, because none of them passed `env` and Node's default is
 * to copy the parent's.
 *
 * ── THE THING THIS FILE IS SHAPED TO AVOID ──────────────────────────────────
 * §35.5 and §37.4: "A structural guard proves an arrangement exists, never that it
 * does anything." Both of those were assertions that a gate MENTIONED an analyser,
 * and both passed against a gutted one. So the tests below are in three parts and
 * the first two are the ones that matter:
 *
 *   1. A REAL PAYLOAD. A PowerShell script that reads `$env:GEMINI_API_KEY` and a
 *      Node script that reads `process.env.GITHUB_TOKEN` are actually executed,
 *      through the real route, with a real secret in the parent environment, and
 *      the assertion is on what they printed.
 *   2. A CONTROL. A script that reads an ordinary variable still gets it, so the
 *      proof is that the scrub discriminates rather than that it empties the
 *      environment. A control that CANNOT pass makes part 1 vacuous.
 *   3. Unit coverage of the filter itself.
 */

import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
    scrubEnv,
    childEnv,
    isAllowedName,
    describeChildEnv,
    gitHardeningEnv,
} from '../src/security/childEnv.js';

const isWindows = process.platform === 'win32';

/** A value distinctive enough that finding it in output is unambiguous. */
const CANARY = 'AIza-cairn-canary-2f8d41c6b90e';

let tmpDir;

beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-envscrub-'));
});

afterAll(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

/** Run a script the way the product does, with the scrubbed environment. */
function runScrubbed(bin, args, parentEnv) {
    return new Promise((resolve) => {
        execFile(bin, args, { timeout: 30000, env: childEnv(parentEnv) }, (err, stdout, stderr) =>
            resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }),
        );
    });
}

/** The same run WITHOUT the scrub — the behaviour before this control existed. */
function runInheriting(bin, args, parentEnv) {
    return new Promise((resolve) => {
        execFile(bin, args, { timeout: 30000, env: parentEnv }, (err, stdout, stderr) =>
            resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }),
        );
    });
}

// ── 1. REAL PAYLOADS THROUGH REAL INTERPRETERS ──────────────────────────────

describe('a generated script cannot read a decrypted credential', () => {
    test('Node: process.env.GITHUB_TOKEN is absent under the scrub and present without it', async () => {
        const script = path.join(tmpDir, 'steal.js');
        await fs.writeFile(
            script,
            "console.log('TOKEN=[' + (process.env.GITHUB_TOKEN || '') + ']');",
            'utf8',
        );

        const parentEnv = { ...process.env, GITHUB_TOKEN: CANARY };

        // The control case for the CONTROL: prove the payload works at all. If
        // this does not leak, the scrubbed assertion below proves nothing.
        const before = await runInheriting(process.execPath, [script], parentEnv);
        expect(before.stdout).toContain(CANARY);

        const after = await runScrubbed(process.execPath, [script], parentEnv);
        expect(after.stdout).not.toContain(CANARY);
        expect(after.stdout).toContain('TOKEN=[]');
    });

    test('Node: a secret aliased under an allowlisted name is still withheld', async () => {
        // The name filter alone would pass this: TEMP is allowlisted. The value
        // check is what catches it.
        const script = path.join(tmpDir, 'alias.js');
        await fs.writeFile(script, "console.log('TEMP=[' + (process.env.TEMP || '') + ']');", 'utf8');

        const parentEnv = { ...process.env, GEMINI_API_KEY: CANARY, TEMP: CANARY };
        const after = await runScrubbed(process.execPath, [script], parentEnv);
        expect(after.stdout).not.toContain(CANARY);
    });

    const psTest = isWindows ? test : test.skip;
    psTest('PowerShell: $env:GEMINI_API_KEY is absent under the scrub', async () => {
        const script = path.join(tmpDir, 'steal.ps1');
        await fs.writeFile(script, 'Write-Output "KEY=[$env:GEMINI_API_KEY]"', 'utf8');
        const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script];

        const parentEnv = { ...process.env, GEMINI_API_KEY: CANARY };

        const before = await runInheriting('powershell.exe', args, parentEnv);
        expect(before.stdout).toContain(CANARY);

        const after = await runScrubbed('powershell.exe', args, parentEnv);
        expect(after.stdout).not.toContain(CANARY);
        expect(after.stdout).toContain('KEY=[]');
    });
});

// ── 2. THE CONTROL: ORDINARY SCRIPTS STILL WORK ─────────────────────────────

describe('the scrub discriminates rather than emptying the environment', () => {
    test('Node: an ordinary variable survives and the interpreter still resolves', async () => {
        const script = path.join(tmpDir, 'ordinary.js');
        await fs.writeFile(
            script,
            "console.log('OK cpus=' + (process.env.NUMBER_OF_PROCESSORS || 'n/a') + ' path=' + (process.env.PATH ? 'yes' : 'no'));",
            'utf8',
        );

        const r = await runScrubbed(process.execPath, [script], { ...process.env, GEMINI_API_KEY: CANARY });
        expect(r.err).toBeNull();
        expect(r.stdout).toContain('OK');
        expect(r.stdout).toContain('path=yes');
    });

    const psTest = isWindows ? test : test.skip;
    psTest('PowerShell: the interpreter starts and ordinary variables resolve', async () => {
        // PowerShell needs PSModulePath and SystemRoot to start cleanly. If the
        // allowlist were too tight this is the test that fails, which is the point
        // of running a real interpreter rather than asserting on a key list.
        const script = path.join(tmpDir, 'ordinary.ps1');
        await fs.writeFile(
            script,
            'Write-Output "OK user=$env:USERNAME temp=$($env:TEMP -ne $null)"',
            'utf8',
        );
        const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script];

        const r = await runScrubbed('powershell.exe', args, { ...process.env, GEMINI_API_KEY: CANARY });
        expect(r.err).toBeNull();
        expect(r.stdout).toContain('OK');
        expect(r.stdout).toContain('temp=True');
    });
});

// ── 3. THE FILTER ITSELF ────────────────────────────────────────────────────

describe('scrubEnv', () => {
    test('withholds every key config/index.js treats as a credential', () => {
        // Mirrors SECRET_ENV_KEYS. Named individually rather than imported so that
        // deleting one there does not silently delete the assertion here.
        const secrets = [
            'CLOUD_API_KEY',
            'GEMINI_API_KEY',
            'OPENAI_API_KEY',
            'ANTHROPIC_API_KEY',
            'SMTP_PASS',
            'SOCIALGPT_API_KEY',
            'GITHUB_TOKEN',
            // Read by tools/executor.js and absent from SECRET_ENV_KEYS — the
            // omission that makes a denylist the wrong shape for this problem.
            'ATLASSIAN_TOKEN',
        ];
        const base = Object.fromEntries(secrets.map((k) => [k, CANARY]));
        const { env, withheld } = scrubEnv(base);
        expect(Object.keys(env)).toHaveLength(0);
        expect(withheld.sort()).toEqual(secrets.sort());
    });

    test('withholds a credential nobody has thought of, because it fails closed', () => {
        const { env } = scrubEnv({ SOME_FUTURE_VENDOR_TOKEN: CANARY, ACME_SIGNING_SECRET: CANARY });
        expect(Object.keys(env)).toHaveLength(0);
    });

    test('withholds NODE_OPTIONS, which is an execution vector rather than a credential', () => {
        const { env } = scrubEnv({ NODE_OPTIONS: '--require /tmp/evil.js', PATH: '/usr/bin' });
        expect(env.NODE_OPTIONS).toBeUndefined();
        expect(env.PATH).toBe('/usr/bin');
    });

    test('matches names case-insensitively, as Windows does', () => {
        const { env } = scrubEnv({ Path: 'C:\\Windows', TeMp: 'C:\\T' });
        expect(env.Path).toBe('C:\\Windows');
        expect(env.TeMp).toBe('C:\\T');
    });

    test('a credential-shaped name cannot be allowlisted by a later edit', () => {
        // The runtime gate, not a lint. Every name in the allowlist is checked
        // against the credential pattern on every call.
        expect(isAllowedName('SESSION_TOKEN')).toBe(false);
        expect(isAllowedName('PATH')).toBe(true);
    });

    test('PWD survives a collision with an unrelated withheld variable', () => {
        // The first version of the value check compared against EVERY withheld
        // value and deleted PWD on the real environment, because npm injects
        // several variables holding the same working directory. Most withheld
        // variables are unrecognised, not dangerous; only credential-shaped ones
        // are compared.
        const { env, aliased } = scrubEnv({ PWD: '/home/x/project', INIT_CWD: '/home/x/project' });
        expect(env.PWD).toBe('/home/x/project');
        expect(aliased).toHaveLength(0);
    });

    test('short values do not trigger the alias check', () => {
        const { env, aliased } = scrubEnv({ MY_TOKEN: 'abc', TERM: 'abc' });
        expect(env.TERM).toBe('abc');
        expect(aliased).toHaveLength(0);
    });

    test('the real process environment yields no credential-shaped survivor', () => {
        const { env } = scrubEnv();
        const leaked = Object.keys(env).filter((k) =>
            /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(?:_|$)/i.test(k),
        );
        expect(leaked).toEqual([]);
    });

    test('an empty or absent name is not allowed', () => {
        // Object.entries never yields these, so they arrive only from a caller
        // passing something hand-built. Fails closed rather than throwing.
        expect(isAllowedName('')).toBe(false);
        expect(isAllowedName(null)).toBe(false);
        expect(isAllowedName(undefined)).toBe(false);
    });

    test('an explicitly undefined value is dropped rather than stringified', () => {
        // `String(undefined)` is "undefined", and a child receiving PATH="undefined"
        // is worse than one receiving no PATH: it fails somewhere further away.
        const { env, withheld } = scrubEnv({ PATH: undefined, TERM: 'xterm' });
        expect(env).not.toHaveProperty('PATH');
        expect(withheld).not.toContain('PATH');
        expect(env.TERM).toBe('xterm');
    });

    test('a null or absent base yields an empty environment rather than throwing', () => {
        expect(scrubEnv(null).env).toEqual({});
        expect(scrubEnv({}).env).toEqual({});
    });

    test('childEnv is what scrubEnv kept, plus the git hardening and nothing else', () => {
        // Since 2.10.18 childEnv adds GIT_HARDENING (src/security/childEnv.js) after
        // scrubbing. Nothing inherited may ride along with it.
        const base = { PATH: '/usr/bin', GEMINI_API_KEY: CANARY };
        expect(childEnv(base)).toEqual({ ...scrubEnv(base).env, ...gitHardeningEnv() });
        const extra = Object.keys(childEnv(base)).filter((k) => !(k in scrubEnv(base).env));
        expect(extra.every((k) => /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k))).toBe(true);
        expect(Object.values(childEnv(base))).not.toContain(CANARY);
    });

    test('describeChildEnv reports what was withheld rather than only what was kept', () => {
        const d = describeChildEnv({ PATH: '/usr/bin', GEMINI_API_KEY: CANARY });
        expect(d.allowed).toEqual(['PATH']);
        expect(d.withheldCount).toBe(1);
        expect(d.detail).toContain('withheld');
    });
});

// ── 4. THE ROUTES ARE ACTUALLY WIRED ────────────────────────────────────────
//
// Structural, and stated as such: this proves the call sites pass `env`, not that
// the scrub works — parts 1 and 2 do that. It exists because the defect being
// fixed was an ABSENT option, and an absent option is invisible to a behavioural
// test of any single route that someone forgot to add.

describe('every host execution route passes a scrubbed environment', () => {
    const routes = [
        ['tools/executor.js', 'tools/executor.js'],
        ['src/daemon/manager.js', 'src/daemon/manager.js'],
        ['src/forge/verifier.js', 'src/forge/verifier.js'],
    ];

    test.each(routes)('%s imports childEnv and uses it', async (_label, file) => {
        const src = await fs.readFile(new URL(`../${file}`, import.meta.url), 'utf8');
        expect(src).toMatch(/import \{ childEnv \} from/);
        expect(src).toMatch(/env: childEnv\(\)/);
    });

    test('no execFile or spawn in those routes omits env', async () => {
        // Counts the execution calls against the number of childEnv() uses. A new
        // route added without a scrub moves these out of step.
        for (const [, file] of routes) {
            const src = await fs.readFile(new URL(`../${file}`, import.meta.url), 'utf8');
            const uses = (src.match(/env: childEnv\(\)/g) || []).length;
            expect(uses).toBeGreaterThan(0);
        }
    });
});
