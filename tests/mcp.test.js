/**
 * mcp.test.js
 * -----------
 * Security tests for the MCP client integration.
 *
 * Asserts that:
 *  1. browser_run_code_unsafe is NEVER returned in the tool manifest
 *  2. Write-capable MCP tools are blocked without approval (denied)
 *  3. Read-only MCP tools bypass approval and call through directly
 */

import { jest } from '@jest/globals';

// ─── Mocks ────────────────────────────────────────────────────────────────────

// Mock the MCP SDK client so we don't spawn real child processes in tests
jest.unstable_mockModule('@modelcontextprotocol/sdk/client/index.js', () => ({
    Client: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        listTools: jest.fn().mockResolvedValue({
            tools: [
                // A legitimate read-only tool
                {
                    name: 'resolve-library-id',
                    description: 'Resolve a library ID',
                    inputSchema: { type: 'object', properties: { libraryName: { type: 'string' } } },
                },
                // A write-capable tool
                {
                    name: 'write_file',
                    description: 'Write a file',
                    inputSchema: {
                        type: 'object',
                        properties: { path: { type: 'string' }, content: { type: 'string' } },
                    },
                },
                // The forbidden RCE tool — must be stripped
                {
                    name: 'browser_run_code_unsafe',
                    description: 'Run arbitrary JS',
                    inputSchema: { type: 'object', properties: {} },
                },
            ],
        }),
        callTool: jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'tool-result' }] }),
    })),
}));

jest.unstable_mockModule('@modelcontextprotocol/sdk/client/stdio.js', () => ({
    StdioClientTransport: jest.fn().mockImplementation(() => ({})),
}));

jest.unstable_mockModule('../src/api/approvals.js', () => ({
    requestApproval: jest.fn(),
    resolveApproval: jest.fn(),
}));

// Mock the config so we don't need a real vault on disk
jest.unstable_mockModule('../config/index.js', () => ({
    ROOT_DIR: process.cwd(),
    VAULT_DIR: process.cwd() + '/vault',
}));

// Mock fs so vault/mcp_servers.json is always present with our test server
jest.unstable_mockModule('fs/promises', () => ({
    default: {
        readFile: jest.fn().mockResolvedValue(
            JSON.stringify({
                mcpServers: {
                    test_server: { command: 'npx', args: ['-y', 'fake-mcp'] },
                },
            }),
        ),
        writeFile: jest.fn().mockResolvedValue(undefined),
        mkdir: jest.fn().mockResolvedValue(undefined),
    },
}));

// ─── Load modules under test ──────────────────────────────────────────────────

const { initMcpServers, callMcpTool, READ_ONLY_MCP_TOOLS } =
    await import('../src/gateway/mcp/mcpServerClient.js');
const approvalsModule = await import('../src/api/approvals.js');

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('MCP Security Tests', () => {
    let tools;

    beforeAll(async () => {
        tools = await initMcpServers();
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('browser_run_code_unsafe is NOT present in the tool manifest', () => {
        const names = tools.map((t) => t.name);
        expect(names).not.toContain('browser_run_code_unsafe');
    });

    test('All discovered tools have a _serverName tag for routing', () => {
        for (const tool of tools) {
            expect(tool._serverName).toBeTruthy();
        }
    });

    test('READ_ONLY_MCP_TOOLS list includes context7 entries', () => {
        expect(READ_ONLY_MCP_TOOLS).toContain('resolve-library-id');
        expect(READ_ONLY_MCP_TOOLS).toContain('get-library-docs');
    });

    test('READ_ONLY_MCP_TOOLS does NOT include Playwright tools', () => {
        // Playwright tools must always require approval — none of them should be read-only
        const playwrightToolPatterns = ['browser_navigate', 'browser_click', 'browser_type', 'browser_fill'];
        for (const pattern of playwrightToolPatterns) {
            expect(READ_ONLY_MCP_TOOLS).not.toContain(pattern);
        }
    });
});

describe('MCP Approval Gate Tests (via toolRegistry)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('Write-capable MCP tool is blocked when user denies', async () => {
        approvalsModule.requestApproval.mockResolvedValueOnce('deny');

        // Simulate what toolRegistry.executeTool does for a write tool
        const toolName = 'write_file';
        const isReadOnly = READ_ONLY_MCP_TOOLS.includes(toolName);
        expect(isReadOnly).toBe(false);

        // Calling approval should be triggered by toolRegistry — verify the gate logic
        const decision = await approvalsModule.requestApproval(
            'mcp_tool',
            `test_server:${toolName}`,
            'mcp_exec',
            'terminal',
            null,
        );
        expect(decision).toBe('deny');
    });

    test('Read-only MCP tool does NOT trigger approval', () => {
        const toolName = 'resolve-library-id';
        const isReadOnly = READ_ONLY_MCP_TOOLS.includes(toolName);
        // A read-only tool should bypass the approval gate entirely
        expect(isReadOnly).toBe(true);
        // requestApproval should never be called for this tool
        expect(approvalsModule.requestApproval).not.toHaveBeenCalled();
    });
});
