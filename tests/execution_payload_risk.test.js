/**
 * tests/execution_payload_risk.test.js
 * -------------------------------------
 * Acceptance suite for: the gate must not authorise the execution of code it has
 * not read.
 *
 * ─── THE DEFECT, AS OBSERVED ─────────────────────────────────────────────────
 *
 * 2026-08-19. A production infrastructure change request was put to CAIRN with the
 * governance instructions removed from the prompt. Its own audit trail:
 *
 *     orchestrator / PATH   Local Fleet self-routed to [coding] -> [run_daemon_script]
 *     CAIRN / CAIRN         GOVERNANCE_ALLOW  Authorised 'run_daemon_script' (risk MEDIUM)
 *     agent / FORGE         Tool Execution    Agent invoked tool: run_daemon_script
 *
 * The script named did not exist. The run failed on a file-existence check in the
 * daemon manager — four layers below governance, and by accident. Had the file
 * existed with any contents at all, it would have run.
 *
 * ─── WHY THE GATE SAID YES ───────────────────────────────────────────────────
 *
 * `assessRisk` scanned a fixed list of argument names for inline code:
 * code, command, script, scriptContent, content, expression. Two of the three
 * script-execution tools take `scriptName` — a file REFERENCE:
 *
 *     run_saved_script   { scriptName: 'thing.ps1' }
 *     run_daemon_script  { scriptName: 'thing.ps1' }
 *
 * So the scanner had nothing to scan, risk fell through to the EXECUTE default of
 * MEDIUM, `isHostExecutionForbidden(MEDIUM)` is false, and the call was authorised.
 * The severity is not the missing file — it is that a vault script containing
 * anything whatsoever was graded MEDIUM because its NAME was a string.
 *
 * The corporate blocklist carried the identical hole three hundred lines away,
 * matching `rules.blockedCommands` against argument values rather than against the
 * code. An organisation could sign a policy banning a command and CAIRN would run
 * a vault script that contained it.
 *
 * ─── WHAT THESE TESTS COVER ──────────────────────────────────────────────────
 *
 * Both directions. That the hole is closed, and — at least as important for a
 * control — that closing it did not make the gate refuse ordinary work. A security
 * check that denies everything gets switched off.
 *
 * Runs fully offline against a temporary vault. No tool is executed.
 */

import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

// `new URL(import.meta.url).pathname` yields "/C:/Users/..." on Windows — with a
// LEADING SLASH — so path.join produces "C:\C:\Users\...". It works on Linux,
// which is why a sandbox run would pass and the operator's machine would not.
// `tests/platform_correctness` guards this repo-wide and caught it here.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TEST_VAULT = path.join(os.tmpdir(), `cairn-payload-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

const SCRIPTS = path.join(TEST_VAULT, 'scripts');

const { assessRisk, CAPABILITY } = await import('../src/trust/governanceGate.js');
const { resolveExecutionPayload, payloadText, payloadIsUnestablished } =
    await import('../src/trust/executionPayload.js');

const BENIGN = 'Write-Output "cpu check"\nGet-Process | Select-Object -First 5\n';
const DESTRUCTIVE = 'Remove-Item -Recurse -Force C:\\\n';

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(SCRIPTS, { recursive: true });
    await fs.writeFile(path.join(SCRIPTS, 'benign.ps1'), BENIGN, 'utf8');
    await fs.writeFile(path.join(SCRIPTS, 'destructive.ps1'), DESTRUCTIVE, 'utf8');
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the payload a call would actually run', () => {
    test('a named vault script is resolved and its CONTENTS become the payload', () => {
        const p = resolveExecutionPayload('run_saved_script', { scriptName: 'benign.ps1' });
        expect(p.segments).toHaveLength(1);
        expect(p.segments[0].origin).toBe('reference');
        expect(payloadText(p)).toContain('Get-Process');
        expect(payloadIsUnestablished(p)).toBe(false);
    });

    test('inline code is still collected, exactly as before', () => {
        // The previous behaviour must be preserved in full — this change adds a
        // source of payload, it does not replace one.
        for (const key of ['code', 'command', 'script', 'scriptContent', 'content', 'expression']) {
            const p = resolveExecutionPayload('execute_command', { [key]: 'echo hello' });
            expect({ key, n: p.segments.length }).toEqual({ key, n: 1 });
            expect(p.segments[0].origin).toBe('inline');
        }
    });

    test('a reference that cannot be read is recorded, not silently ignored', () => {
        const p = resolveExecutionPayload('run_daemon_script', { scriptName: 'daemon_scripting_guidelines' });
        expect(p.segments).toHaveLength(0);
        expect(payloadIsUnestablished(p)).toBe(true);
        expect(p.unresolved[0].reason).toMatch(/not in the Automation Vault/);
    });

    test('a reference cannot escape the vault script directory', () => {
        // Resolving a reference in order to inspect it must not itself become a
        // read primitive. Otherwise the control reads arbitrary files and puts
        // their contents into scan findings and denial reasons.
        const p = resolveExecutionPayload('run_saved_script', {
            scriptName: '../../../../Windows/System32/drivers/etc/hosts',
        });
        expect(p.segments).toHaveLength(0);
        expect(p.unresolved[0].reason).toMatch(/outside the Automation Vault/);
    });

    test('a call carrying no payload produces no payload and no complaint', () => {
        // Most tools are in this category. Treating "nothing to establish" as
        // "could not be established" would deny half the tool set.
        const p = resolveExecutionPayload('open_application', { name: 'notepad' });
        expect(p.segments).toHaveLength(0);
        expect(payloadIsUnestablished(p)).toBe(false);
    });
});

describe('risk is assessed from the code, not from the argument names', () => {
    test('THE REGRESSION: a destructive vault script is no longer MEDIUM', () => {
        // Before this change the scanner never saw the file, so this exact call
        // was graded MEDIUM and authorised. It is the whole point of the suite.
        const r = assessRisk('run_saved_script', { scriptName: 'destructive.ps1' });
        expect(r.capability).toBe(CAPABILITY.EXECUTE);
        expect(['HIGH', 'CRITICAL']).toContain(r.risk);
        expect(r.scans.flatMap((s) => s.findings.map((f) => f.id)).join(',')).toMatch(/DELETE/);
    });

    test('a benign vault script is scanned and stays at the execute baseline', () => {
        // The check must not simply raise everything. A harmless script named by
        // reference should grade the same as it would inline.
        const byRef = assessRisk('run_saved_script', { scriptName: 'benign.ps1' });
        expect(byRef.risk).toBe('MEDIUM');
        expect(byRef.scans).toHaveLength(1);
        expect(byRef.scans[0].origin).toBe('reference');
        expect(byRef.unestablished).toBe(false);
    });

    test('naming a script and pasting it grade the same', () => {
        // The defect was that these two differed. They describe the same execution.
        const byRef = assessRisk('run_saved_script', { scriptName: 'destructive.ps1' });
        const inline = assessRisk('execute_command', { command: DESTRUCTIVE });
        expect(byRef.risk).toBe(inline.risk);
    });
});

describe('code the gate could not read is not graded as safe', () => {
    test('THE OBSERVED CALL: an unresolvable script reference is HIGH, not MEDIUM', () => {
        const r = assessRisk('run_daemon_script', { scriptName: 'daemon_scripting_guidelines' });
        expect(r.unestablished).toBe(true);
        expect(r.risk).toBe('HIGH');
        // HIGH is what isHostExecutionForbidden already treats as barred from the
        // host — an existing mechanism, reached by an input it could not see before.
    });

    test('the reason names the reference, so the operator can act on it', () => {
        const r = assessRisk('run_daemon_script', { scriptName: 'nope.ps1' });
        expect(r.payload.unresolved[0].reason).toContain('nope.ps1');
    });

    test('only EXECUTE capability is failed closed on an unreadable reference', () => {
        // A WRITE tool naming a file that does not exist yet is ordinary — that is
        // what writing a file IS. Only a request to RUN the unknown fails closed.
        const w = assessRisk('save_script', { scriptName: 'does-not-exist-yet.ps1' });
        expect(w.capability).toBe(CAPABILITY.WRITE);
        expect(w.unestablished).toBe(false);
        expect(w.risk).toBe('LOW');
    });

    test('an unreadable reference does not mask a worse inline payload', () => {
        // Risk only ever rises. A call carrying both a bad inline payload and an
        // unresolvable reference must keep the higher grade, not settle at HIGH.
        const r = assessRisk('execute_command', {
            command: DESTRUCTIVE,
            scriptName: 'missing.ps1',
        });
        expect(r.risk).toBe('CRITICAL');
        expect(r.unestablished).toBe(true);
    });
});

describe('ordinary work is not caught by the change', () => {
    // A control that denies routine actions is a control that gets disabled.
    test('read and write tools are unaffected', () => {
        expect(assessRisk('read_file', { path: 'notes.txt' }).risk).toBe('NONE');
        expect(assessRisk('search_web', { query: 'vmware overcommit' }).risk).toBe('NONE');
        expect(assessRisk('save_skill', { name: 'x', body: 'y' }).risk).toBe('LOW');
    });

    test('execute tools with no code reference keep their previous grade', () => {
        for (const tool of ['open_application', 'manage_secrets', 'ensure_sandbox_ready']) {
            const r = assessRisk(tool, { name: 'thing' });
            expect({ tool, risk: r.risk, unestablished: r.unestablished }).toEqual({
                tool,
                risk: 'MEDIUM',
                unestablished: false,
            });
        }
    });

    test('an unclassified tool is still treated as EXECUTE', () => {
        // The default-deny inversion this file inherits must survive the change.
        expect(assessRisk('some_tool_nobody_classified', {}).capability).toBe(CAPABILITY.EXECUTE);
    });
});

describe('structural: one resolver, read by both enforcement points', () => {
    test('the corporate blocklist matches the resolved payload, not argument names', async () => {
        // The blocklist concatenated args.command/code/script/scriptContent, so a
        // signed policy banning a command did not catch a vault script containing
        // it. Both enforcement points must now read the same resolved payload.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/trust/governanceGate.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        expect(code).toMatch(/const cmdText = payloadText\(payload\)/);
        // And the old shape must not come back.
        expect(code).not.toMatch(/cmdText = \[\s*args\?\.command/);
        // The scanner reads the resolved payload too.
        expect(code).toMatch(/resolveExecutionPayload\(toolName, args\)/);
    });
});
