import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT_DIR, VAULT_DIR } from '../../../config/index.js';
import { hasFeature } from '../../licensing/licenseManager.js';
import { loadMcpConfig, resolveServerEnv, MCP_CONFIG_FILE } from './mcpConfig.js';

let mcpClients = {};

// We define read-only tools that bypass requestApproval
export const READ_ONLY_MCP_TOOLS = [
    'resolve-library-id',
    'get-library-docs',
    'search_repositories',
    'get_issue',
    'list_files',
    'read_file',
    'browser_take_screenshot',
    'browser_snapshot',
];

export async function initMcpServers() {
    // Read through mcpConfig.js, which moves any plaintext credential into the
    // encrypted store on the way (2.10.18) and reports it once.
    let config;
    try {
        ({ config } = await loadMcpConfig());
    } catch (e) {
        console.error(`[MCP] No valid ${MCP_CONFIG_FILE} found:`, e.message);
        return [];
    }

    if (!config.mcpServers) return [];

    let entries = Object.entries(config.mcpServers);
    const unlimitedMcp = await hasFeature('mcp.unlimited').catch(() => false);
    if (entries.length > 2 && !unlimitedMcp) {
        console.warn(
            `[MCP] The licence in use does not grant unlimited MCP servers (${entries.length} configured). ` +
                `Connecting first 2 servers. Every current edition, Community included, allows unlimited MCP servers; ` +
                `this limit applies only to a licence that does not grant mcp.unlimited.`,
        );
        entries = entries.slice(0, 2);
    }
    const settled = await Promise.allSettled(
        entries.map(async ([serverName, serverConfig]) => {
            console.log(`[MCP] Connecting to server: ${serverName}...`);
            // The scrubbed environment every child gets, plus THIS server's own
            // variables, resolved from the encrypted store here and nowhere else.
            // Until 2.10.18 this was { ...process.env, ...env }: every MCP server
            // received every credential CAIRN had decrypted.
            const { env: serverEnv, missing } = await resolveServerEnv(serverName, serverConfig.env);
            if (missing.length) {
                console.warn(
                    `[MCP] ${serverName}: ${missing.join(', ')} could not be read from the encrypted store ` +
                        `and ${missing.length === 1 ? 'is' : 'are'} not set for this server.`,
                );
            }
            const transport = new StdioClientTransport({
                command: serverConfig.command,
                args: (serverConfig.args || []).map((arg) =>
                    arg
                        .replace('{VAULT_DIR}', VAULT_DIR.replace(/\\/g, '/'))
                        .replace('{ROOT_DIR}', ROOT_DIR.replace(/\\/g, '/')),
                ),
                env: serverEnv,
            });

            const client = new Client(
                {
                    name: 'cairn-mcp-client',
                    version: '1.0.0',
                },
                {
                    capabilities: {},
                },
            );

            // Per-server budget covering BOTH connect and listTools. The old
            // 5s timeout only covered connect(), so a server that connected
            // quickly but listed tools slowly was still unbounded.
            const serverTimeoutMs = serverConfig.timeoutMs || 15000;
            const work = (async () => {
                await client.connect(transport);
                mcpClients[serverName] = client;
                const response = await client.listTools();
                return response.tools.map((t) => ({
                    ...t,
                    name: t.name,
                    description: t.description,
                    parameters: t.inputSchema || { type: 'object', properties: {} },
                    _serverName: serverName,
                    source: `mcp:${serverName}`,
                }));
            })();

            // ── THE LOSING TIMER IS CANCELLED ───────────────────────────────
            // `Promise.race` settles on the first result and abandons the other
            // promise; it does not cancel the work behind it. This timer was
            // left running for the full `serverTimeoutMs` after a server had
            // already connected — so a normal, successful start-up left one live
            // 15-second timer per configured MCP server, holding the event loop
            // for no reason and rejecting into nothing when it fired.
            //
            // Harmless in a server process that holds an HTTP listener anyway,
            // and under Jest it is a worker that will not exit: the worker is
            // then force-exited and never writes its coverage fragment, which is
            // what made `npm run test:coverage` fail its thresholds at random on
            // an unchanged tree. See docs/NEXT-BUILD-PLAN.md A6.
            //
            // `finally` rather than a clear after the await, so the timer is
            // released on the failure path too — including the path where the
            // timer itself is what rejected.
            let timeoutHandle = null;
            const timeout = new Promise((_, reject) => {
                timeoutHandle = setTimeout(
                    () => reject(new Error(`MCP server ${serverName} timed out after ${serverTimeoutMs}ms`)),
                    serverTimeoutMs,
                );
            });

            const tools = await Promise.race([work, timeout]).finally(() => {
                if (timeoutHandle) clearTimeout(timeoutHandle);
            });

            // browser_run_code_unsafe is RCE-equivalent by Playwright MCP's own
            // documentation — excluded from the manifest entirely rather than
            // approval-gated. See tests asserting its absence.
            const safeTools = tools.filter((t) => t.name !== 'browser_run_code_unsafe');
            console.log(`[MCP] Discovered ${safeTools.length} tools from ${serverName}`);
            return safeTools;
        }),
    );

    let allTools = [];
    settled.forEach((res, i) => {
        const serverName = entries[i][0];
        if (res.status === 'fulfilled') {
            allTools = allTools.concat(res.value);
        } else {
            console.error(
                `[MCP] Server '${serverName}' unavailable (${res.reason?.message || res.reason}). Its tools are excluded; all other servers are unaffected.`,
            );
        }
    });

    return allTools;
}

export async function callMcpTool(serverName, toolName, args) {
    const client = mcpClients[serverName];
    if (!client) {
        throw new Error(`MCP server ${serverName} is not connected.`);
    }

    console.log(`[MCP] Calling ${serverName}:${toolName}`);

    try {
        const response = await client.callTool({
            name: toolName,
            arguments: args || {},
        });

        // The response typically has a content array
        if (response.content && Array.isArray(response.content)) {
            // Join all text content
            return response.content
                .filter((c) => c.type === 'text')
                .map((c) => c.text)
                .join('\n');
        }

        return JSON.stringify(response);
    } catch (e) {
        console.error(`[MCP] Tool call ${toolName} failed:`, e);
        throw e;
    }
}
