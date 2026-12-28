/**
 * Tool Registry
 * -------------
 * Singleton that merges all tool sources into a single, queryable registry:
 *   1. Native tools   — from tools/definitions.js (browser, exec, notify, etc.)
 *   2. Gateway tools  — from OpenClaw MCP client (whatsapp_send, whatsapp_status)
 *                     — from SocialGPT MCP server (social analytics, video analysis, etc.)
 *   3. Vault scripts  — from scripts/meta.json (saved .ps1 / .js automation scripts)
 *   4. MCP servers    — from vault/mcp_servers.json (context7, github, playwright, etc.)
 * Dynamically discovered via @modelcontextprotocol/sdk at startup.
 * Read-only tools bypass approval; write/execute tools go through
 * requestApproval() exactly like execute_command and run_saved_script.
 *
 * The Orchestrator queries this at startup and on every routing decision so it
 * always has an accurate, live picture of what Cairn can do.
 *
 * Approval whitelist (in-memory cached):
 * The whitelist is loaded once at startup and cached in-memory.
 * On user approval it is updated in-memory and flushed to disk asynchronously.
 * This eliminates per-call file reads during multi-agent plan execution.
 */

import { toolDefinitions } from '../../tools/definitions.js';
import { executeTool as executeNativeTool } from '../../tools/executor.js';
import { authorizeAction, formatDenial } from '../trust/governanceGate.js';
import { recordNotRun, withCallRecord } from '../trust/callRecord.js';
import { startSpan } from '../observability/telemetry.js';
import { getVaultIndex } from '../vault/vaultIndex.js';
import { getTurnIntent } from '../orchestrator/turnIntent.js';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';
import fs from 'fs/promises';
import path from 'path';

const WHITELIST_PATH = path.join(VAULT_DIR, 'approved_plans.json');

// ─── Approval Whitelist (In-Memory Cached) ────────────────────────────────────

let _whitelist = null; // null = not yet loaded

async function ensureWhitelistLoaded() {
    if (_whitelist !== null) return;
    try {
        const raw = await fs.readFile(WHITELIST_PATH, 'utf8');
        _whitelist = JSON.parse(raw);
    } catch {
        _whitelist = {};
    }
}

async function saveWhitelist() {
    await fs.mkdir(path.dirname(WHITELIST_PATH), { recursive: true });
    await fs.writeFile(WHITELIST_PATH, JSON.stringify(_whitelist, null, 2), 'utf8');
}

export async function isToolApproved(toolName) {
    await ensureWhitelistLoaded();
    return _whitelist[toolName] === true;
}

export async function approveToolForever(toolName) {
    await ensureWhitelistLoaded();
    _whitelist[toolName] = true;
    // Flush to disk asynchronously — don't block execution
    saveWhitelist().catch((err) => console.error('[REGISTRY] Failed to persist whitelist:', err.message));
    console.log(`[REGISTRY] Tool '${toolName}' added to autonomous whitelist.`);
}

export async function getWhitelist() {
    await ensureWhitelistLoaded();
    return _whitelist;
}

// ─── Did anything actually LOOK SOMETHING UP this turn? ───────────────────────
//
// The orchestrator needs to know whether a live retrieval informed an answer, and
// it cannot tell from the routing action alone: an agent sub-call can search
// without the turn's own action being `search_web`, and the browser-fallback
// branches search without the plan saying so.
//
// Recorded here because this is the one place every tool passes through, for the
// same reason authorisation is. Consumed rather than read, so a later turn cannot
// treat an earlier turn's search as its own — and DRAINED UNCONDITIONALLY by the
// caller, because the sibling slot for save verification was consumed inside a
// `||` chain and a stale grade from one turn was rendered by the next.
//
// `search_memory` is deliberately NOT here. Local memory can be as stale as the
// model's own weights; retrieving from it establishes nothing about a fact that
// changes over time, which is the only thing this signal is used for.
const RETRIEVAL_TOOLS = new Set(['search_web', 'web_extract', 'browse_and_act', 'browser_open']);

/**
 * The opening words of every argument-contract refusal.
 *
 * Exported because the orchestrator has to RECOGNISE one of these to repair it,
 * and the alternative is a second copy of the sentence living in a different
 * file. That copy would keep matching right up until someone improves the
 * wording here, at which point the repair would silently stop firing and the
 * only symptom would be the operator getting the refusal they used to get
 * repaired — a regression with no failing test and no error anywhere.
 */
export const CONTRACT_VIOLATION_PREFIX = 'Error: the call to';

/** Does this tool result carry an argument-contract refusal? */
export function isContractViolation(toolOutput) {
    return typeof toolOutput === 'string' && toolOutput.startsWith(CONTRACT_VIOLATION_PREFIX);
}

/**
 * The opening words of every read-only-turn refusal.
 *
 * DELIBERATELY NOT `CONTRACT_VIOLATION_PREFIX`, and that is the load-bearing part.
 * The orchestrator's contract repair recognises that prefix and asks the router to
 * correct the call and re-run it. A read-only refusal is not a malformed call to be
 * corrected — the call was well-formed and the ANSWER is that it must not run — so
 * routing it into the repair loop would hand the guard's own refusal to the machine
 * whose job is to make refused calls succeed. The repair would have produced a
 * perfectly valid `save_skill`, and the skill would have been written anyway.
 */
export const READ_ONLY_TURN_PREFIX = 'Refused: a question may not change state —';

/** Does this tool result carry a read-only-turn refusal? */
export function isReadOnlyTurnRefusal(toolOutput) {
    return typeof toolOutput === 'string' && toolOutput.startsWith(READ_ONLY_TURN_PREFIX);
}

let turnRetrievals = [];

/** Retrieval tools that ran since the last consume. Clears on read. */
export function consumeTurnRetrievals() {
    const r = turnRetrievals;
    turnRetrievals = [];
    return r;
}

// ─── Tool Registry Class ──────────────────────────────────────────────────────

class ToolRegistry {
    constructor() {
        this._nativeTools = [];
        this._gatewayTools = [];
        this._vaultScripts = [];
        this._mcpTools = [];
        this._gateways = [];
        this._discovered = false;
    }

    /**
     * Discover all tools. Call once at startup.
     * Safe to call multiple times (idempotent after first call).
     */
    async discover() {
        this._nativeTools = toolDefinitions;
        this._vaultScripts = await getVaultIndex();

        // Discover remote gateways in parallel (non-fatal if any are offline)
        await Promise.allSettled(this._gateways.map((gw) => gw.discover?.()));

        this._gatewayTools = this._gateways.flatMap((gw) => gw.getTools());

        // Discover MCP servers (non-blocking ceiling)
        try {
            const { initMcpServers } = await import('./mcp/mcpServerClient.js');
            // No outer all-or-nothing race here any more. initMcpServers now
            // applies a per-server timeout and returns whatever succeeded via
            // Promise.allSettled, so a single slow server can no longer cause
            // every other server's tools to be discarded. The previous
            // Promise.race + `this._mcpTools = []` on timeout threw away 65
            // working tools because one server finished 1 second late.
            this._mcpTools = await initMcpServers();
        } catch (e) {
            console.error('[REGISTRY] MCP discovery failed entirely:', e.message);
            this._mcpTools = [];
        }

        this._discovered = true;

        // Pre-load whitelist into memory at startup
        await ensureWhitelistLoaded();

        console.log(
            `[REGISTRY] Discovered ${this._nativeTools.length} native, ${this._gatewayTools.length} gateway, ${this._vaultScripts.length} vault, ${this._mcpTools.length} MCP tools.`,
        );

        // ── SAY WHICH NAMES ARE CONTESTED ───────────────────────────────────
        // Six were, on the machine this was written on, and nothing said so. The
        // router is taught the NATIVE contract for these names, so an MCP tool
        // answering to one of them can only ever be called with arguments it does
        // not accept. It is not an error — an operator may well have both — but a
        // contested name is a fact about this installation that should not have to
        // be discovered by reading an audit log after a turn has already failed.
        const shadowed = this.shadowedMcpTools();
        if (shadowed.length) {
            console.warn(
                `[REGISTRY] ${shadowed.length} MCP tool name(s) are also native tools and will resolve to the NATIVE tool: ${shadowed.join(', ')}. ` +
                    `The router is given the native argument contract for these names, so dispatching them to MCP could never have worked.`,
            );
        }
    }

    /** Initialise registry (alias for discover) */
    async initialize() {
        return this.discover();
    }

    /** Refresh vault scripts (called after a save_script action) */
    async refreshVault() {
        this._vaultScripts = await getVaultIndex();
    }

    /** Returns flat array of tool definitions for API listing */
    listTools() {
        const { native, gateway, vault, mcp } = this.getAllTools();
        return [...(native || []), ...(gateway || []), ...(vault || []), ...(mcp || [])];
    }

    /** Returns all tools grouped by source — used by /api/tools and the Orchestrator */
    getAllTools() {
        return {
            native: this._nativeTools,
            gateway: this._gatewayTools,
            vault: this._vaultScripts,
            mcp: this._mcpTools,
        };
    }

    /**
     * Returns a flat array of all tool names for whitelist/routing checks.
     */
    getAllToolNames() {
        const gatewayNames = this._gatewayTools.map((t) => t.name);
        const nativeNames = this._nativeTools.map((t) => t.name);
        const vaultNames = this._vaultScripts.map((s) => s.name);
        const mcpNames = this._mcpTools.map((t) => t.name);
        return [...nativeNames, ...gatewayNames, ...vaultNames, ...mcpNames];
    }

    /**
     * Execute a tool by name.
     * Gateway tools are dispatched to the appropriate gateway.
     * All others fall through to the native executor.
     *
     * @param {string} name         - Tool name
     * @param {object} args         - Tool arguments
     * @param {Array} chatHistory  - Conversation history (for execute_command security)
     * @param {function} broadcastMsg - WebSocket broadcast fn for streaming events
     */
    /**
     * @param {object} [options]
     * @param {object} [options.client] Set only when the call arrived over the
     *   inbound MCP gateway. Carries the operator-declared client name and
     *   capabilities, which the gate enforces IN ADDITION to the operator's own —
     *   so an external agent routed through CAIRN can never do more than the
     *   operator could, and the decision record can say which of them asked.
     *
     *   Deliberately a trailing options object rather than a fifth positional
     *   parameter: every existing call site passes four or five positionals, and
     *   a sixth would be invisible at the point where it matters most.
     */
    async executeTool(
        name,
        args,
        chatHistory = [],
        broadcastMsg = null,
        sessionId = null,
        { client = null, agentChain = null } = {},
    ) {
        // ── MANDATORY GOVERNANCE GATE (assessment finding C-1) ───────────────
        // Every tool in CAIRN — native, MCP, gateway and vault script — reaches
        // execution through this method, so authorisation is enforced here once
        // rather than at each call site. Scattered enforcement is precisely how
        // the approval gate acquired the C-4 bypass: each new path had to opt in,
        // and one eventually didn't. A tool cannot skip this check by forgetting
        // to call it, because it cannot run without passing through here at all.
        //
        // This deliberately runs BEFORE the human approval prompt further down
        // the stack: a policy denial must not be overridable by clicking approve,
        // or the policy engine is advice rather than control.
        const authz = await authorizeAction({
            toolName: name,
            args: args || {},
            traceId: sessionId,
            broadcastMsg,
            client,
            agentChain,
        });

        if (!authz.allowed) {
            return formatDenial(authz, name);
        }

        // ── THE CALL MUST SATISFY THE TOOL'S OWN DECLARED CONTRACT ───────────
        // Tool definitions have always carried `required`, and nothing enforced it.
        // Replaying every tool call in the audit log against the declared schemas:
        // 105 of 415 calls with a required list — 25% — supplied arguments the tool
        // could not use, and every one was recorded as "Agent Executed Tool [x]".
        //
        //   save_script  {"type":"object","required":"[\"code\",\"description\",...]"}
        //                the model echoed the SCHEMA back as the arguments
        //   calculate    {"query":"250 * 14"}        wrong parameter name entirely
        //   search_web   {}                          no query at all
        //   run_daemon   {"script_path":"Node.js[node]: Create scratch/..."}
        //                a name appearing nowhere in this codebase, holding a sentence
        //
        // No aliasing exists anywhere: `calculate` reads only args.expression,
        // `search_web` only args.query. These calls were broken, silently, and the
        // last one crashed with `The "path" argument must be of type string.
        // Received undefined` — a Node TypeError shown to the operator as though
        // CAIRN itself were faulty.
        //
        // WHY AT THE GATE. `browse_and_act` already guards its own required
        // argument, one tool out of forty-three. Per-tool guards are the pattern
        // that has failed repeatedly here: whoever adds tool forty-four has no
        // reason to know. This is the one place every tool — native, gateway, MCP
        // and vault script — must pass through.
        //
        // AFTER authorisation, deliberately: governance still sees and records the
        // attempt, and the refusal lands before any human approval prompt, so the
        // operator is never asked to approve a call that cannot work.
        const contract = this.#checkDeclaredArguments(name, args);
        if (!contract.ok) {
            // AGENTS.md: an early return without an audit entry is a gap in
            // absolute observability, however correct the return itself is.
            try {
                const { logAudit } = await import('../utils/audit.js');
                await logAudit(
                    sessionId,
                    'CAIRN',
                    'TOOL_CONTRACT_VIOLATION',
                    contract.reason,
                    { toolName: name, missing: contract.missing, unrecognised: contract.unrecognised },
                    'CAIRN',
                );
            } catch {
                /* never let bookkeeping change the outcome of a refusal */
            }
            await recordNotRun({
                tool: name,
                sessionId,
                gateRecord: authz.decisionId,
                reason: contract.reason,
            });
            return contract.message;
        }

        // ── A QUESTION MAY NOT CHANGE STATE ──────────────────────────────────
        // AFTER the argument contract, deliberately. A malformed call that also
        // wanted to write should be reported as malformed: the contract refusal is
        // repairable and names a fixable fault, and reporting the effect violation
        // first would send the router to repair a call it must not run at all.
        //
        // See #guardReadOnlyTurn for the turn this exists for.
        const effect = this.#guardReadOnlyTurn(name);
        if (effect.refused) {
            // AGENTS.md: an early return without an audit entry is a gap in
            // absolute observability, however correct the return itself is. This one
            // matters more than most — it is the record that a write was PREVENTED,
            // and without it the only evidence of the guard working is an absence.
            try {
                const { logAudit } = await import('../utils/audit.js');
                await logAudit(
                    sessionId,
                    'CAIRN',
                    'READ_ONLY_TURN_WRITE_REFUSED',
                    effect.reason,
                    { toolName: name, declaredEffect: 'write', args: args || {} },
                    'CAIRN',
                );
            } catch {
                /* never let bookkeeping change the outcome of a refusal */
            }
            await recordNotRun({
                tool: name,
                sessionId,
                gateRecord: authz.decisionId,
                reason: effect.reason,
            });
            return effect.message;
        }

        // WS-8: record the tool execution as a span under the request's trace, so
        // the decision chain shows not just that governance allowed it but what
        // then happened, how long it took, and whether it failed.
        const span = startSpan(`tool:${name}`, {
            traceId: sessionId,
            kind: 'tool',
            attributes: {
                tool: name,
                capability: authz.capability,
                risk: authz.risk,
                decisionId: authz.decisionId,
            },
        });
        try {
            const result = await withCallRecord(
                { tool: name, sessionId, gateRecord: authz.decisionId ?? null, client: client?.name ?? null },
                () => this.#dispatch(name, args, chatHistory, broadcastMsg, sessionId, client),
            );
            // Recorded only on a completed dispatch. A retrieval that threw looked
            // nothing up, and counting it would let a failed search stand in as
            // grounding for a claim nothing established.
            if (RETRIEVAL_TOOLS.has(name)) turnRetrievals.push(name);
            span.end({ resultChars: typeof result === 'string' ? result.length : 0 });
            return result;
        } catch (e) {
            span.fail(e);
            throw e;
        }
    }

    /**
     * Does this call supply the arguments the tool declares it requires?
     *
     * CONSERVATIVE BY CONSTRUCTION. It refuses only on a MISSING REQUIRED
     * parameter, and only when the tool actually declares one. A tool with no
     * schema, or a schema with no `required` list, is never blocked — this closes a
     * class of silent failure, and turning it into a class of new refusals for
     * tools that never made the promise would be a worse trade.
     *
     * Unrecognised argument names are reported and never refused on. Several tools
     * legitimately receive extra context, and the diagnostic value is in naming
     * them: `script_path` and the echoed-schema case are both invisible without it,
     * and both look like the tool failing rather than the call being malformed.
     *
     * `false` and `0` are values, not absences. Only undefined, null, and a string
     * that is empty once trimmed count as missing — a required boolean flag set to
     * false must survive, or this becomes a new source of wrong refusals.
     */
    #checkDeclaredArguments(name, args) {
        const supplied = args && typeof args === 'object' ? args : {};

        // MCP tools use `inputSchema`; native and gateway tools use `parameters`.
        // Reading only one of them would silently exempt an entire tool source.
        // Through resolveTool, so the definition consulted here is the definition
        // of the tool that will actually RUN. These three lookups and #dispatch
        // used to answer "which tool is this" separately, and disagreed.
        const def = this.resolveTool(name).def;
        const schema = def?.parameters || def?.inputSchema;
        const required = schema?.required;

        if (!Array.isArray(required) || required.length === 0) {
            return { ok: true, missing: [], unrecognised: [] };
        }

        const missing = required.filter((key) => {
            const v = supplied[key];
            if (v === undefined || v === null) return true;
            if (typeof v === 'string' && v.trim() === '') return true;
            return false;
        });

        const declared = new Set(Object.keys(schema.properties || {}));
        const unrecognised = Object.keys(supplied).filter((k) => !declared.has(k));

        if (missing.length === 0) return { ok: true, missing: [], unrecognised };

        const reason =
            `${name} was called without required argument(s): ${missing.join(', ')}` +
            (unrecognised.length ? `; unrecognised argument(s) supplied: ${unrecognised.join(', ')}` : '');

        // The message names the real fault. The operator's request was reasonable
        // and blaming it sends them hunting for a mistake they did not make — the
        // same reasoning that stopped CRUCIBLE reporting a stopped Docker daemon as
        // a broken script.
        const message =
            `${CONTRACT_VIOLATION_PREFIX} '${name}' did not satisfy the tool's own contract. ` +
            `Missing required argument(s): ${missing.join(', ')}. ` +
            (unrecognised.length
                ? `Argument(s) supplied that this tool does not accept: ${unrecognised.join(', ')}. `
                : `No usable arguments were supplied. `) +
            `This is a fault in how CAIRN routed the request, not a problem with what ` +
            `you asked for. Nothing was executed and nothing was changed. ` +
            `The tool requires: ${required.join(', ')}.`;

        return { ok: false, missing, unrecognised, reason, message };
    }

    /** Test seam for the argument contract check, which is otherwise private. */
    __testCheck(name, args) {
        return this.#checkDeclaredArguments(name, args);
    }

    /**
     * May a turn that only asked to be TOLD something change what the operator owns?
     *
     * ── THE TURN THIS WAS WRITTEN FOR ───────────────────────────────────────
     * 2026-08-29, against the packaged build: "Which model is currently assigned to
     * the BEACON pillar?" routed to `get_skill`, found no skill called BEACON, and
     * then routed to `save_skill` and CREATED one. The file is in the packaged
     * vault. `cairn_status` was the right action and exists.
     *
     * The wrong routing is ordinary and is not what this guards. What is not
     * ordinary is that NOTHING between the router and the vault asked whether a
     * question should be able to write. The governance gate cleared the call
     * because `save_skill` is low-risk — which it is, and which was never the
     * question being asked.
     *
     * ── WHY HERE ────────────────────────────────────────────────────────────
     * The write did not come from the router. It came two tool calls into a turn,
     * from the agent path, which never passes through the orchestrator's own
     * routing self-corrections. `executeTool` is the one place every tool call in
     * CAIRN arrives — native, gateway, MCP, vault script, orchestrator and agent
     * alike — and a guard anywhere else would have to be added again for each new
     * caller. That is the argument the mandatory governance gate above makes, and
     * this defect is the proof it was right.
     *
     * ── WHY 'write' AND NOT 'execute' ───────────────────────────────────────
     * An 'execute' tool already passes the human approval prompt and the autonomy
     * ladder before it can do anything. A vault write passes neither, because it is
     * genuinely low-risk in the sense governance means — and that is exactly the
     * gap. Widening this to 'execute' would duplicate a control that already works
     * and would refuse diagnostics an operator asked for in good faith. The
     * proportionality problem with heavy actions on light questions is real and is
     * handled where it belongs, at the router (`#guardReadOnlyTurn` in
     * src/orchestrator/index.js), by restricting the choice rather than by refusing.
     *
     * ── WHY ABSENCE NEVER REFUSES ───────────────────────────────────────────
     * A tool with no declared effect — every MCP and gateway tool, today — is never
     * blocked, on the same reasoning `#checkDeclaredArguments` gives for a tool with
     * no schema: this closes a class of silent damage, and turning it into a class
     * of new refusals for tools that never made the declaration would be a worse
     * trade. Likewise a turn with no intent behind it: a scheduled task, a daemon
     * restart or a test has no operator question to contradict, and inventing one
     * would be worse than the default it replaced.
     *
     * @returns {{refused: false}|{refused: true, reason: string, message: string}}
     */
    #guardReadOnlyTurn(name) {
        const intent = getTurnIntent();
        if (!intent?.readOnlyIntent) return { refused: false };

        // Through resolveTool, so the definition consulted here is the definition
        // of the tool that will actually RUN. These three lookups and #dispatch
        // used to answer "which tool is this" separately, and disagreed.
        const def = this.resolveTool(name).def;
        if (def?.effect !== 'write') return { refused: false };

        const reason =
            `'${name}' writes, and the operator's own words asked only to be told something. ` +
            `A turn that reads state may not change it.`;

        // The message names the fault as CAIRN's, because it is: the operator asked a
        // perfectly ordinary question and something downstream of them chose a tool
        // that changes things. Telling them their request was wrong would send them
        // hunting for a mistake they did not make — the same reasoning the argument
        // contract's refusal message gives, and the same reasoning that stopped
        // CRUCIBLE reporting a stopped Docker daemon as a broken script.
        const message =
            `${READ_ONLY_TURN_PREFIX} '${name}' would have written to state you own, but your ` +
            `request asked to be told something rather than to change anything. ` +
            `Nothing was written and nothing was changed. This is a fault in how CAIRN ` +
            `routed your question, not a problem with what you asked for. If you did mean ` +
            `for something to be saved or changed, say so directly and it will run.`;

        return { refused: true, reason, message };
    }

    /** Test seam for the read-only turn guard, which is otherwise private. */
    __testGuardReadOnlyTurn(name) {
        return this.#guardReadOnlyTurn(name);
    }

    /**
     * The argument contract one tool declares, for a caller that needs to STATE
     * it rather than enforce it.
     *
     * Added for the orchestrator's contract repair (`repairContractViolation` in
     * src/orchestrator/index.js), which asks the router to correct a call the gate
     * has just refused. That correction is worthless unless it is made against the
     * schema the gate will check it against, so it reads the registry through this
     * method rather than keeping its own picture of what the tool wants — the
     * second-copy pattern this codebase has watched drift in the fleet panel, in
     * detectLanguage and in the pillar role lists.
     *
     * Returns null for an unknown tool or one that publishes no schema, which the
     * caller must treat as "nothing to repair against" rather than as "no
     * arguments": a tool with no schema is never refused by the gate, so it can
     * never be the source of the violation being repaired.
     *
     * @returns {{name:string, required:string[], properties:object}|null}
     */
    describeArgumentContract(name) {
        // Through resolveTool, so the definition consulted here is the definition
        // of the tool that will actually RUN. These three lookups and #dispatch
        // used to answer "which tool is this" separately, and disagreed.
        const def = this.resolveTool(name).def;
        const schema = def?.parameters || def?.inputSchema;
        if (!schema?.properties || typeof schema.properties !== 'object') return null;
        return {
            name,
            required: Array.isArray(schema.required) ? [...schema.required] : [],
            properties: schema.properties,
        };
    }

    /**
     * WHICH tool does this name mean? ONE answer, used by everything.
     *
     * ── THE DEFECT THIS EXISTS TO REMOVE ────────────────────────────────────
     * Six native tools are shadowed by MCP tools of the same name — on this
     * machine, `read_file`, `write_file`, `list_directory`, `browser_click`,
     * `browser_type` and `browser_close`, all from the filesystem and playwright
     * servers. That on its own is survivable. What was not survivable is that
     * VALIDATION and DISPATCH resolved the collision in OPPOSITE ORDERS:
     *
     *   #checkDeclaredArguments   native → gateway → mcp     (native wins)
     *   #dispatch                 gateway → mcp → native     (MCP wins)
     *
     * So every call to a shadowed name was checked against one tool's contract and
     * then executed by a different tool. Both of the failures in the 2026-08-30
     * live run are this:
     *
     *   read_file       validated for `filePath`, dispatched to an MCP tool that
     *                   wants `path`. The contract repair dutifully supplied
     *                   `filePath`, the MCP tool rejected it, and the operator was
     *                   told "the input provided seems to be invalid".
     *   list_directory  validated for `dirPath`, dispatched to the MCP tool — which
     *                   is not in READ_ONLY_MCP_TOOLS, so it raised an approval
     *                   prompt, waited five minutes for a click that was never
     *                   coming, and denied. That is the three-minute silence from
     *                   §72.3, arriving by a completely different road than the one
     *                   §73.2 closed.
     *
     * ── WHY NATIVE WINS ─────────────────────────────────────────────────────
     * Not arbitrary preference. The ROUTER IS TOLD THE NATIVE CONTRACT:
     * `renderArgumentContract` publishes native argument names into the routing
     * prompt, and the routing examples are written against native tools. Dispatching
     * that call to an MCP tool with different parameter names guarantees a mismatch
     * no amount of router skill can avoid. Native tools are also the ones that
     * declare `effect`, so the read-only turn guard can reason about them.
     *
     * The order here is exactly the order `#checkDeclaredArguments` already used.
     * The fix is not a new policy — it is dispatch being made to obey the policy
     * validation was already applying.
     *
     * Shadowed MCP tools remain reachable through their server's own listing; what
     * they can no longer do is silently intercept a name the router was taught
     * belongs to something else.
     */
    resolveTool(name) {
        const native = this._nativeTools?.find((t) => t.name === name);
        if (native) return { source: 'native', def: native };

        for (const gw of this._gateways) {
            if (gw.getTools()?.find((t) => t.name === name)) return { source: 'gateway', def: null, gw };
        }
        const gwDef = this._gatewayTools?.find((t) => t.name === name);
        if (gwDef) return { source: 'gateway', def: gwDef, gw: null };

        const mcp = this._mcpTools?.find((t) => t.name === name);
        if (mcp) return { source: 'mcp', def: mcp };

        // Vault scripts and anything else the native executor knows how to reach.
        return { source: 'native', def: null };
    }

    /** MCP tools whose names are shadowed by a native tool. Reported, not hidden. */
    shadowedMcpTools() {
        const nativeNames = new Set((this._nativeTools || []).map((t) => t.name));
        return (this._mcpTools || []).filter((t) => nativeNames.has(t.name)).map((t) => t.name);
    }

    /** Actual dispatch, separated so the span wraps every path uniformly. */
    async #dispatch(name, args, chatHistory, broadcastMsg, sessionId, client = null) {
        const resolved = this.resolveTool(name);

        if (resolved.source === 'gateway') {
            for (const gw of this._gateways) {
                if (gw.getTools()?.find((t) => t.name === name)) return gw.callTool(name, args);
            }
        }

        // Check MCP tools
        const mcpTool = resolved.source === 'mcp' ? resolved.def : null;
        if (mcpTool) {
            const { callMcpTool, READ_ONLY_MCP_TOOLS } = await import('./mcp/mcpServerClient.js');
            const isReadOnly = READ_ONLY_MCP_TOOLS.includes(name);

            if (!isReadOnly) {
                // Log the full action intent to the broadcast channel BEFORE asking for approval
                if (broadcastMsg) {
                    broadcastMsg({
                        type: 'log',
                        message: `[MCP:${mcpTool._serverName}] Requesting approval to run write/execute tool: ${name} with args: ${JSON.stringify(args)}`,
                    });
                }
                const { requestApproval } = await import('../api/approvals.js');
                const decision = await requestApproval(
                    'mcp_tool',
                    `${mcpTool._serverName}:${name}`,
                    'mcp_exec',
                    'terminal',
                    broadcastMsg,
                    sessionId,
                );
                if (decision === 'deny') {
                    return `SECURITY BLOCK: User denied permission to run MCP tool: '${mcpTool._serverName}:${name}'.`;
                }
            }

            return callMcpTool(mcpTool._serverName, name, args);
        }

        // Handle vault script run via native executor (it already handles run_saved_script)
        return executeNativeTool(name, args, chatHistory, broadcastMsg, sessionId, { client });
    }
}

// Export singleton
export const toolRegistry = new ToolRegistry();
