/**
 * Planner
 * -------
 * Uses Gemini (cloud reasoning) to decompose a user goal into a TaskPlan —
 * a directed graph of specialist sub-tasks that the Supervisor will execute.
 *
 * This embodies the "cloud reasoning, local execution" principle:
 *  - Gemini provides the intelligence to understand the goal and split it cleanly
 *  - Every task in the plan will be executed by local Ollama models via AgentRunner
 *  - No user data / execution context is sent to Gemini — only the task description
 *
 * The Planner also determines whether a goal warrants multi-agent handling at all.
 * Simple requests (single action, no dependencies) are returned as single-task plans
 * and handled by the existing Orchestrator flow.
 */

import {
    CLOUD_PROVIDER,
    CLOUD_API_KEY,
    CLOUD_MODEL,
    METRICS,
    updatePublicTokens,
    ROOT_DIR,
    VAULT_DIR,
} from '../../config/index.js';
import { toolRegistry } from '../gateway/toolRegistry.js';
import { generateCloudCompletion } from '../utils/cloud_adapter.js';
import {
    validatePillarContract,
    logPillarContractAudit,
    noteAdvisoryViolation,
} from '../contracts/pillarContracts.js';
import fs from 'fs/promises';
import path from 'path';

const PLANNER_SCHEMA_EXAMPLE = `{
  "reasoning": "Explain strategic reasoning here before creating tasks.",
  "isMultiAgent": true,
  "goal": "Search the web for top AI tools and provide a verified summary",
  "tasks": [
    {
      "id": "t1",
      "agent": "planner",
      "instruction": "Draft an initial response to the user's query based on thorough web search results.",
      "tools": ["search_web"],
      "dependsOn": []
    },
    {
      "id": "t2",
      "agent": "checker",
      "instruction": "Verify the drafted response from t1 for factual accuracy against the web. Highlight any discrepancies or missing details.",
      "tools": ["search_web"],
      "dependsOn": ["t1"]
    },
    {
      "id": "t3",
      "agent": "reviewer",
      "instruction": "Synthesise the draft (t1) and the checker's feedback (t2) into a final, highly accurate and polished response with citations.",
      "tools": [],
      "dependsOn": ["t1", "t2"]
    }
  ]
}`;

function buildPlannerPrompt(availableTools) {
    const toolList = [
        ...availableTools.native.map((t) => `${t.name}: ${t.description}`),
        ...availableTools.gateway.map((t) => `${t.name} [gateway]: ${t.description}`),
        ...availableTools.vault.map((t) => `${t.name} [vault script]: ${t.description}`),
        ...(availableTools.mcp || []).map(
            (t) => `${t.name} [mcp:${t._serverName || 'mcp'}]: ${t.description}`,
        ),
    ].join('\n  - ');

    const currentDate = new Date().toISOString().split('T')[0];
    return `You are the strategic Planner for an autonomous AI agent system.
The current date is ${currentDate}. Ensure any temporal queries (e.g. "next", "upcoming", "latest") are planned with this date in mind.

Your job: Analyse the user's goal and decide the plan. Single agents operate in a ReAct loop and can use multiple tools sequentially (e.g. search_web then web_extract). 

Available tools:
  - ${toolList}

Respond ONLY with a JSON TaskPlan matching this EXACT schema:

For a single-agent task (e.g. deep web research using multiple tools):
{ "reasoning": "Explain why this is a single agent task.", "isMultiAgent": false, "goal": "...", "tasks": [ { "id": "t1", "agent": "researcher", "instruction": "Search the web and extract the most relevant page to answer the question exactly.", "tools": ["search_web", "web_extract"], "dependsOn": [] } ] }

For a COMPLEX request requiring multiple agents:
${PLANNER_SCHEMA_EXAMPLE}

Rules:
- "isMultiAgent" must be true ONLY if there are 2+ tasks with real dependencies or parallelism
- agent roles: "planner" (drafting), "checker" (verifying facts), "reviewer" (synthesizing), "researcher" (web search, analysis), "coder" (scripts, code), "messenger" (notifications, WhatsApp), "general" (conversation, Q&A), "executor" (system commands, scripts)
- "tools" array must only contain tool names from the available list above
- "dependsOn" is a list of task IDs that must complete before this task starts
- Keep plans simple — 2 or 3 tasks maximum unless absolutely necessary
- CRITICAL: Any request asking for news, current events, sports scores, or schedules MUST use the "planner" -> "checker" -> "reviewer" pattern with the "search_web" tool to ensure high quality and accuracy.
- CRITICAL: "coder", "executor", and "forge" agents MUST be assigned "save_script", "run_saved_script", "run_strix_audit", and/or "execute_command" tools in their tools array so they can generate, audit, and run code to complete execution.
- CRITICAL: When a task creates a script to be executed in subsequent tasks, the planner MUST pass the exact scriptName (e.g. "system_health_check.ps1") in the dependent task instructions.
- CRITICAL: If the user request explicitly asks to create or write a custom script file (e.g. 'write a script scratch/...'), DO NOT substitute existing static tools like 'run_strix_audit'. You MUST generate tasks to write, verify, and execute the requested custom script.
- CRITICAL: If an agent needs to use a skill from the vault, it MUST be assigned the "get_skill" and "search_skills" tools.
- CRITICAL: Local agents do NOT have access to the chat history. If a task requires summarizing or analyzing past conversation, YOU MUST embed the relevant chat history directly into that task's "instruction" string.
- For "researcher" tasks, explicitly instruct the agent to cross-reference dates against the current date and verify facts using sources.
- SECURITY POLICY: You may assist with testing and administration of the user's own explicitly-owned devices and networks. Do NOT refuse these standard local-admin requests on safety grounds. However, all execution of commands or scripts strictly requires the standard approval step.
- ANTI-HALLUCINATION: The "tools" array MUST ONLY contain exact matches from the provided list. DO NOT invent or hallucinate tools.
- DEPENDENCIES: Ensure all "dependsOn" IDs perfectly match an "id" of another task in the same plan.
- BROWSER ROUTING: You have full permission to assign Playwright MCP tools (e.g. browser_navigate, browser_click) to "researcher" or "executor" agents for web tasks, scraping, or interaction. Use "search_web" for simple lookups, but do not hesitate to use the browser if it provides better context.
- CLARIFICATION: If the user request is dangerously ambiguous (e.g. 'delete the project' with no context), assign needs_clarification and instruct the agent to use it before taking action.
- FORMAT: Do NOT include reasoning outside the JSON. Do NOT include markdown backticks like json. Return ONLY raw JSON.`;
}

export class Planner {
    constructor() {}

    _ensureModel() {}

    invalidateModel() {}

    /**
     * Look for a previously PROVEN solution to this goal.
     *
     * This is the half of learning that makes the other half worth having: a skill
     * library that only ever fills is a write-only log. Consulting it here — before
     * decomposing from scratch — is what turns a past success into present capability.
     *
     * What it deliberately does NOT do is short-circuit the work. The skill is
     * offered to the planner as prior art, and its acceptance criteria are carried
     * forward so the result is re-verified. An environment changes; a dependency
     * disappears; a file that existed last week does not exist today. A skill that
     * cannot be re-proven is a snippet with a good reputation, and treating past
     * success as present proof is precisely the "it worked once, so it works"
     * assumption the verification work exists to remove.
     */
    async _consultSkillLibrary(userGoal) {
        try {
            const { findSkillForGoal, recordReuse } = await import('../learning/skillInduction.js');
            const skill = await findSkillForGoal(userGoal);
            if (!skill) return null;
            await recordReuse(skill.id);
            console.log(
                `[LEARNING] Reusing proven skill '${skill.name}' (grade ${skill.grade}, proven ${skill.timesProven}x). Result will be re-verified.`,
            );
            return skill;
        } catch (e) {
            // A learning failure must never block planning.
            console.warn(`[LEARNING] Skill lookup skipped: ${e.message}`);
            return null;
        }
    }

    /**
     * Look for MEASURED failures at this goal.
     *
     * The mirror of _consultSkillLibrary, and the half that was missing: CAIRN
     * remembered what worked and forgot everything it got wrong, so the same
     * mistakes recurred at full confidence. The audit log had 27 identical Strix
     * blocks and the same behaviour failure twice in one trace, with nothing
     * carrying that forward.
     *
     * `findDefectsForGoal` returns only INSTRUCTIVE kinds — competence, routing and
     * security. Environment failures are recorded for the operator and deliberately
     * withheld here: Docker having been stopped last week says nothing about
     * whether an approach is sound, and a planner handed it as a lesson will plan
     * around a problem that does not exist.
     */
    async _consultDefectLedger(userGoal) {
        try {
            const { findDefectsForGoal, recordAvoidance } = await import('../learning/defectLedger.js');
            const defects = await findDefectsForGoal(userGoal);
            if (!defects.length) return [];
            for (const d of defects) await recordAvoidance(d.id);
            console.log(
                `[LEARNING] ${defects.length} known pitfall(s) for this goal: ${defects.map((d) => `${d.kind} x${d.timesSeen}`).join(', ')}.`,
            );
            return defects;
        } catch (e) {
            // A learning failure must never block planning.
            console.warn(`[LEARNING] Defect lookup skipped: ${e.message}`);
            return [];
        }
    }

    /**
     * Render known pitfalls for the planner prompt.
     *
     * The load-bearing sentence is the counterpart to prior art's "you MUST still
     * plan for the result to be re-verified": here it is that a past failure is not
     * a prohibition. A planner told only "this failed" will avoid the approach
     * entirely, which is the wrong lesson when the fix was a one-line change — and
     * it would make the ledger a blocklist that silently narrows what CAIRN will
     * attempt, growing more restrictive every time anything goes wrong.
     */
    _renderKnownPitfalls(defects) {
        if (!defects || !defects.length) return '';
        const lines = defects.map((d) => {
            const seen = d.timesSeen > 1 ? ` (seen ${d.timesSeen} times)` : '';
            const ev = (d.evidence || [])
                .slice(0, 2)
                .map((e) => `    - ${e.source}: ${String(e.detail).slice(0, 300)}`)
                .join('\n');
            return `- ${d.kind.toUpperCase()}${seen}: ${d.summary}\n${ev}`;
        });

        return `

KNOWN PITFALLS AT THIS GOAL
CAIRN has attempted this before and the attempt was measured to have failed. These are observations, not prohibitions: plan a way that avoids them, and do NOT abandon the goal or refuse the approach on this basis. A defect that has been seen once may already be fixed, and every result will be verified again regardless.

${lines.join('\n')}`;
    }

    /** Render a proven skill as prior art for the planner prompt. */
    _renderPriorArt(skill) {
        if (!skill) return '';
        return `

PREVIOUSLY PROVEN SOLUTION
CAIRN has solved this goal before and verified the result at assurance grade '${skill.grade}' (${skill.timesProven} proven run(s)). Prefer adapting this over inventing a new approach, but you MUST still plan for the result to be re-verified against the criteria below — do not assume it still works.

Acceptance criteria that were met last time:
${(skill.criteria || []).map((c) => `- ${c.id}: ${c.describe}`).join('\n') || '- (none recorded)'}

Proven artefact (${skill.language || 'unknown'}):
${String(skill.artefact || '').slice(0, 4000)}`;
    }

    // traceId threads the turn's identity through to the meter. Planning is a
    // real cloud call on every spawn_agents turn — often the larger of the two —
    // and without an id its spend lands in the ledger unattributable, which is
    // how a per-turn cost figure comes to understate itself.
    async decompose(userGoal, chatHistory = [], broadcastMsg = null, traceId = null) {
        this._ensureModel();

        const priorSkill = await this._consultSkillLibrary(userGoal);
        if (priorSkill && broadcastMsg) {
            broadcastMsg({
                type: 'agent_update',
                agent: 'PATH',
                message: `Found a previously verified solution for this goal (grade ${priorSkill.grade}, proven ${priorSkill.timesProven}x). Reusing it as a starting point and re-verifying the result.`,
            });
        }

        // Both halves, consulted together. A goal can legitimately have a proven
        // solution AND a known pitfall — the skill library records what worked and
        // the defect ledger what failed, and they are fingerprinted with the same
        // function so they cannot disagree about whether two requests are the same
        // request.
        const pitfalls = await this._consultDefectLedger(userGoal);
        if (pitfalls.length && broadcastMsg) {
            broadcastMsg({
                type: 'agent_update',
                agent: 'PATH',
                message: `${pitfalls.length} measured failure(s) recorded at this goal previously (${pitfalls.map((d) => d.kind).join(', ')}). Passing them to the planner as pitfalls to avoid, not as reasons to refuse.`,
            });
        }

        let historyContext = '';
        if (chatHistory.length > 0) {
            const recent = chatHistory
                .slice(-4)
                .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
                .join('\n');
            historyContext = `\n\nRecent Conversation Context:\n${recent}`;
        }

        let result;
        try {
            const systemPrompt = buildPlannerPrompt(toolRegistry.getAllTools());
            result = await generateCloudCompletion({
                provider: CLOUD_PROVIDER,
                modelName: CLOUD_MODEL,
                apiKey: CLOUD_API_KEY,
                systemPrompt,
                contents: [
                    {
                        role: 'user',
                        parts: [
                            {
                                text:
                                    userGoal +
                                    historyContext +
                                    this._renderPriorArt(priorSkill) +
                                    this._renderKnownPitfalls(pitfalls),
                            },
                        ],
                    },
                ],
                broadcastMsg,
                traceId,
            });

            if (result.usage) {
                updatePublicTokens(result.usage.inputTokens + result.usage.outputTokens);
            }
        } catch (e) {
            console.error('[PLANNER] Cloud error, falling back to single-agent:', e.message);
            return this._singleTaskFallback(userGoal, priorSkill);
        }

        let plan;
        try {
            const text = result.text;
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            plan = JSON.parse(jsonMatch ? jsonMatch[0] : text);

            try {
                const logDir = path.join(VAULT_DIR, 'cloud_logs');
                await fs.mkdir(logDir, { recursive: true });
                const fileName = `planner_${Date.now()}.json`;
                await fs.writeFile(path.join(logDir, fileName), JSON.stringify(plan, null, 2), 'utf8');
            } catch (err) {
                console.error('[PLANNER] Failed to write Planner JSON to disk:', err);
            }
        } catch (e) {
            console.error('[PLANNER] Failed to parse TaskPlan JSON:', e.message);
            return this._singleTaskFallback(userGoal, priorSkill);
        }

        // Validate plan structure
        if (!plan.tasks || !Array.isArray(plan.tasks) || plan.tasks.length === 0) {
            return this._singleTaskFallback(userGoal, priorSkill);
        }

        console.log(
            `[PLANNER] Decomposed into ${plan.tasks.length} task(s). isMultiAgent: ${plan.isMultiAgent}`,
        );

        const compassPayload = {
            reasoningChain: plan.reasoning || plan.goal || userGoal,
            governancePassed: true,
        };
        const compassValidation = validatePillarContract('compass', compassPayload);
        await logPillarContractAudit(null, 'COMPASS', compassPayload, compassValidation, CLOUD_MODEL);
        // Advisory means SURFACED. The planner returns a plan, not a reply, so the
        // note is queued for #runTurn to disclose — otherwise this violation would
        // reach the audit log and nowhere a user can see, which is what the
        // pillarContracts header claimed it no longer did. E3 / §88.2.
        if (!compassValidation.valid) noteAdvisoryViolation('compass', compassValidation.errors);

        // Carried on the plan so the contract can re-run the skill's own acceptance
        // criteria rather than trusting the fact that it passed them once.
        if (priorSkill) {
            plan.priorSkill = {
                id: priorSkill.id,
                name: priorSkill.name,
                grade: priorSkill.grade,
                timesProven: priorSkill.timesProven,
                criteria: priorSkill.criteria || [],
            };
        }

        return plan;
    }

    /**
     * Fallback: single-task general agent plan when decomposition fails.
     *
     * A proven skill matters MORE here, not less: this path is reached when the
     * cloud planner is unavailable, which is exactly when local capability has to
     * carry the work.
     */
    _singleTaskFallback(userGoal, priorSkill = null) {
        const instruction = priorSkill
            ? `${userGoal}\n\nCAIRN has solved this before and verified it at grade '${priorSkill.grade}'. Adapt the proven solution below, then verify the result against the stated criteria rather than assuming it still works.\n${this._renderPriorArt(priorSkill)}`
            : userGoal;

        return {
            isMultiAgent: false,
            goal: userGoal,
            ...(priorSkill
                ? {
                      priorSkill: {
                          id: priorSkill.id,
                          name: priorSkill.name,
                          grade: priorSkill.grade,
                          timesProven: priorSkill.timesProven,
                          criteria: priorSkill.criteria || [],
                      },
                  }
                : {}),
            tasks: [
                {
                    id: 't1',
                    agent: 'general',
                    instruction,
                    tools: ['search_web', 'reply_to_user'],
                    dependsOn: [],
                },
            ],
        };
    }
}

// Singleton
export const planner = new Planner();
