/**
 * tests/memory_recall_cloud_governed.test.js
 *
 * docs/CLAIMS.md: "Memory recall cannot reach the cloud ungoverned".
 *
 * ── WHAT EVIDENCING IT FOUND ────────────────────────────────────────────────
 * The row cited one mechanism -- src/memory/rag.js gating a cloud EMBEDDING of
 * a recall query -- and that mechanism is sound. It is not the path that
 * carries the most memory.
 *
 * Recalled memory is rendered into the system prompt of every turn
 * (renderRecalledContext in src/orchestrator/index.js). When the conversation
 * pillar is cloud-backed, #answerWithBacking sends that prompt to the provider,
 * declaring includesVaultContext and includesVaultIndex -- and never memory.
 * The egress gate tagged a payload `memory` only when a caller declared it, via
 * an `egressScope` no caller passes. So the default cloud policy, which puts
 * `memory` on the ASK list, never asked: memory left on every cloud-backed turn,
 * governed as ordinary conversation. Memory returned by the `search_memory` and
 * `get_graph` tools rode along in later turns' history the same way.
 *
 * Now every place memory is handed to a model marks it (src/memory/
 * memoryMarker.js), and the gate recognises the mark in ANY payload. A caller
 * cannot forget to declare what the gate can see.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';

const { RECALLED_CONTEXT_HEADER, MEMORY_RESULT_MARKER, carriesRecalledMemory } =
    await import('../src/memory/memoryMarker.js');
const { classify, checkEgress } = await import('../src/trust/egressGate.js');

/** The system prompt the orchestrator builds when there is something recalled. */
const promptWithRecall = (fact) =>
    `You are CAIRN.\nAlways be helpful.\n\n${RECALLED_CONTEXT_HEADER}\nThe block below was recalled.\n${fact}`;

const promptWithout = () => 'You are CAIRN.\nAlways be helpful.';

describe('recognising memory in a payload', () => {
    test('both marks are recognised, and ordinary text is not', () => {
        expect(carriesRecalledMemory(promptWithRecall('the acquisition target is Acme'))).toBe(true);
        expect(carriesRecalledMemory(`${MEMORY_RESULT_MARKER}\nMemory search results for "x":`)).toBe(true);
        expect(carriesRecalledMemory('what is the weather in Leeds?')).toBe(false);
        expect(carriesRecalledMemory(null)).toBe(false);
    });

    test('THE DEFECT: the gate tags memory it can SEE, not only memory a caller declares', () => {
        const seen = classify(promptWithRecall('the acquisition target is Acme'), {});
        expect(seen.tags).toContain('memory');

        const plain = classify(promptWithout(), {});
        expect(plain.tags).not.toContain('memory');
        expect(plain.tags).toContain('conversation');
    });

    test('a mark survives being carried inside the JSON of a message history', () => {
        // The cloud payload is the system prompt PLUS JSON.stringify(contents), so
        // a tool result recalled in an earlier turn arrives inside a JSON string.
        const history = [{ role: 'tool', content: `${MEMORY_RESULT_MARKER}\n[2026-09-01] decided X` }];
        expect(classify(promptWithout() + JSON.stringify(history), {}).tags).toContain('memory');
    });
});

describe('the default cloud policy now asks about memory, as it always said it would', () => {
    beforeEach(async () => {
        await fs.rm(`${process.env.CAIRN_VAULT_DIR}/egress_policy.json`, { force: true });
    });

    test('a turn carrying recalled memory: ASK', async () => {
        const e = await checkEgress({
            payload: promptWithRecall('Acme'),
            boundary: 'cloud',
            pillar: 'BEACON',
        });
        expect(e.allowed).toBe('ask');
        expect(e.tags).toContain('memory');
    });

    test('POSITIVE CONTROL: the same turn with nothing recalled is allowed without asking', async () => {
        // Proves the ASK above comes from the recalled memory and nothing else.
        const e = await checkEgress({ payload: promptWithout(), boundary: 'cloud', pillar: 'BEACON' });
        expect(e.allowed).toBe(true);
    });
});

describe('end to end: a cloud completion carrying memory, with nobody to ask', () => {
    const calls = [];
    let realFetch;

    beforeAll(() => {
        realFetch = global.fetch;
        global.fetch = jest.fn(async (url) => {
            calls.push(String(url));
            return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        });
    });
    afterAll(() => {
        global.fetch = realFetch;
    });
    beforeEach(() => {
        calls.length = 0;
    });

    const complete = async (systemPrompt) => {
        const { generateCloudCompletion } = await import('../src/utils/cloud_adapter.js');
        return generateCloudCompletion({
            provider: 'gemini',
            modelName: 'gemini-test',
            apiKey: 'test-key-not-real',
            systemPrompt,
            contents: [{ role: 'user', parts: [{ text: 'what did we decide?' }] }],
            traceId: 'mem-e2e',
            broadcastMsg: null,
            pillar: 'BEACON',
            purpose: 'generation',
            includesVaultIndex: true,
        });
    };

    test('refused before any request is made', async () => {
        await expect(complete(promptWithRecall('the acquisition target is Acme'))).rejects.toThrow(
            /EGRESS BLOCKED/,
        );
        expect(calls).toEqual([]);
    });

    test('POSITIVE CONTROL: without recalled memory, egress is not what stops it', async () => {
        // It may still fail later (budget, a fake key) -- what matters is that the
        // egress gate let it through, so the refusal above is the memory's.
        let err = null;
        try {
            await complete(promptWithout());
        } catch (e) {
            err = e;
        }
        expect(String(err?.message || '')).not.toMatch(/EGRESS BLOCKED/);
    });
});

describe('every place memory is handed to a model carries the mark', () => {
    test('the system prompt renders the shared header', async () => {
        const src = await fs.readFile(new URL('../src/orchestrator/index.js', import.meta.url), 'utf8');
        const fn = src.slice(src.indexOf('function renderRecalledContext('));
        expect(fn.slice(0, 900)).toMatch(/\$\{RECALLED_CONTEXT_HEADER\}/);
    });

    test('search_memory and get_graph mark what they return', async () => {
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        expect(src).toMatch(/return `\$\{MEMORY_RESULT_MARKER\}\\nMemory search results for/);
        expect(src).toMatch(/return `\$\{MEMORY_RESULT_MARKER\}\\nKnowledge graph for/);
    });

    test('no memory formatter output reaches a model unmarked', async () => {
        // The formatters produce unlabelled text ("[date] summary"). Wherever
        // they are called for a model, a mark must be on the same line.
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        const lines = src.split('\n');
        const returns = lines.filter(
            (l) =>
                /^\s*return `/.test(l) && /format(Episodes|Knowledge|Traversal)ForPrompt|parts\.join/.test(l),
        );
        expect(returns.length).toBeGreaterThan(0);
        for (const l of returns) expect(l).toContain('MEMORY_RESULT_MARKER');
    });
});
