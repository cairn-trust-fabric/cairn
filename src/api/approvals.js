/**
 * approvals.js
 * ------------
 * Shared approval management for tool execution and system commands.
 */

import { getPersona } from '../config/personas.js';
import { logAudit } from '../utils/audit.js';
import { currentCall, recordHumanDecision } from '../trust/callRecord.js';

const pendingApprovals = new Map();

/**
 * The only answers an approval prompt can give. Everything else is a denial.
 *
 * ── AN ANSWER THIS CANNOT READ WAS RECORDED AS "USER APPROVED" ─────────────
 * Found 2026-09-21 while evidencing the register row "A human approval decision
 * is recorded, not just the gate's allow". The socket route passes
 * `msg.decision` straight here, unvalidated, and this compared it only against
 * 'deny' -- so 'reject', 'no', 'Deny' or 'cancel' resolved as an approval, the
 * tool ran, and the audit log said a human had approved it. The gate failed
 * OPEN on input it did not recognise, and the record of the human's decision was
 * false in exactly the direction that matters.
 *
 * The shipped UI sends only these three strings, so no operator's refusal was
 * ever turned into an approval. The exposure was any other client of the local
 * socket, and any future change to the buttons.
 */
const DECISIONS = new Set(['approve', 'approve_always', 'deny']);

/**
 * Called by the API server when the user responds to an approval request.
 * @param {string} requestId   - The approval request ID
 * @param {string} rawDecision - 'approve' | 'approve_always' | 'deny'; anything else denies
 */
export function resolveApproval(requestId, rawDecision) {
    const pending = pendingApprovals.get(requestId);
    if (pending) {
        const recognised = typeof rawDecision === 'string' && DECISIONS.has(rawDecision);
        const decision = recognised ? rawDecision : 'deny';
        // ── THE TIMER IS CANCELLED, NOT LEFT TO FIRE HARMLESSLY ─────────────
        // It used to be left running. The auto-deny it carries is a no-op once
        // the entry is gone, so the behaviour was correct and the handle was
        // still live for up to five minutes — every approval in CAIRN left one
        // behind. In a server process that holds an HTTP listener anyway it
        // changed nothing visible; under Jest it is a worker that will not exit,
        // which is what `--forceExit` was hiding, and a killed worker loses its
        // coverage fragment. See docs/NEXT-BUILD-PLAN.md A6.
        if (pending.timer) clearTimeout(pending.timer);
        // ── THIS WAS THE ONLY OUTCOME OF AN APPROVAL THAT WAS NEVER AUDITED ──
        // GOVERNANCE_ALLOW is logged when the policy gate clears a tool. What
        // the operator then actually decided — approve, approve-always, or
        // deny — was never written anywhere. `vault/audit.jsonl` showed the
        // gate's yes and then silence, for every approval this shipped with,
        // including the ones the operator correctly clicked through: a "Trust
        // Fabric" whose own ledger cannot say what a human decided.
        // An unrecognised answer is NOT recorded as the user denying: nobody
        // pressed deny. It is recorded as what happened -- an answer that could
        // not be read, refused because of that.
        const received = recognised ? null : String(rawDecision).slice(0, 40);
        logAudit(
            pending.sessionId,
            'CAIRN',
            decision === 'deny' ? 'GOVERNANCE_DENY' : 'GOVERNANCE_ALLOW',
            recognised
                ? `User ${decision === 'deny' ? 'denied' : decision === 'approve_always' ? 'approved (always)' : 'approved'} '${pending.toolName}': ${pending.description}`
                : `Approval response for '${pending.toolName}' was not a recognised answer (${JSON.stringify(received)}); ` +
                      `denied rather than read as consent.`,
            recognised
                ? { toolName: pending.toolName, decision, requestId }
                : {
                      toolName: pending.toolName,
                      decision,
                      requestId,
                      reason: 'unrecognised_decision',
                      received,
                  },
        );
        pending.resolve({ decision, how: recognised ? 'user' : 'unrecognised_decision' });
        pendingApprovals.delete(requestId);
    }
}

/**
 * How many approvals are still outstanding.
 *
 * Exported for the open-handle assertions in `tests/approval_timers.test.js`.
 * A count is the whole surface deliberately: exposing the pending map itself
 * would let a caller resolve an approval without going through
 * `resolveApproval`, which is the one place the timer is cancelled.
 */
export function pendingApprovalCount() {
    return pendingApprovals.size;
}

/**
 * Does this command string run git? Matched as a word at the start of the
 * command or after a separator, so `git status` and `cd x; git log` match and
 * `digit` or a path containing "git" does not.
 */
const RUNS_GIT = /(?:^|[;&|(]\s*|\s)git(?:\.exe)?(?=\s|$)/i;

/**
 * What the operator is told about a git command, beside the command itself.
 * Every host route runs git with repository-configured execution switched off
 * (GIT_HARDENING in src/security/childEnv.js); saying so is part of what they
 * are approving. The limits are stated with it, so the line is not read as more
 * than it is.
 */
export const GIT_APPROVAL_NOTE =
    'Repository-configured programs are switched off for git here (hooks, fsmonitor, ' +
    'sshCommand, ext:: transports); filter, diff and credential-helper programs are not.';

function buildApprovalDescription(toolName, args) {
    if (typeof args === 'string') {
        const base = `${toolName}("${args.slice(0, 100)}")`;
        return RUNS_GIT.test(args) ? `${base}. ${GIT_APPROVAL_NOTE}` : base;
    }
    const argSummary = Object.entries(args || {})
        .map(([k, v]) => `${k}: "${String(v).slice(0, 80)}"`)
        .join(', ');
    return `${toolName}(${argSummary})`;
}

/**
 * Request user approval before running a tool or command.
 * Returns a promise that resolves when the user responds.
 *
 * @param {string} toolName     - Name of the tool requesting approval
 * @param {object|string} args    - Arguments that will be passed to the tool
 * @param {string} taskId       - Task ID for UI context (optional)
 * @param {string} agentRole    - Agent role requesting the action
 * @param {function} broadcastMsg - WebSocket broadcast fn
 * @param {string} [sessionId]  - Conversation/trace id, for the audit entry below.
 *   Falls back to `taskId` when a caller does not have one to hand, so every
 *   decision is still attributable to something rather than logged under no
 *   identifier at all.
 * @returns {Promise<string>} 'approve' | 'approve_always' | 'deny'
 */
/**
 * Is there anyone who could actually answer an approval prompt?
 *
 * ── A BROADCAST FUNCTION IS NOT AN AUDIENCE ─────────────────────────────────
 * The guard below already denied immediately when there was no channel to ask on.
 * It checked whether `broadcastMsg` was a FUNCTION — and `broadcastWs` is always a
 * function. It iterates `wss.clients` and, with nobody connected, sends to nobody
 * and returns quietly. So a request over the HTTP API with no UI attached looked
 * exactly like one with an operator watching.
 *
 * Measured 2026-08-30: "tell me my latest downloads" routed to `run_daemon_script`,
 * raised a prompt no one could see, and sat for EXACTLY FIVE MINUTES before
 * auto-denying. That is the whole of the 240s timeout the handover had been
 * calling a latency problem — the turn was not slow, it was waiting for a click.
 *
 * This is the difference between CAIRN being usable over its API and not. Scheduled
 * tasks, daemons, CI and every headless integration hit it on the first tool that
 * needs approval.
 *
 * Deny is the same verdict the timeout reaches. Reaching it in milliseconds, with a
 * reason that names the cause, is the honest version.
 */
export function hasApprovalAudience() {
    const clients = global.wss?.clients;
    // ── ABSENCE OF EVIDENCE IS NOT EVIDENCE OF ABSENCE ──────────────────────
    // No socket server at all means CAIRN CANNOT ESTABLISH who is listening — an
    // embedded caller, a test, some future transport. It does not mean nobody is.
    // Returning false here denied approvals that a person was sitting ready to
    // give, and two existing suites caught it immediately.
    //
    // So this reports "no audience" only on POSITIVE evidence: a socket server
    // exists, and it has no live client. That is the same conservative rule the
    // argument contract and the effect guard follow — act on what is established,
    // never on what merely was not found.
    if (!clients) return true;
    for (const c of clients) if (c.readyState === 1) return true;
    return false;
}

export async function requestApproval(toolName, args, taskId, agentRole, broadcastMsg, sessionId = null) {
    const requestId = `approval_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const activeSessionId = sessionId || taskId || 'approval-system';
    const description = buildApprovalDescription(toolName, args);

    // ── NO CHANNEL TO ASK ON MEANS DENY NOW, NOT IN FIVE MINUTES ─────────────
    // Without a broadcast channel the approval prompt is never rendered, so
    // nobody can possibly answer it. The request would still sit on the 5-minute
    // timeout and then auto-deny — reaching the same verdict, but only after
    // stalling the caller for five minutes with no visible reason.
    //
    // That matters in exactly the contexts that have no UI attached: scheduled
    // tasks, daemons and direct API calls. A background job that appears to hang
    // is diagnosed as a deadlock, not as a governance decision, and the real
    // cause is invisible because no prompt was ever displayed.
    //
    // Denying immediately is the same security answer, delivered honestly and at
    // the point where it can be explained.
    const noChannel = typeof broadcastMsg !== 'function';
    const noListener = !noChannel && !hasApprovalAudience();
    if (noChannel || noListener) {
        const why = noChannel
            ? 'there is no channel to ask on'
            : 'no client is connected to display the prompt';
        console.warn(`[APPROVAL] '${toolName}' requires approval but ${why}. Denied immediately.`);
        logAudit(
            activeSessionId,
            'CAIRN',
            'GOVERNANCE_DENY',
            `'${toolName}' required approval but ${why}; denied automatically rather than waiting ` +
                `five minutes for an answer that cannot arrive.`,
            { toolName, requestId, reason: noChannel ? 'no_channel' : 'no_listener' },
        );
        await recordHumanDecision({
            toolName,
            decision: 'deny',
            how: noChannel ? 'no_channel' : 'no_listener',
            sessionId: activeSessionId,
            requestId,
        });
        return 'deny';
    }

    const answer = await new Promise((resolve) => {
        const entry = { resolve, timer: null, toolName, description, sessionId: activeSessionId };
        pendingApprovals.set(requestId, entry);

        const persona = getPersona(agentRole);

        if (broadcastMsg) {
            broadcastMsg({
                type: 'approval_required',
                requestId,
                taskId: taskId || 'native_exec',
                agent: agentRole, // raw internal role — unchanged, for anything that depends on the exact string
                persona: persona.name, // display-only — this is what the UI should actually show the user
                // The outside agent that asked, by the name it gave. Null when CAIRN itself did.
                outsideAgent: currentCall()?.client ?? null,
                toolName,
                args,
                message: `${persona.name} wants to run: ${toolName}`,
                description,
            });
        }

        // 5 minute timeout — deny automatically if user doesn't respond
        entry.timer = setTimeout(
            () => {
                if (pendingApprovals.has(requestId)) {
                    pendingApprovals.delete(requestId);
                    // Same reasoning as the resolved-decision log above: a timeout
                    // IS a decision (deny), reached without a click, and it must
                    // leave the same kind of trace a click would — otherwise this
                    // is the one outcome that is systematically invisible, and it
                    // is the one an operator is most likely to misread as "I
                    // approved it and CAIRN ignored me" rather than "nobody
                    // answered in five minutes."
                    logAudit(
                        activeSessionId,
                        'CAIRN',
                        'GOVERNANCE_DENY',
                        `Approval for '${toolName}' timed out after 5 minutes with no response; denied automatically.`,
                        { toolName, requestId, reason: 'timeout' },
                    );
                    resolve({ decision: 'deny', how: 'timeout' });
                }
            },
            5 * 60 * 1000,
        );

        // ── AN UNANSWERED APPROVAL MUST NOT KEEP THE PROCESS ALIVE ──────────
        // `unref` does not change the verdict for anyone who is waiting: while a
        // caller is awaiting this promise the event loop has work regardless, so
        // the auto-deny still fires. It only stops a pending approval being the
        // last reason a process stays up — a process with nothing else to do has
        // nobody left to show the prompt to, and holding it open for five
        // minutes to auto-deny into an empty room helps no one.
        //
        // `unref` is absent on some timer shims, so it is called defensively.
        entry.timer?.unref?.();
    });
    // Awaited before the caller learns the answer, so the chain never shows an
    // outcome ahead of the approval that led to it.
    await recordHumanDecision({ toolName, ...answer, sessionId: activeSessionId, requestId });
    return answer.decision;
}
