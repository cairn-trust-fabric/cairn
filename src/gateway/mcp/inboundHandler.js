/**
 * src/gateway/mcp/inboundHandler.js
 * ----------------------------------
 * The one handler both inbound transports terminate in.
 *
 * ADR-0019 §1 and C4. v3 2026-09-04.
 *
 * ── WHY THIS FILE EXISTS AT ALL ─────────────────────────────────────────────
 *
 * ADR-0019 §1: *"Both transports terminate in the same handler. Two transports
 * with two authorisation paths is how the stricter one becomes the one nobody
 * takes — the lesson of the four PowerShell spawn sites in handover §1."*
 *
 * Until C4 there was one transport, so the rule cost nothing to keep. Adding
 * Streamable HTTP is the moment it starts costing something, and the cheap thing
 * to do would have been to write a second route that does roughly the same
 * checks. That is exactly how the four spawn sites happened, and how the approval
 * gate acquired the C-4 bypass: each new path had to opt in, and one eventually
 * did not.
 *
 * So the sequence lives here, once, and both routes are wrappers that translate
 * a transport into these arguments and this result into that transport's shape.
 * A check added below reaches both by construction rather than by anybody
 * remembering.
 *
 * ── THE ORDER OF THE CHECKS IS THE DESIGN ───────────────────────────────────
 *
 * 1. **Resolve the client**, with its token. The name is a claim until the token
 *    proves it (§7.2), and an unproved name resolves as undeclared.
 * 2. **The tool allow-list**, which narrows what may REACH the gate. Before the
 *    gate, never instead of it.
 * 3. **Rate limit.** Availability protection, and it fails OPEN — a limiter that
 *    cannot run has established nothing about volume, and the control behind it
 *    still runs.
 * 4. **Egress.** Fails CLOSED, and the asymmetry with 3 is deliberate: this IS a
 *    control, and a check that could not run has established nothing about what
 *    would leave.
 * 5. **`executeTool`**, which is where the gate authorises. No new execution
 *    path — ADR-0019 §2, the constraint that must survive every change here.
 */

import { recordInboundRefusal } from '../../trust/callRecord.js';

/**
 * @param {object} input
 * @param {string} input.clientName   the name the caller claims
 * @param {string|null} input.clientToken the secret it presented (§7.2)
 * @param {string} input.name         tool name
 * @param {object} input.args
 * @param {string[]|null} input.agentChain delegation chain, outermost first (§7.1)
 * @param {string} input.transport    'stdio' | 'http' — recorded, never trusted
 * @param {function|null} input.broadcast
 * @returns {Promise<{status:number, body:object}>} an HTTP-shaped result, which
 *          the JSON-RPC route translates rather than reproduces.
 */
export async function callInboundTool({
    clientName,
    clientToken = null,
    name,
    args = {},
    agentChain = null,
    transport = 'stdio',
    broadcast = null,
}) {
    if (!name) return { status: 400, body: { error: 'A tool call requires a name.' } };

    const { resolveInboundClient, clientMayCall } = await import('./inboundClients.js');
    const client = resolveInboundClient(clientName, { token: clientToken ?? null });

    // Narrows what may reach the gate; the gate is still what authorises.
    const permitted = clientMayCall(client, name);
    if (!permitted.allowed) {
        // Until 2026-12-28 this left no record at all: the gate writes one, and the call never
        // reached the gate. An unknown agent trying the door is worth more to a reader than most.
        await recordInboundRefusal({ clientName, tool: name, reason: permitted.reason });
        return { status: 403, body: { error: permitted.reason, denied: true } };
    }

    const { classifyToolResult, buildDenialMeta } = await import('./inboundResult.js');

    // ── RATE LIMIT — FAILS OPEN, DELIBERATELY ───────────────────────────────
    try {
        const { consume, rateLimitRefusal } = await import('./inboundRateLimit.js');
        const budget = consume(client);
        if (!budget.allowed) {
            await recordInboundRefusal({
                clientName: client.name,
                tool: name,
                reason: 'This client is over the number of calls a minute it is allowed.',
            });
            const refusal = rateLimitRefusal({
                retryAfterMs: budget.retryAfterMs,
                limit: budget.limit,
                clientName: client.name,
            });
            return {
                status: 200,
                body: {
                    result: refusal,
                    denied: true,
                    _meta: buildDenialMeta({
                        code: classifyToolResult(refusal).code,
                        tool: name,
                        reason: refusal,
                        retryAfterMs: budget.retryAfterMs ?? null,
                    }),
                },
            };
        }
    } catch (e) {
        // Availability protection in front of controls that still run. A limiter
        // that could not run has established nothing about volume, and refusing
        // here would turn a bug in a convenience into an outage of the gateway.
        console.error('[GATEWAY] Rate limiter unavailable — proceeding:', e.message);
    }

    // ── EGRESS — FAILS CLOSED, AND THAT ASYMMETRY IS THE POINT ──────────────
    try {
        const { checkInboundEgress } = await import('./inboundEgress.js');
        const egress = await checkInboundEgress({ client, toolName: name, args: args || {}, traceId: null });
        if (!egress.allowed) {
            return {
                status: 200,
                body: {
                    result: egress.reason,
                    denied: true,
                    _meta: buildDenialMeta({
                        code: classifyToolResult(egress.reason).code,
                        tool: name,
                        reason: egress.reason,
                    }),
                },
            };
        }
    } catch (e) {
        console.error('[GATEWAY] Egress check failed — refusing:', e.message);
        return {
            status: 200,
            body: {
                result: `EGRESS BLOCKED: the egress check could not run (${e.message}), so nothing was sent.`,
                denied: true,
            },
        };
    }

    const { toolRegistry } = await import('../toolRegistry.js');
    const result = await toolRegistry.executeTool(name, args || {}, [], broadcast, null, {
        client: { ...client, transport },
        agentChain: Array.isArray(agentChain) ? agentChain.filter((a) => typeof a === 'string' && a) : null,
    });

    // ── WHERE IT RAN, IN METADATA AS WELL AS IN WORDS (ADR-0019 §4) ────────
    // Drained rather than matched: the text already says `[SANDBOXED — …]`, and
    // a gateway that recovered the fact by reading that sentence would stop
    // recognising it the first time somebody improved the wording — which is the
    // defect just removed from `inboundResult.js`.
    const { consumeSandboxRedirection } = await import('../../../tools/executor.js');
    const sandbox = consumeSandboxRedirection();

    // The refusal fact, out of band. Prose can be echoed back by a tool result;
    // a note left beside the channel cannot. Adversarial review 2026-09-04.
    const { consumeRefusal } = await import('../../trust/refusalNote.js');
    const refusal = consumeRefusal();

    // ── A 200 CARRYING A REFUSAL IS STILL A REFUSAL (ADR-0019 §3) ───────────
    // Classified here rather than in the bridge process: the gate's vocabulary
    // must not exist in a second process, where it would go on matching an old
    // wording long after somebody improved the message.
    const verdict = classifyToolResult(result, { refusal });
    if (verdict.denied) {
        return {
            status: 200,
            body: {
                result,
                denied: true,
                _meta: {
                    ...buildDenialMeta({ code: verdict.code, tool: name, reason: result }),
                    ...(sandbox ? { cairnExecution: sandbox } : {}),
                },
            },
        };
    }

    return {
        status: 200,
        body: {
            result,
            ...(sandbox ? { _meta: { cairnExecution: sandbox } } : {}),
        },
    };
}

/**
 * The tools this client may actually call.
 *
 * Advertising a tool the gate would refuse teaches the calling agent to keep
 * trying it, and every attempt costs a turn and writes a denial to the ledger.
 */
export async function listInboundTools({ clientName, clientToken = null }) {
    const { resolveInboundClient, clientMayCall } = await import('./inboundClients.js');
    const { toolRegistry } = await import('../toolRegistry.js');

    const client = resolveInboundClient(clientName, { token: clientToken ?? null });
    const visible = toolRegistry.listTools().filter((d) => clientMayCall(client, d.name).allowed);

    return {
        status: 200,
        body: {
            client: {
                name: client.name,
                declared: client.declared,
                capabilities: client.capabilities,
                nameVerified: Boolean(client.nameVerified),
            },
            tools: visible,
            // Stated so a client that sees nothing knows why, rather than
            // concluding CAIRN has no tools.
            note: client.declared
                ? (client.reason ?? null)
                : client.reason ||
                  'This client is not declared in vault/mcpInboundClients.json, so it may call nothing.',
        },
    };
}
