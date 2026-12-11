/**
 * tests/tool_name_collision.test.js
 * ----------------------------------
 * A tool name means ONE tool — the same one to the validator and to the dispatcher.
 *
 * ── THE DEFECT, FOUND BY RUNNING THE PRODUCT ON 2026-08-30 ──────────────────
 * Six native tools were shadowed by MCP tools of the same name — `read_file`,
 * `write_file`, `list_directory`, `browser_click`, `browser_type`, `browser_close`,
 * from the filesystem and playwright servers. That alone is survivable.
 *
 * What was not survivable is that VALIDATION and DISPATCH resolved the collision in
 * OPPOSITE ORDERS:
 *
 *     #checkDeclaredArguments   native → gateway → mcp     (native won)
 *     #dispatch                 gateway → mcp → native     (MCP won)
 *
 * So every call to a contested name was checked against one tool's contract and
 * then executed by a different tool. Both live failures in that run are this one
 * defect wearing two coats:
 *
 *   read_file       validated for `filePath`, dispatched to an MCP tool wanting
 *                   `path`. The contract repair supplied `filePath` exactly as
 *                   asked, the MCP tool rejected it, and the operator was told
 *                   "the input provided seems to be invalid" — about a file that
 *                   was there all along.
 *   list_directory  validated for `dirPath`, dispatched to the MCP tool, which is
 *                   not in READ_ONLY_MCP_TOOLS — so it raised an approval prompt,
 *                   waited five minutes for a click nobody was there to give, and
 *                   denied. That is §72.3's three-minute silence arriving down a
 *                   completely different road than the one §73.2 closed.
 *
 * This is the codebase's most-repeated defect shape — one decision made in two
 * places, each copy correct on its own — landing on the tool gate.
 */

import { toolRegistry } from '../src/gateway/toolRegistry.js';
import { toolDefinitions } from '../tools/definitions.js';

/** A stand-in MCP server offering names that collide with native tools. */
const FAKE_MCP = [
    {
        name: 'read_file',
        _serverName: 'filesystem',
        inputSchema: { properties: { path: {} }, required: ['path'] },
    },
    {
        name: 'list_directory',
        _serverName: 'filesystem',
        inputSchema: { properties: { path: {} }, required: ['path'] },
    },
    {
        name: 'write_file',
        _serverName: 'filesystem',
        inputSchema: { properties: { path: {} }, required: ['path'] },
    },
    // An MCP tool with no native counterpart must still be reachable.
    { name: 'resolve-library-id', _serverName: 'context7', inputSchema: { properties: { q: {} } } },
];

beforeEach(() => {
    toolRegistry._nativeTools = toolDefinitions;
    toolRegistry._mcpTools = FAKE_MCP;
    toolRegistry._gatewayTools = [];
    toolRegistry._gateways = [];
});

afterEach(() => {
    toolRegistry._mcpTools = [];
});

describe('A contested name resolves to exactly one tool', () => {
    test.each(['read_file', 'list_directory', 'write_file'])(
        '%s resolves to the NATIVE tool, which is the one the router was taught',
        (name) => {
            // Not arbitrary preference: renderArgumentContract publishes the NATIVE
            // argument names into the routing prompt, and the routing examples are
            // written against native tools. Dispatching such a call to an MCP tool
            // with different parameter names guarantees a mismatch that no amount of
            // router skill can avoid.
            const r = toolRegistry.resolveTool(name);
            expect(r.source).toBe('native');
            expect(r.def).toBe(toolDefinitions.find((t) => t.name === name));
        },
    );

    test('an MCP tool with no native counterpart still resolves to MCP', () => {
        // The fix must not amount to "ignore MCP". 65 MCP tools on this machine have
        // no native twin and every one of them must still be reachable.
        const r = toolRegistry.resolveTool('resolve-library-id');
        expect(r.source).toBe('mcp');
        expect(r.def._serverName).toBe('context7');
    });

    test('an unknown name falls through to the native executor, as vault scripts do', () => {
        const r = toolRegistry.resolveTool('some_vault_script.ps1');
        expect(r.source).toBe('native');
        expect(r.def).toBeNull();
    });
});

describe('Validation and dispatch cannot disagree', () => {
    test('the contract checked is the contract of the tool that will run', () => {
        // THE REGRESSION TEST. Before the fix this passed validation against the
        // native schema (filePath) and then ran the MCP tool (path).
        const contract = toolRegistry.describeArgumentContract('read_file');
        const native = toolDefinitions.find((t) => t.name === 'read_file');
        expect(contract.required).toEqual(native.parameters.required);
        expect(contract.required).toContain('filePath');
        expect(contract.required).not.toContain('path');
    });

    test('a call using the NATIVE argument name is accepted', () => {
        // The exact call the contract repair produced on 2026-08-30, which the MCP
        // tool then rejected.
        expect(toolRegistry.__testCheck('read_file', { filePath: 'package.json' }).ok).toBe(true);
    });

    test('a call using the MCP argument name is still refused, and says why', () => {
        const r = toolRegistry.__testCheck('read_file', { path: 'package.json' });
        expect(r.ok).toBe(false);
        expect(r.missing).toContain('filePath');
        expect(r.unrecognised).toContain('path');
    });

    test('the effect guard reads the same tool too', () => {
        // `write_file` is contested AND declares effect: 'write'. If the effect
        // lookup and the dispatcher disagreed about which tool `write_file` is, the
        // read-only turn guard would be reasoning about a tool that never runs.
        const r = toolRegistry.resolveTool('write_file');
        expect(r.def.effect).toBe('write');
    });
});

describe('Contested names are reported, not hidden', () => {
    test('shadowedMcpTools names every contested MCP tool', () => {
        // An operator may legitimately have both. What they should not have to do is
        // discover the collision by reading an audit log after a turn has failed.
        expect(toolRegistry.shadowedMcpTools().sort()).toEqual(
            ['list_directory', 'read_file', 'write_file'].sort(),
        );
    });

    test('an MCP-only tool is not reported as shadowed', () => {
        expect(toolRegistry.shadowedMcpTools()).not.toContain('resolve-library-id');
    });
});
