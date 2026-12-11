// src/orchestrator/answeringBacking.js
//
// ADR-0010 Phase 3 — a cloud-backed answering pillar that actually dispatches.
//
// ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
// Frontier backing for a pillar was declared, validated, offered in the settings
// panel, and read by the privacy posture. It changed what CAIRN SAID and never
// which model answered, because `resolveBacking()` — the function that turns an
// override into a dispatch decision — had no caller. Both the orchestrator and
// vaultScriptContext.js said so in as many words:
//
//     "cloud is called for routing, planning and repair, and `resolveBacking`
//      has no caller. When a cloud-backed answering pillar is dispatched
//      (ADR-0010 Phase 3), this content must be declared with
//      `includesVaultContext: true` and the gate's verdict honoured."
//
// So an operator selecting gemini-2.5-pro for BEACON got a settings panel that
// agreed with them and a local model that answered. That is the ATLAS defect of
// §71.1 — "a number on a screen" — with a bigger blast radius, because the
// privacy card reports cloud pillars as active egress that was not happening.
//
// ── WHY ONE FUNCTION AND NOT A BRANCH AT EACH CALL SITE ─────────────────────
// There are three answering sites: the reply path on each of the two routes, and
// the synthesiser that turns tool output into prose. Three branches is how this
// codebase has produced the same defect three times in one week — the
// verification chain (§4), the routing self-correction (§14), and the
// self-administration guard sitting on the wrong side of a return (§76.3).
//
// So the dispatch decision is made here, once, and the call sites ask for an
// answer rather than choosing a model.
//
// ── AND THE EGRESS VERDICT IS HONOURED, NOT REPORTED AS AN OUTAGE ───────────
// The cloud policy DENIES `vault_content`. A turn that put script bodies in front
// of the answering model must declare it, and when the gate refuses, the operator
// is told that their policy refused it — not that the model was unavailable. A
// policy refusal reported as a missing capability is the precise defect
// vaultScriptContext.js was written to remove.

import { resolveBacking } from '../fleet/pillarBacking.js';
import { VAULT_CONTENT_HEADING } from './vaultScriptContext.js';

/**
 * Which engine should answer, and what must be disclosed about that choice?
 *
 * Pure: no I/O, no dispatch. Separated so the decision can be tested without a
 * network, a fleet, or an API key — and so a reader can see the whole rule at
 * once rather than inferring it from a call site.
 *
 * @param {string} pillar        the answering pillar, normally 'beacon'
 * @param {object} fleetConfig   the live fleet configuration
 * @param {string|null} localModel  what would have answered locally
 * @returns {{kind:'local'|'cloud', model, provider, boundary, warnings:string[], reason:string|null}}
 */
export function decideAnsweringEngine(pillar, fleetConfig, localModel, { isModelReachable = null } = {}) {
    const backing = resolveBacking(pillar, fleetConfig || {}, { localFallback: localModel });
    const chosen = backing.kind === 'cloud' ? backing.model : backing.model || localModel;

    // ── A PIN TO A MODEL NO REACHABLE HOST HOLDS IS NOT AN ASSIGNMENT ────────
    //
    // `resolveBacking` already refuses an override naming a model that is not
    // installed — but only when a caller hands it `installedModels`, and this
    // path never did. So a pillar pinned to a model that lives on a declared
    // host which is currently DOWN resolved to that model anyway, and the turn
    // died at dispatch with Ollama's own 404.
    //
    // Observed on a live machine, 2026-09-01: five of seven pillars pinned to
    // `qwen3.5:122b` / `qwen3.5:35b-a3b` on a DGX Spark whose SSH forward was
    // not up. `vault/fleet_config.json` still carried both models' benchmark
    // rows from when the Spark WAS reachable, so every check that asks "is this
    // a model we know about" said yes. The last audit record of the session is
    // `TURN_FAILED — Ollama returned status 404 for qwen3.5:122b`.
    //
    // That is the worst shape of failure this codebase names: the operator's
    // routing quality collapsed, turns produced no answer, and the audit trail
    // for those turns held one error line instead of a decision chain — so the
    // product looked broken in three unrelated ways at once, all from one cause.
    //
    // Reachability is asked of the caller rather than measured here, because
    // this function is pure by design and the live model index lives in the
    // fleet. When no predicate is supplied the behaviour is exactly as before.
    if (backing.kind !== 'cloud' && chosen && isModelReachable && !isModelReachable(chosen)) {
        const fellBackTo = localModel && localModel !== chosen ? localModel : null;
        const detail =
            `${String(pillar).toUpperCase()} is pinned to "${chosen}", which no reachable host is ` +
            `currently serving. ` +
            (fellBackTo
                ? `It is answering with ${fellBackTo} instead.`
                : `No reachable model could be resolved for it.`) +
            ` If that model lives on a declared host, that host is not responding — check it rather than ` +
            `re-pinning the pillar.`;

        return {
            kind: 'local',
            model: fellBackTo,
            provider: 'local',
            boundary: 'local',
            basis: 'pin-unreachable',
            requested: chosen,
            reason: detail,
            warnings: [...(backing.warnings || []), detail],
        };
    }

    return {
        kind: backing.kind,
        model: chosen,
        provider: backing.provider,
        boundary: backing.boundary,
        basis: backing.basis,
        reason: backing.reason || null,
        warnings: backing.warnings || [],
    };
}

/**
 * The sentence appended to an answer produced off this machine.
 *
 * ── WHY THE ANSWER SAYS SO AT ALL ───────────────────────────────────────────
 * ADR-0010 §2 makes egress "a governed, ledgered action", and the ledger already
 * records it. But an operator reading a reply is not reading the ledger, and the
 * whole product rests on them being able to tell where an answer came from. A
 * frontier answer that looks identical to a local one is the "zero exfiltration"
 * over-claim in a new place: true in the config, invisible in the moment.
 *
 * Deliberately ONE line and only on the cloud path. A disclosure that appears on
 * every turn is a disclosure nobody reads by the third day — the same argument
 * `resolveForPillar` makes about failover notices crying wolf.
 */
/**
 * The one line an operator gets when the model they PINNED is not the model that
 * answered.
 *
 * ── WHY THIS EXISTS AT ALL ─────────────────────────────────────────
 *
 * `resolveBacking` has produced a `warnings` array since it was written, and
 * **nothing in the orchestrator has ever read it.** A pillar silently answering
 * on a different model from the one the settings panel shows is the exact defect
 * that panel exists to prevent, and it is how five pinned pillars degraded on a
 * live machine for a whole session without one line saying so.
 *
 * Deliberately shaped like the retired-model notice rather than replacing the
 * answer: the operator still asked a question and still gets an answer. What
 * they also get is the fact that their configuration is not in force.
 */
export function renderDegradedPinNotice(decision) {
    const DEGRADED = new Set(['pin-unreachable', 'override-unavailable', 'override-rejected']);
    if (!DEGRADED.has(decision?.basis)) return '';
    return `

_${decision.reason}_`;
}

export function renderBackingDisclosure(decision) {
    if (decision.kind !== 'cloud') return '';
    return (
        `\n\n_Answered by ${decision.provider}:${decision.model}, not by a model on this machine. ` +
        `Governance, the decision ledger and all sandboxed verification stayed local._`
    );
}

/**
 * Was this turn's prompt carrying vault CONTENT rather than merely vault names?
 *
 * The distinction is `egressGate`'s and is load-bearing: an index of script names
 * tells a provider what this machine automates, the bodies tell it what is inside,
 * and the cloud policy allows the first and denies the second.
 *
 * Detected from the heading `vaultScriptContext` actually emits, rather than by
 * re-deriving which scripts were named — two readings of "did we include a script
 * body" would eventually disagree, and the one on the egress path is the one that
 * must not be wrong.
 *
 * The string is exported from there and imported here, so a change to the wording
 * cannot silently stop this matching. That failure would be invisible: content
 * would go out classified as if it were only an index, and the DENY that exists
 * for exactly this would never fire.
 */
export function promptCarriesVaultContent(systemPrompt) {
    return String(systemPrompt || '').includes(VAULT_CONTENT_HEADING);
}

/**
 * Chat messages in the shape the cloud adapter passes to every provider.
 *
 * The adapter's convention is Gemini-native `contents` — `{role, parts:[{text}]}`
 * — and each provider runner converts from there. Assistant turns are `model`,
 * which is Gemini's word for the same thing; sending `assistant` produces a
 * confusing API error rather than an obviously wrong answer, which is worse.
 *
 * Empty turns are dropped. A `parts: [{text: ''}]` entry is rejected by the API,
 * and an answering prompt assembled from a history with a blank turn in it is a
 * perfectly ordinary thing to have.
 */
export function toCloudContents(messages) {
    return (messages || [])
        .filter((m) => String(m?.content || '').trim())
        .map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: String(m.content) }],
        }));
}
