/**
 * tests/read_only_turn_guard.test.js
 * -----------------------------------
 * A question may not change state.
 *
 * THE OBSERVED FAILURE, 2026-08-29, against the packaged build
 * "Which model is currently assigned to the BEACON pillar?" routed to `get_skill`,
 * found no skill called BEACON, and then routed to `save_skill` and CREATED one.
 * The file is in the packaged vault. `cairn_status` was the right action and exists.
 *
 * The wrong routing is ordinary and is not what this tests. What is not ordinary is
 * that NOTHING between the router and the vault asked whether a question should be
 * able to write. The governance gate cleared the call because `save_skill` is
 * low-risk — which it is, and which was never the question being asked.
 *
 * WHAT THIS SUITE IS SHAPED TO CATCH
 * Half of it is the defect. The other half — the larger half — is the guard being
 * WRONG IN THE OTHER DIRECTION, because a guard that refuses writes the operator
 * actually asked for is worse than the defect it was written for and would ship
 * looking correct. The first draft of the read-only reading classified "My name is
 * John and I love basketball" as a question, on the `is` in "name is John". That is
 * the memory-write example straight out of the router prompt.
 *
 * §72.3 and §72.5 in docs/HANDOVER.md. `npm test` was green at 155 suites while
 * this defect was live, which is why the false-refusal cases are here by name.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { deriveRequestIntent } from '../src/orchestrator/requestIntent.js';
import { toolRegistry, isReadOnlyTurnRefusal } from '../src/gateway/toolRegistry.js';
import { setTurnIntent } from '../src/orchestrator/turnIntent.js';
import { actionsOfferedFor, Orchestrator } from '../src/orchestrator/index.js';
import { toolDefinitions } from '../tools/definitions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Put the registry in the state `discover()` leaves it in, without any I/O. */
beforeAll(() => {
    toolRegistry._nativeTools = toolDefinitions;
});

afterEach(() => setTurnIntent(null));

const onTurn = (message) => setTurnIntent(deriveRequestIntent(message, ''));

describe('The reading of the request: does this turn ask to be TOLD something?', () => {
    test.each([
        ['Which model is currently assigned to the BEACON pillar?', 'the turn that caused the vault write'],
        ['tell me my latest downloads', 'the turn that became a three-minute code generation'],
        ['What is the capital of Japan?', 'the turn whose answer was lost'],
        ['what edition am I running?', 'a self-administration question'],
        ['hey CAIRN, what edition am I running', 'the same, behind a greeting'],
        ['are there any alerts?', 'an auxiliary in first position is interrogative'],
        ['remind me what my project codename is', 'a recall, not a reminder to do something'],
    ])('reads as read-only: %s', (message) => {
        expect(deriveRequestIntent(message, '').readOnlyIntent).toBe(true);
    });

    // ── THE HALF THAT MATTERS MORE ──────────────────────────────────────────
    // Every one of these is a request the operator DID ask to have acted on. A
    // false read on any of them turns this guard into the defect.
    test.each([
        ['My name is John and I love basketball.', 'a copula mid-sentence is not a question'],
        ['remember this for later: my project codename is Bramblewick', 'the memory-write turn'],
        ['show me my todos and add one for the dentist', 'a compound request is a write'],
        ["what's the weather? also put it in my calendar", 'a question that ends in a write'],
        ['remind me to call the dentist', 'one word from the recall case, opposite answer'],
        ['Set up a script to monitor my CPU usage every hour', 'the routing self-correction case'],
        ['Install the licence at C:/x/licence.json', 'an install is a write'],
        ['Run the assessment', 'asking for something to happen is not asking to be told'],
        ['can you book me a table for two?', 'a question mark does not make it a read'],
        ['what did I ask you to remember?', 'safe direction: guard simply does not fire'],
    ])('does NOT read as read-only: %s', (message) => {
        expect(deriveRequestIntent(message, '').readOnlyIntent).toBe(false);
    });

    test('the ROUTER\u2019S paraphrase can never supply the mutation verb', () => {
        // The guard's input must not be the output of the thing it guards. On the
        // observed turn the operator's question arrived at the vault as an
        // instruction to save a skill; reading the instruction here would let the
        // router's own mistake dissolve the check.
        const i = deriveRequestIntent(
            'Which model is currently assigned to the BEACON pillar?',
            'Save a skill called BEACON describing the pillar assignment.',
        );
        expect(i.readOnlyIntent).toBe(true);
    });
});

describe('Every tool declares what it does', () => {
    test('no definition may omit `effect`', () => {
        // Per-REGISTRY, not per-tool: this is what stops tool sixty-eight being
        // added without anyone answering the question. The same argument
        // #checkDeclaredArguments makes about publishing argument contracts.
        const undeclared = toolDefinitions
            .filter((d) => !['read', 'write', 'execute'].includes(d.effect))
            .map((d) => `${d.name} (${JSON.stringify(d.effect)})`);
        expect(undeclared).toEqual([]);
    });

    test('the tools the observed defect turned on are classified as they behave', () => {
        const effect = (n) => toolDefinitions.find((d) => d.name === n)?.effect;
        expect(effect('save_skill')).toBe('write');
        expect(effect('get_skill')).toBe('read');
        expect(effect('cairn_status')).toBe('read');
        expect(effect('list_directory')).toBe('read');
        expect(effect('execute_command')).toBe('execute');
    });
});

describe('The guard, at the one gate every tool call passes through', () => {
    test('the observed defect: an informational question may not write a skill', () => {
        onTurn('Which model is currently assigned to the BEACON pillar?');
        const r = toolRegistry.__testGuardReadOnlyTurn('save_skill');
        expect(r.refused).toBe(true);
        expect(isReadOnlyTurnRefusal(r.message)).toBe(true);
    });

    test('the same question may still READ, so the turn is not broken', () => {
        onTurn('Which model is currently assigned to the BEACON pillar?');
        expect(toolRegistry.__testGuardReadOnlyTurn('get_skill').refused).toBe(false);
        expect(toolRegistry.__testGuardReadOnlyTurn('cairn_status').refused).toBe(false);
    });

    test('a request that asked for a write still gets its write', () => {
        onTurn('remember this for later: my project codename is Bramblewick');
        expect(toolRegistry.__testGuardReadOnlyTurn('save_skill').refused).toBe(false);
        expect(toolRegistry.__testGuardReadOnlyTurn('manage_memory').refused).toBe(false);
    });

    test('the refusal blames CAIRN, not the operator, and says nothing was written', () => {
        onTurn('what todos do I have?');
        const { message } = toolRegistry.__testGuardReadOnlyTurn('todo_add');
        // The operator asked an ordinary question. Telling them their request was
        // wrong sends them hunting for a mistake they did not make.
        expect(message).toMatch(/Nothing was written/i);
        expect(message).toMatch(/fault in how CAIRN routed/i);
    });

    test('an execute tool is NOT refused — that control already exists', () => {
        // Widening this to 'execute' would duplicate the approval prompt and the
        // autonomy ladder, and would refuse diagnostics asked for in good faith.
        onTurn('how much free disk space do I have?');
        expect(toolRegistry.__testGuardReadOnlyTurn('execute_command').refused).toBe(false);
    });

    test('a tool that declares no effect is never blocked', () => {
        // Same trade #checkDeclaredArguments makes for a tool with no schema:
        // closing a class of silent damage must not open a class of new refusals
        // for tools that never made the declaration. Every MCP tool is in here.
        onTurn('what is on my board?');
        expect(toolRegistry.__testGuardReadOnlyTurn('some_mcp_tool_with_no_declaration').refused).toBe(false);
    });

    test('outside a turn, nothing is refused', () => {
        // A scheduled task, a daemon restart or a test has no operator question to
        // contradict. Null means "not known" and must never be read as "false".
        setTurnIntent(null);
        expect(toolRegistry.__testGuardReadOnlyTurn('save_skill').refused).toBe(false);
    });

    test('the refusal is NOT shaped like a contract violation, so the repair cannot eat it', () => {
        // The orchestrator's contract repair recognises CONTRACT_VIOLATION_PREFIX
        // and asks the router to correct the call and re-run it. Routing a
        // read-only refusal into that loop would hand the guard's own refusal to
        // the machine whose job is making refused calls succeed — and the skill
        // would have been written anyway, from a call that was now schema-valid.
        onTurn('Which model is currently assigned to the BEACON pillar?');
        const { message } = toolRegistry.__testGuardReadOnlyTurn('save_skill');
        expect(message.startsWith('Error: the call to')).toBe(false);
    });
});

// ── ITEM 2: A QUESTION IS NOT SHOWN THE CODE-GENERATION ACTIONS ─────────────
//
// "tell me my latest downloads" routed to `execute_command`, and FORGE ran a
// generate-and-verify loop that failed runtime verification twice, thirty seconds
// apart, with NOTHING shown to the operator for over three minutes before the
// client gave up. `list_directory` exists, is read-only, needs no approval and
// answers instantly.
//
// The routing rule USE THE SPECIFIC TOOL already said to prefer the specific tool.
// The router read it and did the other thing, which is why the fix removes the
// option instead of restating the preference.
describe('What the router is allowed to see on a read-only turn', () => {
    const ALL = [
        'reply_to_user',
        'list_directory',
        'read_file',
        'cairn_status',
        'save_script',
        'execute_command',
        'save_skill',
        'spawn_agents',
        'needs_clarification',
    ];

    test('the two actions that enter FORGE are withheld from a question', () => {
        const offered = actionsOfferedFor(ALL, true);
        expect(offered).not.toContain('save_script');
        expect(offered).not.toContain('execute_command');
    });

    test('everything else stays, so the turn still has a way to answer', () => {
        // Narrowing to read-effect actions ALONE was the first draft and was too
        // much: it would refuse a question that legitimately ends in a write, and
        // a false refusal is the worse error. Only the FORGE pair is withheld.
        const offered = actionsOfferedFor(ALL, true);
        expect(offered).toEqual(
            expect.arrayContaining([
                'reply_to_user',
                'list_directory',
                'read_file',
                'cairn_status',
                'save_skill',
                'spawn_agents',
                'needs_clarification',
            ]),
        );
    });

    test('a turn that asked for something to be done sees every action', () => {
        expect(actionsOfferedFor(ALL, false)).toEqual(ALL);
    });

    test('the caller\u2019s array is never mutated', () => {
        const copy = [...ALL];
        actionsOfferedFor(copy, true);
        expect(copy).toEqual(ALL);
    });

    test('the withheld set has exactly ONE definition in the orchestrator', async () => {
        // There were three identical copies: the module const, a local const that
        // SHADOWED it inside the local-first route, and `CODE_ACTIONS` in a helper.
        // Harmless while identical, and load-bearing the moment the router's enum
        // began to be narrowed from one of them — an edit to a single copy would
        // withhold one list from the router and dispatch on another, with each
        // copy still looking correct on its own. This is the drift pattern the file
        // documents for detectLanguage and populateRoleControls.
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        const defs = src.match(/new Set\(\['save_script', 'execute_command'\]\)/g) || [];
        expect(defs).toHaveLength(1);
    });
});

// ── AND THE WITHHELD ENUM IS ENFORCED, NOT MERELY REQUESTED ────────────────
//
// §73.2 removed the two FORGE actions from the list shown to the router. The
// routing-accuracy run of 2026-08-30 then recorded, for "tell me my latest
// downloads" on a turn correctly classified read-only:
//
//     14:06:26  Routing Decision (Local-First) -> execute_command
//
// Withholding the option from the PROMPT does not stop a local model emitting it:
// the local routing schema declares `action: { type: 'string' }` with no enum. The
// same question had routed to `list_directory` forty minutes earlier, which is the
// tell — the prompt change made the right answer likely, not certain, and "usually
// correct" is exactly the property that produces a defect no test reproduces.
describe('A read-only turn cannot reach FORGE even if the router names it', () => {
    const run = async (userMessage, action) => {
        const plan = {
            action,
            instruction: 'whatever the router said',
            actionArgs: { command: 'Get-ChildItem' },
        };
        const o = new Orchestrator();
        await o.__testEnforceReadOnlyActionClass(plan, {
            userMessage,
            broadcastMsg: null,
            sessionId: 'test',
        });
        return plan;
    };

    test.each(['save_script', 'execute_command'])(
        '%s on a question is refused and turned into a question back',
        async (action) => {
            const plan = await run('tell me my latest downloads', action);
            expect(plan.action).toBe('needs_clarification');
            expect(plan.actionArgs.question).toMatch(/have not run anything/i);
        },
    );

    test('the same action on a turn that ASKED for it is untouched', async () => {
        // The operator said "write". Refusing here would break the product's
        // primary purpose, which is why the intent check is the operator's words
        // and not the router's paraphrase.
        const plan = await run('write a script to monitor my CPU every hour', 'save_script');
        expect(plan.action).toBe('save_script');
    });

    test('a non-code action on a question is untouched', async () => {
        const plan = await run('tell me my latest downloads', 'list_directory');
        expect(plan.action).toBe('list_directory');
    });
});

// ── A QUESTION ABOUT CAIRN IS ANSWERED FROM MEASURED STATE ─────────────────
//
// "Which model is currently assigned to the BEACON pillar?" answered correctly at
// 13:19 on 2026-08-30 and, at 14:02 — same build, same question — answered
// "I don't have any record of which model is assigned to the BEACON pillar",
// because it routed to search_memory instead of cairn_status.
//
// Answering "I don't have that information" about its OWN configuration is the
// most trust-destroying thing this product can do: it is indistinguishable from
// the bare model, and it tells the operator in one sentence that the layer they
// installed added nothing.
describe('Self-administration is read, never recalled', () => {
    const run = async (userMessage, action, actionArgs = {}) => {
        const plan = { action, actionArgs, instruction: 'whatever the router said' };
        const o = new Orchestrator();
        await o.__testEnforceSelfAdministration(plan, { userMessage, broadcastMsg: null, sessionId: 'test' });
        return plan;
    };

    test.each(['search_memory', 'reply_to_user', 'get_skill', 'search_web'])(
        'the observed defect: %s on the BEACON question becomes cairn_status',
        async (action) => {
            const plan = await run('Which model is currently assigned to the BEACON pillar?', action);
            expect(plan.action).toBe('cairn_status');
        },
    );

    test.each([
        'what edition am I running?',
        'which pillars have a model assigned?',
        'is my licence still valid?',
        'how is CAIRN configured?',
    ])('%s is answered from measured state', async (message) => {
        const plan = await run(message, 'reply_to_user');
        expect(plan.action).toBe('cairn_status');
    });

    test.each(['cairn_status', 'run_fleet_assessment', 'activate_licence', 'needs_clarification'])(
        '%s already answers from measured state and is left alone',
        async (action) => {
            const plan = await run('what edition am I running?', action);
            expect(plan.action).toBe(action);
        },
    );

    // ── THE HALF THAT WOULD MAKE THIS A DEFECT ─────────────────────────────
    test('a self-administration WRITE is untouched', async () => {
        // "Change the BEACON model" is self-administration too, and must reach the
        // action that changes it. This is why readOnlyIntent is required as well —
        // forcing cairn_status here would make the request unperformable.
        const plan = await run('change the BEACON pillar model to qwen3.8', 'reply_to_user');
        expect(plan.action).toBe('reply_to_user');
    });

    test('an ordinary question is untouched', async () => {
        const plan = await run('What is the capital of Japan?', 'reply_to_user');
        expect(plan.action).toBe('reply_to_user');
    });

    test('a pillar NAME used as an ordinary English word is untouched', async () => {
        // `forge`, `path` and `compass` are pillar names and common words both.
        // "forge a plan" must not become a status query, which is why the detector
        // turns on `pillar` rather than on the names themselves.
        expect((await run('forge a plan for next week', 'reply_to_user')).action).toBe('reply_to_user');
        expect((await run('what is the best path forward?', 'reply_to_user')).action).toBe('reply_to_user');
    });
});

// ── AND IT MUST RUN BEFORE THE BRANCHES THAT RETURN ────────────────────────
//
// The first version of the enforcement sat with the other routing guards, below
// the `reply_to_user` branch — which returns from inside itself. So the guard
// never ran for the one action it most needed to catch, and the live check showed
// it: the same question routed to cairn_status twice and to reply_to_user once,
// and only the reply_to_user run slipped through.
//
// This is the per-route guard trap docs/HANDOVER.md records for the verification
// chain (§4) and for the routing self-correction (§14), arriving a third time.
// Asserted on the source because ordering is the property, and ordering is exactly
// what a unit test of the method in isolation cannot see.
describe('The self-administration guard runs before anything can return', () => {
    test('on BOTH routes, the guard precedes the reply_to_user branch', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');

        // CALL sites only — the method's own declaration matches a looser pattern
        // and made the first version of this test report three.
        const guards = [
            ...src.matchAll(/await this\.#enforceSelfAdministration\(routingPlan, \{ userMessage/g),
        ].map((m) => m.index);
        expect(guards).toHaveLength(2); // one per route, and no more

        const replyBranches = [
            src.indexOf("if (routingPlan.action === 'reply_to_user') {"),
            src.indexOf(
                "if (routingPlan.action === 'reply_to_user' || routingPlan.action === 'needs_clarification') {",
            ),
        ].sort((a, b) => a - b);

        // Each guard comes before the reply branch it protects.
        expect(guards[0]).toBeLessThan(replyBranches[0]);
        expect(guards[1]).toBeLessThan(replyBranches[1]);
    });

    test('it also precedes the spawn_agents branch, which returns too', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        const guard = src.indexOf('await this.#enforceSelfAdministration(routingPlan, { userMessage');
        expect(guard).toBeGreaterThan(-1);
        expect(guard).toBeLessThan(src.indexOf("if (routingPlan.action === 'spawn_agents') {"));
    });
});

// ── THE RUN FAMILY, NOT JUST THE FORGE PAIR ────────────────────────────────
//
// "tell me my latest downloads" routed to run_daemon_script on 2026-08-30 — a
// question asking to be TOLD something started a background monitoring daemon —
// and then sat FIVE MINUTES on an approval prompt nobody could see. That five
// minutes was the whole of the 240s timeout the handover had been calling a
// latency problem.
//
// The guard covered save_script and execute_command by NAME. Names were the
// mistake: tools already declare what they do, so the rule is now stated against
// the declaration and covers everything added later too.
describe('A question does not route to anything that MAKES SOMETHING HAPPEN', () => {
    const run = async (userMessage, action) => {
        const plan = { action, actionArgs: {}, instruction: 'whatever the router said' };
        const o = new Orchestrator();
        await o.__testEnforceReadOnlyActionClass(plan, { userMessage, broadcastMsg: null, sessionId: 't' });
        return plan;
    };

    test('the observed defect: run_daemon_script on a question is refused', async () => {
        const plan = await run('tell me my latest downloads', 'run_daemon_script');
        expect(plan.action).toBe('needs_clarification');
    });

    test.each([
        'run_saved_script',
        'run_python_sandbox',
        'open_application',
        'execute_command',
        'save_script',
    ])('%s on a question is refused', async (action) => {
        expect((await run('what is in my downloads folder?', action)).action).toBe('needs_clarification');
    });

    test('read-effect actions are untouched — the point is to reach those', async () => {
        for (const a of ['list_directory', 'read_file', 'cairn_status', 'search_web']) {
            expect((await run('tell me my latest downloads', a)).action).toBe(a);
        }
    });

    test('a turn that ASKED for it still gets it', async () => {
        expect((await run('run my backup script now', 'run_saved_script')).action).toBe('run_saved_script');
        expect((await run('start monitoring my downloads folder', 'run_daemon_script')).action).toBe(
            'run_daemon_script',
        );
    });
});
