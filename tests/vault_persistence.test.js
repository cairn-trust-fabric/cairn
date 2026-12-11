/**
 * tests/vault_persistence.test.js
 * -------------------------------
 * A script that was reported saved must actually be on disk.
 *
 * THE THEME THIS CLOSES
 * "Saved to the Automation Vault" was reported for scripts that were never
 * written, repeatedly and on more than one route. Two independent causes:
 *
 *   1. `save_script` returned "Successfully saved" on the strength of writeFile
 *      not throwing. That is a weaker claim than it sounds: a read-only vault, a
 *      full disk, an AV quarantine or a redirected AppData folder all leave the
 *      call succeeding and the file absent. It now reads the file back and
 *      compares length, so the tool answers the same question the outcome
 *      assertion asks the filesystem a moment later — the two cannot disagree.
 *
 *   2. On the multi-agent route, persistence was gated on three regexes scanning
 *      the agent's prose. The PowerShell one recognised a hand-written list of
 *      six tokens containing none of Get-CimInstance, Get-Service or
 *      Get-ComputerInfo — so a script made entirely of Windows admin cmdlets was
 *      invisible, and whether it was saved depended on whether the model had
 *      used backticks. Extraction now matches the Verb-Noun cmdlet convention.
 *
 * Both fixes are in shared code and therefore apply identically to `npm run dev`
 * and to the packaged .exe; the vault directory differs between them, the code
 * path does not.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractGeneratedCode } from '../src/agents/extractCode.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The exact script A2 asks for — three Windows-only cmdlets, nothing else.
const A2_CMDLETS = ['Get-CimInstance Win32_OperatingSystem', 'Get-Service', 'Get-ComputerInfo'];

describe('Agent-path code extraction — convention, not a token list', () => {
    test('finds the A2 script inside a fenced block', () => {
        const out = ['Here is the script:', '', '```powershell', ...A2_CMDLETS, '```', '', 'Done.'].join(
            '\n',
        );
        const r = extractGeneratedCode(out);
        expect(r).not.toBeNull();
        for (const c of A2_CMDLETS) expect(r.code).toContain(c);
    });

    test('finds the A2 script with NO fence at all', () => {
        // The regression case. Every one of these cmdlets was absent from the
        // old token list, so an unfenced answer persisted nothing and said so
        // nowhere.
        const out = ['I produced the following:', '', ...A2_CMDLETS, '', 'That collects the data.'].join(
            '\n',
        );
        const r = extractGeneratedCode(out);
        expect(r).not.toBeNull();
        expect(r.basis).toMatch(/unfenced PowerShell/);
        for (const c of A2_CMDLETS) expect(r.code).toContain(c);
    });

    test('matches cmdlets it has never been told about', () => {
        // The point of matching Verb-Noun rather than listing verbs: a cmdlet
        // invented after this file was written must still be recognised.
        const out = ['Result:', '', 'Get-FutureThing -Name x', 'Set-SomethingNew -Value 1'].join('\n');
        const r = extractGeneratedCode(out);
        expect(r).not.toBeNull();
        expect(r.code).toContain('Get-FutureThing');
    });

    test('a cmdlet mentioned in a sentence is NOT treated as a script', () => {
        // The opposite failure. Persisting prose because it named a cmdlet would
        // fill the vault with junk and make the outcome assertion meaningless.
        expect(extractGeneratedCode('You could use Get-Service to inspect services.')).toBeNull();
        expect(extractGeneratedCode('I recommend Get-ComputerInfo for this.')).toBeNull();
    });

    test('empty and non-code input yield null, not an empty script', () => {
        expect(extractGeneratedCode('')).toBeNull();
        expect(extractGeneratedCode(null)).toBeNull();
        expect(extractGeneratedCode('The weather is fine and nothing was produced.')).toBeNull();
    });

    test('the longest fenced block wins over a short illustrative one', () => {
        const out = [
            'For example `Get-Date`:',
            '```powershell',
            'Get-Date',
            '```',
            'The full script:',
            '```powershell',
            ...A2_CMDLETS,
            '```',
        ].join('\n');
        const r = extractGeneratedCode(out);
        expect(r.code).toContain('Get-ComputerInfo');
    });

    test('unfenced JavaScript is found too', () => {
        const r = extractGeneratedCode('Output:\n\nconst os = require("os");\nconsole.log(os.totalmem());\n');
        expect(r).not.toBeNull();
        expect(r.basis).toMatch(/JavaScript/);
    });
});

/**
 * Extract the save_script handler by brace matching.
 *
 * These tests used `source.slice(start, start + 6000)`, and the block outgrew
 * the window the moment a guard was added ahead of the success return: the
 * success string fell outside the slice, indexOf returned -1, and the ordering
 * assertion failed on a change that made the code stricter. A magic offset is a
 * silent expiry date. Brace matching has no number to get wrong.
 */
function saveScriptBlock(source) {
    const start = source.indexOf("if (name === 'save_script')");
    if (start === -1) return '';
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}' && --depth === 0) return source.slice(open, i + 1);
    }
    return '';
}

describe('save_script confirms its own write', () => {
    let source;
    let body;
    beforeAll(async () => {
        source = await fs.readFile(path.join(ROOT, 'tools', 'executor.js'), 'utf8');
        body = saveScriptBlock(source);
    });

    test('the handler is located in full, so nothing below asserts on a truncation', () => {
        expect(body.length).toBeGreaterThan(1000);
        expect(body).toContain('Successfully saved script');
    });

    test('the write is read back before success is reported', () => {
        expect(body).toContain('await fs.readFile(scriptPath');
        expect(body).toMatch(/written\.length !== rawCode\.length/);
    });

    test('every failure mode returns SAVE FAILED rather than a success string', () => {
        const failures = (body.match(/SAVE FAILED/g) || []).length;
        // write threw / could not be read back / wrong length
        expect(failures).toBeGreaterThanOrEqual(3);
    });

    test('the success string is only reachable after the read-back', () => {
        const readBack = body.indexOf('await fs.readFile(scriptPath');
        const success = body.indexOf('Successfully saved script');
        // Both must be present, or "less than" compares against -1 and passes
        // or fails for the wrong reason.
        expect(readBack).toBeGreaterThan(-1);
        expect(success).toBeGreaterThan(-1);
        expect(readBack).toBeLessThan(success);
    });

    test('the supervisor no longer carries its own extraction regexes', async () => {
        const sup = await fs.readFile(path.join(ROOT, 'src', 'agents', 'supervisor.js'), 'utf8');
        const code = sup.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).toContain('extractGeneratedCode(');
        // The specific token list that made the A2 script invisible.
        expect(code).not.toContain('Get-NetTCPConnection');
        expect(code).not.toContain('rawPsMatch');
    });
});

describe('The vault verifies at its own boundary', () => {
    /**
     * A4 EXPOSED THE LAST UNGUARDED ROUTE.
     *
     * The trust chain was attached to the orchestrator's code-generation path and
     * to the supervisor's prose-extraction loop. An agent that simply CALLS
     * save_script as a tool reached neither. A4's audit trail:
     *
     *   Routing Decision [spawn_agents]
     *   Agent Executed Tool [save_script]
     *   Agent Executed Tool [run_saved_script]
     *
     * No FORGE_VERIFICATION_STARTED, no CRUCIBLE entry. An unverified script was
     * written to the vault and then executed on the HOST, unsandboxed.
     *
     * The reporting gap was the visible symptom. The standing problem is that the
     * vault is the store of things run LATER — by the scheduler, by daemons, by
     * run_saved_script — so anything landing there unverified is a liability that
     * outlives the turn that created it.
     */
    let body;
    beforeAll(async () => {
        const src = await fs.readFile(path.join(ROOT, 'tools', 'executor.js'), 'utf8');
        body = saveScriptBlock(src);
    });

    test('an unaccompanied save verifies before writing', () => {
        expect(body).toContain('let verification = args.__verification || null;');
        expect(body).toContain('verifyAndRepairCode(');
    });

    test('verification failure refuses the write rather than warning about it', () => {
        expect(body).toMatch(/VAULT_SAVE_BLOCKED_UNVERIFIED/);
        expect(body).toMatch(/did not pass verification, so it was not written/);
        // And says why the vault holds a higher bar than a chat reply.
        expect(body).toMatch(/run later by the scheduler or a daemon/);
    });

    test('a verifier that throws does not become a silent bypass', () => {
        expect(body).toMatch(/verification could not run/);
        // The catch sets success:false, so the refusal path is taken.
        expect(body).toMatch(/success: false/);
    });

    test('the code stored is the code that was verified', () => {
        // Repair can rewrite the source; storing the original would mean the
        // vault holds something no check ever saw.
        expect(body).toContain('if (verification.code) rawCode = verification.code;');
    });

    test('ordering: Strix, then verification, then write, then read-back', () => {
        const strix = body.indexOf('runStrixAudit(rawCode');
        const verify = body.indexOf('verifyAndRepairCode(');
        const write = body.indexOf('await fs.writeFile(scriptPath');
        const readBack = body.indexOf('await fs.readFile(scriptPath');
        for (const i of [strix, verify, write, readBack]) expect(i).toBeGreaterThan(-1);
        expect(strix).toBeLessThan(verify);
        expect(verify).toBeLessThan(write);
        expect(write).toBeLessThan(readBack);
    });

    test('the orchestrator hands over its own measurement instead of paying twice', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        // Both routes.
        expect((src.match(/__verification = generated\.verification/g) || []).length).toBe(2);
    });

    test('the result reaches the disclosure on the agent route', async () => {
        // A tool returns a string, so the structured result has nowhere else to
        // go. Without this the block would still be absent on exactly the route
        // A4 exercised.
        const ex = await fs.readFile(path.join(ROOT, 'tools', 'executor.js'), 'utf8');
        expect(ex).toContain('export function consumeLastSaveVerification()');
        // Consumed, not read — a stale grade must not be rendered by a later turn.
        expect(ex).toMatch(/lastSaveVerification = null;\s*\n\s*return v;/);

        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        expect(src).toContain('consumeLastSaveVerification()');
    });
});
