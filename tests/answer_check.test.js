/**
 * tests/answer_check.test.js
 * ---------------------------
 * A reply that is not a reply must not ship.
 *
 * THE OBSERVED FAILURE, 2026-08-11
 * "Research what the latest stable Python release is, then write me a short summary
 * of what changed in it". A web search ran and returned results — the citation is in
 * the transcript. The synthesiser was handed the operator's request AND those
 * results, and produced, in full:
 *
 *     > Source: https://docs.python.org/3/whatsnew/index.html
 *     > Published: Unknown
 *
 *     Please provide me with the user's original request.
 *
 * Nothing caught it. `needsBrowserFallback()` matches "no results",
 * "doesn't provide", "couldn't find" and the [REQUIRE_BROWSER_FALLBACK] token — all
 * of which mean "the results do not answer the question". None of them mean "the
 * composer failed". So a successful search shipped a request for the operator to
 * repeat something they had already said.
 *
 * IT IS NOT A PROMPT DEFECT. That was checked rather than assumed:
 * `buildSynthesizerPrompt` receives `userMessage` on every path and both entry
 * points pass it. The model simply did not use it — the same conclusion this
 * codebase reached about house style, scripted commands and the anti-hallucination
 * protocol.
 *
 * THE FALSE-POSITIVE COST IS DIFFERENT HERE. A wrong recency detection costs money;
 * a wrong detection here replaces a correct answer with a complaint. So it fires
 * only on shapes that cannot be a legitimate reply to a request that has already
 * been made and already had a tool run for it.
 */

import { checkAnswer, renderComposerFailure } from '../src/orchestrator/answerCheck.js';

describe('It rejects a reply that cannot be a reply', () => {
    test('the exact turn that provoked this', () => {
        const r = checkAnswer("Please provide me with the user's original request.");
        expect(r.isAnswer).toBe(false);
        expect(r.reason).toMatch(/asks for the request it was already given/);
        expect(r.evidence).toContain('provide me with');
    });

    test('other phrasings of the same failure', () => {
        for (const t of [
            'Could you please share your original question?',
            'What was the original request?',
            "I don't see a question here.",
        ]) {
            expect(checkAnswer(t).isAnswer).toBe(false);
        }
    });

    test('a reply that transcribes its own instructions', () => {
        // These strings come from buildSynthesizerPrompt. A model repeating them is
        // reading its instructions aloud rather than following them.
        const r = checkAnswer('Original user request: "what is python"\nYou executed action "search_web".');
        expect(r.isAnswer).toBe(false);
        expect(r.reason).toMatch(/repeats its own instructions/);
    });

    test('nothing at all is not an answer', () => {
        expect(checkAnswer('   ').isAnswer).toBe(false);
        expect(checkAnswer('').isAnswer).toBe(false);
        expect(checkAnswer(null).isAnswer).toBe(false);
    });
});

describe('It leaves real replies alone', () => {
    test('an actual answer passes', () => {
        expect(
            checkAnswer('The latest stable Python release is 3.14.0, published in July 2026.').isAnswer,
        ).toBe(true);
    });

    test('a genuine clarification is NOT suppressed', () => {
        // "I need more information" is deliberately not a trigger. After a tool has
        // run it is usually a failure, but it is also exactly how a real
        // clarification reads, and suppressing real clarifications would be a worse
        // product than the bug being fixed. needs_clarification is a supported action.
        expect(checkAnswer('I need more information about which drive you mean.').isAnswer).toBe(true);
        expect(checkAnswer('Which folder should I monitor?').isAnswer).toBe(true);
    });

    test('the word "request" used normally is fine', () => {
        expect(checkAnswer('I have saved the script as requested and it runs cleanly.').isAnswer).toBe(true);
    });

    test('code is excluded from the phrase checks', () => {
        // A snippet or a captured output can contain almost any sentence.
        const t = 'Done:\n```\nprint("please provide the original request")\n```\nThat is the script.';
        expect(checkAnswer(t).isAnswer).toBe(true);
    });
});

describe('When the composer fails, the retrieval is not thrown away', () => {
    test('the tool result is shown VERBATIM, not summarised', () => {
        const out = renderComposerFailure({
            reason: 'the reply asks for the request it was already given',
            evidence: 'Please provide me with the original request',
            toolOutput: 'Source: python.org\nPython 3.14.0 is the latest stable release.',
            action: 'search_web',
        });
        // Same rule the verification block follows: a summarised capture is a
        // model-authored artefact wearing a measurement's label — and the model is
        // precisely the component that has just failed.
        expect(out).toContain('Python 3.14.0 is the latest stable release.');
        expect(out).toMatch(/unaltered rather than summarised/);
        expect(out).toContain('```');
    });

    test('it states the request was fine', () => {
        const out = renderComposerFailure({ reason: 'x', evidence: null, toolOutput: 'y', action: 'z' });
        // "Please provide your request" invites the operator to think they typed
        // something wrong. They did not.
        expect(out).toMatch(/Your request was fine/);
        expect(out).toMatch(/nothing needs rephrasing/);
    });

    test('with no tool output it says so rather than showing an empty block', () => {
        const out = renderComposerFailure({
            reason: 'x',
            evidence: null,
            toolOutput: '',
            action: 'search_web',
        });
        expect(out).toMatch(/Nothing was retrieved either/);
        expect(out).not.toContain('```');
    });

    test('a long result is truncated, never condensed', () => {
        const long = 'A'.repeat(9000);
        const out = renderComposerFailure({ reason: 'x', evidence: null, toolOutput: long, action: 'q' });
        expect(out).toMatch(/\[truncated\]/);
        expect(out.length).toBeLessThan(6000);
    });
});

describe('The check runs at the single exit point', () => {
    let code;

    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
        code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    });

    test('it is checked before the recency guard', () => {
        // Grounding assesses the CLAIMS in an answer, and a non-answer has none.
        // Running them the other way round would spend a real search deciding what to
        // do about "please provide your request".
        const check = code.indexOf('checkAnswer(text)');
        const ground = code.indexOf('#groundRecencyClaims(text');
        expect(check).toBeGreaterThan(-1);
        expect(ground).toBeGreaterThan(-1);
        expect(check).toBeLessThan(ground);
    });

    test('both routes publish the synthesis input', () => {
        // One route publishing is the per-route pattern that has already missed a
        // route twice in this file. Without it the finaliser cannot tell a failed
        // composer from a failed retrieval, and would discard a good tool result.
        expect((code.match(/ctx\.__synthesisInput = \{/g) || []).length).toBe(2);
    });

    test('the failure is recorded, not silently swapped', () => {
        // AGENTS.md: replacing what the operator sees without an audit entry is a gap
        // in absolute observability.
        expect(code).toMatch(/COMPOSER_PRODUCED_NON_ANSWER/);
    });
});
