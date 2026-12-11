/**
 * tests/generation_loop.test.js
 * ------------------------------
 * Acceptance suite for: a model that starts repeating itself is stopped and the
 * operator is told, rather than being handed the repetition as an answer.
 *
 * WHAT THE OPERATOR SAW. Chat responses degenerating into repeated text until
 * they read as gibberish. Not a rendering fault — the generation itself, shown
 * faithfully.
 *
 * TWO CAUSES, BOTH IN `runLocalModel`.
 *
 *   1. Nothing set `repeat_penalty` or `repeat_last_n`, so both took Ollama's
 *      defaults, and the default lookback is 64 TOKENS. A model repeating a word
 *      inside that window is penalised; a model repeating a sentence or a
 *      paragraph is not, because the original has fallen out of the window by
 *      the time the repeat arrives. Long-range looping is exactly what 64 tokens
 *      cannot see.
 *
 *   2. The only guard was a 12,000-character cap, and a cap is not a detector. A
 *      model that had begun looping went on emitting until it hit the cap, and
 *      every one of those characters was streamed to the operator and then
 *      returned as the answer with nothing marking it — indistinguishable from a
 *      response the model chose to end.
 *
 * These test the detector against text of both kinds: loops it must catch, and
 * legitimate structure it must leave alone. The second half matters more. A
 * false positive truncates good work, which is worse than a loop the operator
 * can see and stop.
 *
 * Runs fully offline. No model is called.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

// `new URL(import.meta.url).pathname` yields a leading slash on Windows.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { detectTailRepetition } = await import('../src/fleet/index.js');

/** Long enough to be past the scan threshold, with no repeating structure. */
const filler = (n) =>
    Array.from({ length: n }, (_, i) => `Line ${i}: a distinct sentence about subject ${i}.`).join('\n');

describe('a runaway loop is detected', () => {
    test('a repeated sentence is found, and its period is the sentence', () => {
        const sentence = 'The answer is that the system will process your request. ';
        const found = detectTailRepetition('Here is the answer.\n\n' + sentence.repeat(40));
        expect(found).not.toBeNull();
        expect(found.length).toBe(sentence.length);
        expect(found.repeats).toBeGreaterThanOrEqual(20);
    });

    test('a two-sentence cycle is found', () => {
        const cycle = 'I cannot help with that. Please rephrase your question. ';
        const found = detectTailRepetition('x'.repeat(1200) + cycle.repeat(30));
        expect(found).not.toBeNull();
        expect(found.length).toBe(cycle.length);
    });

    test('a short cycle is found once it has run long enough to mean something', () => {
        const found = detectTailRepetition('x'.repeat(1200) + 'Yes, I can help. '.repeat(60));
        expect(found).not.toBeNull();
        expect(found.repeats).toBeGreaterThanOrEqual(20);
    });

    test('the period is SEARCHED, not drawn from a fixed list', () => {
        // The first implementation tested a fixed set of block lengths — 30, 60,
        // 120, 300, 800 — and asked whether the tail repeated at exactly one of
        // them. Real loops are whatever length the repeated passage happens to
        // be, so it found none of them: checked against a 57-character sentence
        // repeated 40 times, the plainest possible case, it returned null.
        // Lengths chosen here to miss that list.
        for (const len of [37, 71, 149, 233, 431]) {
            const block = ('The system responds now. '.repeat(40) + 'z').slice(0, len);
            const found = detectTailRepetition('a'.repeat(1200) + block.repeat(12));
            expect({ len, detected: found !== null }).toEqual({ len, detected: true });
        }
    });

    test('a sample of the repeated text is reported, so the warning names it', () => {
        const found = detectTailRepetition(
            'x'.repeat(1200) + 'The same thing over and over again. '.repeat(30),
        );
        expect(found.sample).toContain('over and over');
    });
});

describe('legitimate structure is not mistaken for a loop', () => {
    // Every one of these truncates a good answer if it trips.
    test('ordinary long prose is left alone', () => {
        expect(detectTailRepetition(filler(60))).toBeNull();
    });

    test('a list with a recurring stem is left alone', () => {
        const list = Array.from(
            { length: 90 },
            (_, i) => `Step ${i}. Configure the setting and then continue.`,
        ).join('\n');
        expect(detectTailRepetition(list)).toBeNull();
    });

    test('a markdown table is left alone', () => {
        const table =
            'Here are the results.\n\n| name | value | note |\n| --- | --- | --- |\n' +
            Array.from({ length: 60 }, (_, i) => `| row${i} | value${i} | note${i} |`).join('\n');
        expect(detectTailRepetition(table)).toBeNull();
    });

    test('a JSON array is left alone', () => {
        const json = JSON.stringify(Array.from({ length: 120 }, (_, i) => ({ id: i, name: `item${i}` })));
        expect(detectTailRepetition(json)).toBeNull();
    });

    test('indentation and rules are formatting, not loops', () => {
        // A code fence's indentation and a rule of dashes both repeat exactly.
        expect(detectTailRepetition('x'.repeat(1300) + '\n        '.repeat(400))).toBeNull();
        expect(detectTailRepetition('y'.repeat(1300) + '-'.repeat(2000))).toBeNull();
    });

    test('a short answer is never judged, however it reads', () => {
        // Below the scan threshold nothing is a loop. A repeat in a short answer
        // is not yet evidence, and acting on it would truncate brief replies.
        expect(detectTailRepetition('Yes. Yes. Yes. Yes. Yes. Yes.')).toBeNull();
        expect(detectTailRepetition('')).toBeNull();
        expect(detectTailRepetition(null)).toBeNull();
    });
});

describe('the generation settings that make loops less likely in the first place', () => {
    // Detection is the backstop. These are the settings that stop a loop
    // starting, and their absence is why there was anything to detect.
    let code;
    beforeAll(async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/fleet/index.js'), 'utf8');
        code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    });

    test('a repetition penalty is set, over a window wider than Ollama default 64', () => {
        expect(code).toMatch(/repeat_penalty\s*=\s*1\.1[0-9]?/);
        const m = code.match(/repeat_last_n\s*=\s*(\d+)/);
        expect(m).not.toBeNull();
        expect(Number(m[1])).toBeGreaterThan(64);
    });

    test('the penalty is NOT applied to deterministic control-plane calls', () => {
        // `repeat_penalty` reshapes the logits, so it changes what greedy
        // decoding picks. Applying it to `deterministic` calls would silently
        // alter the routing and planning decisions that flag exists to make
        // reproducible.
        const at = code.indexOf('body.options.repeat_penalty');
        expect(at).toBeGreaterThan(-1);
        expect(code.slice(Math.max(0, at - 200), at)).toMatch(/if\s*\(!options\.deterministic\)/);
    });

    test('a stream stopped early cancels the request rather than abandoning it', () => {
        // `break` alone leaves Ollama generating into a socket nobody drains: the
        // model stays busy and everything queued behind it waits for a response
        // that has already been discarded.
        expect(code).toMatch(/if \(loopDetected \|\| truncatedAtCap\) abortController\.abort\(\)/);
    });

    test('a cut-short answer says it was cut short', () => {
        // Returned unmarked, a chopped response is indistinguishable from one the
        // model chose to end.
        expect(code).toMatch(/if \(loopDetected\)/);
        expect(code).toMatch(/CAIRN stopped \$\{modelName\} here/);
    });
});

describe('raw generation does not reach the transcript before it is verified', () => {
    /**
     * Observed 2026-08-20 on the packaged build: the operator watched code
     * stream into the chat and then be replaced by a different final answer.
     *
     * What streams from FORGE is the RAW output — before `extractGeneratedCode`
     * pulls the artefact out, before the syntax check, before the sandbox run,
     * and before up to three repair cycles that can rewrite it entirely. So the
     * operator was shown code that is often not the code that gets saved, in the
     * position where the answer goes. Same defect as a stale verification grade
     * rendered as this turn's: something provisional in the place reserved for
     * something established.
     *
     * A source check, for the reason `upgrade_panel_wiring` gives about the
     * inert button: the failure is silent. Restoring the direct broadcast would
     * change nothing that any behavioural test observes — the code would simply
     * start appearing in the chat again, and only a person looking at a running
     * screen would notice. That is what happened the first time.
     */
    test('the FORGE generation call does not hand broadcastMsg straight to runLocalModel', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const dir = path.dirname(fileURLToPath(import.meta.url));
        const src = await fs.readFile(path.resolve(dir, '..', 'src', 'orchestrator', 'index.js'), 'utf8');

        const call = src.match(/const rawCodeOutput = await runLocalModel\(([\s\S]{0,400}?)\n {8}\);/);
        expect(call).not.toBeNull();

        // The fourth argument is the broadcaster. It must be the filtered one.
        expect(call[1]).toContain('withoutTokenStream');
        expect(call[1]).not.toMatch(/\n\s*broadcastMsg,/);
    });

    test('the filter drops stream tokens and forwards everything else', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const dir = path.dirname(fileURLToPath(import.meta.url));
        const src = await fs.readFile(path.resolve(dir, '..', 'src', 'orchestrator', 'index.js'), 'utf8');

        // Reconstruct the filter from source and exercise it, so the assertion is
        // about behaviour rather than about the presence of a string.
        //
        // ── THE SHAPE MOVED ON 2026-09-19, THE PROPERTY DID NOT ─────────────
        //
        // This read a local `const withoutTokenStream = broadcastMsg ? ... :
        // null;` inside the FORGE method. The first outside review found the
        // routing call streaming its raw `{"capability":...,"actionArgs":{...}}`
        // envelope into the chat for the same reason this filter exists, and a
        // wrapper scoped to one method could not be reused without copying it —
        // so it was hoisted to a module-level function and the routing call now
        // uses it too.
        //
        // The regex is updated rather than the guard relaxed: what this test
        // exists to catch is the filter quietly losing its teeth, and that is
        // still exactly what it checks.
        const body = src.match(/function withoutTokenStream\(broadcastMsg\) \{([\s\S]*?)\n\}/);
        expect(body).not.toBeNull();

        const seen = [];
        // eslint-disable-next-line no-new-func
        const make = new Function('broadcastMsg', body[1]);
        const filtered = make((m) => seen.push(m));

        filtered({ type: 'stream_token', token: 'Write-Output' });
        filtered({ type: 'status', message: 'generating' });
        filtered({ type: 'log', message: 'large model' });

        // Progress still reaches the operator; only the provisional code is held
        // back. Dropping the rest would trade a wrong display for a frozen one.
        expect(seen.map((m) => m.type)).toEqual(['status', 'log']);
    });
});
