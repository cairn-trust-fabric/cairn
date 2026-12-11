#!/usr/bin/env node
/**
 * bin/cairn-mcp.js
 * -----------------
 * The inbound MCP gateway's client end: an stdio server that Claude Code, Cursor
 * or any other MCP host spawns, and which proxies every tool call into the
 * running CAIRN app.
 *
 * ── WHY STDIO, AND WHY A PROXY RATHER THAN A SERVER ─────────────────────────
 *
 * Stdio because that is what `claude_desktop_config.json` describes — the host
 * spawns a subprocess and speaks over its pipes — and because it **adds no
 * listening socket**, so the local-first posture and the privacy disclosure are
 * unchanged by installing this.
 *
 * A proxy rather than a self-contained server for one specific reason:
 * `requestApproval()` in `src/api/approvals.js` denies immediately when there is
 * no broadcast channel, deliberately, and the comment there says why — a prompt
 * nobody can see is a five-minute stall ending in the same refusal. A standalone
 * subprocess has no WebSocket to the operator's UI, so every tool matching a
 * `mandatoryApprovals` pattern would be refused, invisibly, from the caller's
 * side. The ledger, the tool registry, the identity cache and the vault are in
 * the app process too.
 *
 * ── AND IT NEVER FALLS BACK TO RUNNING ANYTHING ITSELF ──────────────────────
 *
 * If CAIRN is not running, this reports that and refuses. It does not execute
 * the tool locally, does not queue it, and does not degrade to an ungoverned
 * path. A fallback would be a second execution route, and the entire security
 * argument of this gateway is that there is exactly one — every call lands in
 * `ToolRegistry.executeTool`, which is where the governance gate, the declared-
 * argument contract, the span and the ledger write all hang off.
 *
 * See docs/NEXT-BUILD-PLAN.md C.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const CAIRN_URL = process.env.CAIRN_URL || 'http://127.0.0.1:3000';
const CLIENT_NAME = process.env.CAIRN_CLIENT_NAME || 'unnamed-client';
// ADR-0019 §7.2. The name SELECTS a grant rather than adding a constraint, so it
// is a privilege vector and must be proved: without this, any local process could
// claim to be this client and receive its capabilities. Written into the host's
// config by `cairn-integrate` alongside the name, so an operator never types it.
const CLIENT_TOKEN = process.env.CAIRN_CLIENT_TOKEN || '';
const TIMEOUT_MS = Number(process.env.CAIRN_MCP_TIMEOUT_MS) || 300000;

/**
 * The message shown when CAIRN is not reachable.
 *
 * Written for the agent on the other end, which will relay it to a person. It
 * names the cause and the remedy, and states plainly that nothing ran — an agent
 * told only "request failed" will retry, and a person reading the transcript
 * cannot tell a refusal from an outage.
 */
function unreachable(detail) {
    return (
        `CAIRN is not reachable at ${CAIRN_URL}, so this tool call was NOT executed and NOT recorded.\n` +
        `  ${detail}\n\n` +
        `CAIRN governs every tool call it runs — authorisation, policy, the consequence register and the ` +
        `audit ledger — so it will not run one while the application that holds those controls is down. ` +
        `Start CAIRN and try again. Nothing was executed by this bridge.`
    );
}

async function call(pathname, { method = 'GET', body = null, headers = {} } = {}) {
    const url = new URL(pathname, CAIRN_URL);
    const res = await fetch(url, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const text = await res.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        /* a non-JSON body is reported as text below */
    }

    return { ok: res.ok, status: res.status, body: parsed, text };
}

const server = new Server({ name: 'cairn', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => {
    let result;
    try {
        // ── THE TOKEN IS A HEADER, NEVER A QUERY PARAMETER ──────────────
        // Found by the adversarial review of 2026-09-04, two days after it was
        // introduced here. A credential in a query string is written to every
        // access log between this process and CAIRN — a reverse proxy, a load
        // balancer, an enterprise TLS-terminating gateway — and the headless hub
        // is documented as serving clients across exactly such a network.
        // CAIRN not logging URLs itself is not the mitigation it looks like: the
        // exposure is to infrastructure CAIRN does not control and cannot see.
        result = await call(`/api/mcp/inbound/tools?client=${encodeURIComponent(CLIENT_NAME)}`, {
            headers: { 'x-cairn-client-token': CLIENT_TOKEN },
        });
    } catch (e) {
        // An empty tool list plus a clear error is better than a thrown
        // connection failure, which most hosts render as "server crashed".
        console.error(`[cairn-mcp] ${unreachable(e.message)}`);
        return { tools: [] };
    }

    if (!result.ok) {
        console.error(`[cairn-mcp] CAIRN refused the tool listing: ${result.body?.error || result.text}`);
        return { tools: [] };
    }

    if (result.body?.note) console.error(`[cairn-mcp] ${result.body.note}`);

    // The GOVERNED description, straight from the registry: the same `required`
    // list `#checkDeclaredArguments` will enforce. A client whose model is shown
    // a looser schema than the gate applies will produce calls that are refused
    // for a reason it was never told about.
    return {
        tools: (result.body?.tools || []).map((t) => ({
            name: t.name,
            description: t.description || '',
            inputSchema: t.parameters || t.inputSchema || { type: 'object', properties: {} },
        })),
    };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    let result;
    try {
        result = await call('/api/mcp/inbound/call', {
            method: 'POST',
            body: {
                name,
                args: args || {},
                client: CLIENT_NAME,
                clientToken: CLIENT_TOKEN,
                transport: 'stdio',
            },
        });
    } catch (e) {
        return { content: [{ type: 'text', text: unreachable(e.message) }], isError: true };
    }

    if (!result.ok) {
        // A governance refusal arrives here as a 403 carrying the gate's own
        // wording — including the decision id. It is relayed verbatim rather
        // than summarised: the calling agent should be able to read why it was
        // refused and cite the record, which is the whole point of routing
        // through CAIRN rather than around it.
        return {
            content: [{ type: 'text', text: result.body?.error || result.text || `HTTP ${result.status}` }],
            isError: true,
        };
    }

    const payload = result.body?.result;
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);

    // ── A 200 CARRYING A REFUSAL IS STILL A REFUSAL (ADR-0019 §3) ───────────
    // The gate returns its denials as strings, so a governance block arrives here
    // with HTTP 200 and used to be relayed as ordinary successful content. A model
    // reading that has no structural signal it was refused — it may summarise the
    // block to the user as the answer, or treat it as data and continue.
    //
    // The server classifies (it holds the gate's vocabulary and the decision
    // record); this shapes. `isError` plus `_meta.cairn` is what lets the calling
    // model adapt — try a narrower action, or explain the policy — rather than
    // learning that CAIRN returns nonsense.
    if (result.body?.denied) {
        return { content: [{ type: 'text', text }], isError: true, _meta: result.body._meta };
    }

    return { content: [{ type: 'text', text }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[cairn-mcp] Bridging '${CLIENT_NAME}' to CAIRN at ${CAIRN_URL}.`);
