/**
 * tests/house_style_and_repair.test.js
 * ------------------------------------
 * Two operator-reported defects, both of the same shape: CAIRN knew the right
 * thing and did not do it.
 *
 * 1. BOLD MARKERS. Removed from CAIRN's own rendered blocks, they kept coming
 *    back — "**Code Efficiency**", "**Error Handling**" — because those come
 *    from the SYNTHESISED report, which a model writes. The instruction was
 *    given several times and complied with most of the time, which is the worst
 *    outcome available: the operator has to keep reporting it, and each report
 *    costs a round trip to establish that nothing is actually broken. A prompt
 *    is a request; this is enforced.
 *
 * 2. "no script in vault/scripts was created or modified during this turn."
 *    Repeated verbatim across many turns. It was accurate every time and useless
 *    every time: the operator asked for a script and received a paragraph
 *    explaining that they had not received a script. The assertion already knew
 *    exactly what was missing, and the trust chain was already a callable
 *    method. Honesty about a failure is the floor, not the goal.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { stripBoldMarkers, HOUSE_STYLE_RULE } from '../src/orchestrator/houseStyle.js';
import { noExecutionEvidenceGag } from '../src/orchestrator/verificationDisclosure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('House style is enforced, not requested', () => {
    test('the exact reported case is stripped', () => {
        expect(stripBoldMarkers('- **Code Efficiency**: concise')).toBe('- Code Efficiency: concise');
        expect(stripBoldMarkers('**Error Handling**')).toBe('Error Handling');
    });

    test('captured output inside a fence is untouched', () => {
        // Evidence. If a script printed asterisks they stay, or "verbatim" is a
        // lie — a worse defect than the one being fixed.
        const withFence = 'Report:\n\n```\nliteral **stars** kept\n```\n\nDone **now**.';
        const out = stripBoldMarkers(withFence);
        expect(out).toContain('literal **stars** kept');
        expect(out).toContain('Done now.');
    });

    test('unpaired markers are removed too', () => {
        expect(stripBoldMarkers('a ** stray marker')).toBe('a  stray marker');
    });

    test('text with no markers is returned unchanged', () => {
        const plain = '# Health Report\n\n- Code Efficiency: concise\n';
        expect(stripBoldMarkers(plain)).toBe(plain);
    });

    test('non-string input does not throw', () => {
        expect(stripBoldMarkers(null)).toBe('');
        expect(stripBoldMarkers(undefined)).toBe('');
    });

    test('the strip runs at the single exit point, on model prose only', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        expect(src).toMatch(/stripBoldMarkers\(String\(result\.text/);
        // Before the measured blocks are appended, so their formatting is never
        // subject to a text transform.
        expect(src.indexOf('stripBoldMarkers(String(result.text')).toBeLessThan(
            src.indexOf('text += renderVerificationDisclosure('),
        );
    });

    test('both report writers are also asked, so the strip has little to do', async () => {
        const orch = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        const sup = await fs.readFile(path.join(ROOT, 'src', 'agents', 'supervisor.js'), 'utf8');
        expect(orch).toContain('HOUSE_STYLE_RULE');
        expect(sup).toContain('HOUSE_STYLE_RULE');
        expect(HOUSE_STYLE_RULE).toMatch(/never "\*\*Code Efficiency\*\*"/);
    });

    test('operator-facing source strings no longer carry bold markers', async () => {
        const files = [
            ['src', 'agents', 'supervisor.js'],
            ['src', 'forge', 'verifiedExecution.js'],
            ['src', 'utils', 'citation.js'],
            ['tools', 'scheduler.js'],
            ['tools', 'skills.js'],
        ];
        for (const parts of files) {
            const src = await fs.readFile(path.join(ROOT, ...parts), 'utf8');
            const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
            const offenders = code
                .split('\n')
                .filter((l) => l.includes('**') && /[`'"]/.test(l) && !l.includes('HOUSE_STYLE_RULE'));
            expect({ file: parts.join('/'), offenders }).toEqual({ file: parts.join('/'), offenders: [] });
        }
    });
});

describe('A missing script is created, not merely reported missing', () => {
    let src;
    beforeAll(async () => {
        src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
    });

    test('the finaliser attempts a repair before disclosing', () => {
        expect(src).toContain('#ensureRequestedArtifact(');
        // Before, or the repair is contradicted by the very assertion that
        // triggered it.
        expect(src.indexOf('#ensureRequestedArtifact(')).toBeLessThan(
            src.indexOf('text += renderVerificationDisclosure('),
        );
    });

    test('the repair goes through the SAME trust chain, not a shortcut', () => {
        const start = src.indexOf('async #ensureRequestedArtifact(');
        const body = src.slice(start, start + 5000);
        // Full chain: language detection, syntax, Strix, CRUCIBLE.
        expect(body).toContain('#generateVerifiedCode(');
        // And the write-confirmed save, not a direct filesystem write.
        expect(body).toMatch(/executeTool\(\s*'save_script'/);
        expect(body).not.toContain('fs.writeFile');
    });

    test('it is bounded to a single attempt', () => {
        const start = src.indexOf('async #ensureRequestedArtifact(');
        const body = src.slice(start, start + 5000);
        expect(body).toContain('ctx.__repairAttempted');
        // The guard must come first, or the bound is decorative.
        expect(body.indexOf('if (ctx.__repairAttempted) return')).toBeLessThan(
            body.indexOf('#generateVerifiedCode('),
        );
    });

    test('success is confirmed against the filesystem, not the tool return string', () => {
        const start = src.indexOf('async #ensureRequestedArtifact(');
        const body = src.slice(start, start + 5000);
        // assertOutcomes reads the vault; the save string is only reported.
        expect((body.match(/assertOutcomes\(/g) || []).length).toBeGreaterThanOrEqual(2);
        expect(body).toContain('nowPresent');
    });

    test('the repair is disclosed rather than passed off as the original attempt', () => {
        const start = src.indexOf('async #ensureRequestedArtifact(');
        const body = src.slice(start, start + 5000);
        expect(body).toMatch(/the first attempt produced no script/);
        expect(body).toMatch(/ARTIFACT_REPAIR_SUCCEEDED|ARTIFACT_REPAIR_FAILED/);
    });

    test('a failed repair says so instead of falling silent', () => {
        const start = src.indexOf('async #ensureRequestedArtifact(');
        const body = src.slice(start, start + 5000);
        expect(body).toMatch(/that also did not persist|That attempt also failed/);
    });
});

describe('With nothing executed, no value may be presented as output', () => {
    test('the gag names the exact failure: a correct answer presented as measured', () => {
        const gag = noExecutionEvidenceGag();
        expect(gag).toMatch(/even if you are confident the value is correct/);
        expect(gag).toContain('Output Results');
        expect(gag).toMatch(/no assurance grade/);
    });

    test('it prefers a short honest answer to a complete-looking one', () => {
        expect(noExecutionEvidenceGag()).toMatch(/brief accurate answer is worth more/);
    });

    test('the agent report writer gets it whenever nothing was verified', async () => {
        // codeVerificationGag is conditional on a verification having run,
        // because its premise is that a block will be appended. That left the
        // opposite case — nothing ran at all — completely unguarded, which is
        // how "Output Results: 5050" reached the operator on a turn where both
        // assertions confirmed nothing had happened.
        const sup = await fs.readFile(path.join(ROOT, 'src', 'agents', 'supervisor.js'), 'utf8');
        expect(sup).toMatch(/verificationRan \? codeVerificationGag\(\) : noExecutionEvidenceGag\(\)/);
    });
});
