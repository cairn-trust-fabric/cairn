/**
 * src/orchestrator/vaultScriptContext.js
 * ---------------------------------------
 * If the operator names a script that is sitting in their own vault, put it in
 * front of the model.
 *
 * ─── THE DEFECT THIS CLOSES, OBSERVED 2026-08-20 ────────────────────────────
 *
 * On a packaged 2.3.0 build, with `sandbox_probe.ps1` present in the vault:
 *
 *     Operator:  Explain what sandbox_probe.ps1 does and when I would run it
 *     CAIRN:     I cannot provide details about specific scripts in your
 *                automation vault without access to that system. Please ensure
 *                you follow your usual procedures for accessing and managing
 *                such scripts securely.
 *
 * The file was three directories away, readable, and listed in the index the
 * ROUTER is given. The answering model was told, in its own system prompt, that
 * it has an "Automation Vault: Save and re-use PowerShell/Node.js scripts" — and
 * was handed nothing from it. So it did the only thing left and refused on
 * grounds of access it actually had.
 *
 * This is §25's pattern exactly — *the invitation that had no handler*. The
 * product advertises a capability in the prompt, the request arrives, and there
 * is no path from the request to the thing. It is also the second rule in
 * CONDUCT_RULES pointed at the product itself: telling the operator to follow
 * their usual procedures for reading a file CAIRN can read is the "describe it,
 * do not do it" failure with a security costume on.
 *
 * ─── WHY THIS IS NOT A ROUTING FIX ──────────────────────────────────────────
 *
 * The obvious repair is to teach the router to send "explain this script" to a
 * read action. That was rejected. Routing is a model decision and is not
 * deterministic — Annex A.5 of the decision-test evidence records the same
 * prompt routing two different ways on two runs, and the whole §29 workstream
 * turns on not asking a model to behave when a mechanism can simply hold.
 *
 * So this runs BEFORE the answering model and does not care how the request was
 * routed: if the message names a file that exists in the vault, its contents are
 * in the context. A better router would make this fire less often. It would not
 * make it unnecessary.
 *
 * ─── WHERE THE CONTENTS MAY GO ──────────────────────────────────────────────
 *
 * On this machine. `egressGate`'s default policy separates `vault_index` — the
 * NAMES and DESCRIPTIONS of saved scripts, which the routing prompt sends to the
 * cloud router on every turn and which is ALLOWED at the cloud boundary — from
 * `vault_content`, the bodies, which is DENIED there. That separation is
 * deliberate and its reasoning is written out in egressGate.js: an index of
 * script names tells a provider what this machine automates; the bodies tell it
 * what is inside.
 *
 * Today the question does not arise, because answering is local: cloud is called
 * for routing, planning and repair, and `resolveBacking` has no caller. When a
 * cloud-backed answering pillar is dispatched (ADR-0010 Phase 3), this content
 * must be declared with `includesVaultContext: true` and the gate's verdict
 * honoured — including saying so plainly if it is a denial. A policy refusal
 * reported as a missing capability is the exact defect this module removed.
 *
 * ─── WHAT IT DELIBERATELY DOES NOT DO ───────────────────────────────────────
 *
 * It does not go looking. Only a script whose name appears in the operator's own
 * message is read — no fuzzy matching, no "closest script", no reading the whole
 * vault in case some of it is relevant. A helper that guessed which file was
 * meant would eventually explain the wrong one confidently, and a confidently
 * wrong explanation of a script the operator is about to run is worse than the
 * refusal it replaced.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

const SCRIPTS_DIR = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'scripts');

/**
 * Per script, so one large file cannot crowd out the conversation. Scripts in
 * this vault run to a few kilobytes; a file past this is truncated with the fact
 * stated in the block, never silently.
 */
/**
 * The heading that marks vault script BODIES in a system prompt.
 *
 * Exported because the egress classification on the cloud answering path has to
 * detect it — `promptCarriesVaultContent` in answeringBacking.js — and a second
 * copy of this string over there would keep matching right up until someone
 * improved the wording here. At that point vault content would be sent to a
 * frontier provider classified as if it were only an index, and the policy DENY
 * written for exactly this case would never fire. Silent, and on the egress path.
 */
export const VAULT_CONTENT_HEADING = "SCRIPTS FROM THIS OPERATOR'S AUTOMATION VAULT";

const MAX_CHARS_PER_SCRIPT = 8000;

/** At most this many, for the same reason. A message naming six scripts is rare. */
const MAX_SCRIPTS = 3;

/**
 * Which vault scripts does this message name?
 *
 * Matching is literal and case-insensitive, against the real directory listing —
 * so it cannot name a file that does not exist. Both `sandbox_probe.ps1` and a
 * bare `sandbox_probe` match, because operators write both and the extension is
 * not the interesting part of the question.
 *
 * The bare-stem match requires a word boundary, so a script called `fib.py` is
 * not dragged in by the word "fibonacci".
 */
export async function namedVaultScripts(userMessage) {
    const message = String(userMessage ?? '');
    if (!message.trim()) return [];

    let entries;
    try {
        entries = await fs.readdir(SCRIPTS_DIR(), { withFileTypes: true });
    } catch {
        return []; // no vault, nothing to offer — not an error
    }

    const lower = message.toLowerCase();
    const found = [];

    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        const stem = name.replace(/\.[^.]+$/, '');

        const named =
            lower.includes(name.toLowerCase()) ||
            (stem.length > 3 && new RegExp(`\\b${escapeRegExp(stem.toLowerCase())}\\b`).test(lower));
        if (!named) continue;

        try {
            const full = await fs.readFile(path.join(SCRIPTS_DIR(), name), 'utf8');
            found.push({
                name,
                bytes: Buffer.byteLength(full, 'utf8'),
                truncated: full.length > MAX_CHARS_PER_SCRIPT,
                content: full.slice(0, MAX_CHARS_PER_SCRIPT),
            });
        } catch (e) {
            // A named script that cannot be read is stated rather than skipped.
            // Silence here would reproduce the defect: the model would refuse and
            // nobody would know whether the file was absent or unreadable.
            found.push({ name, bytes: null, truncated: false, content: null, error: e.message });
        }

        if (found.length >= MAX_SCRIPTS) break;
    }

    return found;
}

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The scripts, rendered for a system prompt.
 *
 * Returns an empty string when nothing was named, so callers can append it
 * unconditionally.
 *
 * The instruction at the foot is short and specific. It is not the control —
 * having the file in the context is the control — but a model handed a file with
 * no framing has been known to describe it as an example rather than as the
 * operator's own.
 */
export function renderVaultScriptContext(scripts) {
    if (!scripts?.length) return '';

    const blocks = scripts.map((s) => {
        if (s.content === null) {
            return `--- ${s.name} — PRESENT IN THE VAULT BUT COULD NOT BE READ: ${s.error} ---`;
        }
        const note = s.truncated
            ? `\n--- truncated at ${MAX_CHARS_PER_SCRIPT} characters of ${s.bytes} bytes; say so if the answer depends on the rest ---`
            : '';
        return `--- ${s.name} (${s.bytes} bytes, verbatim from the vault) ---\n${s.content}${note}`;
    });

    return (
        `\n\n${VAULT_CONTENT_HEADING}\n` +
        `The operator's message named ${scripts.length === 1 ? 'this file' : 'these files'}, and ${
            scripts.length === 1 ? 'it is' : 'they are'
        } reproduced below exactly as stored on this machine. ` +
        `You have the contents. Answer from them.\n` +
        `Do not say you lack access to the vault, and do not tell the operator to open the file themselves — ` +
        `it is already in front of you. If the answer needs something not shown here, say which part is missing.\n\n` +
        blocks.join('\n\n')
    );
}

/** Convenience: find and render in one call. Returns '' when nothing was named. */
export async function vaultScriptContextFor(userMessage) {
    return renderVaultScriptContext(await namedVaultScripts(userMessage));
}
