/**
 * Agent Runner
 * ------------
 * Runs a single specialist agent to completion using a ReAct loop:
 * Reason → Act → Observe → Reason → ... → Finish
 *
 * All reasoning and execution is LOCAL (Ollama). No cloud calls happen here.
 * Gemini is only used by the Planner (upstream) to decompose goals.
 *
 * The agent loop:
 *  1. Feed the goal + history + available tools to the local model
 *  2. Model outputs a JSON "thought" with either an action or a finish signal
 *  3. If action: execute via ToolRegistry, append observation, loop
 *  4. If finish: return the final answer
 *  5. Max turns enforced to prevent infinite loops
 *
 * Structured output (C2):
 *  - When the model supports it, Ollama's `format` field enforces JSON schema compliance
 *  - This eliminates JSON parse failures that caused agents to treat garbage as "finish"
 *
 * History fix (R3):
 *  - The instruction is only added to history ONCE (turn 1)
 *  - Subsequent turns push only assistant output + observation
 *  - This prevents the quadratic growth bug where instruction was re-appended every turn
 *
 * Emits progress events to broadcastMsg for live UI streaming.
 */

import {
    runLocalModel,
    getBestModelForCapability,
    getRoutedModel,
    recordModelOutcome,
} from '../fleet/index.js';
import { numCtxFor } from '../fleet/contextWindow.js';
import { demandFloorFor } from '../fleet/contextDemand.js';
// From outcomeSource.js, NOT outcomeRouting.js: the latter imports the SQLite
// layer, which throws at import time when node:sqlite is unreachable. Importing
// it here would turn "model scoring is unavailable" into "the agent path will not
// load", on a module whose whole job is to keep working when scoring cannot.
import { SOURCE } from '../learning/outcomeSource.js';
import { ProgressBudget, STOP } from './progressBudget.js';
import { MODEL_REGISTRY, TUNABLES } from '../../config/index.js';
import { extractCitations, aggregateHistoryCitations } from '../utils/citation.js';
import { toolRegistry } from '../gateway/toolRegistry.js';
import { saveSkill, searchSkills } from '../../tools/skills.js';
import { normalizeAgentToPillar } from '../utils/pillars.js';
import { ROLE_REQUIREMENTS } from '../fleet/modelAdvisor.js';
import { logAudit } from '../utils/audit.js';
import { styleDirective } from '../utils/responseStyle.js';

// Structured output schema for the ReAct loop.
// Enforced at inference level — model cannot produce invalid JSON.
const REACT_OUTPUT_SCHEMA = {
    type: 'object',
    properties: {
        thought: { type: 'string' },
        action: { type: 'string' },
        args: { type: 'object' },
        result: { type: 'string' },
    },
    required: ['thought', 'action'],
};

/**
 * Run a specialist agent for a single task.
 *
 * @param {object} task        - Task descriptor from the Planner
 * task.id          {string}   - Unique task ID
 * task.agent       {string}   - Agent role name (e.g. 'researcher', 'coder')
 * task.instruction {string}   - The specific goal for this agent
 * task.tools       {string[]} - Tool names this agent is allowed to use
 * task.context     {string}   - Optional: output from a dependency task
 * @param {string} agentName  - Cairn name for system prompt
 * @param {function} broadcastMsg - WebSocket broadcast fn
 *
 * @returns {Promise<string>} The agent's final output
 */
export async function runAgent(
    task,
    agentName,
    broadcastMsg = null,
    overrideModel = null,
    toolExecutor = null,
    // ── WHO ACTUALLY RAN THIS STEP ──────────────────────────────────────────
    // Optional. Called once, with the model this step resolved to, as soon as it
    // is known.
    //
    // The multi-agent route reported `modelUsed: 'multi-agent-local'` to the
    // turn-level contract, and `#attributeTurn` correctly refused to score a
    // route label as a model — logging LEARNING_OUTCOME_FAILED on every such
    // turn, three times in the recorded audit log. The refusal is right; the
    // information gap is what needed closing. `agentRunner` is the only place
    // that knows which model ran, so it is the only place that can report it.
    //
    // A callback rather than a changed return type: `runAgent` returns a string
    // to several callers, and changing that is the second-order trap from
    // handover §1 — `const ok = await f()` where f now returns an object is
    // always truthy.
    onModelResolved = null,
) {
    // ── SINGLE EXIT, FOR THE SAME REASON THE ORCHESTRATOR HAS ONE ────────────
    // The loop below returns from four places — invalid output, a deliberate
    // finish, a clarification request, and the max-turns synthesis — and a `break`
    // falls into a fifth. Recording the step outcome at each of them is the
    // per-route guard pattern that has failed repeatedly in this codebase: the
    // orchestrator's disclosures were attached per route twice and missed a route
    // both times. So the recording happens here, on the way out, and returning
    // early IS how a branch reaches it.
    //
    // `trace` is the ctx-object equivalent: the inner loop publishes what it
    // observed, and this wrapper decides what may honestly be claimed from it.
    const trace = {
        model: null,
        capability: null,
        turnsUsed: 0,
        maxTurns: 0,
        parseFailures: 0,
        unrecoverablePlaceholders: 0,
        hallucinatedActions: [],
        toolCalls: 0,
        toolFailures: 0,
        exit: 'unknown',
        startedAtMs: Date.now(),
        overridden: Boolean(overrideModel),
    };

    try {
        return await runAgentInner(
            task,
            agentName,
            broadcastMsg,
            overrideModel,
            toolExecutor,
            trace,
            onModelResolved,
        );
    } finally {
        // In a `finally` so a throw from the loop still records the step. An agent
        // that crashed is the single most informative observation available about
        // a model, and it is the one a happy-path recorder always loses.
        //
        // Warned rather than swallowed. A silent catch here would make a broken
        // recorder indistinguishable from a working one — which is precisely how
        // the learning loop went months without running.
        try {
            await recordAgentStepOutcome(trace, task);
        } catch (e) {
            console.warn(`[LEARNING] Agent step outcome not recorded: ${e.message}`);
        }
    }
}

/**
 * Which capability pool does an agent's step belong to, and whose pin applies?
 *
 * Exported and pure so it can be driven directly by a test. The mapping it
 * replaces was one inline ternary, which meant the only way to observe it was to
 * run a whole agent loop and read the database afterwards — and for six weeks
 * nobody did, which is how it stayed wrong.
 *
 * @param {string} agentRole the planner's agent name ('coder', 'researcher', …)
 * @returns {{pillar: string, capability: string, routingRole: string|null}}
 */
export function resolveAgentCapability(agentRole) {
    const pillar = normalizeAgentToPillar(agentRole);
    const role = pillar.toLowerCase();
    const isAtlas = role === 'atlas';
    return {
        pillar,
        capability: isAtlas ? 'reasoning' : (ROLE_REQUIREMENTS[role]?.capability ?? 'reasoning'),
        routingRole: isAtlas ? null : role,
    };
}

async function runAgentInner(
    task,
    agentName,
    broadcastMsg,
    overrideModel,
    toolExecutor,
    trace,
    onModelResolved = null,
) {
    const pillarName = normalizeAgentToPillar(task.agent);

    // ── THE CAPABILITY IS THE PILLAR'S, NOT A BINARY GUESS ───────────────────
    // This was `pillarName === 'forge' ? 'coding' : 'reasoning'`, and that single
    // line is why `model_outcomes` had never recorded a `general` observation in
    // six weeks of real use. Four of the seven pillars were scored under a
    // capability that is not theirs:
    //
    //   CAIRN     general  -> recorded as reasoning
    //   BEACON    general  -> recorded as reasoning
    //   CRUCIBLE  coding   -> recorded as reasoning
    //   ATLAS     null     -> recorded as reasoning
    //
    // The damage runs both ways, because this value is the key for the READ as
    // well as the write. CRUCIBLE — a coding pillar — was selecting its model
    // from evidence about reasoning, and its own results were being added to the
    // pool PATH and COMPASS then read. So the measurement was not merely missing
    // for two pillars; it was actively wrong for two others.
    //
    // `ROLE_REQUIREMENTS` already states this for every pillar and is the table
    // `recommendFleet` reads when it consumes these measurements. Reading it here
    // is what makes the write and the read agree — the same "one decision, one
    // copy" repair `modelAdvisor.js`'s own header describes.
    //
    // ── ATLAS IS THE ONE PILLAR WHOSE AGENT IS NOT ITS BACKING ───────────────
    // `ROLE_REQUIREMENTS.atlas` declares `capability: null` and `requires:
    // ['embedding']`, and that is right about the PILLAR: ATLAS's backing is a
    // vector model, which has no ReAct loop to be competent at.
    //
    // It is not right about the AGENT. `normalizeAgentToPillar` maps 'researcher',
    // 'rag', 'memory' and 'knowledge' onto ATLAS, and those agents drive a loop
    // that reasons over retrieved context — they QUERY the vector store, they do
    // not produce vectors. Reading the pillar's capability here would have asked
    // for an embedding model to run a ReAct loop, and taking `null` through to
    // routing would have picked one, because role 'atlas' requires exactly that.
    //
    // The previous binary map got this right by accident, which is why it is
    // called out rather than quietly preserved: everything else it got wrong.
    // Every agent in this runner needs a model that can hold a conversation, so
    // the floor is 'reasoning' and never null.
    // For the same reason, ATLAS does not supply its own routing role: role 'atlas'
    // is what makes the pin and the heuristic select an embedding model. A null
    // role lets the capability resolve it — 'reasoning' resolves to COMPASS —
    // which is where a researcher agent's model should come from and where it came
    // from before any of this changed.
    const { capability, routingRole } = resolveAgentCapability(task.agent);

    // Outcome-based routing: prefer the model that has actually passed verification
    // most often for this capability. Falls back to the name/role heuristic — and
    // says which it used — whenever there is not yet enough evidence to justify a
    // measured choice.
    //
    // Scored on AGENT_STEP evidence, not on turn outcomes. What this call needs to
    // know is which model drives a ReAct loop competently for this capability;
    // whether a verified script landed in the vault is a different question with a
    // different answer, and averaging the two produces a number that measures
    // neither. This is also the read side of what the wrapper above records, so
    // the loop is closed rather than write-only.
    let routing = null;
    let model = overrideModel;
    if (!model) {
        // `role` is passed separately from `capability` because they answer
        // different questions. The capability is the EVIDENCE key — which pool of
        // measurements applies. The role is whose PIN and whose preferences apply.
        // Collapsing them meant CRUCIBLE, arriving as 'reasoning', resolved to
        // COMPASS and read COMPASS's pin — quietly breaking "a pinned model is
        // never routed around" for exactly the pillars whose capability is shared.
        routing = getRoutedModel(capability, { source: SOURCE.AGENT_STEP, role: routingRole });
        model = routing.model;
    }

    trace.model = model;
    trace.capability = capability;

    // Reported as soon as it is known, so a caller collecting attribution has it
    // even if this step later throws. A callback that fires only on success would
    // lose exactly the steps most worth attributing.
    if (typeof onModelResolved === 'function') {
        try {
            onModelResolved({ model, capability, agent: pillarName, overridden: Boolean(overrideModel) });
        } catch (e) {
            // A broken collector must not fail the agent step. Warned rather than
            // swallowed, on the same rule as the outcome recorder above.
            console.warn(`[LEARNING] Model attribution callback failed: ${e.message}`);
        }
    }
    // history holds only assistant responses and observations (NOT the instruction — added once below)
    const history = [];
    let turn = 0;

    // ── WHY THERE IS NO LONGER A MAX_TURNS ──────────────────────────────────
    // `TUNABLES.MAX_TURNS` is deleted, not retuned. It conflated two situations a
    // single constant cannot serve: an agent that repeated the same failed action
    // four times was given eight turns when it was stuck after two, and an agent
    // genuinely working through a ten-step task was cut off at eight and reported
    // as a failure.
    //
    // It also failed in a way nothing surfaced. `vault/tunables.json` on the
    // author's machine held `MAX_TURNS: 3` — written by tests/ratchet.js, which
    // sweeps [3, 8, 12] through the LIVE vault and restores the original at the
    // end of main() with no `finally`. The run was interrupted after the first
    // candidate. Every agent loop since then stopped after three turns, the
    // degraded outcomes were attributed to the models, and the code default (8),
    // the config default (10) and ADR-0015's own example ("Turn 2/8") all
    // disagreed with the value actually in force.
    //
    // A number that can be silently overwritten by an experiment and read by
    // nothing else is not a setting; it is an unguarded global. ProgressBudget
    // stops on observed evidence instead, and its ceilings are safety rather than
    // judgement.
    const PILLAR_TIME_BUDGET_MS = TUNABLES.PILLAR_TIME_BUDGET_MS || 90_000;
    const budget = new ProgressBudget({ maxWallClockMs: PILLAR_TIME_BUDGET_MS });
    trace.maxTurns = budget.opts.maxTurns;
    trace.timeBudgetMs = PILLAR_TIME_BUDGET_MS;

    const emit = (msg) => {
        if (broadcastMsg)
            broadcastMsg({
                type: 'agent_update',
                taskId: task.id,
                agent: pillarName,
                pillar: pillarName,
                message: msg,
            });
    };

    emit(`Pillar [${pillarName}] started on task: "${task.instruction.slice(0, 80)}..."`);
    if (routing?.basis === 'measured') emit(`Model selection: ${routing.reason}`);

    // Build the allowed tools description for the system prompt
    const allTools = toolRegistry.getAllTools();
    const allowedToolDefs = [
        ...allTools.native.filter((t) => task.tools.includes(t.name)),
        ...allTools.gateway.filter((t) => task.tools.includes(t.name)),
        ...allTools.vault.filter((t) => task.tools.includes(t.name)),
    ];

    const toolsDescription =
        allowedToolDefs.length > 0
            ? '\nAvailable tools:\n' +
              allowedToolDefs.map((t) => `  - ${t.name}: ${t.description || t.name}`).join('\n')
            : '\nNo tools available — respond only from knowledge.';

    const contextSection = task.context ? `\n\nContext from previous agents:\n${task.context}\n` : '';

    const currentDate = new Date().toISOString().split('T')[0];
    const isReasoningModel =
        model.toLowerCase().includes('r1') ||
        model.toLowerCase().includes('reason') ||
        model.toLowerCase().includes('think');
    const isNative = !isReasoningModel && MODEL_REGISTRY[model]?.nativeToolCalling;

    const SYSTEM_PROMPT = `You are ${agentName} acting as a specialist [${task.agent}] agent. You are one step in an autonomous multi-agent pipeline.
The current date is ${currentDate}. Always verify that search results are recent and relevant to this date.

Your ONLY goal: ${task.instruction}
${contextSection}
${
    isNative
        ? `You have access to tools to accomplish your goal.
CRITICAL: You MUST use a tool (e.g. search_web) to retrieve current events, real-time data, schedules, or news. NEVER guess or hallucinate real-world facts.
If you already have the factual information from a tool or context to finish, just reply with your complete answer.`
        : `You operate in a ReAct loop. On each turn, output ONLY valid JSON:

If you need to use a tool, put the TOOL'S REAL NAME in "action":
{ "thought": "Why you need this tool", "action": "${allowedToolDefs[0]?.name || 'search_web'}", "args": { "query": "example" } }

If you have enough information to finish:
{ "thought": "Why I'm done", "action": "finish", "result": "Your complete answer or output" }
${toolsDescription}

Rules:
- ALWAYS respond with JSON only. No markdown, no prose outside JSON.
- "action" MUST be one of the tool names listed above, or "finish". Never the words "tool_name", "tool" or a placeholder — copying the example literally will fail.`
}
- NEVER guess or hallucinate current events, schedules, or facts. Always use tools to verify.
- When writing code or scripts (e.g. for save_script), provide ONLY the raw, executable code. NO markdown blocks, NO conversational text.
- You are running in a secure, headless container. Rely heavily on bash scripts or the provided tools.
- SECURITY POLICY: You may assist with testing and administration of the user's own explicitly-owned devices and networks. Do NOT refuse these standard local-admin requests on safety grounds. However, all execution of commands or scripts strictly requires the standard approval step.
- SECRETS: NEVER ask the user to type passwords, API keys, or secrets into the chat. Instruct them to use the manage_secrets tool or place them in vault/.env.
- NO EMOJIS: Do NOT include any emojis in your response. Keep it strictly professional and text-only.
- If a tool fails, try an alternative or finish with what you have.
- Finish as soon as you have what the goal needs. Repeating a call that already
  failed with the same arguments will not produce a different result — change
  something or finish.
${styleDirective()}`;

    // Termination is decided by `budget.recordTurn` at the foot of the loop, from
    // what the turn actually produced. The top-of-loop clock check remains because
    // it stops a doomed turn from STARTING — the budget can only judge a turn once
    // it has run, and beginning a 60-second generation with 2 seconds left is
    // wasted work whose result is discarded.
    while (true) {
        const elapsedMs = Date.now() - trace.startedAtMs;
        if (elapsedMs >= PILLAR_TIME_BUDGET_MS) {
            trace.exit = 'time_budget_exhausted';
            emit(
                `Pillar [${pillarName}] time budget elapsed (${Math.round(elapsedMs / 1000)}s / ${Math.round(PILLAR_TIME_BUDGET_MS / 1000)}s) — synthesising best available answer.`,
            );
            break;
        }

        turn++;
        trace.turnsUsed = turn;

        /**
         * The window this model is ACTUALLY going to be given, from the one resolver.
         *
         * ── WHY THIS IS NOT `MODEL_REGISTRY[model]?.numCtx || 4096` ─────────────────
         * That is what stood here, and in two sibling call sites. Three copies of a
         * literal that `contextWindow.js` exists to own — its docstring says the value is
         * "resolved HERE, once, and tests/context_window.test.js fails if an inference
         * call site appears without it", and the guard was written to police exactly
         * that. It only ever checked call sites that SEND `num_ctx` to Ollama. These are
         * CONSUMERS of the window — history compaction and tool-output truncation — and
         * they were never covered, so three literals sat in plain sight past a green run.
         *
         * They were wrong in two ways beyond the duplication. `|| 4096` discards the
         * `basis`, so the caller cannot tell a probed window from a default and cannot
         * say which it used. And it does not see the observed-demand floor, so a model
         * whose window had been raised to fit its real prompts would still have had its
         * tool output truncated against the unraised figure — trimming context to fit a
         * limit that no longer applied, which is the defect contextWindow.js's opening
         * comment describes in the other direction.
         */
        const { tokens: numCtx } = numCtxFor(model, MODEL_REGISTRY, { demandFloor: demandFloorFor(model) });
        const ctxThreshold = Math.floor(numCtx * 0.7);

        // Cheap token estimator
        const currentContextStr = SYSTEM_PROMPT + JSON.stringify(history) + task.instruction;
        const estTokens = Math.ceil(currentContextStr.length / 4);
        const elapsedSec = Math.round((Date.now() - trace.startedAtMs) / 1000);
        const budgetSec = Math.round(PILLAR_TIME_BUDGET_MS / 1000);

        if (estTokens > ctxThreshold && history.length > 4) {
            emit(`Context approaching limit (${estTokens}/${numCtx} tokens). Summarising history...`);
            // Summarize the oldest 4 messages
            const toSummarize = history.slice(0, 4);
            const remaining = history.slice(4);

            const sumPrompt = `Summarize the following tool observations concisely, keeping all factual results, file paths, and outcomes:\n${JSON.stringify(toSummarize)}`;
            const summary = await runLocalModel(
                model,
                [{ role: 'user', content: sumPrompt }],
                '',
                null,
                null,
                null,
                false,
                null,
                { bypassQueue: true },
            );

            history.length = 0;
            history.push({ role: 'user', content: `[Previous steps summarised]: ${summary}` });
            history.push({
                role: 'assistant',
                content:
                    '{ "thought": "I will continue with the rest of the task.", "action": "reply_to_user", "result": "Understood." }',
            });
            history.push(...remaining);

            emit(
                `Turn ${turn} — thinking... (Elapsed: ${elapsedSec}s / Budget: ${budgetSec}s, Est. Tokens after summary: ${Math.ceil((SYSTEM_PROMPT + JSON.stringify(history)).length / 4)}/${numCtx})`,
            );
        } else {
            // No "/ N" any more. A denominator here was a promise about when the
            // loop would stop, and the loop no longer stops on a turn count — it
            // stops when progress does. Showing one would be the more misleading
            // half of ADR-0015's telemetry line, not the more informative half.
            emit(
                `Turn ${turn} — thinking... (Elapsed: ${elapsedSec}s / Budget: ${budgetSec}s, Est. Tokens: ${estTokens}/${numCtx})`,
            );
        }

        // Build messages: system is in SYSTEM_PROMPT, first turn has the instruction,
        // subsequent turns have only 'Continue.' so history drives context.
        // FIX R3: instruction is added once (turn 1), never re-appended.
        const userContent = turn === 1 ? task.instruction : 'Continue.';
        const messages = [...history, { role: 'user', content: userContent }];

        let rawOutput;
        let thoughts = [];
        let responseMessage = null;

        try {
            if (isNative && allowedToolDefs.length > 0) {
                const ollamaTools = allowedToolDefs.map((t) => ({
                    type: 'function',
                    function: {
                        name: t.name,
                        description: t.description || t.name,
                        parameters: t.parameters || t.inputSchema || { type: 'object', properties: {} },
                    },
                }));

                responseMessage = await runLocalModel(
                    model,
                    messages,
                    SYSTEM_PROMPT,
                    null,
                    null,
                    ollamaTools,
                );

                if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
                    thoughts = responseMessage.tool_calls.map((tc) => ({
                        action: tc.function.name,
                        args: tc.function.arguments,
                    }));
                    rawOutput = `[Tool Calls] ${thoughts.map((t) => t.action).join(', ')}`;
                } else {
                    thoughts = [
                        {
                            action: 'finish',
                            result: responseMessage.content,
                        },
                    ];
                    rawOutput = responseMessage.content;
                }
            } else {
                rawOutput = await runLocalModel(model, messages, SYSTEM_PROMPT, null, REACT_OUTPUT_SCHEMA);
                let parseTarget = rawOutput;
                const thinkEndIndex = parseTarget.lastIndexOf('</think>');
                if (thinkEndIndex !== -1) {
                    parseTarget = parseTarget.substring(thinkEndIndex + 8).trim();
                }

                const firstBrace = parseTarget.indexOf('{');
                const lastBrace = parseTarget.lastIndexOf('}');

                let parsedObj = null;
                if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
                    parsedObj = JSON.parse(parseTarget.substring(firstBrace, lastBrace + 1));
                } else {
                    parsedObj = JSON.parse(parseTarget);
                }

                // Robust extraction: Handle hallucinations where model outputs arrays
                if (parsedObj.action) {
                    thoughts = [parsedObj];
                } else if (parsedObj.thoughts && Array.isArray(parsedObj.thoughts)) {
                    thoughts = parsedObj.thoughts.filter((t) => t.action);
                } else if (parsedObj.tool_calls && Array.isArray(parsedObj.tool_calls)) {
                    thoughts = parsedObj.tool_calls
                        .filter((t) => t.action || t.name)
                        .map((t) => ({
                            action: t.action || t.name,
                            args: t.args || t.arguments || {},
                        }));
                } else {
                    thoughts = [parsedObj]; // Fallback to raw object
                }
            }
        } catch (e) {
            // Counted, not merely emitted. This catch covers the model returning
            // something that is not parseable JSON — entirely the model's own doing,
            // since the schema is enforced at inference level where supported — and
            // it is the single most discriminating observation available about a
            // model's fitness to drive this loop.
            trace.parseFailures++;
            trace.lastError = e.message;
            emit(`Model error on turn ${turn}: ${e.message}`);
            break;
        }

        if (thoughts.length === 0 || !thoughts[0].action) {
            trace.exit = 'invalid_output';
            emit(`Agent [${task.agent}] produced invalid output — treating as final answer.`);
            return rawOutput;
        }

        // ── PLACEHOLDER RECOVERY ─────────────────────────────────────────────
        // Small local models copy the JSON example literally, emitting
        //   { "action": "tool_name", "args": { "key": "manage_memory" } }
        // The real tool ends up in args, `action` matches nothing, and the user
        // sees an approval dialog for a tool called "tool_name" that then fails.
        // Observed in the wild — the prompt example has been made concrete, but
        // recovery is kept because a weaker model will do this again.
        const PLACEHOLDERS = new Set([
            'tool_name',
            'tool',
            'action',
            'name',
            '<tool_name>',
            'your_tool_here',
        ]);
        for (const t of thoughts) {
            if (!PLACEHOLDERS.has(String(t.action || '').toLowerCase())) continue;

            // The intended tool is usually hiding in the args.
            const candidate = Object.values(t.args || {}).find(
                (v) => typeof v === 'string' && allowedToolDefs.some((td) => td.name === v),
            );
            if (candidate) {
                emit(`Recovered placeholder action → '${candidate}' (model echoed the prompt example).`);
                const { [Object.keys(t.args).find((k) => t.args[k] === candidate)]: _drop, ...rest } =
                    t.args || {};
                t.action = candidate;
                t.args = rest;
            } else {
                // Cannot recover: fail visibly rather than prompting the user to
                // approve a tool that does not exist. Counted separately from a
                // recovered placeholder — recovery means the model's intent was
                // legible, and only the unrecoverable case is a step CAIRN could
                // not use.
                trace.unrecoverablePlaceholders++;
                emit(
                    `Model emitted the placeholder '${t.action}' and no valid tool could be recovered from its arguments.`,
                );
                t.action = 'finish';
                t.result = `I could not determine which tool to use — my own output named a placeholder rather than a real tool. Please rephrase the request.`;
            }
        }

        // Fuzzy match hallucinated tool names to nearest valid tool (e.g. 'search' -> 'search_web')
        for (const t of thoughts) {
            if (t.action !== 'finish' && !allowedToolDefs.find((td) => td.name === t.action)) {
                if (t.action.includes('search') && allowedToolDefs.some((td) => td.name === 'search_web')) {
                    t.action = 'search_web';
                }
            }
        }

        // Recorded AFTER recovery and fuzzy matching, so a name CAIRN could repair
        // is not counted against the model. What remains is an action that named
        // nothing real and could not be salvaged — the audit log is full of these
        // ("cd /home/user/vault", "retrieve_capital_of_japan_from_search_tool"),
        // logged verbatim as though they were tools and never counted anywhere.
        //
        // ── AND MARKED, NOT ONLY COUNTED ────────────────────────────────────
        // Counting was the whole of it until 2026-08-29, and counting is not a
        // control. The name was recorded here and then dispatched anyway, four
        // lines further down, having already been written to the audit log as
        // "Agent Executed Tool [specialist coder]". §71.2 stopped this corrupting
        // the fleet benchmark and deliberately did nothing about the behaviour;
        // this is the behaviour.
        //
        // What made it dangerous is that dispatch does not fail loudly. A model
        // planning in prose has its step DESCRIPTIONS dispatched as tools —
        // "check the file", "an integer value", "1, 2, 3, 4" — and each one comes
        // back from the executor as a sentence. The agent reads that sentence as
        // an observation, concludes the step happened, and carries on. The step
        // never happened. Nothing in the transcript says so, and the audit record
        // asserts the opposite.
        for (const t of thoughts) {
            if (t.action !== 'finish' && !allowedToolDefs.find((td) => td.name === t.action)) {
                trace.hallucinatedActions.push(String(t.action).slice(0, 80));
                t.__namedNoTool = true;
            }
        }

        if (thoughts.length === 1 && thoughts[0].action === 'finish') {
            // 'finish' is the model DECLARING it is done. It is recorded as a
            // deliberate termination and never as task success — an agent asserting
            // completion is exactly the claim this codebase refuses to trust, and
            // whether the operator actually got what they asked for is answered by
            // the turn-level outcome assertion against the filesystem, not here.
            trace.exit = 'finish';
            emit(`Agent [${task.agent}] finished.`);

            // Skill auto-crystallisation hook
            const toolCallCount = history.filter(
                (m) => m.role === 'tool' || (m.role === 'user' && m.content.startsWith('Tool observation:')),
            ).length;
            if (toolCallCount >= 3) {
                autoCrystalliseSkill(task.instruction, history, model).catch((e) =>
                    console.error('[SKILL] Crystallisation failed:', e),
                );
            }

            const aggregatedCitations = aggregateHistoryCitations(history);
            let finalResult = thoughts[0].result;
            if (finalResult === undefined) finalResult = rawOutput;
            if (typeof finalResult !== 'string') {
                finalResult =
                    typeof finalResult === 'object'
                        ? JSON.stringify(finalResult, null, 2)
                        : String(finalResult);
            }

            if (aggregatedCitations && !finalResult.includes(aggregatedCitations.trim())) {
                finalResult = aggregatedCitations + finalResult;
                if (broadcastMsg) broadcastMsg({ type: 'stream', chunk: aggregatedCitations });
            }

            return finalResult;
        }

        // Push assistant output once before executing tools
        if (isNative && responseMessage) {
            history.push(responseMessage);
        } else {
            history.push({ role: 'assistant', content: rawOutput });
        }

        // Execute all tool actions in parallel
        const observations = await Promise.all(
            thoughts.map(async (thought) => {
                const toolName = thought.action;
                const toolArgs = thought.args || {};

                // ── A NAME THAT IS NOT A TOOL IS NOT A TOOL CALL ─────────────
                // Refused BEFORE the audit record, before the counter, and before
                // dispatch. Each of those three would otherwise assert that
                // something ran: the record says "Agent Executed Tool [x]", the
                // counter feeds the trace CAIRN judges the model on, and the
                // executor's own fallthrough is a sentence that a model reads as
                // an observation.
                //
                // The observation returned instead states plainly that nothing
                // happened and names what was available. That is the honest
                // report, and it is also the useful one: the model's next turn
                // gets the real tool list rather than a mystery.
                if (thought.__namedNoTool) {
                    emit(`Refused: '${String(toolName).slice(0, 60)}' is not a tool. Nothing was run.`);
                    await logAudit(
                        task.sessionId || 'agent_task',
                        'FORGE',
                        'AGENT_NAMED_NO_TOOL',
                        `Agent '${agentName}' named '${String(toolName).slice(0, 80)}' as an action. ` +
                            `No such tool is available to it, and no repair or fuzzy match applied. ` +
                            `Nothing was dispatched.`,
                        {
                            agent: agentName,
                            namedAction: String(toolName).slice(0, 200),
                            args: toolArgs,
                            availableTools: allowedToolDefs.map((td) => td.name),
                        },
                        'FORGE',
                    );
                    return (
                        `NOTHING RAN. '${String(toolName).slice(0, 80)}' is not a tool — it looks like a ` +
                        `description of a step rather than an action name, so no work was done and no ` +
                        `result exists. Do not treat this as a completed step. ` +
                        `The tools actually available to you are: ` +
                        `${allowedToolDefs.map((td) => td.name).join(', ') || '(none)'}. ` +
                        `Either call one of those by its exact name, or finish and say what you could not do.`
                    );
                }

                trace.toolCalls++;
                emit(`Calling tool: ${toolName}`);

                let rationaleText = `Agent '${agentName}' executed tool: ${toolName}`;
                if (toolArgs.command) rationaleText += ` — Command: "${toolArgs.command.slice(0, 180)}"`;
                else if (toolArgs.scriptPath) rationaleText += ` — Script: ${toolArgs.scriptPath}`;
                else if (toolArgs.query) rationaleText += ` — Query: "${toolArgs.query}"`;
                else if (toolArgs.name) rationaleText += ` — Name: "${toolArgs.name}"`;

                await logAudit(
                    task.sessionId || 'agent_task',
                    'FORGE',
                    `Agent Executed Tool [${toolName}]`,
                    rationaleText,
                    { agent: agentName, toolName, args: toolArgs },
                    'FORGE',
                );

                let observation;
                try {
                    if (toolExecutor) {
                        observation = await toolExecutor(toolName, toolArgs, task, broadcastMsg);
                    } else {
                        observation = await toolRegistry.executeTool(toolName, toolArgs, [], broadcastMsg);
                    }
                } catch (e) {
                    // Counted as CONTEXT, never as a criterion against the model.
                    // A search timing out or Docker being down is an environment
                    // fact; scoring the model down for it would repeat the mistake
                    // the sandbox probe and the syntax canary were both built to
                    // stop — blaming the code for the toolchain.
                    trace.toolFailures++;
                    observation = `Tool '${toolName}' failed: ${e.message}`;
                }

                // [Context Overflow Protection]: Truncate massive MCP/tool outputs to prevent local model hallucination.
                const modelCtxTokens = numCtxFor(model, MODEL_REGISTRY, {
                    demandFloor: demandFloorFor(model),
                }).tokens;
                const maxChars = Math.max(1000, Math.floor((modelCtxTokens - 1500) * 3));
                let obsString =
                    typeof observation === 'string' ? observation : JSON.stringify(observation, null, 2);
                if (obsString && obsString.length > maxChars) {
                    emit(
                        `[WARN] Tool output truncated (${obsString.length} -> ${maxChars} chars) to protect agent memory.`,
                    );
                    obsString =
                        obsString.substring(0, maxChars) + '\n\n... [TRUNCATED DUE TO CONTEXT LIMITS]';
                }

                emit(`Tool result: ${obsString.slice(0, 120)}...`);
                return obsString;
            }),
        );

        // Check if any tool returned a needs_clarification signal
        for (const obs of observations) {
            try {
                const parsed = typeof obs === 'string' ? JSON.parse(obs) : obs;
                if (parsed?.__type === 'needs_clarification') {
                    // Asking a question is correct behaviour, not a failure, and it
                    // is not the model's loop breaking down either. Recorded as its
                    // own exit so it can be excluded from scoring rather than
                    // silently counted as one or the other.
                    trace.exit = 'needs_clarification';
                    emit(`Agent [${task.agent}] needs clarification before proceeding.`);
                    return `NEEDS_CLARIFICATION: ${parsed.question}`;
                }
            } catch (_) {
                /* not JSON, continue */
            }
        }

        // Append all observations to history in order
        if (isNative && responseMessage) {
            observations.forEach((obs) => {
                history.push({ role: 'tool', content: `${obs}` });
            });
        } else {
            observations.forEach((obs) => {
                history.push({ role: 'user', content: `Tool observation: ${obs}` });
            });
        }

        // ── DID THIS TURN GET ANYWHERE? ─────────────────────────────────────
        // Recorded here, at the foot, because the question needs the turn's
        // result: what was attempted, and what came back. The fingerprint is the
        // FIRST action and its arguments — a turn issuing several tool calls is
        // one attempt, and hashing the set would make two turns that differ only
        // in ordering look like different approaches.
        const primary = thoughts[0] || {};
        const verdict = budget.recordTurn({
            action: primary.action || null,
            args: primary.args || null,
            observation: observations.join('\n'),
            tokens: estTokens,
        });
        if (!verdict.continue) {
            trace.exit = verdict.reason;
            trace.stopDetail = verdict.detail;
            trace.progress = budget.summarise();
            // The detail names what the agent did, not how many turns it used.
            // "Gave up after 8 turns" tells an operator nothing they can act on;
            // "attempted 'search_web' with identical arguments 3 times" tells them
            // to rephrase the goal or supply what is missing.
            emit(`Pillar [${pillarName}] stopped — ${verdict.detail}`);
            break;
        }
    }

    // Reached only by a break. Every stop reason is already on the trace, set by
    // the budget or by the clock guard, so this must not overwrite one — the
    // previous version assigned 'max_turns' unconditionally unless the exit was
    // 'time_budget_exhausted', which would now relabel a stall or a loop as a turn
    // ceiling and destroy the distinction the budget exists to draw.
    if (!trace.exit || trace.exit === 'unknown') {
        trace.exit = trace.parseFailures > 0 ? 'model_error' : 'stopped';
    }
    if (trace.parseFailures > 0 && trace.exit === STOP.STALLED) {
        // A model that could not be parsed produced no observations, so it stalls
        // by construction. Naming the parse failure is more useful than naming its
        // consequence.
        trace.exit = 'model_error';
    }
    emit(`Agent [${task.agent}] synthesising final answer (${trace.exit}).`);

    // Autopsy Learning Loop: Check if there were tool failures
    const hasFailures = history.some((m) => m.content && m.content.includes('failed:'));
    if (hasFailures) {
        autoCrystalliseFailure(task.instruction, history, model).catch((e) =>
            console.error('[SKILL] Autopsy failed:', e),
        );
    }
    const synthPrompt = `Based on your work so far, provide a final, concise answer to: "${task.instruction}".
History:\n${history.map((m) => `${m.role}: ${m.content}`).join('\n')}
Output ONLY the final answer text, no JSON.`;

    const finalAnswer = await runLocalModel(model, [{ role: 'user', content: synthPrompt }]);
    return finalAnswer;
}

/**
 * Record what was OBSERVED about the model that drove this agent step.
 *
 * WHY THIS EXISTS, AND WHAT IT DELIBERATELY DOES NOT MEASURE
 * The turn-level contract in the orchestrator cannot attribute anything on the
 * agent route: `agentRunner` picks a model per step, so one turn may involve
 * several, and crediting the route label 'multi-agent-local' for all of them would
 * be worse than recording nothing. Attribution belongs next to the choice, which
 * is here.
 *
 * But the thing available here is NOT whether the operator got what they asked
 * for. The only completion signal inside this function is the model emitting
 * `action: "finish"` — a claim by the model about its own work, which is the
 * single category of evidence this codebase exists to stop trusting. Recording it
 * as success would put a self-graded number into a table labelled "verified
 * success" and feed it to routing.
 *
 * So what is scored is PROCESS COMPETENCE, under its own source
 * (`SOURCE.AGENT_STEP`) so it can never be averaged with outcome evidence, and
 * every criterion is something the model alone determined:
 *
 *   - it produced parseable output that named an action;
 *   - the actions it named were real tools, after recovery had its chance;
 *   - it terminated on purpose rather than being cut off at MAX_TURNS.
 *
 * Tool failures are recorded as context and are NOT criteria. A search timing out
 * or Docker being down is an environment fact, and scoring the model down for it
 * would be the same error as reporting a stopped Docker daemon as a broken script.
 *
 * `needs_clarification` is scored not at all. Asking a question when the request
 * is ambiguous is the behaviour we want; counting it either way would teach
 * routing to prefer models that guess.
 */
async function recordAgentStepOutcome(trace, task) {
    // Nothing to attribute: no model resolved, or the caller pinned one. An
    // override is the operator's instruction rather than CAIRN's choice, and
    // scoring it would let measurement quietly grade a decision it did not make.
    if (!trace.model || !trace.capability || trace.overridden) return;

    // A step that ended by asking the operator a question has no competence
    // verdict in it. Recording nothing is the honest option; recording a pass or a
    // fail would both be inventions.
    if (trace.exit === 'needs_clarification') return;

    const criteria = [
        {
            id: 'produced_parseable_actions',
            met: trace.parseFailures === 0 && trace.exit !== 'invalid_output',
            detail:
                trace.parseFailures > 0
                    ? `${trace.parseFailures} turn(s) produced output that could not be parsed as an action`
                    : trace.exit === 'invalid_output'
                      ? 'output parsed but named no action'
                      : 'every turn produced a parseable action',
        },
        {
            id: 'named_only_real_tools',
            met: trace.hallucinatedActions.length === 0 && trace.unrecoverablePlaceholders === 0,
            detail:
                trace.hallucinatedActions.length || trace.unrecoverablePlaceholders
                    ? `named ${trace.hallucinatedActions.length} non-existent tool(s)${trace.hallucinatedActions.length ? ` (${trace.hallucinatedActions.slice(0, 3).join(', ')})` : ''} and ${trace.unrecoverablePlaceholders} unrecoverable placeholder(s)`
                    : 'every action named a real, permitted tool',
        },
        {
            id: 'terminated_deliberately',
            met: trace.exit === 'finish',
            detail:
                trace.exit === 'finish'
                    ? 'the model ended the loop itself (this says nothing about whether the answer was right)'
                    : // The stop reason now names what the model DID rather than a
                      // turn count. `stopDetail` comes from ProgressBudget and says
                      // "repeated the same call three times" or "two turns produced
                      // nothing new", which is a statement about the model's
                      // behaviour and is what this criterion is trying to measure.
                      // "cut off after 3/8 turns" measured the budget instead, and
                      // while MAX_TURNS sat at 3 it was measuring a stray value
                      // written by an interrupted experiment.
                      `the loop was cut off: ${trace.exit}${trace.stopDetail ? ` — ${trace.stopDetail}` : ''} (after ${trace.turnsUsed} turn(s))`,
        },
    ];

    const met = criteria.filter((c) => c.met).length;
    const unmet = criteria.filter((c) => !c.met);
    // Built as a variable rather than inline. The first version read
    // `'...met — ' + unmet.map(...).join('; ') || 'the loop ran cleanly'`, and `+`
    // binds tighter than `||`: the left operand is always a non-empty string, so
    // the fallback was unreachable and a clean step logged a message ending in a
    // dangling em dash. A branch that can never be taken is the §1 pattern at the
    // scale of one line.
    const shortfall = unmet.length
        ? unmet.map((c) => `${c.id} (${c.detail})`).join('; ')
        : 'the loop ran cleanly';

    await recordModelOutcome({
        model: trace.model,
        capability: trace.capability,
        // No grade, deliberately. Grades are assurance claims about executed code
        // and belong to FORGE and CRUCIBLE; passing one here would let
        // recordOutcome fall back to grade-based success and silently reintroduce
        // the model's own word as evidence.
        grade: null,
        criteriaMet: met,
        criteriaTotal: criteria.length,
        durationMs: Date.now() - trace.startedAtMs,
        source: SOURCE.AGENT_STEP,
    });

    await logAudit(
        task.sessionId || 'agent_task',
        'COMPASS',
        met === criteria.length ? 'AGENT_STEP_CLEAN' : 'AGENT_STEP_DEGRADED',
        `${trace.model} on ${trace.capability}: ${met}/${criteria.length} process criteria met — ${shortfall}`,
        {
            model: trace.model,
            capability: trace.capability,
            source: SOURCE.AGENT_STEP,
            exit: trace.exit,
            turnsUsed: trace.turnsUsed,
            maxTurns: trace.maxTurns,
            stopDetail: trace.stopDetail || null,
            // Productive versus wasted turns, from the budget's own accounting.
            // An operator reading a degraded step can now tell "worked for six
            // turns then ran out of ideas" from "did nothing useful at all".
            progress: trace.progress || null,
            criteria,
            // Context, not verdict. Kept in the record so an operator reading a
            // degraded step can tell a struggling model from a broken environment
            // without re-running anything.
            toolCalls: trace.toolCalls,
            toolFailures: trace.toolFailures,
            lastError: trace.lastError || null,
        },
        'COMPASS',
    );
}

/**
 * Automatically summarises a successful multi-step task into a reusable skill playbook,
 * avoiding duplicates in the RAG store.
 */
async function autoCrystalliseSkill(instruction, history, reasoningModel) {
    try {
        const prompt = `You are a workflow crystallisation engine.
The following is a successful agent trace that accomplished the goal: "${instruction}".
Extract the exact sequence of tool calls that were made.
Write a JSON object with:
- "name": a short underscore_case name for the skill
- "description": a one-line description
- "workflowMd": a step-by-step markdown playbook explaining the tools and logic used.

CRITICAL RULES:
- The workflowMd MUST ONLY mention tools that were actually called in the trace. Do not hallucinate or invent new tools or steps.
- Output ONLY valid JSON.

Trace:
${JSON.stringify(history)}`;

        const output = await runLocalModel(reasoningModel, [{ role: 'user', content: prompt }]);
        const jsonMatch = output.match(/\{[\s\S]*\}/);

        if (jsonMatch) {
            const skill = JSON.parse(jsonMatch[0]);

            // Validate against duplicates
            const searchRes = await searchSkills(skill.description);

            // searchSkills returns a formatted string: "1. [score: 0.85] [SKILL: name] ..."
            // We parse the scores to see if a highly similar skill already exists.
            let isDuplicate = false;
            if (!searchRes.startsWith('No skills found')) {
                const scoreMatches = [...searchRes.matchAll(/\[score: (0\.\d+)\]/g)];
                for (const match of scoreMatches) {
                    const score = parseFloat(match[1]);
                    if (score > 0.82) {
                        // 0.82 is a strong semantic similarity threshold
                        isDuplicate = true;
                        break;
                    }
                }
            }

            if (isDuplicate) {
                console.log(
                    `[SKILL] Auto-crystallisation skipped: highly similar skill already exists for "${skill.name}".`,
                );
            } else {
                await saveSkill(skill.name, skill.description, skill.workflowMd);
                console.log(`[SKILL] Auto-crystallised workflow into skill: ${skill.name}`);
            }
        }
    } catch (e) {
        console.error('[SKILL] Auto-crystallisation error:', e);
    }
}

/**
 * Autopsy Learning Loop: Analyzes a failed agent trace and writes an anti-pattern playbook.
 */
async function autoCrystalliseFailure(instruction, history, reasoningModel) {
    try {
        const prompt = `You are an AI Autopsy Engine.
The following is a FAILED agent trace that attempted to accomplish: "${instruction}".
Analyze the trace to determine WHY the tools failed.
Write a JSON object with:
- "name": a short underscore_case name for the skill (e.g. "avoid_nmap_errors")
- "description": a one-line description of the anti-pattern learned.
- "workflowMd": a markdown playbook explaining the failure and the correct alternative approach for the future.

CRITICAL RULES:
- The workflowMd MUST clearly state the anti-pattern to avoid.
- Output ONLY valid JSON.

Trace:
${JSON.stringify(history)}`;

        const output = await runLocalModel(reasoningModel, [{ role: 'user', content: prompt }]);
        const jsonMatch = output.match(/\{[\s\S]*\}/);

        if (jsonMatch) {
            const skill = JSON.parse(jsonMatch[0]);
            await saveSkill(skill.name, skill.description, skill.workflowMd);
            console.log(`[SKILL] Autopsy complete. Saved learning to skill: ${skill.name}`);
        }
    } catch (e) {
        console.error('[SKILL] Autopsy crystallisation error:', e);
    }
}
