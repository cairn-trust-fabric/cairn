/**
 * tests/agent_invented_tool_names.test.js
 * ----------------------------------------
 * A name that is not a tool is not a tool call.
 *
 * THE FINDING, §71.3 and item 3 of the 2026-08-29 pick-up list
 * `runAgent` accepted arbitrary strings as tool names. A model that plans in prose
 * has its STEP DESCRIPTIONS dispatched as tool calls — the audit log holds
 * `specialist coder`, `an integer value`, `1, 2, 3, 4`, `cd /home/user/vault` and
 * `retrieve_capital_of_japan_from_search_tool`, each written down as
 * "Agent Executed Tool [...]".
 *
 * §71.2 stopped this corrupting the fleet benchmark and deliberately did nothing
 * about the behaviour. The behaviour is what this covers.
 *
 * WHY IT WAS DANGEROUS RATHER THAN MERELY UNTIDY
 * Dispatch does not fail loudly. The executor's fallthrough returns a SENTENCE, and
 * a model reads a sentence as an observation: it concludes the step happened and
 * carries on. In a real run, a model naming a step "check the file" gets a plausible
 * success back and builds the rest of its plan on it. Nothing in the transcript says
 * the step did not happen, and the audit record asserts that it did.
 *
 * The name was already being COUNTED here, three lines above the dispatch that then
 * ran it. Counting is not a control.
 */

import { jest } from '@jest/globals';

const CHAT = '/api/chat';

/**
 * Ollama's streaming chat wire format: NDJSON, one object per chunk.
 * Stubbed at the fetch boundary rather than by mocking a module — §9 lesson 2, and
 * the pattern tests/learning_loop.test.js already uses against `runAgent`.
 */
function ndjson(content) {
    return (
        JSON.stringify({ message: { role: 'assistant', content }, done: false }) +
        '\n' +
        JSON.stringify({ done: true, eval_count: 10, prompt_eval_count: 10 }) +
        '\n'
    );
}

describe('An agent step that names something which is not a tool', () => {
    let realFetch;
    let chatReplies;
    let dispatched;

    beforeAll(() => {
        realFetch = global.fetch;
    });

    afterAll(() => {
        global.fetch = realFetch;
    });

    beforeEach(async () => {
        const cfg = await import('../config/index.js');
        cfg.setModelRegistry({
            'reactor:7b': { numCtx: 4096, nativeToolCalling: false, size: '4GB' },
        });

        // ── THE REGISTRY MUST BE POPULATED, OR THIS SUITE PROVES NOTHING ─────
        // `discover()` is never called in a test, so `getAllTools()` returns an
        // empty native list and EVERY name — including a real one — is unknown to
        // the agent. The first version of this suite passed its main assertion for
        // exactly that reason: nothing was dispatched because nothing could be.
        // A test that cannot tell a refusal from an empty toolbox is not testing
        // the refusal, and the two sibling cases below exist to keep it honest.
        const { toolRegistry } = await import('../src/gateway/toolRegistry.js');
        const { toolDefinitions } = await import('../tools/definitions.js');
        toolRegistry._nativeTools = toolDefinitions;

        dispatched = [];
        chatReplies = [];

        global.fetch = async (url) => {
            const u = String(url);
            if (u.includes(CHAT)) {
                const next =
                    chatReplies.shift() ??
                    JSON.stringify({ thought: 'done', action: 'finish', result: 'ok' });
                return new Response(ndjson(next), {
                    status: 200,
                    headers: { 'content-type': 'application/x-ndjson' },
                });
            }
            if (u.includes('/api/tags')) {
                return new Response(JSON.stringify({ models: [{ name: 'reactor:7b' }] }), { status: 200 });
            }
            return new Response(JSON.stringify({}), { status: 200 });
        };
    });

    /** The executor that must never see an invented name. */
    const recordingExecutor = async (name, args) => {
        dispatched.push(name);
        return `observation from ${name}`;
    };

    const task = (steps) => ({
        id: 'invented-1',
        agent: 'researcher',
        instruction: 'do the thing',
        tools: ['list_directory'],
        sessionId: 'test-session',
    });

    test('a step DESCRIPTION is not dispatched, and the agent is told nothing ran', async () => {
        const { runAgent } = await import('../src/agents/agentRunner.js');

        chatReplies = [
            // The observed shape: a model planning in prose, one step per line.
            JSON.stringify({ thought: 'I will look at it', action: 'check the file', args: {} }),
            JSON.stringify({ thought: 'done', action: 'finish', result: 'finished' }),
        ];

        await runAgent(task(), 'CAIRN', null, 'reactor:7b', recordingExecutor);

        // THE FIX. Before this, 'check the file' went to the executor and came
        // back as a sentence the model read as a completed step.
        expect(dispatched).not.toContain('check the file');
        expect(dispatched).toEqual([]);
    });

    test('a real tool on the SAME turn is still dispatched', async () => {
        // The guard must refuse the invented name without taking the legitimate
        // call down with it — the thoughts are executed together in one
        // Promise.all, and a guard that returned early would lose both.
        const { runAgent } = await import('../src/agents/agentRunner.js');

        chatReplies = [
            JSON.stringify({
                thoughts: [
                    { thought: 'invented', action: 'an integer value', args: {} },
                    { thought: 'real', action: 'list_directory', args: { dirPath: '.' } },
                ],
            }),
            JSON.stringify({ thought: 'done', action: 'finish', result: 'finished' }),
        ];

        await runAgent(task(), 'CAIRN', null, 'reactor:7b', recordingExecutor);

        expect(dispatched).toEqual(['list_directory']);
    });

    test('a name the fuzzy matcher CAN repair is still repaired, not refused', async () => {
        // 'search' -> 'search_web' is an existing recovery and must survive. The
        // guard runs after recovery and after fuzzy matching, deliberately, so a
        // name CAIRN can repair is never counted or refused.
        const { runAgent } = await import('../src/agents/agentRunner.js');

        chatReplies = [
            JSON.stringify({ thought: 'look it up', action: 'search', args: { query: 'x' } }),
            JSON.stringify({ thought: 'done', action: 'finish', result: 'finished' }),
        ];

        await runAgent({ ...task(), tools: ['search_web'] }, 'CAIRN', null, 'reactor:7b', recordingExecutor);

        expect(dispatched).toEqual(['search_web']);
    });
});
