/**
 * tests/language_detection.test.js
 * ---------------------------------
 * Acceptance suite for: code is verified against the language it is written in.
 *
 * WHAT HAPPENED. The orchestrator chose the language from the TOOL NAME:
 *
 *     const lang = routingPlan.action === 'save_script' ? 'javascript' : 'powershell';
 *
 * An action name says nothing about the language of the code the model produced,
 * so every script saved through `save_script` was syntax-checked as JavaScript.
 * The operator asked for a PowerShell probe script; it went to `node --check`,
 * failed on its first comment line, drove three futile repair cycles, and
 * returned:
 *
 *     FORGE performed 3 automated verification cycles. Code syntax could not be
 *     resolved automatically.
 *     - Iteration 1: undefined
 *     - Iteration 2: undefined
 *     - Iteration 3: SyntaxError: Invalid or unexpected token  # sandbox_probe.ps1
 *
 * Three separate failures visible in one message: the wrong checker, a repair loop
 * that could never converge, and a defect log that could not name two of the three
 * defects it claimed.
 *
 * The audit trail recorded the reason as "Selected JavaScript (.js) execution for
 * modular Node.js automation and Vault script persistence" — a fluent
 * justification for a decision made by string comparison. Hence `basis`: a
 * rationale must describe evidence that was actually used.
 *
 * Runs fully offline.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { detectLanguage, extensionFor } from '../src/forge/detectLanguage.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The script from test plan A1, which is what exposed this.
const A1_SCRIPT = [
    '# sandbox_probe.ps1',
    'Write-Output (Get-Date)',
    'Write-Output "CAIRN_SANDBOX_PROBE"',
].join('\n');

describe('the regression itself', () => {
    test('the A1 probe script is detected as PowerShell, by content alone', () => {
        const r = detectLanguage(A1_SCRIPT);
        expect(r.language).toBe('powershell');
    });

    test('with its filename, detection is confident', () => {
        const r = detectLanguage(A1_SCRIPT, { filename: 'sandbox_probe.ps1' });
        expect(r.language).toBe('powershell');
        expect(r.confident).toBe(true);
    });

    test('language is never inferred from the action name again', async () => {
        // The structural guard. The value of this test is that it fails if
        // somebody reintroduces the shortcut, which read as perfectly sensible
        // code right up until you asked what an action name knows about syntax.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/orchestrator/index.js'), 'utf8');
        const body = src
            .split('\n')
            .filter((l) => !/^\s*(\/\/|\*)/.test(l))
            .join('\n');

        expect(body).not.toMatch(/action === 'save_script'\s*\?\s*'javascript'/);
        expect(body).toMatch(/detectLanguage\(/);
    });

    test('both call sites use the shared detector', async () => {
        // Two implementations of one decision is how the PowerShell launch sites
        // drifted, and how crucible went missing from one ALL_ROLES list.
        for (const file of ['src/orchestrator/index.js', 'src/agents/supervisor.js']) {
            const src = await fs.readFile(path.join(REPO_ROOT, file), 'utf8');
            expect(src).toMatch(/from '.*forge\/detectLanguage\.js'/);
            expect(src).toMatch(/detectLanguage\(/);
        }
    });
});

describe('evidence beats inference, in a stated order', () => {
    test('an explicit fence outranks everything', () => {
        const r = detectLanguage('```powershell\nconst x = 1;\nconsole.log(x);\n```');
        expect(r.language).toBe('powershell');
        expect(r.basis).toMatch(/fenced/);
    });

    test('a target filename outranks content', () => {
        const r = detectLanguage('some ambiguous text', { filename: 'helper.js' });
        expect(r.language).toBe('javascript');
        expect(r.basis).toMatch(/\.js/);
    });

    test('content is scored on both sides', () => {
        const ps = detectLanguage('$m = Get-CimInstance Win32_OperatingSystem\nWrite-Output $m.Caption');
        const js = detectLanguage('const fs = require("fs");\nconsole.log(fs.readdirSync("."));');

        expect(ps.language).toBe('powershell');
        expect(js.language).toBe('javascript');
        expect(ps.confident).toBe(true);
        expect(js.confident).toBe(true);
    });
});

describe('a guess is labelled as a guess', () => {
    test('empty input is not confident, and says why', () => {
        const r = detectLanguage('');
        expect(r.confident).toBe(false);
        expect(r.basis).toMatch(/no language indicators/i);
    });

    test('ambiguous input is not confident', () => {
        const r = detectLanguage('hello world');
        expect(r.confident).toBe(false);
    });

    test('a basis is always supplied, for the audit log', () => {
        // The whole point. A rationale that does not describe the evidence used is
        // decoration, and decoration in an audit log is worse than silence.
        for (const sample of ['', 'hello', A1_SCRIPT, 'const a = 1;']) {
            const r = detectLanguage(sample);
            expect(typeof r.basis).toBe('string');
            expect(r.basis.length).toBeGreaterThan(10);
        }
    });
});

describe('the defect report can always name its defects', () => {
    test('no rendering path can produce "undefined"', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/forge/verifier.js'), 'utf8');

        // The old line was `${d.syntaxError || d.modelError}`, which rendered
        // `undefined` for every runtime-stage failure — telling the operator a
        // defect existed and refusing to say what it was.
        expect(src).toMatch(/describeDefect/);
        expect(src).toMatch(/runtimeError/);
        expect(src).not.toMatch(/\$\{d\.syntaxError \|\| d\.modelError\}/);
    });

    test('the report points at the language before blaming the code', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/forge/verifier.js'), 'utf8');
        // Because the failure mode that produced it was exactly this, and the
        // operator had no way to tell from the message.
        expect(src).toMatch(/check that .* is the language you expected|wrong parser/i);
    });

    test('a summary that promises output is accompanied by that output', async () => {
        // Round two of the same defect. Once the language was fixed, the report
        // became "Execution failed inside the sandbox — see output." three times,
        // with no output anywhere in it. The first fix picked ONE field with `||`,
        // so `runtimeError` won and `runtimeOutput` — the only actionable part —
        // was dropped. A summary line and its evidence are not alternatives.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/forge/verifier.js'), 'utf8');
        // `\s*` ACROSS the paren, not just after it. This previously required the
        // backtick to sit immediately after `lines.push(`, so the test went red
        // the moment prettier wrapped the call onto its own line — a formatting
        // change, with the property it guards completely untouched. That is the
        // ninth entry in handover §9's table arriving a tenth time: pinning how
        // the code is written rather than what it does.
        expect(src).toMatch(/lines\.push\(\s*`\s*Output:/);
        expect(src).toMatch(/No output was captured/);
    });

    test('the sandbox reason is self-contained', async () => {
        // So that a consumer showing only `reason` still says something specific.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandbox.js'), 'utf8');
        expect(src).toMatch(/produced no output, so the cause is unknown/);
        expect(src).not.toMatch(/'Execution failed inside the sandbox — see output\.'/);
    });

    test('Docker availability probes the daemon, not the CLI', async () => {
        // Round three. `docker --version` is answered by the CLI binary alone and
        // exits 0 with Docker Desktop stopped, so the sandbox path was taken and
        // `docker run` failed on the named pipe — which was then classified as the
        // SCRIPT failing. Three repair cycles against a connection error.
        //
        // This is the rubber-stamp case the syntax canary probe exists to catch,
        // arriving through the sandbox instead of the parser: a checker that always
        // says yes.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandbox.js'), 'utf8');
        expect(src).toMatch(/docker info --format/);
        expect(src).not.toMatch(/execPromise\('docker --version'/);
    });

    test('an unreachable daemon is an environment failure, not a code defect', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandbox.js'), 'utf8');
        expect(src).toMatch(/classifySandboxEnvironmentFailure/);
        expect(src).toMatch(/dockerDesktopLinuxEngine/);
        // ranSuccessfully must be null, not false: "it ran and failed" and "it
        // never ran" are different facts and only one is about the code.
        expect(src).toMatch(/ranSuccessfully: null,\s*\n\s*output,\s*\n\s*reason: envReason/);
    });

    test('the environment branch still reaches the CRUCIBLE audit', async () => {
        // An early return here would have made an environment failure the one
        // outcome that left no audit record — the case COMPASS most needs.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandbox.js'), 'utf8');
        expect(src).not.toMatch(/reason: envReason,\s*\n\s*\};\s*\n\s*return result;/);
        // `\s*` rather than a single space: the call was reformatted across lines
        // when CRUCIBLE was made to actually block (E2), and a pattern pinned to
        // one line failed on a change that preserved the property it guards. The
        // assertion is that the audit is reached with this trace and this pillar,
        // not that it fits on one line.
        expect(src).toMatch(/logPillarContractAudit\(\s*traceId,\s*'crucible'/);
    });

    test('a contract-blocked result is audited BEFORE it is demoted', async () => {
        // CRUCIBLE is BLOCKING and, since 2026-08-31, actually blocks: a result
        // whose contract is violated is demoted to GRADE.UNVERIFIED rather than
        // returned as a verification (E2, handover §88.2).
        //
        // The demotion must not become the path that skips the audit — that would
        // reintroduce the defect above through the fix for a different one, and the
        // blocked case is precisely the one an auditor most needs recorded.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandbox.js'), 'utf8');
        expect(src).toMatch(/enforcePillarContract\(\s*'crucible'/);

        // Matched on structure, not layout. The first version of this assertion
        // pinned an exact multi-line literal and broke when the call was reflowed
        // by the formatter — a test that fails on whitespace teaches people to
        // change tests rather than to read them.
        const auditAt = src.search(/logPillarContractAudit\(\s*traceId,\s*'crucible'/);
        const blockAt = src.search(/if \(enforcement\.blocked\)/);
        expect(auditAt).toBeGreaterThan(-1);
        expect(blockAt).toBeGreaterThan(auditAt);

        // And the demotion is to the floor of the ladder, never to a grade that
        // would let an unverifiable result read as a weaker-but-real verification.
        expect(src).toMatch(/assuranceTier: GRADE\.UNVERIFIED/);
        // `null`, not `false`: refusing to assert success is the point; asserting
        // failure would be the same overclaim pointed the other way.
        expect(src).toMatch(/ranSuccessfully: null,\s*\n\s*contractBlocked: true/);
    });
});

describe('extension mapping', () => {
    test.each([
        ['powershell', '.ps1'],
        ['javascript', '.js'],
    ])('%s maps to %s', (lang, ext) => {
        expect(extensionFor(lang)).toBe(ext);
    });
});
