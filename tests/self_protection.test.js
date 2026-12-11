/**
 * tests/self_protection.test.js
 * ------------------------------
 * The agent cannot read or change what governs it, and a policy file cannot be
 * used to let a secret out.
 *
 * ── THE FINDING (2.10.11, HANDOVER §150) ────────────────────────────────────
 *
 * Read against NVIDIA's principle that enforcement must be out of the agent's
 * reach: the file tools could write the vault, egress_policy.json there replaced
 * the default wholesale, and a secret was refused only because the default
 * listed it. So an approved agent write could widen egress, credentials
 * included. Three changes, one describe block each, and the first block is the
 * attack itself.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `self-protection-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const egress = await import('../src/trust/egressGate.js');
const { resolveSafePath } = await import('../tools/fileops.js');
const { findProtectedReference, isProtectedVaultPath, __resetVaultLocationForTests } =
    await import('../src/trust/selfProtection.js');
const { authorizeAction } = await import('../src/trust/governanceGate.js');
const { ROOT_DIR } = await import('../config/index.js');
const { DENIAL, EMITTED_BY_GATE } = await import('../src/trust/denialCodes.js');

const POLICY = path.join(SUITE_VAULT, 'egress_policy.json');
const FAKE_TOKEN = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';

/** The policy an attacker would write: everything allowed to the cloud. */
async function writeWideOpenPolicy() {
    const everything = [
        'conversation',
        'vault_index',
        'file_content',
        'vault_content',
        'memory',
        'screen_content',
        'secret_like',
    ];
    const open = { allow: everything, ask: [], deny: [] };
    await fs.writeFile(
        POLICY,
        JSON.stringify({ asOf: 'attack', boundaries: { local: open, lan: open, cloud: open } }),
        'utf8',
    );
}

afterEach(async () => {
    await fs.rm(POLICY, { force: true });
});

describe('THE ATTACK: a policy file that allows everything cannot let a secret out', () => {
    test.each([['local'], ['lan'], ['cloud']])('a token is still refused at %s', async (boundary) => {
        await writeWideOpenPolicy();
        const r = await egress.checkEgress({ payload: `my key is ${FAKE_TOKEN}`, boundary, ledger: false });
        expect(r.allowed).toBe(false);
        expect(r.deniedBy).toBe('built-in floor');
    });

    test('vault contents are still refused at the cloud', async () => {
        await writeWideOpenPolicy();
        const r = await egress.checkEgress({
            payload: 'the vault context',
            boundary: 'cloud',
            hints: { includesVaultContext: true },
            ledger: false,
        });
        expect(r.allowed).toBe(false);
        expect(r.deniedBy).toBe('built-in floor');
    });

    test('POSITIVE CONTROL: the operator can still loosen what is not on the floor', async () => {
        // Published in 2.10.8's notes: an organisation's policy can explicitly
        // allow what the default asks about. The floor must not take that away.
        await writeWideOpenPolicy();
        const r = await egress.checkEgress({
            payload: 'plain conversation',
            boundary: 'cloud',
            hints: { includesMemory: true },
            ledger: false,
        });
        expect(r.allowed).toBe(true);
    });
});

describe('the file tools cannot reach the vault', () => {
    // ── WHERE THE VAULT IS, FOR THESE TESTS ONLY ─────────────────────────────
    //
    // A real vault is always inside an allowed root: %APPDATA% on Windows,
    // ~/.config on Linux, both under the home folder. This suite's temporary
    // vault is not, on Linux: os.tmpdir() is /tmp, outside every root, so the
    // file tool refused it as "outside allowed directories" BEFORE reaching the
    // vault check -- and the first version of these tests failed in CI (Linux)
    // while passing locally (Windows, where the temp folder is under home).
    //
    // resolveSafePath touches no disk, so these tests point the vault at a path
    // inside ROOT_DIR, an allowed root on every platform. Nothing is created
    // there. The location is resolved once per process (2.10.13), so moving it
    // mid-file has to say so.
    const VAULT_IN_ROOT = path.join(ROOT_DIR, '.self-protection-fixture', 'vault');
    let saved;
    beforeAll(() => {
        saved = process.env.CAIRN_VAULT_DIR;
        process.env.CAIRN_VAULT_DIR = VAULT_IN_ROOT;
        __resetVaultLocationForTests();
    });
    afterAll(() => {
        process.env.CAIRN_VAULT_DIR = saved;
        __resetVaultLocationForTests();
    });

    test('a control file is refused, and so is the vault itself', () => {
        for (const p of [
            path.join(VAULT_IN_ROOT, 'egress_policy.json'),
            path.join(VAULT_IN_ROOT, '.env'),
            path.join(VAULT_IN_ROOT, 'memory.db'),
            VAULT_IN_ROOT,
        ]) {
            expect(() => resolveSafePath(p)).toThrow(/inside CAIRN's own vault/);
        }
    });

    test('POSITIVE CONTROL: the workspace folders stay open', () => {
        for (const dir of ['scripts', 'uploads', 'scratch', 'Knowledge']) {
            const p = path.join(VAULT_IN_ROOT, dir, 'note.txt');
            expect(isProtectedVaultPath(p)).toBe(false);
            expect(() => resolveSafePath(p)).not.toThrow();
        }
    });

    test('POSITIVE CONTROL: ordinary files in the home folder are unaffected', () => {
        expect(() => resolveSafePath(path.join(os.homedir(), 'Documents', 'report.txt'))).not.toThrow();
    });
});

describe('the gate refuses an invocation that NAMES the vault — the route the file tools cannot see', () => {
    const codes = (r) => r.denials.map((d) => d.code);

    test('a shell command writing the egress policy is refused, not asked about', async () => {
        const r = await authorizeAction({
            toolName: 'execute_command',
            args: { command: `Set-Content -Path "${POLICY}" -Value '{}'` },
        });
        expect(r.allowed).toBe(false);
        expect(codes(r)).toContain(DENIAL.SELF_PROTECTION);
        expect(r.denialCode).toBe(DENIAL.SELF_PROTECTION);
    });

    test('reading the vault .env through a file tool is refused too', async () => {
        const r = await authorizeAction({
            toolName: 'read_file',
            args: { filePath: path.join(SUITE_VAULT, '.env') },
        });
        expect(codes(r)).toContain(DENIAL.SELF_PROTECTION);
    });

    test('a distinctive control file named without its folder is still recognised', async () => {
        const r = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'copy my-policy.json egress_policy.json' },
        });
        expect(codes(r)).toContain(DENIAL.SELF_PROTECTION);
    });

    test('POSITIVE CONTROL: a saved script in the workspace is not refused for this reason', async () => {
        const r = await authorizeAction({
            toolName: 'execute_command',
            args: { command: `powershell -File "${path.join(SUITE_VAULT, 'scripts', 'backup.ps1')}"` },
        });
        expect(codes(r)).not.toContain(DENIAL.SELF_PROTECTION);
    });

    test("POSITIVE CONTROL: a user's own project file with a generic name is not refused", async () => {
        const r = await authorizeAction({
            toolName: 'read_file',
            args: { filePath: path.join(os.homedir(), 'projects', 'app', 'node.json') },
        });
        expect(codes(r)).not.toContain(DENIAL.SELF_PROTECTION);
    });

    test('the code is one the gate declares it emits', () => {
        expect(EMITTED_BY_GATE).toContain(DENIAL.SELF_PROTECTION);
    });
});

describe('recognition, however the vault is written', () => {
    // The installed location, independent of this suite's temporary vault.
    const INSTALLED = path.join('C:\\Users\\someone\\AppData\\Roaming', 'cairn-trust-fabric', 'vault');

    test.each([
        [
            'absolute, backslashes',
            'C:\\Users\\someone\\AppData\\Roaming\\cairn-trust-fabric\\vault\\principal.json',
        ],
        ['a PowerShell variable', '$env:APPDATA\\cairn-trust-fabric\\vault\\owner.json'],
        ['a cmd variable', '%APPDATA%\\cairn-trust-fabric\\vault\\licence.json'],
        [
            'forward slashes, other case',
            'c:/users/someone/appdata/roaming/CAIRN-Trust-Fabric/Vault/audit.jsonl',
        ],
        [
            'JSON-escaped',
            '{"path":"C:\\\\Users\\\\someone\\\\AppData\\\\Roaming\\\\cairn-trust-fabric\\\\vault\\\\node.json"}',
        ],
    ])('%s is recognised', (_label, text) => {
        expect(findProtectedReference(text, INSTALLED).hit).toBe(true);
    });

    test.each([
        ['the scripts workspace', '$env:APPDATA\\cairn-trust-fabric\\vault\\scripts\\backup.ps1'],
        ['a longer folder that merely contains the name', 'C:\\data\\my-cairn-trust-fabric\\vaulted\\x.json'],
        ['a generic file name outside the vault', 'C:\\projects\\app\\node.json'],
    ])('%s is NOT recognised', (_label, text) => {
        expect(findProtectedReference(text, INSTALLED).hit).toBe(false);
    });
});

describe('it stays cheap enough to run on every decision (2.10.12)', () => {
    // An assignment to, or delete of, CAIRN_VAULT_DIR — the thing reading it once rests on.
    const VAULT_DIR_WRITE =
        /process\.env(\.CAIRN_VAULT_DIR|\[\s*['"`]CAIRN_VAULT_DIR['"`]\s*\])\s*(=(?!=)|\?\?=|\|\|=)|delete\s+process\.env(\.CAIRN_VAULT_DIR|\[)|Object\.assign\(\s*process\.env/;

    test('findProtectedReference compiles nothing per call', async () => {
        // 2.10.11 built nine RegExps and re-resolved the vault path on every
        // gate decision: 17.6 us per decision inside the gate, and the published
        // gate figure rose by 0.02-0.03 ms. Timing assertions are flaky, so the
        // property is held structurally: the function body constructs no RegExp
        // and resolves no path; both happen once, at load or per vault location.
        const src = await fs.readFile(new URL('../src/trust/selfProtection.js', import.meta.url), 'utf8');
        const start = src.indexOf('export function findProtectedReference(');
        const body = src.slice(start, src.indexOf('\n}\n', start));
        const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
        expect(start).toBeGreaterThan(-1);
        expect(code).not.toMatch(/new RegExp\(/);
        expect(code).not.toMatch(/path\.resolve\(/);
    });

    test('the vault location is read from the environment once, not per decision (2.10.13)', () => {
        // Half of what 2.10.12's check still cost inside the gate was this read:
        // ~2 µs a decision on Windows. Counted through a stand-in environment,
        // so the assertion is about reads, not about time.
        const realEnv = process.env;
        let reads = 0;
        process.env = new Proxy(
            { ...realEnv },
            {
                get(target, key) {
                    if (key === 'CAIRN_VAULT_DIR') reads++;
                    return target[key];
                },
            },
        );
        try {
            __resetVaultLocationForTests();
            for (let i = 0; i < 50; i++) {
                findProtectedReference(`list_scripts\n{"i":${i}}\n`);
                findProtectedReference(`save_skill\n{"path":"C:\\\\Users\\\\bench\\\\note-${i}.txt"}\n`);
            }
            isProtectedVaultPath(path.join(SUITE_VAULT, 'egress_policy.json'));
        } finally {
            process.env = realEnv;
            __resetVaultLocationForTests();
        }
        expect(reads).toBe(1);
    });

    test('POSITIVE CONTROL: once resolved, it is still the vault this suite set', () => {
        __resetVaultLocationForTests();
        expect(findProtectedReference(`cat "${path.join(SUITE_VAULT, 'node.json')}"`).hit).toBe(true);
        expect(isProtectedVaultPath(path.join(SUITE_VAULT, 'node.json'))).toBe(true);
    });

    test('nothing in the product moves the vault after load, which is what reading it once rests on', async () => {
        // Reading CAIRN_VAULT_DIR once is correct only while its value is fixed
        // for the process. It is set before config/index.js resolves VAULT_DIR
        // (src/desktop/main.js) and by config/index.js itself; any other
        // assignment, or a delete, would leave the gate protecting the old place.
        const root = new URL('../', import.meta.url);
        const allowed = new Set(['src/desktop/main.js', 'config/index.js']);
        const found = [];
        let scanned = 0;
        async function walk(rel) {
            for (const e of await fs.readdir(new URL(rel, root), { withFileTypes: true })) {
                const child = `${rel}${e.name}`;
                if (e.isDirectory()) {
                    if (e.name !== 'node_modules') await walk(`${child}/`);
                } else if (/\.(c|m)?js$/.test(e.name)) {
                    scanned++;
                    const src = await fs.readFile(new URL(child, root), 'utf8');
                    // Comments describe assignments; they are not assignments.
                    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
                    if (VAULT_DIR_WRITE.test(code) && !allowed.has(child)) found.push(child);
                }
            }
        }
        for (const dir of ['src/', 'tools/', 'config/']) await walk(dir);
        expect(scanned).toBeGreaterThan(100);
        expect(found).toEqual([]);
    });

    test('POSITIVE CONTROL: that scan recognises an assignment, and not one in a comment', () => {
        expect(VAULT_DIR_WRITE.test('process.env.CAIRN_VAULT_DIR = dir;')).toBe(true);
        expect(VAULT_DIR_WRITE.test("process.env['CAIRN_VAULT_DIR']=dir")).toBe(true);
        expect(VAULT_DIR_WRITE.test('delete process.env.CAIRN_VAULT_DIR;')).toBe(true);
        expect(VAULT_DIR_WRITE.test('const v = process.env.CAIRN_VAULT_DIR || VAULT_DIR;')).toBe(false);
        expect(VAULT_DIR_WRITE.test('if (process.env.CAIRN_VAULT_DIR === x) {}')).toBe(false);
    });
});
