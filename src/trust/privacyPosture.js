/**
 * src/trust/privacyPosture.js
 * ----------------------------
 * What actually leaves this machine, stated from the live configuration.
 *
 * ─── THE STRING THIS REPLACES ────────────────────────────────────────────────
 *
 * `public/index.html` carried, as static markup:
 *
 *     Privacy: All reasoning stays local. Cloud only sees task descriptions.
 *
 * Eight lines above it the same panel printed `Orchestrator: gemini-3.6-flash`,
 * and six of seven pillars offered a cloud backing. `egressGate.js` states the
 * truth in its own header: `buildOrchestratorPrompt` sends the vault context —
 * script names and descriptions — plus the full user message to the cloud router
 * on EVERY turn. So the claim was false whenever a key was configured, which is
 * the default state of the product.
 *
 * A hand-written privacy claim is a claim about a configuration the author could
 * not see. This module derives it instead, which is the same rule the verification
 * disclosure runs on: whoever did not measure it does not get to describe it.
 *
 * ─── WHY THREE STATES AND NOT A BOOLEAN ──────────────────────────────────────
 *
 * "Is it private" has no answer. Three genuinely different things can be true:
 *
 *   local_only    — no cloud provider is configured. Nothing leaves.
 *   cloud_routing — a provider is configured, so the ROUTER sees the message and
 *                   the names of saved scripts every turn. Pillars still run here.
 *   cloud_pillars — one or more pillars run on the provider, which adds file and
 *                   memory content to what leaves.
 *
 * Collapsing those into one badge has to be wrong about two of them, and the
 * direction it fails in is the over-promising one. Same argument as
 * `describeVerificationCapability()` refusing a single "ready" flag.
 *
 * ─── THE INVARIANT ───────────────────────────────────────────────────────────
 *
 * One sentence is true in all three states and is the actual differentiator, so
 * it is returned separately rather than being mixed into the state text. It is
 * not aspirational: CAIRN is `PINNED_LOCAL` in `pillarBacking.js` for reasons
 * recorded there, and `resolveBacking` already attaches the same promise about
 * verification to every cloud backing it permits.
 *
 * ─── WHERE INFERENCE RUNS IS PART OF THE POSTURE (ADR-0022) ─────────────────
 *
 * This module derived everything from whether a CLOUD provider was configured,
 * and never consulted `OLLAMA_URL`. Local inference was assumed rather than
 * checked — which was true for as long as nobody could point it elsewhere, and
 * they always could: it is one environment variable, and it works.
 *
 * So with a LAN accelerator configured this module still said *"every pillar runs
 * on local models"* while every token crossed the network. **That is §56.13's
 * "zero exfiltration to cloud endpoints" defect in a new location** — in the
 * module written to prevent that exact class of over-claim. A capability moved
 * and a true sentence quietly stopped being true.
 *
 * Placement is now an input. `local_only` means what it says: no cloud provider,
 * AND inference on this machine. Inference on another host is a distinct state
 * rather than a footnote, because "nothing leaves this machine" and "nothing goes
 * to a cloud provider" are different promises and only one of them was ever being
 * made.
 */

import { PILLARS, parseCloudBacking, CLOUD_INELIGIBLE } from '../fleet/pillarBacking.js';

export const POSTURE = {
    LOCAL_ONLY: 'local_only',
    /**
     * No cloud provider, and inference runs on a host the operator declared
     * inside their own network — a workstation, an accelerator, or a container.
     *
     * ── WHY THIS IS NOT A DEGRADED "LOCAL_ONLY" ─────────────────────────────
     *
     * It is a first-class deployment, not a deviation. An organisation putting an
     * accelerator on its own network and pointing every workstation at it has not
     * given anything up: no third party is involved, the data stays inside a
     * boundary they control, and ADR-0010 §2/§8 already treats LAN as local for
     * POLICY. The disclosure exists because "nothing leaves this machine" and
     * "nothing leaves your network" are different sentences and only the second
     * is true — NOT because the arrangement is worse.
     *
     * The first version of this state was called `remote_inference` and its
     * headline read *"…not on this machine"*, which framed a supported and
     * valuable arrangement as a loss. Renamed and reworded 2026-08-24.
     */
    PRIVATE_INFERENCE: 'private_inference',
    CLOUD_ROUTING: 'cloud_routing',
    CLOUD_PILLARS: 'cloud_pillars',
};

/**
 * True in every state. Stated separately so a reader can find the guarantee
 * without having to work out which state they are in.
 */
export const INVARIANT =
    'Verification, sandboxed execution and the audit ledger always run on this machine and are never sent anywhere.';

/**
 * The invariant deliberately does NOT say inference runs here, and never did —
 * which is why it survives ADR-0022 unchanged. Verification, sandboxing and the
 * ledger are pinned local by ADR-0010 §1 and stay pinned however inference is
 * placed. That is the sentence a remote accelerator must not be allowed to
 * weaken, and it is worth stating that it was checked rather than assumed.
 */

/**
 * What the router sends, in the operator's words rather than the code's.
 *
 * Deliberately concrete. "Task descriptions" was the old wording and it was doing
 * a lot of work to avoid saying "your message".
 */
function routingDisclosure(provider, model) {
    const target = model ? `${provider} (${model})` : provider;
    return (
        `Routing runs on every turn. It sends your message, the conversation so far, ` +
        `and the names and descriptions of your saved scripts to ${target}.`
    );
}

/**
 * Derive the posture.
 *
 * Pure, and takes everything it needs as arguments so it can be tested against
 * constructed configurations rather than against whatever this machine happens to
 * be set to.
 *
 * @param {object}  input
 * @param {boolean} input.cloudKeyPresent  is a cloud credential configured at all
 * @param {string}  input.provider         'gemini' | 'openai' | 'anthropic'
 * @param {string}  input.model            the configured routing model
 * @param {object}  input.fleetConfig      vault/fleet_config.json
 * @returns {{state, headline, routing, pillars, invariant, details, cloudPillarCount}}
 */
export function derivePrivacyPosture({
    cloudKeyPresent = false,
    provider = null,
    model = null,
    fleetConfig = {},
    // ADR-0022. Injected rather than imported so this stays a pure function of its
    // inputs — the same reason `fleetConfig` is passed in. A default of "on this
    // machine" preserves every existing caller's behaviour exactly.
    inference = null,
} = {}) {
    const placement = inference || { offMachine: false };
    // Which pillars are actually pinned to a cloud model. Read through
    // `parseCloudBacking` rather than by string sniffing, so this and the fleet
    // panel cannot disagree about what "cloud-backed" means.
    const pillars = [];
    for (const role of PILLARS) {
        const raw = fleetConfig?.overrides?.[role] || fleetConfig?.[role]?.model || null;
        const cloud = parseCloudBacking(raw);
        // A cloud backing on a pinned-local pillar is refused at resolution time
        // (`validateBacking`), so it must not be reported as active here either —
        // reporting a rejected override as egress would frighten an operator about
        // something that is not happening.
        // CLOUD_INELIGIBLE, not PINNED_LOCAL. They were the same set until CRUCIBLE
        // was added to the second on 2026-08-31; reading the locality rule here
        // would report a cloud backing on CRUCIBLE as live egress when
        // `validateBacking` refuses it — frightening an operator about something
        // that is not happening, which is the exact failure this comment warns of.
        if (cloud && !CLOUD_INELIGIBLE[role]) {
            pillars.push({ role, provider: cloud.provider, model: cloud.model });
        }
    }

    // ── A CLOUD-BOUNDARY INFERENCE HOST IS A THIRD PARTY ────────────────────
    //
    // Corrected 2026-08-24. The first version lumped every off-machine endpoint
    // into one state, so an Ollama instance declared `cloud` — someone else's
    // hosted GPU — reported identically to an accelerator in the operator's own
    // rack. Those are not the same disclosure, and collapsing them fails in the
    // over-promising direction, which is the objection this module already makes
    // to a single privacy badge.
    const inferenceIsThirdParty = placement.offMachine && placement.boundary === 'cloud';

    if (!cloudKeyPresent && placement.offMachine && !inferenceIsThirdParty) {
        const where = placement.active?.label || placement.active?.url || 'another host';
        const boundary = placement.boundary || 'unknown';
        return {
            state: POSTURE.PRIVATE_INFERENCE,
            headline: `Reasoning runs on ${where}, inside your own network.`,
            routing: null,
            pillars: [],
            cloudPillarCount: 0,
            invariant: INVARIANT,
            inference: placement,
            details: [
                `No cloud provider is configured, and no third party is involved. Model inference runs on ` +
                    `${where} (${placement.active?.url ?? 'address not recorded'}), a ${boundary} endpoint — ` +
                    `a host on a network you control.`,
                placement.boundaryDeclared
                    ? 'Because you declared that boundary, the egress gate applies the same policy it applies ' +
                      'to this machine: conversation, file content and memory may go there, and secrets may not.'
                    : // A guess and a declaration must not read alike, even when the
                      // guess is almost certainly right.
                      `That boundary was INFERRED from the address rather than declared. CAIRN is guessing ` +
                      `this is a network you control. Declare it in vault/inferenceEndpoints.json to make it ` +
                      `a decision rather than a guess.`,
                'Conversation, file content and memory reach that host when a pillar runs there. Secrets never do — ' +
                    'the egress gate denies secret-like payloads at every boundary, including this machine.',
                INVARIANT,
            ],
        };
    }

    if (!cloudKeyPresent && inferenceIsThirdParty) {
        // No API key, and still a third party: the operator pointed inference at a
        // host they themselves classified as cloud. Reported as a cloud state
        // because that is what it is.
        const where = placement.active?.label || placement.active?.url || 'a third-party host';
        return {
            state: POSTURE.CLOUD_PILLARS,
            headline: `Reasoning runs on ${where}, which you declared as a third-party endpoint.`,
            routing: null,
            pillars: [],
            cloudPillarCount: 0,
            invariant: INVARIANT,
            inference: placement,
            details: [
                `Model inference runs on ${where} (${placement.active?.url ?? 'address not recorded'}). You ` +
                    `declared it a cloud endpoint, so the egress gate applies cloud policy: conversation and ` +
                    `the vault index may go there, file and vault CONTENT may not, and secrets never do.`,
                'No cloud API provider is configured, so routing itself stays here — but the model answering ' +
                    "every turn is running on somebody else's machine.",
                INVARIANT,
            ],
        };
    }

    if (!cloudKeyPresent) {
        return {
            state: POSTURE.LOCAL_ONLY,
            headline: 'Nothing leaves this machine.',
            routing: null,
            pillars: [],
            cloudPillarCount: 0,
            invariant: INVARIANT,
            inference: placement,
            details: [
                'No cloud provider is configured, and model inference runs on this machine, so routing, ' +
                    'conversation and every pillar run on local models.',
                // Stated even here. An operator who later pastes a key should not
                // discover the change in behaviour by accident.
                'Adding a cloud API key changes this: routing would then send your message to that provider on every turn.',
            ],
        };
    }

    const routing = routingDisclosure(provider || 'the configured provider', model);

    if (pillars.length === 0) {
        return {
            state: POSTURE.CLOUD_ROUTING,
            headline: `Routing uses ${provider || 'a cloud provider'}. All pillar reasoning stays on this machine.`,
            routing,
            pillars: [],
            cloudPillarCount: 0,
            invariant: INVARIANT,
            details: [
                routing,
                placement.offMachine
                    ? `Every pillar runs on an open-weight MODEL rather than the cloud provider — but inference ` +
                      `for those models runs on ${placement.active?.label || placement.active?.url}` +
                      `${inferenceIsThirdParty ? ', which you declared as a THIRD-PARTY endpoint' : ', a host inside your own network'}.`
                    : 'Every pillar — including conversation, governance, memory and code generation — runs on local models on this machine.',
                // ── THE ONE CASE THAT SENTENCE DID NOT COVER ────────────────
                // It read as an unqualified statement about memory, and there
                // was a path that contradicted it: if the local embedding model
                // is unavailable, `src/memory/rag.js` used to send the recall
                // query to the configured cloud provider without consulting the
                // egress gate at all. Found by adversarial audit 2026-08-21.
                //
                // The path is gated now and the gate's default refuses it, so
                // the disclosure states the refusal rather than the risk — but
                // it is stated, because "memory runs locally" and "memory runs
                // locally unless a component is down" are different promises and
                // the operator is entitled to the second one.
                // Phrased as what the gate DECIDES rather than as a guarantee.
                // Under the default cloud policy `memory` is on the ask list and
                // there is no channel to ask on during a background recall, so
                // the query is not sent — but an operator who edits that policy
                // to allow `memory` has changed the answer, and a sentence that
                // promised otherwise would be false on their machine.
                'Memory recall needs a local embedding model. If it is unavailable, the recall query goes to ' +
                    'the egress gate rather than to the cloud; under the default policy it is refused and ' +
                    'retrieval falls back to keyword matching on this machine.',
                'To stop routing egress entirely, remove the cloud API key in Cloud API Configuration.',
            ],
        };
    }

    return {
        state: POSTURE.CLOUD_PILLARS,
        headline: `Routing and ${pillars.length} pillar${pillars.length === 1 ? '' : 's'} use a cloud provider.`,
        routing,
        pillars,
        cloudPillarCount: pillars.length,
        invariant: INVARIANT,
        details: [
            routing,
            `These pillars run on a cloud model: ${pillars
                .map((p) => `${p.role.toUpperCase()} (${p.provider}:${p.model})`)
                .join(', ')}.`,
            // The category that pillar backing ADDS over routing. ADR-0010 §2 and
            // the egress gate's own default policy both treat these as distinct
            // content classes, and an operator choosing a cloud pillar is entitled
            // to know which new class starts moving.
            'A cloud-backed pillar is handed the working payload for its task, which can include file content and stored memory — more than routing alone sends.',
            // Added 2026-09-21. Until then recalled memory in that payload was
            // governed as ordinary conversation; it is now recognised as memory.
            'Stored memory in that payload is recognised by the egress gate, so your policy for memory decides whether it leaves. Under the default policy you are asked first.',
            'Setting a pillar back to a local model, or to Auto, stops that.',
        ],
    };
}
