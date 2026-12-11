/**
 * tests/repair_loop_memory.test.js
 * ---------------------------------
 * The FORGE repair loop: what it extracts, and what it remembers.
 *
 * TWO DEFECTS THIS PINS, BOTH FOUND BY READING THE THREE REPAIR SITES TOGETHER
 *
 * 1. THE FENCE REGEX THAT COULD NOT MATCH CRLF. All three repair paths used
 *    `repairOutput.match(/```(?:\w+)?\n([\s\S]*?)```/)`. That requires a bare `\n`
 *    after the fence tag, so a model reply with Windows line endings matched
 *    nothing and the `|| repairOutput.trim()` fallback assigned the WHOLE reply —
 *    fence line included — to currentCode. The next iteration then syntax-checked a
 *    file starting with a literal ```powershell line and failed for a reason
 *    unrelated to the original defect. On screen that is a model that cannot fix
 *    its own code.
 *
 *    The generation path was fixed for this months ago (extractGeneratedCode). The
 *    three repair siblings were not, which is §1's third-order trap: fixing one
 *    route does not fix routes written at a different time.
 *
 * 2. A REPAIR LOOP WITH NO MEMORY. Each prompt carried only the LATEST error, so
 *    three iterations ran with no knowledge of the previous two. The history was
 *    being collected the whole time and used only to write a report after the loop
 *    had already given up.
 */

describe('Repaired code is extracted, not guessed at', () => {
    test('a CRLF fenced reply yields the code without its fence', async () => {
        const { extractRepairedCode } = await import('../src/forge/verifier.js');

        // The exact shape that defeated the old regex. If the fence line survives
        // into currentCode, the next syntax check fails on the script's first line.
        const reply = 'Here is the fix:\r\n```powershell\r\nGet-Date\r\nGet-Process\r\n```\r\nDone.';
        const out = extractRepairedCode(reply);

        expect(out.refusal).toBeNull();
        expect(out.code).toBe('Get-Date\r\nGet-Process');
        expect(out.code).not.toMatch(/```/);
        expect(out.code).not.toMatch(/Here is the fix/);
    });

    test('an LF fenced reply still works, so this is not a CRLF-only fix', async () => {
        const { extractRepairedCode } = await import('../src/forge/verifier.js');
        const out = extractRepairedCode('```js\nconsole.log(1)\n```');
        expect(out.code).toBe('console.log(1)');
    });

    test('a tool-call envelope is REFUSED, not stored as code', async () => {
        const { extractRepairedCode } = await import('../src/forge/verifier.js');

        // A JSON object literal is valid Python: CRUCIBLE would run it, it would
        // exit 0 and print nothing, and every downstream claim would be true and
        // useless for a file containing no program. The refusal names the real
        // fault rather than blaming the script.
        const out = extractRepairedCode('{"name": "save_script", "arguments": {"code": "print(1)"}}');
        expect(out.code).toBeNull();
        expect(out.refusal).toMatch(/tool-call envelope/);
    });

    test('unfenced code in a language the shape detector does not know is kept', async () => {
        const { extractRepairedCode } = await import('../src/forge/verifier.js');

        // The unfenced detector only knows PowerShell and JavaScript shapes, so a
        // Python repair returned without a fence reaches the fallback. Refusing it
        // would break Python repairs, and Python is first-class. This is the third
        // state — not a success, not a refusal.
        const out = extractRepairedCode('print(sum(range(1, 101)))');
        expect(out.refusal).toBeNull();
        expect(out.code).toBe('print(sum(range(1, 101)))');
        expect(out.basis).toMatch(/no recognised unfenced shape/);
    });

    test('an orphan fence line cannot reach the syntax checker', async () => {
        const { extractRepairedCode } = await import('../src/forge/verifier.js');
        // An unpaired fence would otherwise be reported to the operator as a syntax
        // error in their script.
        const out = extractRepairedCode('```python\nprint(1)');
        expect(out.code).not.toMatch(/```/);
        expect(out.code).toContain('print(1)');
    });

    test('none of the three repair paths still carries its own fence regex', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/forge/verifier.js'), 'utf8');

        // COMMENTS STRIPPED FIRST. The comment on extractRepairedCode quotes the
        // retired regex to explain why it was wrong, so the raw file still contains
        // it — the exact trap that produced four of the nine test failures in the
        // 2026-08-08 session.
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/match\(\/```/);
        // And all three sites go through the shared extractor.
        expect((code.match(/extractRepairedCode\(/g) || []).length).toBe(4); // definition + three call sites
    });
});

describe('The repair loop remembers its own earlier attempts', () => {
    const history = [
        { iteration: 1, syntaxError: "Unexpected token '}'", strixIssues: [] },
        { iteration: 2, runtimeError: 'exited non-zero', runtimeOutput: "'range' is not recognized" },
        { iteration: 3, behaviouralFailures: ['exited immediately, but was described as continuous'] },
    ];

    test('earlier attempts are rendered, and the current one is not', async () => {
        const { renderPriorAttempts } = await import('../src/forge/verifier.js');

        const rendered = renderPriorAttempts(history, 3);
        expect(rendered).toContain('Attempt 1');
        expect(rendered).toContain('Attempt 2');
        // Iteration 3 is the failure being repaired right now; it is already in the
        // prompt verbatim, and repeating it as history would read as a fourth
        // attempt that never happened.
        expect(rendered).not.toContain('Attempt 3');
    });

    test('nothing is rendered on the first attempt', async () => {
        const { renderPriorAttempts } = await import('../src/forge/verifier.js');
        // Not an empty heading. "ATTEMPTS ALREADY MADE" followed by nothing tells a
        // model there is history it cannot see.
        expect(renderPriorAttempts(history, 1)).toBe('');
        expect(renderPriorAttempts([], 2)).toBe('');
        expect(renderPriorAttempts(null, 2)).toBe('');
    });

    test('every kind of recorded defect is nameable, never "undefined"', async () => {
        const { renderPriorAttempts } = await import('../src/forge/verifier.js');

        // The report writer in this same file once printed "Iteration 1: undefined"
        // because it picked ONE field with `||` while runtime entries carry
        // different keys. A prompt that asserts a defect and cannot name it teaches
        // the model nothing and costs a full iteration.
        const rendered = renderPriorAttempts(history, 4);
        expect(rendered).not.toMatch(/undefined/);
        expect(rendered).toContain("Unexpected token '}'");
        expect(rendered).toContain("'range' is not recognized");
        expect(rendered).toContain('exited immediately');
    });

    test('an entry with no detail says so rather than printing nothing', async () => {
        const { renderPriorAttempts } = await import('../src/forge/verifier.js');
        const rendered = renderPriorAttempts([{ iteration: 1 }], 2);
        expect(rendered).toContain('no detail was captured');
    });

    test('the prompt states these are measurements, not a record of what was tried', async () => {
        const { renderPriorAttempts } = await import('../src/forge/verifier.js');

        // CAIRN records the ERRORS from earlier iterations, not the code that
        // produced them. A prompt saying "you already tried X" would assert
        // something never recorded — the same fabrication as a summarised sandbox
        // capture, pointed at the model instead of the operator.
        const rendered = renderPriorAttempts(history, 3);
        expect(rendered).toMatch(/observed/i);
        expect(rendered).toMatch(/not a record of what you tried/i);
    });

    test('all three repair prompts carry the history', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/forge/verifier.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // Syntax, runtime and behaviour. Wiring two of three would leave a loop that
        // remembers selectively, which is harder to notice than one that does not
        // remember at all.
        expect((code.match(/renderPriorAttempts\(defectHistory, iteration\)/g) || []).length).toBe(3);
    });
});
