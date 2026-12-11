/**
 * tests/python_language_support.test.js
 * -------------------------------------
 * A3: "Write and verify a Python script that prints the sum of the first 100
 * integers. I want it sandbox executed."
 *
 * WHAT CAME BACK
 *   - saved as `untitled.ps1`
 *   - "Syntax: checked with `powershell -NoProfile -NonInteractive`"
 *   - run with pwsh, which reported that 'range' is not a recognised cmdlet
 *   - the saved file began with a literal ```python line
 *   - assurance grade: `deterministic` — the second-highest in the system
 *
 * FIVE DEFECTS, each independently sufficient to produce a wrong answer:
 *
 *   1. detectLanguage knew only PowerShell and JavaScript, while CRUCIBLE has
 *      run python:3.12-alpine since ADR-0008. A detector that knows fewer
 *      languages than the executor is a silent mistranslation layer.
 *   2. save_script appended '.ps1' to anything not already .ps1/.js, so the file
 *      became untitled.ps1 — and the filename is evidence detectLanguage trusts,
 *      so the mistranslation then reinforced itself.
 *   3. Fence stripping used `^```[a-z]*\n`, which only matched when the fence was
 *      the very first thing in the string and knew nothing about \r\n. One line
 *      of preamble left the markdown in the saved file.
 *   4. `stdout || stderr` meant a script that printed nothing and failed noisily
 *      was indistinguishable from one that printed its results.
 *   5. The ladder promoted to `deterministic` — which sits ABOVE
 *      `behaviour_checked` — while the behavioural rung had been SKIPPED for want
 *      of a derivable check. Two runs of a script that produced only errors gave
 *      identical output, and identical was read as deterministic.
 *
 * The fifth is the one that matters most: an ordered ladder that can promote
 * past a skipped rung is not ordered.
 */

import { detectLanguage, extensionFor, KNOWN_SCRIPT_EXTENSIONS } from '../src/forge/detectLanguage.js';
import { extractGeneratedCode } from '../src/agents/extractCode.js';
import { GRADE, GRADE_ORDER } from '../src/forge/assuranceGrades.js';

const A3_CODE = 'print(sum(range(1, 101)))';

describe('Python is a language the detector knows', () => {
    test('bare Python is detected as Python, confidently', () => {
        const r = detectLanguage(A3_CODE);
        expect(r.language).toBe('python');
        expect(r.confident).toBe(true);
    });

    test('a ```python fence is honoured', () => {
        const r = detectLanguage('```python\n' + A3_CODE + '\n```');
        expect(r.language).toBe('python');
        expect(r.basis).toMatch(/fenced as "python"/);
    });

    test('a .py filename is honoured', () => {
        expect(detectLanguage('x = 1', { filename: 'sum.py' }).language).toBe('python');
    });

    test('adding Python did not break the other two', () => {
        expect(detectLanguage('Get-CimInstance Win32_OperatingSystem').language).toBe('powershell');
        expect(detectLanguage('const os = require("os");\nconsole.log(os.totalmem());').language).toBe(
            'javascript',
        );
        expect(detectLanguage('$x = 1', { filename: 'a.ps1' }).language).toBe('powershell');
    });

    test('the extension follows the language, and the vault accepts it', () => {
        expect(extensionFor('python')).toBe('.py');
        expect(extensionFor('javascript')).toBe('.js');
        expect(extensionFor('powershell')).toBe('.ps1');
        expect(KNOWN_SCRIPT_EXTENSIONS).toContain('.py');
    });

    test('the detector covers every language CRUCIBLE can execute', async () => {
        // The root cause, stated as a property: if the sandbox can run it, the
        // detector must be able to name it, or requests get mistranslated in
        // silence.
        //
        // THIS TEST USED TO SCRAPE SOURCE TEXT:
        //
        //     const src = await readFile('src/utils/sandbox.js');
        //     const configured = [...src.matchAll(/^\s{4}(\w+):\s*\{\s*image:/gm)];
        //
        // which worked only while the language table was a literal in that file.
        // ADR-0013 moved it to a runtime registry that merges operator-registered
        // runtimes, and the regex then matched NOTHING — the loop body never ran,
        // the test went green, and the property it exists to guard reopened in
        // silence. A build-time regex cannot police a runtime registry, and a
        // test that can silently assert nothing is the §1 pattern living inside
        // the suite.
        //
        // It now asks the registry, which is the same source the executor uses.
        const { allLanguages } = await import('../src/utils/languageRegistry.js');
        const { knownScriptExtensions } = await import('../src/forge/detectLanguage.js');
        const configured = Object.keys(await allLanguages());

        expect(configured).toContain('python');
        expect(configured).toContain('javascript');
        expect(configured).toContain('powershell');
        for (const lang of configured) {
            // Every executable language has an extension the detector recognises,
            // and it is not the PowerShell fallback unless it really is PowerShell.
            const ext = extensionFor(lang);
            expect({ lang, known: knownScriptExtensions().includes(ext) }).toEqual({ lang, known: true });
            if (lang !== 'powershell') {
                expect({ lang, ext }).not.toEqual({ lang, ext: '.ps1' });
            }
        }
    });

    test('registration refuses a runtime the detector could not name', async () => {
        // The guard that replaces the scrape. Rather than checking after the fact
        // that the two lists agree, the registry makes disagreement unregistrable:
        // an entry with no fence tags and no content markers cannot be added.
        const { validateLanguageEntry } = await import('../src/utils/languageRegistry.js');
        const undetectable = {
            displayName: 'Mystery',
            image: 'alpine:latest',
            ext: '.mys',
            run: ['sh', '{{file}}'],
            fences: [],
            markers: [],
        };
        const r = validateLanguageEntry('mystery', undetectable);
        expect(r.ok).toBe(false);
        expect(r.errors.join(' ')).toMatch(/fences must list at least one/i);
        expect(r.errors.join(' ')).toMatch(/at least 2 content patterns/i);
    });
});

describe('Fences never reach the saved file', () => {
    test('a fence with preamble is stripped', () => {
        // The anchored regex failed on exactly this, and the markdown was saved.
        const out = 'Here is the script:\n\n```python\n' + A3_CODE + '\n```';
        expect(extractGeneratedCode(out).code).toBe(A3_CODE);
    });

    test('CRLF fences are stripped', () => {
        const out = '```python\r\n' + A3_CODE + '\r\n```';
        expect(extractGeneratedCode(out).code.trim()).toBe(A3_CODE);
    });

    test('the extracted Python still detects as Python', () => {
        const out = 'Here you go:\n\n```python\n' + A3_CODE + '\n```';
        expect(detectLanguage(extractGeneratedCode(out).code).language).toBe('python');
    });
});

describe('The ladder cannot promote past a skipped rung', () => {
    test('deterministic sits above behaviour_checked, so it implies it', () => {
        expect(GRADE_ORDER.indexOf(GRADE.DETERMINISTIC)).toBeGreaterThan(
            GRADE_ORDER.indexOf(GRADE.BEHAVIOUR_CHECKED),
        );
        expect(GRADE_ORDER.indexOf(GRADE.IDEMPOTENT)).toBeGreaterThan(
            GRADE_ORDER.indexOf(GRADE.BEHAVIOUR_CHECKED),
        );
    });

    test('promotion is gated on behavioural evidence existing', async () => {
        const src = await (
            await import('fs/promises')
        ).readFile(new URL('../src/forge/verifiedExecution.js', import.meta.url), 'utf8');
        expect(src).toMatch(/const behaviourEvidenceMissing = checks\.length === 0/);
        // Both rungs above behaviour_checked must be gated, not just the first.
        expect(src).toMatch(/if \(!behaviourEvidenceMissing\) result\.grade = GRADE\.DETERMINISTIC/);
        expect(src).toMatch(
            /if \(consistent && !behaviourEvidenceMissing\) result\.grade = GRADE\.IDEMPOTENT/,
        );
    });

    test('the skip reason says the grade is capped, not merely that a check was missing', async () => {
        const src = await (
            await import('fs/promises')
        ).readFile(new URL('../src/forge/verifiedExecution.js', import.meta.url), 'utf8');
        expect(src).toMatch(/capped at sandbox_executed/);
    });
});

describe('stderr is not output', () => {
    test('the sandbox reports stdout and stderr separately', async () => {
        const src = await (
            await import('fs/promises')
        ).readFile(new URL('../src/utils/sandbox.js', import.meta.url), 'utf8');
        expect(src).toMatch(/outputFromStderrOnly/);
        expect(src).not.toMatch(/const output = \(stdout \|\| stderr \|\| ''\)/);
    });

    test('the disclosure says so when nothing reached stdout', async () => {
        const { renderVerificationDisclosure } =
            await import('../src/orchestrator/verificationDisclosure.js');
        const block = renderVerificationDisclosure({
            assuranceGrade: GRADE.SANDBOX_EXECUTED,
            syntaxChecked: true,
            checker: 'python -m py_compile',
            crucibleResult: {
                sandboxed: true,
                method: 'docker',
                assuranceTier: GRADE.SANDBOX_EXECUTED,
                ranSuccessfully: true,
                output: "The term 'range' is not recognized",
                stdout: '',
                stderr: "The term 'range' is not recognized",
                outputFromStderrOnly: true,
            },
        });
        expect(block).toMatch(/wrote NOTHING to standard output/);
        expect(block).toMatch(/produced no result of its own/);
        // Still shown verbatim — it is real, it is just not a result.
        expect(block).toContain("The term 'range' is not recognized");
    });
});

describe('A tool-call envelope is never persisted as a script', () => {
    // The A3 vault actually contained this, saved as `python_that_prints.js`.
    const ENVELOPE = JSON.stringify(
        {
            name: 'save_script',
            arguments: {
                scriptName: 'vault/sum_first_100.py',
                description: 'Calculates and prints the sum of the first 100 integers.',
                code: 'def main():\n    total = sum(range(1, 101))\n    print(total)\n',
            },
        },
        null,
        2,
    );

    test('it is recognised as an envelope, not code', async () => {
        const { isToolCallEnvelope } = await import('../src/agents/extractCode.js');
        expect(isToolCallEnvelope(ENVELOPE)).toBe(true);
        expect(extractGeneratedCode(ENVELOPE)).toBeNull();
    });

    test('ordinary code and JSON data are NOT mistaken for envelopes', async () => {
        const { isToolCallEnvelope } = await import('../src/agents/extractCode.js');
        expect(isToolCallEnvelope(A3_CODE)).toBe(false);
        expect(isToolCallEnvelope('{ "cpu": 12, "ram": 44 }')).toBe(false);
        // A config that happens to have a name but no arguments is data.
        expect(isToolCallEnvelope('{ "name": "thing", "value": 1 }')).toBe(false);
    });

    test('save_script refuses it and explains what actually went wrong', async () => {
        const src = await (
            await import('fs/promises')
        ).readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        expect(src).toContain('isToolCallEnvelope(rawCode)');
        expect(src).toMatch(/SAVE REFUSED/);
        // The message must name the real fault — the model failed to invoke the
        // tool — rather than blaming the script, and must explain why this would
        // otherwise have passed silently.
        expect(src).toMatch(/failed to invoke the tool/);
        expect(src).toMatch(/valid Python/);
    });

    test('why it slipped through: the envelope is valid Python', () => {
        // Documented as a test because it is the whole reason this needs an
        // explicit guard rather than trusting the sandbox to reject it. A JSON
        // object literal is a Python expression: it runs, exits 0, prints
        // nothing, and earns sandbox_executed for a file containing no program.
        expect(ENVELOPE.trim().startsWith('{')).toBe(true);
        expect(ENVELOPE).toContain('"name"');
    });
});

describe('Script names carry the right extension for their language', () => {
    test('deriveScriptName uses the shared extension map, not a two-way test', async () => {
        // Was `lang === 'powershell' ? '.ps1' : '.js'` — a binary test in a
        // three-language system, so Python scripts were named .js. A3's file was
        // verified as Python and named as JavaScript.
        const src = await (
            await import('fs/promises')
        ).readFile(new URL('../src/agents/supervisor.js', import.meta.url), 'utf8');
        expect(src).toMatch(/const ext = extensionFor\(lang\)/);

        // Comments stripped before the negative assertion. The comment ABOVE the
        // fix quotes the old expression to explain what was wrong, and the raw
        // source therefore still contains it — so this failed on the very commit
        // that fixed the bug it guards. Same mistake as the sandbox_verified
        // scan, which strips comments for exactly this reason; I did it there and
        // not here. A negative assertion over raw source cannot tell code from
        // prose about code.
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/lang === 'powershell' \? '\.ps1' : '\.js'/);
    });
});
