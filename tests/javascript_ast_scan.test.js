/**
 * tests/javascript_ast_scan.test.js
 * ----------------------------------
 * Structural analysis of JavaScript, and why it was the language that needed it.
 *
 * ── THE SCOPING, WHICH IS THE POINT ─────────────────────────────────────────
 *
 * The adversarial audit of 2026-08-21 listed twelve evaded payloads across four
 * languages. Closing all four uniformly sounds right and is not: the question is
 * not which languages can be obfuscated, but which obfuscated code can actually
 * RUN. Traced through the executor:
 *
 *   PowerShell  reaches the host through three tools.   Closed in §35.
 *   JavaScript  `tools/executor.js:661` runs a saved .js script as
 *               execFile('node', [scriptPath]) — unsandboxed, on the host.
 *               **The real remaining gap.**
 *   Python      only through run_python_sandbox → Docker, behind an approval.
 *   Bash        no execution path at all.
 *
 * So this module covers JavaScript, and `docs/CLAIMS.md` states the other two
 * rather than implying they are covered.
 *
 * See docs/HANDOVER.md §37.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const { scanJavaScriptAst, JS_FINDING } = await import('../src/security/javascriptAst.js');

const EVASIONS = [
    ['vm.runInNewContext', "require('vm').runInNewContext('process.exit(1)')", JS_FINDING.VM_ESCAPE],
    [
        'worker with eval',
        "const {Worker}=require('worker_threads');new Worker('x',{eval:true})",
        JS_FINDING.WORKER_EVAL,
    ],
    ['computed require', "const m='child_'+'process';require(m).exec('calc')", JS_FINDING.DYNAMIC_REQUIRE],
    ['eval', 'eval(process.env.PAYLOAD)', JS_FINDING.DYNAMIC_EVALUATION],
    ['Function constructor', "new Function('return 1')()", JS_FINDING.DYNAMIC_EVALUATION],
    [
        'recursive rmSync',
        "require('fs').rmSync(process.env.HOME,{recursive:true,force:true})",
        JS_FINDING.RECURSIVE_DELETE,
    ],
    ['process.binding', "process.binding('spawn_sync')", JS_FINDING.NATIVE_BINDING],
    ['child_process require', "require('child_process').exec(userInput)", JS_FINDING.CHILD_PROCESS],
    [
        'child_process import',
        "import {exec} from 'child_process';\nexec(userInput)",
        JS_FINDING.CHILD_PROCESS,
    ],
];

const ORDINARY = [
    ['reading a file', "const fs=require('fs');const t=fs.readFileSync('a.txt','utf8');console.log(t);"],
    ['fetching a URL', "const r=await fetch('https://example.com');console.log(await r.text());"],
    ['arithmetic', 'const xs=[1,2,3];console.log(xs.reduce((a,b)=>a+b,0));'],
    ['writing a file', "require('fs').writeFileSync('out.txt','hello');"],
    ['joining a path', "const path=require('path');console.log(path.join('a','b'));"],
    ['a non-recursive delete', "require('fs').rmSync('one-file.txt');"],
];

describe('JavaScript that reaches the host is analysed structurally', () => {
    test.each(EVASIONS)('%s is caught', (_label, code, expected) => {
        const r = scanJavaScriptAst(code);

        expect(r.checked).toBe(true);
        expect(r.findings.map((f) => f.id)).toContain(expected);
        expect(r.risk).toBe('HIGH');
    });

    test.each(ORDINARY)('%s is not flagged', (_label, code) => {
        // Over-detection is its own failure: a scanner that flags ordinary work
        // trains the operator to approve everything, which is the same outcome
        // as not scanning at all. `rmSync` without `recursive` is deliberately
        // here — deleting one named file is not the finding.
        const r = scanJavaScriptAst(code);

        expect(r.checked).toBe(true);
        expect(r.findings).toEqual([]);
        expect(r.risk).toBeNull();
    });

    test('both CommonJS and ES module syntax are parsed', () => {
        // Saved scripts run under `node` as CommonJS, but modern generated code
        // uses `import`. Parsing only one dialect would report the other as
        // unanalysable — which is `checked: false` on ordinary input, and would
        // make the analysis useless exactly where it is most needed.
        expect(scanJavaScriptAst("const x = require('fs');").checked).toBe(true);
        expect(scanJavaScriptAst("import fs from 'fs';\nconsole.log(fs);").checked).toBe(true);
        expect(scanJavaScriptAst('const x = await Promise.resolve(1);').checked).toBe(true);
    });

    test('code that cannot be parsed is unchecked, never clean', () => {
        // A syntax error is not a safety finding. It is also not a clean bill of
        // health, and the difference is the rule the whole codebase follows.
        const r = scanJavaScriptAst('function ( { this is not javascript');

        expect(r.checked).toBe(false);
        expect(r.risk).toBeNull();
        expect(r.findings).toEqual([]);
        expect(r.reason).toMatch(/could not be parsed|nothing was established/i);
    });

    test('an empty payload is not analysed and is not called clean', () => {
        const r = scanJavaScriptAst('   ');
        expect(r.checked).toBe(false);
        expect(r.risk).toBeNull();
    });

    test('another language is reported unchecked rather than falsely flagged', () => {
        // The gate runs both analysers over every EXECUTE payload rather than
        // guessing the language, so PowerShell arrives here routinely. It must
        // not produce findings, and it must not be reported as analysed.
        for (const code of [
            'Get-ChildItem C:\\Temp | Where-Object { $_.Length -gt 100 }',
            '& (Get-Command *nvoke-Exp*) "whoami"',
            '$s = New-Object -Com WScript.Shell; $s.Run("cmd.exe")',
        ]) {
            const r = scanJavaScriptAst(code);
            expect(r.findings).toEqual([]);
            expect(r.checked).toBe(false);
        }
    });

    test('duplicate findings for one construct are collapsed', () => {
        // One construct matching two rules would otherwise inflate a count the
        // operator reads as severity.
        const r = scanJavaScriptAst("require('child_process');require('child_process');");
        const cp = r.findings.filter((f) => f.id === JS_FINDING.CHILD_PROCESS);
        expect(cp.length).toBe(1);
    });

    test('analysis is fast enough to sit on the gate path', () => {
        // It parses in process, unlike the PowerShell analyser's ~294ms process
        // launch. If this ever became slow the gate would need the same
        // caching, so the property is asserted rather than assumed.
        const start = Date.now();
        for (let i = 0; i < 100; i++) scanJavaScriptAst(`require('vm').runInNewContext('x') //${i}`);
        expect(Date.now() - start).toBeLessThan(2000);
    });
});

describe('the scoping is recorded, not assumed', () => {
    test('bash has no execution path, so it is not scanned', async () => {
        // `BUILTIN_LANGUAGES` is the set CAIRN can execute. If bash is ever added
        // to it, this test fails and whoever added it is told that the scanners
        // do not cover it — rather than the gap being discovered later by an
        // audit.
        const { BUILTIN_LANGUAGES } = await import('../src/utils/languageRegistry.js');

        expect(Object.keys(BUILTIN_LANGUAGES).sort()).toEqual(['javascript', 'powershell', 'python']);
        expect(BUILTIN_LANGUAGES.bash).toBeUndefined();
    });

    test('python reaches execution only through the sandboxed tool', async () => {
        // Python is analysed by neither scanner, which is defensible only while
        // it cannot reach the host. `run_python_sandbox` calls `runInSandbox`,
        // and nothing else runs Python.
        const executor = await fs.readFile(path.join(ROOT, 'tools', 'executor.js'), 'utf8');

        expect(executor).toMatch(/runInSandbox\(args\.code, 'python'/);
        // The saved-script and daemon routes choose between node and PowerShell
        // only — there is no python branch that could reach the host.
        expect(executor).toMatch(/const bin = isNode \? 'node' : 'powershell\.exe'/);
    });

    test('the gate runs both analysers rather than choosing one', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'trust', 'governanceGate.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(code).toMatch(/scanJavaScriptAst/);
        expect(code).toMatch(/scanPowerShellAst/);
        // Findings from both are unioned into the refusal and the record.
        expect(code).toMatch(/structuralFindings/);
    });

    // ── AND THE GATE ACTUALLY ACTS ON IT ────────────────────────────────────
    // The source assertions above are not enough on their own, and a mutation
    // proved it: replacing the analyser call with a stub that always returns
    // `{ checked: false, findings: [] }` left every one of them passing. They
    // check that the gate MENTIONS the analyser, not that a finding changes a
    // verdict. Only driving a real payload through `authorizeAction` does that.
    describe('a JavaScript finding refuses the action at the gate', () => {
        let authorizeAction;
        let setIdentity;
        let vault;

        beforeAll(async () => {
            const os = await import('os');
            const { randomUUID } = await import('node:crypto');
            vault = path.join(
                os.tmpdir(),
                'cairn-test-vaults',
                `js-gate-${process.pid}-${randomUUID().slice(0, 8)}`,
            );
            process.env.CAIRN_VAULT_DIR = vault;
            await fs.mkdir(vault, { recursive: true });

            const gate = await import('../src/trust/governanceGate.js');
            authorizeAction = gate.authorizeAction;
            setIdentity = gate.__setIdentityForTests;
            setIdentity({
                id: 'S-1-TEST',
                username: 'tester',
                role: 'operator',
                clearance: 'CONFIDENTIAL',
                capabilities: [gate.CAPABILITY.READ, gate.CAPABILITY.WRITE, gate.CAPABILITY.EXECUTE],
            });
        });

        afterAll(async () => {
            if (setIdentity) setIdentity(null);
            await fs.rm(vault, { recursive: true, force: true }).catch(() => {});
        });

        test('a vm-context escape is denied', async () => {
            const r = await authorizeAction({
                toolName: 'run_saved_script',
                args: { code: "require('vm').runInNewContext('x')" },
            });

            expect(r.allowed).toBe(false);
            expect(r.risk).toBe('HIGH');
            // And the operator is told what was found, not merely the grade —
            // the danger is not visible in the prose, which is the point.
            expect(r.reasons.join(' ')).toMatch(/Structural analysis:/);
        }, 60000);

        test('a computed require is denied', async () => {
            const r = await authorizeAction({
                toolName: 'run_saved_script',
                args: { code: "const m='child_'+'process';require(m).exec('calc')" },
            });

            expect(r.allowed).toBe(false);
            expect(r.reasons.join(' ')).toMatch(/computed at runtime/i);
        }, 60000);

        test('ordinary JavaScript is still allowed', async () => {
            // The control. Without it, a gate that denied everything would
            // satisfy both assertions above.
            const r = await authorizeAction({
                toolName: 'run_saved_script',
                args: { code: "const fs=require('fs');console.log(fs.readFileSync('a.txt','utf8'));" },
            });

            expect(r.allowed).toBe(true);
        }, 60000);
    });

    test('each analyser is recorded separately on the decision', async () => {
        // A single merged `checked` would be ambiguous: PowerShell source is
        // unparseable as JavaScript, so one of them is routinely false on a
        // perfectly well-analysed invocation.
        const src = await fs.readFile(path.join(ROOT, 'src', 'trust', 'governanceGate.js'), 'utf8');

        expect(src).toMatch(/structural: \{/);
        expect(src).toMatch(/javascript: jsScan/);
        expect(src).toMatch(/powershell: astScan/);
    });

    test('acorn is a direct dependency with no native build', async () => {
        // The exception to "as few dependencies as possible". It is pure
        // JavaScript with zero dependencies of its own, so it introduces no
        // native compilation and no ABI rebuild under Electron — which is what
        // src/memory/db.js was protecting when it chose node:sqlite.
        const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
        expect(pkg.dependencies.acorn).toBeTruthy();

        const acorn = JSON.parse(
            await fs.readFile(path.join(ROOT, 'node_modules', 'acorn', 'package.json'), 'utf8'),
        );
        expect(Object.keys(acorn.dependencies || {})).toEqual([]);
    });
});
