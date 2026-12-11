/**
 * tests/tool_contract.test.js
 * ----------------------------
 * A tool call must satisfy the tool's own declared contract.
 *
 * WHAT WAS WRONG
 * `tools/definitions.js` has always carried `required` on 43 of 62 native tools,
 * and nothing enforced it. Replaying every tool call in the operator's audit log
 * against those schemas: **105 of 415 calls with a required list — 25% — supplied
 * arguments the tool could not use**, and every one of them was recorded as
 * "Agent Executed Tool [x]".
 *
 * The four shapes below are verbatim from that log:
 *
 *   save_script       {"type":"object","required":"[\"code\",\"description\",...]"}
 *                     the model echoed the SCHEMA back as the arguments
 *   calculate         {"query":"250 * 14"}       wrong parameter name entirely
 *   search_web        {}                          no query at all
 *   run_daemon_script {"script_path":"Node.js[node]: Create scratch/..."}
 *                     a parameter name appearing nowhere in this codebase,
 *                     carrying a sentence rather than a path
 *
 * No aliasing exists to rescue any of them: `calculate` reads only
 * args.expression, `search_web` only args.query. They were broken, silently — and
 * the last one reached the operator as `The "path" argument must be of type
 * string. Received undefined`, a Node TypeError presented as though CAIRN itself
 * were faulty.
 *
 * WHY THE CHECK IS AT THE GATE
 * `browse_and_act` already guarded its own required argument — one tool out of
 * forty-three. Per-tool guards are the pattern that has failed repeatedly in this
 * codebase (disclosure attached per route, missed twice; the audit-log redirect
 * fixed per suite, recurred three times): whoever adds tool forty-four has no
 * reason to know. `toolRegistry.executeTool` is the one place every tool must pass
 * through.
 */

import { toolDefinitions } from '../tools/definitions.js';

let registry;

beforeAll(async () => {
    const mod = await import('../src/gateway/toolRegistry.js');
    registry = mod.toolRegistry;
    // discover() would reach for MCP servers and the vault index. The check only
    // needs the native definitions, and staging them keeps this hermetic.
    registry._nativeTools = toolDefinitions;
});

describe('The four malformed calls found in the real audit log are refused', () => {
    const cases = [
        [
            'run_daemon_script',
            { script_path: 'Node.js[node]: Create scratch/live_system_audit.js, run it via Node.js' },
            ['scriptName'],
            ['script_path'],
        ],
        [
            'save_script',
            { type: 'object', required: '["code", "description", "scriptName"]' },
            ['scriptName', 'description', 'code'],
            ['type', 'required'],
        ],
        ['calculate', { query: '250 * 14' }, ['expression'], ['query']],
        ['search_web', {}, ['query'], []],
    ];

    test.each(cases)('%s is refused', (name, args, missing, unrecognised) => {
        const r = registry.__testCheck(name, args);
        expect(r.ok).toBe(false);
        expect(r.missing).toEqual(missing);
        expect(r.unrecognised).toEqual(unrecognised);
    });

    test('the refusal names the real fault, not the operator request', () => {
        const r = registry.__testCheck('run_daemon_script', { script_path: 'a sentence' });
        // The operator asked a reasonable question. Blaming the request sends them
        // hunting for a mistake they did not make — the same reasoning that stopped
        // CRUCIBLE reporting a stopped Docker daemon as a broken script.
        expect(r.message).toMatch(/fault in how CAIRN routed the request/i);
        expect(r.message).toMatch(/not a problem with what you asked for/i);
        // And it says nothing ran, because nothing did.
        expect(r.message).toMatch(/Nothing was executed/i);
        // The unrecognised name is the whole diagnostic: without it this reads as
        // the tool failing rather than the call being malformed.
        expect(r.message).toContain('script_path');
    });
});

describe('It refuses only what the tool actually promised', () => {
    test('a correctly-formed call passes', () => {
        expect(registry.__testCheck('calculate', { expression: '250 * 14' }).ok).toBe(true);
        expect(registry.__testCheck('search_web', { query: 'python release' }).ok).toBe(true);
    });

    test('a tool that declares no required arguments is never blocked', () => {
        // This closes a class of silent failure. Turning it into a class of NEW
        // refusals for tools that never made the promise would be a worse trade.
        expect(registry.__testCheck('list_scripts', {}).ok).toBe(true);
    });

    test('an unknown tool is not blocked here', () => {
        // Unknown tools are the governance gate's business, not this check's. A
        // second opinion on authorisation in this function would be a second
        // control that can disagree with the first.
        expect(registry.__testCheck('some_mcp_tool_we_have_no_schema_for', {}).ok).toBe(true);
    });

    test('false and 0 are values, not absences', () => {
        // A required boolean set to false must survive. Treating falsiness as
        // missing is the classic version of this bug and would produce wrong
        // refusals on exactly the arguments hardest to notice.
        const r = registry.__testCheck('run_daemon_script', { scriptName: 'x.ps1', persist: false });
        expect(r.ok).toBe(true);
    });

    test('an empty or whitespace string IS missing', () => {
        expect(registry.__testCheck('search_web', { query: '' }).ok).toBe(false);
        expect(registry.__testCheck('search_web', { query: '   ' }).ok).toBe(false);
    });

    test('extra arguments alone never cause a refusal', () => {
        // Several tools legitimately receive extra context. Unrecognised names are
        // reported for diagnosis and are not grounds to refuse.
        const r = registry.__testCheck('search_web', { query: 'x', traceId: 'abc', extra: 1 });
        expect(r.ok).toBe(true);
        expect(r.unrecognised).toContain('traceId');
    });

    test('null args and undefined args do not throw', () => {
        expect(registry.__testCheck('list_scripts', null).ok).toBe(true);
        expect(registry.__testCheck('search_web', undefined).ok).toBe(false);
    });
});

describe('The check is wired into the one gate every tool passes through', () => {
    test('executeTool refuses before dispatch, and records the violation', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/gateway/toolRegistry.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        const check = code.indexOf('#checkDeclaredArguments(name, args)');
        const dispatch = code.indexOf('this.#dispatch(');
        expect(check).toBeGreaterThan(-1);
        expect(dispatch).toBeGreaterThan(-1);
        // Both found before comparing: `-1 < n` passes for the wrong reason.
        expect(check).toBeLessThan(dispatch);

        // AGENTS.md: an early return with no audit entry is a gap in absolute
        // observability, however correct the return is.
        expect(code).toMatch(/TOOL_CONTRACT_VIOLATION/);
    });

    test('governance still sees the attempt — the check runs after authorisation', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/gateway/toolRegistry.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // Ordering matters both ways: after authorizeAction so the attempt is
        // recorded and risk-classified, and before any human approval prompt so the
        // operator is never asked to approve a call that cannot work.
        const authz = code.indexOf('await authorizeAction(');
        const check = code.indexOf('#checkDeclaredArguments(name, args)');
        expect(authz).toBeGreaterThan(-1);
        expect(check).toBeGreaterThan(-1);
        expect(authz).toBeLessThan(check);
    });
});
