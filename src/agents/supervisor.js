/**
 * Supervisor
 * ----------
 * Executes a TaskPlan produced by the Planner.
 * Manages the lifecycle of all sub-agents: scheduling, dependency resolution,
 * approval gating, and result synthesis.
 *
 * Approval Gate (security model):
 *  - Before any agent executes a tool, the Supervisor checks vault/approved_plans.json
 *  - If the tool is NOT whitelisted, an approval_required event is sent to the UI via WebSocket
 *  - Execution pauses until the user responds (approve / approve_always / deny)
 *  - "approve_always" whitelists the tool name for all future autonomous runs
 *  - Once a tool is whitelisted, it runs autonomously on all subsequent calls
 *
 * Dependency resolution:
 *  - Tasks with empty dependsOn[] run immediately (in parallel via Promise.all)
 *  - Tasks with dependsOn wait until all dependencies resolve
 *  - The output of dependency tasks is injected as "context" into dependent tasks
 *
 * Local execution principle:
 *  - All agent reasoning and tool execution is local (Ollama)
 *  - The Planner uses Gemini but only receives the plain-text goal — no private data
 *
 * History fix (R3):
 *  - runAgentWithApproval uses the same corrected history pattern as agentRunner.js
 *  - Instruction is added only once to history (turn 1), not re-appended every turn
 *
 * Refactor:
 *  - Dynamic imports replaced with top-level imports (was causing overhead per task)
 */

import fs from 'fs/promises';
import path from 'path';
import { runAgent } from './agentRunner.js';
import { toolRegistry, isToolApproved, approveToolForever } from '../gateway/toolRegistry.js';
import { getBestModelForCapability, runLocalModel } from '../fleet/index.js';
import { AGENT_NAME, ROOT_DIR } from '../../config/index.js';
import { normalizeAgentToPillar } from '../utils/pillars.js';
import { runStrixAudit, verifyAndRepairCode } from '../forge/verifier.js';
import { detectLanguage, extensionFor } from '../forge/detectLanguage.js';
import { extractGeneratedCode } from './extractCode.js';
import { codeVerificationGag, noExecutionEvidenceGag } from '../orchestrator/verificationDisclosure.js';
import { HOUSE_STYLE_RULE } from '../orchestrator/houseStyle.js';
import { GRADE } from '../forge/assuranceGrades.js';

export { normalizeAgentToPillar };

// Structured output schema reused from agentRunner pattern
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

import { requestApproval } from '../api/approvals.js';

/**
 * Wraps tool execution with the approval gate.
 * Checks whitelist first — if approved, runs immediately.
 * If not approved, pauses and waits for user confirmation.
 */
async function executeWithApproval(toolName, args, taskId, agentRole, broadcastMsg) {
    // Skip approval gate for safe read-only tools
    const SAFE_TOOLS = new Set([
        'search_web',
        'get_pc_diagnostics',
        'list_scripts',
        'get_vault_index',
        'reply_to_user',
    ]);

    const alreadyApproved = SAFE_TOOLS.has(toolName) || (await isToolApproved(toolName));

    if (alreadyApproved) {
        return toolRegistry.executeTool(toolName, args, [], broadcastMsg);
    }

    // Pause and ask the user
    const decision = await requestApproval(toolName, args, taskId, agentRole, broadcastMsg);

    if (decision === 'deny') {
        return `User denied permission to run: ${toolName}`;
    }

    if (decision === 'approve_always') {
        await approveToolForever(toolName);
        if (broadcastMsg)
            broadcastMsg({ type: 'log', message: `[WHITELIST] ${toolName} approved for autonomous use.` });
    }

    return toolRegistry.executeTool(toolName, args, [], broadcastMsg);
}

/**
 * Execute a full TaskPlan.
 *
 * @param {object} plan         - TaskPlan from Planner { goal, tasks }
 * @param {string} agentName    - Agent display name
 * @param {function} broadcastMsg - WebSocket broadcast fn
 * @returns {Promise<string>} Final synthesised response
 */
export async function executePlan(plan, agentName, broadcastMsg = null, sink = null) {
    // `sink` lets the orchestrator's finaliser render the machine-measured
    // verification block for work done on THIS path. Without it, the agent route
    // produced a full assurance report — grades, service names, memory totals —
    // with no measured block underneath, because #runTurn had nothing to render:
    // verification happens inside this function, and its result never left it.
    // Passed as a sink rather than returned so that every existing early return
    // and the string return type stay untouched.
    const emit = (msg) => {
        if (broadcastMsg) broadcastMsg({ type: 'status', stage: 'autonomous', message: msg });
    };

    emit(`Supervisor initialising plan: "${plan.goal}"`);
    if (broadcastMsg) broadcastMsg({ type: 'plan_started', plan });

    const taskResults = {}; // taskId → string output
    const taskPromises = {}; // taskId → Promise
    const tasks = [...plan.tasks];

    // Quick circular dependency check
    const inDegree = {};
    tasks.forEach((t) => (inDegree[t.id] = 0));
    tasks.forEach((t) =>
        t.dependsOn.forEach((dep) => {
            if (inDegree[t.id] !== undefined) inDegree[t.id]++;
        }),
    );
    let queue = Object.keys(inDegree).filter((id) => inDegree[id] === 0);
    let validCount = 0;
    while (queue.length > 0) {
        const curr = queue.shift();
        validCount++;
        tasks.forEach((t) => {
            if (t.dependsOn.includes(curr)) {
                inDegree[t.id]--;
                if (inDegree[t.id] === 0) queue.push(t.id);
            }
        });
    }
    if (validCount !== tasks.length) {
        throw new Error('Invalid plan: Circular dependency detected in tasks.');
    }

    // Topological DAG execution: each task is a self-executing Promise that awaits its specific dependencies
    tasks.forEach((task) => {
        taskPromises[task.id] = (async () => {
            // Wait for dependencies (this naturally suspends until they resolve)
            const depPromises = task.dependsOn.map((depId) => taskPromises[depId]).filter(Boolean);
            await Promise.all(depPromises);

            const pillarName = normalizeAgentToPillar(task.agent);
            emit(`Launching Pillar [${pillarName}] for task ${task.id}...`);
            if (broadcastMsg)
                broadcastMsg({
                    type: 'task_started',
                    taskId: task.id,
                    agent: pillarName,
                    pillar: pillarName,
                });

            // Inject context from dependency outputs
            const dependencyContext = task.dependsOn
                .map((dep) => (taskResults[dep] ? `[Task ${dep} output]: ${taskResults[dep]}` : ''))
                .filter(Boolean)
                .join('\n');

            const enrichedTask = { ...task, context: dependencyContext };

            try {
                const output = await runAgent(
                    enrichedTask,
                    agentName,
                    broadcastMsg,
                    null,
                    async (toolName, toolArgs, tsk, bMsg) => {
                        return await executeWithApproval(toolName, toolArgs, tsk.id, tsk.agent, bMsg);
                    },
                    // Collected so the turn-level contract can attribute this
                    // route. Published into the sink the orchestrator already
                    // passes for verification results, rather than through a new
                    // channel.
                    (attribution) => {
                        if (!sink) return;
                        if (!sink.agentModels) sink.agentModels = [];
                        sink.agentModels.push(attribution);
                    },
                );
                taskResults[task.id] = output;
                if (broadcastMsg)
                    broadcastMsg({
                        type: 'task_done',
                        taskId: task.id,
                        agent: pillarName,
                        pillar: pillarName,
                        output: output.slice(0, 200),
                    });
                emit(`Pillar [${pillarName}] completed task ${task.id}.`);
            } catch (err) {
                taskResults[task.id] = `Error: ${err.message}`;
                if (broadcastMsg)
                    broadcastMsg({
                        type: 'task_failed',
                        taskId: task.id,
                        agent: pillarName,
                        pillar: pillarName,
                        error: err.message,
                    });
                emit(`Pillar [${pillarName}] failed task ${task.id}: ${err.message}`);
            }
        })();
    });

    // Wait for all task promises to finish execution
    await Promise.all(Object.values(taskPromises));

    // ── PLATFORM EXECUTION GUARANTEE ENGINE ────────────────────────────────────
    const detectedScriptNames = [];

    function deriveScriptName(goalStr, lang) {
        // Was `lang === 'powershell' ? '.ps1' : '.js'` — a two-way test for a
        // three-language system, so Python was named .js. A3's script was saved
        // as python_that_prints.js: verified as Python, named as JavaScript, and
        // then unrunnable as either by anything that trusts the extension.
        const ext = extensionFor(lang);
        const stopwords = new Set([
            'write',
            'a',
            'custom',
            'script',
            'to',
            'test',
            'my',
            'the',
            'for',
            'in',
            'and',
            'verify',
            'its',
            'syntax',
            'execute',
            'it',
            'save',
            'automation',
            'vault',
            'run',
            'create',
            'generate',
        ]);
        const words = goalStr
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, '')
            .split(/\s+/)
            .filter((w) => w.length > 1 && !stopwords.has(w));

        const slug = words.slice(0, 3).join('_') || 'custom_benchmark';
        return `${slug}${ext}`;
    }

    // 1. Mandatory Strix Audit & Repair loop for any generated script code
    for (const task of tasks) {
        const outputText = taskResults[task.id] || '';
        const scriptMatch = (task.instruction + ' ' + plan.goal).match(/([a-zA-Z0-9_\-]+\.(ps1|js))/i);

        // Extraction moved to src/agents/extractCode.js. It used to be three
        // regexes here, one of which recognised PowerShell by a hand-written
        // list of six tokens — a list containing neither Get-CimInstance,
        // Get-Service nor Get-ComputerInfo. A script made entirely of Windows
        // admin cmdlets was therefore invisible to the PowerShell detector, and
        // whether it reached the vault came down to whether the model had
        // wrapped it in backticks. Nothing about that is a property of the
        // request. The shared extractor matches the Verb-Noun cmdlet convention
        // instead of instances of it.
        const extracted = extractGeneratedCode(outputText);

        if (extracted) {
            const scriptCode = extracted.code;
            // One detector, shared with the orchestrator. This path had its own
            // inline heuristic — a reasonable one — while the orchestrator decided
            // from the action name and got it wrong for every saved script. Two
            // implementations of one decision is how the four PowerShell launch
            // sites drifted apart; this is the same shape, so it gets the same
            // remedy.
            const detected = detectLanguage(scriptCode, {
                filename: scriptMatch ? scriptMatch[1] : null,
                fence: /powershell|ps1/i.test(outputText) ? 'powershell' : null,
            });
            emit(`[FORGE] Code located in agent output via ${extracted.basis}.`);
            const lang = detected.language;

            const scriptName = scriptMatch ? scriptMatch[1] : deriveScriptName(plan.goal, lang);
            if (!detectedScriptNames.includes(scriptName)) detectedScriptNames.push(scriptName);

            emit(
                `[FORGE/STRIX MANDATORY GUARANTEE] Running Strix Security Audit & Syntax Verification on ${scriptName}...`,
            );
            const verifyResult = await verifyAndRepairCode({
                instruction: plan.goal,
                initialCode: scriptCode,
                language: lang,
                broadcastMsg,
            });

            // ADR-0006: state the ACTUAL verification strength achieved, in
            // the user-facing answer, every time. Previously verifyResult
            // carried runtimeVerified/verificationCaveat and neither was ever
            // surfaced — a user had no way to tell "executed in a sandbox and
            // passed" from "we only checked it parses". Those are very
            // different guarantees and must not read the same.
            const cr = verifyResult.crucibleResult || {};
            const tier =
                cr.assuranceTier ||
                (verifyResult.runtimeVerified ? GRADE.SANDBOX_EXECUTED : GRADE.STATIC_ONLY);
            const verificationLine =
                tier === GRADE.SANDBOX_EXECUTED
                    ? // "EXECUTED", not "VERIFIED". Running once without throwing is not
                      // evidence the code does what was asked — a script returning the
                      // wrong answer reaches this tier. The sentence now states what was
                      // observed and names what it does not cover, because this string is
                      // the whole basis on which the operator decides how far to trust the
                      // result. See the amendment to ADR-0008.
                      `\n\nVerification: SANDBOX-EXECUTED — syntax checked, pattern pre-filter passed, and the code really was executed in an isolated ${cr.method === 'windows_sandbox' ? 'Windows Sandbox VM' : 'container'} (no network, read-only filesystem, resource-limited). This confirms it RUNS; it is not a check that the output is correct.`
                    : `\n\nVerification: STATIC ONLY — NOT runtime-verified. Syntax and pattern checks passed, but the code was never executed in a sandbox. Reason: ${cr.reason || verifyResult.verificationCaveat || 'runtime verification unavailable'}`;

            if (!verifyResult.success || verifyResult.blockedByStrix) {
                // ── REPORT THE REAL REASON ───────────────────────────────
                // Every failure was previously announced as "Strix Security
                // Audit detected high-risk threats", including failures that
                // had nothing to do with security: exhausted syntax repair, a
                // model error, a malformed verification contract, or a
                // behavioural check.
                //
                // The result was a message that contradicted itself — telling
                // the user the pattern checks PASSED while claiming a security
                // block — and pointed them at a threat that did not exist.
                // A wrong diagnosis is worse than a vague one: it sends people
                // to inspect code that was never the problem.
                let cause, detail;
                if (verifyResult.blockedByStrix) {
                    cause = 'BLOCKED BY SECURITY PRE-FILTER';
                    detail = `A known-bad pattern was matched: ${verifyResult.message || 'see audit log'}`;
                } else if (verifyResult.blockedByContract) {
                    cause = 'BLOCKED BY VERIFICATION CONTRACT';
                    detail =
                        verifyResult.message ||
                        'The verification result was not well-formed, so the code cannot be reported as verified.';
                } else if (verifyResult.needsUserExtension) {
                    cause = 'NOT COMPLETED — automatic repair exhausted';
                    detail = `FORGE ran ${verifyResult.iterations || '?'} repair cycles without producing working code. This is a code-quality failure, not a security one.`;
                } else {
                    cause = 'NOT COMPLETED';
                    detail = verifyResult.message || 'Verification did not succeed; see the defect log.';
                }

                if (sink) sink.verification = verifyResult;
                emit(`[FORGE] ${scriptName}: ${cause} — ${detail}`);
                taskResults[task.id] +=
                    `\n\n[${cause}] ${scriptName} was not saved or executed. ${detail}${verificationLine}`;
            } else {
                emit(
                    `[FORGE GUARANTEE] Strix Audit PASSED cleanly. Persisting ${scriptName} to Automation Vault (vault/scripts/)...`,
                );
                if (sink) sink.verification = verifyResult;
                const saveRes = await toolRegistry.executeTool(
                    'save_script',
                    {
                        scriptName,
                        description: `Created for goal: ${plan.goal}`,
                        code: verifyResult.code,
                        // Hand over the measurement just taken. Without this,
                        // save_script's own vault-boundary check verifies the
                        // SAME code a second time — and on a Windows-only script
                        // the second run collides with the first run's VM, which
                        // is still open because CAIRN deliberately does not close
                        // it. Observed on A4: verification at 12:19:39–12:20:00,
                        // then again at 12:20:05–12:23:07, the second taking
                        // three minutes to conclude the sandbox was unavailable.
                        // The vault-boundary check exists to catch saves that
                        // arrived with NO verification, not to re-do this one.
                        __verification: verifyResult,
                    },
                    [],
                    broadcastMsg,
                );
                taskResults[task.id] += `\n\n[Vault Auto-Save Result]: ${saveRes}${verificationLine}`;
            }
        }
    }

    // 2. Auto-execute Strix audit if requested in goal but not yet present in task results
    const combinedResultsStr = JSON.stringify(taskResults);
    if (/strix|security audit|audit/i.test(plan.goal) && !combinedResultsStr.includes('Strix Audit')) {
        emit('[CAIRN SECURITY GUARANTEE] Executing Strix Adversarial Security Audit...');
        const targetScriptName = detectedScriptNames[0] || '';
        const strixRes = await toolRegistry.executeTool(
            'run_strix_audit',
            { scriptName: targetScriptName },
            [],
            broadcastMsg,
        );
        taskResults['strix_auto_audit'] =
            `[Strix Security Audit Result for ${targetScriptName || 'System'}]:\n${strixRes}`;
    }

    // 3. Auto-execute created script IF AND ONLY IF Strix Security Audit Passed
    const wasBlocked =
        /\[(BLOCKED BY|NOT COMPLETED)/.test(combinedResultsStr) ||
        combinedResultsStr.includes('SECURITY CONTRACT VIOLATION');

    // ── WHY SCRIPTS WERE NEVER EXECUTED ──────────────────────────────────
    // The gate was /run|execute|check|diagnostic|test|benchmark/ against the
    // goal text. "Monitor my system and tell me of any issues" matches NONE
    // of those words, so a script was generated, verified, saved — and then
    // silently never run. The user asked for monitoring and got a file.
    //
    // A hand-written keyword list cannot enumerate the ways people express
    // intent, and every word missing from it is an invisible failure. Worse,
    // the omission is undetectable from the outside: everything reports
    // success because saving the script WAS successful.
    //
    // Intent is now classified into three cases, and the CONTINUOUS case is
    // routed to a daemon rather than a one-shot run — a monitor invoked once
    // exits immediately, which is the defect the long-running acceptance
    // check exists to catch.
    const goalText = String(plan.goal || '').toLowerCase();
    const wantsContinuous =
        /\b(monitor|watch|alert|notify|continuous|ongoing|keep an eye|every \d+|periodically|in the background|daemon)\b/.test(
            goalText,
        );
    const wantsOneShot =
        /\b(run|execute|check|diagnos\w*|test|benchmark|report|scan|analyse|analyze|show me)\b/.test(
            goalText,
        );
    // Creating a script with no stated purpose beyond creation is the only
    // case where NOT running it is right.
    const createOnly =
        /\b(just )?(create|write|generate|draft)\b/.test(goalText) && !wantsContinuous && !wantsOneShot;

    if (detectedScriptNames.length > 0 && !wasBlocked && !createOnly) {
        for (const targetScript of detectedScriptNames) {
            if (wantsContinuous) {
                emit(
                    `[FORGE] Goal implies continuous operation — starting ${targetScript} as a background daemon.`,
                );
                const daemonRes = await toolRegistry.executeTool(
                    'run_daemon_script',
                    { scriptName: targetScript, persist: true },
                    [],
                    broadcastMsg,
                );
                taskResults[`auto_daemon_${targetScript}`] =
                    `[${targetScript} started as a persistent daemon]:\n${daemonRes}`;
            } else {
                emit(`[FORGE] Executing ${targetScript}...`);
                const execRes = await toolRegistry.executeTool(
                    'run_saved_script',
                    { scriptName: targetScript },
                    [],
                    broadcastMsg,
                );
                taskResults[`auto_exec_${targetScript}`] = `[${targetScript} execution output]:\n${execRes}`;
            }
        }
    } else if (detectedScriptNames.length > 0 && !wasBlocked && createOnly) {
        // State the decision rather than leaving silence to be interpreted.
        taskResults['exec_note'] =
            `[Not executed] ${detectedScriptNames.join(', ')} was created and saved but not run, because the request asked only for it to be written. Ask me to run it when you are ready.`;
    }

    emit('All tasks complete. Synthesising final response...');
    if (broadcastMsg) broadcastMsg({ type: 'plan_done', results: taskResults });

    // Gag the report writer whenever FORGE measured something on this plan.
    //
    // The synthesiser on the orchestrator's own routes has been gagged for a
    // while; this writer was not, and it is the one that produced "Final
    // Assurance Grade: A", "Health Status: Green", "STRIX Audit Verdict: PASSED
    // (Level: NONE)" and a services table taken from the host rather than the
    // sandbox — printed directly above a measured block that disagreed with all
    // of it. Two accounts of one run in one message is the shape this codebase
    // keeps producing, and the fix is always the same: whoever did not measure
    // it does not get to describe it.
    //
    // Conditional on a verification having happened, because the gag's premise —
    // "the system appends a verification block computed from the actual result"
    // — is only true when there is a result to append. Asserting it otherwise
    // would be CAIRN telling its own model something false about itself.
    const verificationRan = Boolean(sink && sink.verification);

    // Final synthesis using best local model
    const allOutputs = Object.entries(taskResults)
        .map(([k, val]) => `[Output ${k}]: ${val || 'No output'}`)
        .join('\n\n');
    const synthModel = getBestModelForCapability('reasoning');

    const synthPrompt = `You completed a task to achieve the user's goal: "${plan.goal}"

Execution outputs:
${allOutputs}

STRICT CONSTRAINTS & ENTERPRISE GUARDRAILS:
1. Synthesize a clean, professional, final answer presenting the REAL execution results from the outputs above.
2. DO NOT output internal monologues, draft thought processes (e.g. "Wait, I see the issue", "Let me re-correct it"), or raw JSON objects.
3. Present the health report and audit findings directly using markdown headers, tables, and bullet points. Never reply with raw JSON.${HOUSE_STYLE_RULE}${verificationRan ? codeVerificationGag() : noExecutionEvidenceGag()}`;

    let finalResponse = await runLocalModel(synthModel, [{ role: 'user', content: synthPrompt }]);

    if (typeof finalResponse === 'string') {
        finalResponse = finalResponse
            .replace(/<think>[\s\S]*?<\/think>/gi, '')
            .replace(/```json\s*\{[\s\S]*?\}\s*```/gi, (match) => {
                try {
                    const parsed = JSON.parse(match.replace(/```json|```/gi, '').trim());
                    if (parsed.result) {
                        return Object.entries(parsed.result)
                            .map(([k, v]) => `- ${k}: ${v}`)
                            .join('\n');
                    }
                } catch {}
                return '';
            })
            .replace(
                /(?:Wait, I see the issue|Let me re-correct it|To solve this problem[\s\S]*?JSON command:)/gi,
                '',
            )
            .trim();
    }

    if (
        !finalResponse ||
        finalResponse.length < 30 ||
        finalResponse.includes('Execution complete. Findings processed.')
    ) {
        let cleanReport = `### CAIRN ETP Execution Summary\n\n`;
        for (const [key, val] of Object.entries(taskResults)) {
            if (!val) continue;
            const cleanVal = typeof val === 'string' ? val.trim() : JSON.stringify(val, null, 2);
            cleanReport += `#### ${key}\n\`\`\`\n${cleanVal}\n\`\`\`\n\n`;
        }
        finalResponse = cleanReport.trim();
    }

    return finalResponse || 'Execution complete. All findings verified.';
}
