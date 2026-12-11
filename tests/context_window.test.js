/**
 * tests/context_window.test.js
 * -----------------------------
 * How many tokens may we give this model, and what decided that?
 *
 * THE DEFECT THIS PINS
 * `probeModelCapabilities` read `ollama show <model> --modelfile` and matched
 * `PARAMETER num_ctx (\d+)`. That line exists only when a model's author set it
 * explicitly. The architecture's real context length lives in GGUF metadata and
 * is printed by plain `ollama show`, which was never read.
 *
 * Measured on the operator's own fleet, 2026-08-12:
 *
 *     qwen2.5-coder:14b   32768 real,  0 PARAMETER lines -> CAIRN used 4096 (12%)
 *     llama3.2:1b        131072 real,  0 lines           -> 4096  (3%)
 *     deepseek-r1:8b     131072 real,  0 lines           -> 4096  (3%)
 *     gemma2:9b            8192 real,  0 lines           -> 4096
 *     gemma2:2b            8192 real,  0 lines           -> 4096
 *     qwen2.5:7b          32768 real,  0 lines           -> 4096
 *     nomic-embed-text     2048 real,  1 line saying 8192
 *
 * Six of seven fell through to the default, and this is not passive: fleet
 * index.js SENDS num_ctx to Ollama, which truncates silently rather than
 * erroring — so the model answered on a prompt whose beginning was discarded,
 * confidently, with nothing reporting it. agentRunner also summarises history at
 * 70% of this number, so it compacted context lossily to fit a limit that did
 * not exist.
 *
 * And the one model that DOES declare num_ctx declares four times its
 * architecture maximum, so the override is not authority either. Everything is a
 * bound; nothing is trusted.
 */

import {
    parseContextLength,
    parseModelfileNumCtx,
    contextCeilingForMemory,
    resolveContextWindow,
    describeContextWindow,
    numCtxFor,
    CONSERVATIVE_FALLBACK_TOKENS,
    MIN_ALLOCATABLE_TOKENS,
} from '../src/fleet/contextWindow.js';

// Captured verbatim from `ollama show llama3.2:1b` on the operator's machine.
const SHOW_OUTPUT = `  Model
    architecture        llama
    parameters          1.2B
    context length      131072
    embedding length    2048
    quantization        Q8_0

  Capabilities
    completion
    tools
`;

describe('The architecture is read, not only the modelfile', () => {
    test('context length comes from plain ollama show', () => {
        expect(parseContextLength(SHOW_OUTPUT)).toBe(131072);
    });

    test('the neighbouring fields are not mistaken for it', () => {
        // embedding length 2048 sits directly beneath context length, and
        // parameters 1.2B beneath that. A loose pattern reads whichever it hits.
        expect(parseContextLength(SHOW_OUTPUT)).not.toBe(2048);
        expect(parseContextLength('embedding length 4096')).toBeNull();
    });

    test('an unreadable show output yields null, not a default', () => {
        expect(parseContextLength('')).toBeNull();
        expect(parseContextLength('Error: model not found')).toBeNull();
        // A default returned from here would be indistinguishable from a real
        // 4096-token model, which is the whole defect.
    });

    test('the modelfile override is read when present, and absent otherwise', () => {
        expect(parseModelfileNumCtx('PARAMETER num_ctx 8192')).toBe(8192);
        // Six of seven real models have no such line.
        expect(parseModelfileNumCtx('FROM llama3.2\nTEMPLATE """..."""')).toBeNull();
    });
});

describe('Everything is a bound, nothing is an authority', () => {
    test('a modelfile override above the architecture maximum does not win', () => {
        // The real case: nomic-embed-text declares num_ctx 8192 against an
        // architecture maximum of 2048. Trusting the declaration would
        // over-commit by 4x on the one model that bothered to state a value.
        const r = resolveContextWindow({ architectureMax: 2048, modelfileOverride: 8192 });
        expect(r.tokens).toBe(2048);
        expect(r.reason).toMatch(/exceeds its architecture maximum/);
    });

    test('a modelfile override below the architecture maximum does win', () => {
        const r = resolveContextWindow({ architectureMax: 32768, modelfileOverride: 8192 });
        expect(r.tokens).toBe(8192);
        expect(r.basis).toBe('capped_by_modelfile');
    });

    test('memory caps the window, and says so', () => {
        const r = resolveContextWindow({ architectureMax: 131072, memoryCeiling: 20000 });
        expect(r.tokens).toBe(20000);
        expect(r.basis).toBe('capped_by_memory');
        expect(r.reason).toMatch(/estimate, not a measurement/);
    });

    test('the real fleet resolves to its real windows', () => {
        const cases = [
            [131072, null, 131072], // llama3.2:1b, deepseek-r1:8b
            [32768, null, 32768], // qwen2.5-coder:14b, qwen2.5:7b
            [8192, null, 8192], // gemma2:9b, gemma2:2b
            [2048, 8192, 2048], // nomic-embed-text
        ];
        for (const [arch, override, expected] of cases) {
            expect(resolveContextWindow({ architectureMax: arch, modelfileOverride: override }).tokens).toBe(
                expected,
            );
        }
    });
});

describe('An unestablished window says it is unestablished', () => {
    test('nothing readable yields the fallback, labelled as one', () => {
        const r = resolveContextWindow({});
        expect(r.tokens).toBe(CONSERVATIVE_FALLBACK_TOKENS);
        expect(r.basis).toBe('unknown');
        // The distinction the old code could not make: a real 4096-token model
        // and a failed probe returned the identical number with no way to tell.
        expect(r.reason).toMatch(/default, not a measurement/);
        expect(describeContextWindow(r)).toMatch(/could not be established/);
    });

    test('the description states the basis rather than a bare number', () => {
        expect(describeContextWindow(resolveContextWindow({ architectureMax: 32768 }))).toBe('32,768 tokens');
        expect(
            describeContextWindow(resolveContextWindow({ architectureMax: 131072, memoryCeiling: 20000 })),
        ).toMatch(/limited by estimated memory, model supports 131,072/);
    });
});

describe('The window is APPLIED, not merely known', () => {
    // ── THE OPERATOR'S QUESTION, AND IT WAS THE RIGHT ONE ────────────────────
    // Shown the panel finally displaying real context windows, the operator
    // asked "will this be applied though?". Knowing a number and sending it are
    // different things, and the answer was: mostly.
    //
    // Six places call Ollama. Four are housekeeping — `keep_alive: 0` unloads
    // and warm-up pings — and need nothing. Of the two that actually infer, only
    // runLocalModel set num_ctx. memory/compiler.js sent none and got Ollama's
    // own default, which is exactly the cap this work removed, on the workload
    // that benefits most: compiling memory means summarising accumulated
    // history.
    //
    // §1's third-order trap verbatim — four places spawn PowerShell, the fix
    // landed on one, and the identical defect sat in its sibling past a green
    // test run. This guard is the thing that was missing there.
    let sources;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const read = async (rel) => ({
            rel,
            text: await fs.readFile(path.join(ROOT, rel), 'utf8'),
        });
        // ── THE TWO FILES THIS LIST USED TO HOLD, AND WHY THAT WAS TOO FEW ──
        // Only the files that SEND `num_ctx` to Ollama were scanned, because the
        // defect that prompted the guard was an inference call missing it. But
        // the window has consumers as well as senders: `agentRunner` compacts
        // history at 70% of it and truncates tool output against it, and the
        // orchestrator truncates the synthesiser's input against it. All three
        // carried their own `MODEL_REGISTRY[model]?.numCtx || 4096` — the exact
        // literal the guard below forbids — and sat there past every green run,
        // because the guard was not looking at their files.
        //
        // A rule enforced over the files where you first noticed the problem is
        // not a rule. Anything that resolves a context window is scanned.
        sources = await Promise.all([
            read('src/fleet/index.js'),
            read('src/memory/compiler.js'),
            read('src/agents/agentRunner.js'),
            read('src/orchestrator/index.js'),
        ]);
    });

    test('every Ollama call that generates text sets num_ctx', () => {
        // ── SCANNED BY ENCLOSING FUNCTION, NOT BY THE CALL BLOCK ─────────────
        // The first version read forward from each `fetch(` and asked whether
        // the following 900 characters contained num_ctx. That flagged the
        // warm-up pings (which are housekeeping) and MISSED runLocalModel
        // entirely, because its body is assembled in a `body` object upstream
        // and the fetch only says `JSON.stringify(body)`. A guard that misses
        // the main inference path while flagging two harmless ones is worse than
        // none — it trains you to ignore it.
        //
        // So: find the function each call sits in, and ask whether that function
        // resolves a window anywhere. A call is INFERENCE when its prompt is a
        // variable; you cannot infer on a hardcoded literal, which is what the
        // warm and unload pings send.
        const offenders = [];

        for (const { rel, text } of sources) {
            const calls = [...text.matchAll(/fetch\(`\$\{OLLAMA_URL\}\/api\/(generate|chat)`/g)];
            for (const call of calls) {
                const after = text.slice(call.index, call.index + 900);

                // Housekeeping: unloads carry keep_alive 0, warm pings carry a
                // literal prompt.
                if (/keep_alive:\s*0/.test(after)) continue;
                if (/prompt:\s*['"][^'"]*['"]/.test(after)) continue;

                // The enclosing function, found by scanning back to its opening.
                const before = text.slice(0, call.index);
                const fnStart = Math.max(before.lastIndexOf('function '), before.lastIndexOf('= async ('));
                const fnBody = text.slice(fnStart === -1 ? 0 : fnStart, call.index + 900);

                if (!/num_ctx|numCtxFor/.test(fnBody)) {
                    const name = /function\s+(\w+)/.exec(fnBody)?.[1] || 'anonymous';
                    offenders.push(`${rel}: ${name}()`);
                }
            }
        }
        expect(offenders).toEqual([]);
    });

    test('warm-up loads the model at the size the real request will use', () => {
        // Ollama loads a model AT a context size. Warming at its default and then
        // serving 131,072 forces a reload on the first real request, so the
        // pre-warm buys nothing on exactly the large models it exists for.
        //
        // These are the two calls the inference guard above deliberately skips —
        // they send literal prompts, so they are not inference — which is why
        // they need their own assertion rather than being folded into it.
        //
        // The window is 900 characters, matching the inference guard above rather
        // than the 500 this used to use. A fixed character count is a proxy for
        // "inside the same request body", and at 500 it broke when a comment was
        // added between the prompt and the options — a green-to-red flip caused by
        // prose, on code that was correct. Two guards in one file measuring the
        // same distance differently is one of them being wrong.
        const fleet = sources.find((s) => s.rel === 'src/fleet/index.js').text;
        for (const marker of [/prompt: '',/, /prompt: 'ACKNOWLEDGE',/]) {
            const at = fleet.search(marker);
            expect(at).toBeGreaterThan(-1);
            expect(fleet.slice(at, at + 900)).toMatch(/num_ctx/);
        }
    });

    test('the value comes from one resolver, not an inline default', () => {
        // `MODEL_REGISTRY[modelName]?.numCtx || 4096` was the inline form, and
        // the `|| 4096` was a silent default whenever the probe had not finished
        // or had failed — indistinguishable from a model that genuinely has one.
        //
        // Comments are stripped: the note in agentRunner.js quotes the defective
        // line in order to explain it, and matching that quotation would fail the
        // test on the commit that fixed it.
        const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        for (const { rel, text } of sources) {
            expect({ rel, inlineDefault: /numCtx\s*\|\|\s*\d+/.test(strip(text)) }).toEqual({
                rel,
                inlineDefault: false,
            });
        }
        expect(sources.some((s) => /numCtxFor\(/.test(s.text))).toBe(true);
    });

    test('a consumer of the window never reads the registry field itself', () => {
        // The positive half of the rule above. Forbidding the old literal is not
        // enough on its own — the next inline default will be spelt differently,
        // and `?? 8192` would sail past a check that only knows about `|| 4096`.
        // Reading `.numCtx` off the registry at all is the thing to stop, because
        // whatever follows it is a second resolver however it is written.
        //
        // Scoped to the CONSUMERS. `src/fleet/index.js` owns the probe that
        // WRITES `MODEL_REGISTRY[name].numCtx`, so it must touch the field and is
        // not an offender for doing so — a check that flagged it would be
        // switched off within a week.
        const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        const consumers = sources.filter((s) => s.rel !== 'src/fleet/index.js');
        expect(consumers.length).toBeGreaterThan(0);
        for (const { rel, text } of consumers) {
            expect({
                rel,
                readsRegistryDirectly: /MODEL_REGISTRY\[[^\]]+\]\??\.numCtx/.test(strip(text)),
            }).toEqual({ rel, readsRegistryDirectly: false });
        }
    });

    test('numCtxFor reports a default as unknown, never as measured', () => {
        const registry = {
            'real:8b': { numCtx: 131072, contextBasis: 'architecture' },
            'unprobed:1b': { numCtx: null, contextBasis: 'not_probed' },
        };
        expect(numCtxFor('real:8b', registry)).toEqual({
            tokens: 131072,
            basis: 'architecture',
        });
        // The window between boot and the probe completing, and the permanent
        // state if the probe failed. The tokens are usable; the basis says why.
        expect(numCtxFor('unprobed:1b', registry).basis).toBe('unknown');
        expect(numCtxFor('never-heard-of-it', registry).basis).toBe('unknown');
        expect(numCtxFor('never-heard-of-it', registry).tokens).toBe(CONSERVATIVE_FALLBACK_TOKENS);
    });
});

describe('The window reaches the operator', () => {
    // A source scan, because the renderer is a browser-scope function in
    // components/index.js with no module boundary to import. Comments stripped
    // first — the ones added there quote the defect being guarded.
    //
    // ── THE NUMBER WAS RIGHT AND NOWHERE ─────────────────────────────────────
    // numCtx and contextBasis were correct in MODEL_REGISTRY from the moment the
    // probe was fixed, and /api/warmth had been serving them inside `info` the
    // whole time. The card never rendered them, so an operator working through
    // the test plan was asked to read a figure that did not appear anywhere in
    // the product. Backend-correct and invisible is not fixed.
    let js;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        js = (await fs.readFile(path.join(ROOT, 'public/components/index.js'), 'utf8'))
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:])\/\/.*$/gm, '$1');
    });

    test('the fleet card renders the context window', () => {
        expect(js).toMatch(/describeContextWindow/);
        expect(js).toMatch(/Context: \$\{n\}/);
    });

    test('it shows the basis, not only the number', () => {
        // 4096 from a real 4096-token model and 4096 because the probe failed
        // are different facts. Rendering only the number discards the one thing
        // the basis was carried for.
        expect(js).toMatch(/not established/);
        expect(js).toMatch(/memory-limited/);
        expect(js).toMatch(/set by the packaged model/);
    });

    test('a model with no window says nothing rather than "not established"', () => {
        // Kokoro is a TTS engine and has no context window. Reporting one as
        // unestablished would read as a fault on a component that is fine.
        expect(js).toMatch(/numCtx == null && !info\.contextBasis/);
    });
});

describe('The memory ceiling scales with the model, and admits when it cannot', () => {
    test('a bigger model gets a smaller ceiling on the same host', () => {
        // KV cost scales with depth and width. A flat per-token constant was the
        // first version's error: it modelled deepseek-r1:8b's 131072-token cache
        // at 2.8GB when the real figure is around 16GB, and returned a "ceiling"
        // of 744,727 tokens on a 32GB host, which is not a ceiling.
        const small = contextCeilingForMemory(32, 1.3);
        const large = contextCeilingForMemory(32, 9);
        expect(small).toBeGreaterThan(large);
    });

    test('a constrained host genuinely constrains a large model', () => {
        // qwen2.5-coder:14b at 9GB on an 8GB host: the architecture allows
        // 32768 and the memory does not.
        const ceiling = contextCeilingForMemory(8, 9);
        expect(ceiling).toBeLessThan(32768);
        const r = resolveContextWindow({ architectureMax: 32768, memoryCeiling: ceiling });
        expect(r.basis).toBe('capped_by_memory');
    });

    test('an unknown model size produces no ceiling rather than a guessed one', () => {
        // An invented ceiling in front of a real model is a fabricated
        // constraint, and it would silently shrink every window.
        expect(contextCeilingForMemory(32, null)).toBeNull();
        expect(contextCeilingForMemory(32, 0)).toBeNull();
        expect(contextCeilingForMemory(null, 5)).toBeNull();
    });
});

/**
 * The ceiling has to RUN, not merely be correct.
 *
 * `contextCeilingForMemory` took `Number(modelGB)`, and its only production
 * caller hands it `MODEL_REGISTRY[name].size` — the string "5.2GB", built by
 * `fleet/index.js` as `(bytes / 1e9).toFixed(1) + 'GB'`. `Number("5.2GB")` is
 * NaN, so every real call returned null, no ceiling ever reached
 * `resolveContextWindow`, and CAIRN sent Ollama the architecture maximum for
 * every model on every machine.
 *
 * Every test above passed throughout, because every one of them passes a number.
 * These pass the shape the product passes.
 */
describe('the ceiling is fed the shape the registry actually stores', () => {
    test('a registry size string yields a ceiling, not null', () => {
        // The exact regression. "5.2GB" is what MODEL_REGISTRY holds.
        expect(contextCeilingForMemory(24, '5.2GB')).not.toBeNull();
        expect(contextCeilingForMemory(24, '5.2GB')).toBe(contextCeilingForMemory(24, 5.2));
    });

    test('a string and a number describing the same model agree', () => {
        for (const [str, num] of [
            ['1.3GB', 1.3],
            ['9.0GB', 9],
            ['14.5GB', 14.5],
        ]) {
            expect(contextCeilingForMemory(24, str)).toBe(contextCeilingForMemory(24, num));
        }
    });

    test('a size that carries no number is still no ceiling', () => {
        // "unknown" must not become 0 tokens. An unreadable size is an unknown
        // constraint, and an unknown constraint must not become an asserted one.
        expect(contextCeilingForMemory(24, 'unknown')).toBeNull();
        expect(contextCeilingForMemory(24, 'GB')).toBeNull();
        expect(contextCeilingForMemory(24, '')).toBeNull();
    });

    test('the measured case: an 8B model on a 12GB GPU is capped well below 131072', () => {
        // deepseek-r1:8b at the architecture maximum measured 25GB resident on
        // the operator's machine (ollama ps, 2026-08-19) and fell back to 69%
        // CPU. Whatever the exact figure, the window must not be the one that
        // produced that.
        const ceiling = contextCeilingForMemory(12, '5.2GB');
        const r = resolveContextWindow({ architectureMax: 131072, memoryCeiling: ceiling });
        expect(r.tokens).toBeLessThan(131072);
        expect(r.basis).toBe('capped_by_memory');
        // And still a usable window, not a token of headroom.
        expect(r.tokens).toBeGreaterThanOrEqual(4096);
    });

    test('the weights are charged against the budget', () => {
        // The budget was half of TOTAL memory with the weights unaccounted for.
        // A model occupying most of the memory must leave little for KV.
        const roomy = contextCeilingForMemory(48, '5.2GB');
        const tight = contextCeilingForMemory(6, '5.2GB');
        expect(tight).toBeLessThan(roomy);
        // ── AND THE FLOOR IS NOT A JUDGEMENT ABOUT THE WORKLOAD ─────────
        // This asserted CONSERVATIVE_FALLBACK_TOKENS, on the argument that a
        // window below 4,096 would truncate a coding agent's prompt. Measurement
        // contradicted it the same day: qwen2.5-coder:14b, which holds PATH,
        // FORGE and CRUCIBLE, was sending prompts of 600 to 800 tokens. The
        // constant protected a workload nobody had looked at, and it cost
        // 7.5GB of KV cache spilled off the card to do it.
        //
        // This function answers only what it can answer — how much will fit. The
        // floor is now the smallest allocation that means anything, and what the
        // WORK needs comes from contextDemand, which measures it.
        expect(contextCeilingForMemory(5, '5.2GB')).toBe(MIN_ALLOCATABLE_TOKENS);
        expect(contextCeilingForMemory(1, '14.5GB')).toBe(MIN_ALLOCATABLE_TOKENS);
    });

    test('a model that comfortably fits is not capped for no reason', () => {
        // gemma2:2b is 1.6GB with an 8192 architecture window. On any machine
        // CAIRN targets that must come through untouched — a ceiling that
        // shrinks a window which was never a problem is its own defect.
        const ceiling = contextCeilingForMemory(12, '1.6GB');
        const r = resolveContextWindow({ architectureMax: 8192, memoryCeiling: ceiling });
        expect(r.tokens).toBe(8192);
        expect(r.basis).toBe('architecture');
    });
});

describe('a failed Ollama call says what Ollama said', () => {
    test('the error body is read rather than discarded', async () => {
        // `throw new Error(\`Ollama returned status ${res.status}\`)` threw away
        // the one string that explains a 500. Ollama answers with
        // {"error": "..."} and that names the allocation it could not satisfy.
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(root, 'src/fleet/index.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        const block = code.slice(code.indexOf('if (!res.ok)'), code.indexOf('if (!body.stream)'));
        expect(block).toMatch(/res\.text\(\)/);
        expect(block).toMatch(/\.error/);
        // And the window CAIRN asked for, since that is the difference between
        // CAIRN's call and the `ollama run` that succeeds.
        expect(block).toMatch(/numCtx/);
    });
});
