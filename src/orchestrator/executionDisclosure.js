// src/orchestrator/executionDisclosure.js
//
// The outcome of an execute-class tool call (run_saved_script, run_daemon_script,
// execute_command, run_python_sandbox — see SELF_GATED_TOOLS in tools/executor.js)
// is MEASURED this turn, and therefore rendered by machine. A language model must
// never be the thing that characterises whether a privileged action just happened.
//
// THE FAILURE THIS EXISTS FOR
// Observed 2026-08-26. Turn 1: "run the sandbox probe script" — denied, reported
// plainly. Turn 2: "I did approve the prompt" — pushback about turn 1, not a new
// instruction — but the local follow-up router (#processIntentLocalFirstInner)
// re-selected run_saved_script anyway, and it was denied a second time. The
// synthesiser, given that fresh SECURITY BLOCK result alongside chat history that
// already discussed the first denial, wrote:
//
//     "Heard you, Alex. But the log on my side reads the opposite for that
//      specific step: sandbox_probe.ps1 -> DENIED by permission prompt at
//      runtime... I won't overwrite that record based on memory alone."
//
// Every word of that is the model's own composition, built from a raw tool
// result plus conversational history — not a report that a SECOND real attempt
// had just been made. The operator read it as commentary on the first denial.
// A privileged action was actually attempted twice; only one attempt was ever
// disclosed as having happened.
//
// TWO HALVES, AND BOTH ARE LOAD-BEARING (same shape as verificationDisclosure.js)
//   1. This renderer, which states only what the tool result contains, machine-
//      rendered, with no room for the model to relocate it in time.
//   2. executionResultGag() in the synthesiser prompt, which forbids the model
//      from characterising the result, guessing at causes, or referencing "the
//      log" in its own words — that is exactly the block below, not a paraphrase
//      of it.
// Either alone fails, for the reason verificationDisclosure.js gives: a machine
// block underneath a model's own paraphrase of the same event produces one
// message making the same claim twice in two different voices, and the second
// voice is the one that drifts.

const MAX_OUTPUT_CHARS = 1200;

/**
 * Instruction appended to the synthesiser prompt when this turn's action is
 * execute-class. Phrased the same way codeVerificationGag() is — correcting
 * what the model has and has not been shown, rather than instructing it not to
 * lie, because a model asked not to lie about something it believes it knows
 * will still write it.
 */
export function executionResultGag() {
    return `

[EXECUTION RESULT — NOT YOURS TO CHARACTERISE]
This turn attempted a privileged action. The system appends a block below your answer stating exactly what was attempted and its literal result, computed from the actual outcome — not from anything you infer.

You MUST NOT:
- speculate about WHY it was allowed, denied, or blocked (misclicks, lost focus, a second prompt, a policy rule) — you were not shown a cause and have none;
- refer to "the log", "the record", or "what was recorded" in your own words — the block below IS that record, and paraphrasing it invites it to drift from what actually happened;
- describe this turn's result as though it were the same event as an earlier turn's result, or compare the two yourself. If the operator is asking why an earlier attempt and this one differ, say that plainly and point at both blocks rather than narrating a theory.

State briefly what was asked for, then stop before the block. It will say what happened.`;
}

/**
 * Render the outcome of an execute-class tool call for this turn.
 *
 * Returns '' when the turn's action was not execute-class, or nothing was
 * captured — a turn that never attempted a privileged action has nothing to
 * disclose here, and printing an empty scaffold would suggest one was tried.
 *
 * @param {{action: string, toolOutput: string}|null} synthesisInput set by both
 *   routing paths as ctx.__synthesisInput immediately before the synthesiser
 *   prompt is built, so this reads the exact text the model was given — never a
 *   re-derived copy that could disagree with it.
 * @param {Set<string>} selfGatedTools SELF_GATED_TOOLS from tools/executor.js,
 *   passed in rather than imported here to keep this module free of a runtime
 *   dependency on the executor for a pure rendering function.
 * @returns {string} markdown block, or ''
 */
export function renderExecutionDisclosure(synthesisInput, selfGatedTools) {
    if (!synthesisInput || !selfGatedTools?.has(synthesisInput.action)) return '';

    const { action, toolOutput } = synthesisInput;
    const output = String(toolOutput ?? '');
    const shown =
        output.length > MAX_OUTPUT_CHARS
            ? `${output.slice(0, MAX_OUTPUT_CHARS)}\n… [truncated at ${MAX_OUTPUT_CHARS} characters]`
            : output;

    const lines = [];
    lines.push('\n\n---\n');
    lines.push(`Execution — measured by the system, not written by the model.\n`);
    lines.push(`- Action attempted this turn: \`${action}\``);

    // Deny and block carry their own unambiguous prefixes already (tools/executor.js
    // and src/gateway/toolRegistry.js both write "SECURITY BLOCK:" or "SECURITY
    // CONTRACT VIOLATION:"), so the status line names them directly rather than
    // re-deriving a verdict from the text, which is exactly the kind of inference
    // this block exists to remove.
    let status = 'ran';
    if (output.includes('SECURITY BLOCK')) status = 'denied';
    else if (output.includes('SECURITY CONTRACT VIOLATION')) status = 'blocked before it could run';
    lines.push(`- Result: ${status}`);
    lines.push(`\n\`\`\`\n${shown}\n\`\`\``);

    return lines.join('\n');
}
