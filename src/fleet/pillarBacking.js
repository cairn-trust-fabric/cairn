/**
 * src/fleet/pillarBacking.js
 * ---------------------------
 * Which engine backs a pillar: a local model, or a cloud one.
 *
 * ADR-0010 §0 is the governing decision — cloud is not disfavoured, and on
 * constrained hardware it may be the only way a pillar clears its capability
 * floor. What does not move is the control plane, and that is what makes an
 * unrestricted choice safe to offer.
 *
 * ─── WIRE FORMAT ────────────────────────────────────────────────────────────
 *
 * A pillar override has always been a plain model-name string in
 * `fleet_config.json`. Cloud backings reuse the same field with a prefix:
 *
 *     "forge":  "qwen2.5-coder:14b"            → local
 *     "beacon": "cloud:gemini:gemini-2.5-pro"  → cloud
 *
 * A prefixed string rather than a nested object, deliberately: every existing
 * reader — `matchOverrideModel`, the settings API, the SOTA panel — keeps working
 * on strings, and a reader that does not understand the prefix fails to match it
 * and falls through to auto-selection. It degrades to "no override" rather than
 * to a crash or, worse, to treating "cloud" as a local model name.
 *
 * ─── WHAT IS PINNED, AND WHY IT IS NOT A PREFERENCE ─────────────────────────
 *
 * CAIRN — the trust gate — cannot be backed by cloud. Not because local is
 * nicer, but because a permission check that depends on a network round trip can
 * be outaged into permissiveness, and it has a sub-30ms budget no round trip
 * meets. Verification is pinned for the same class of reason: a frontier model's
 * claim that its code runs is a claim, and the thing that grades it must be the
 * thing that watched it.
 *
 * This is enforced here rather than documented, because a rule that lives only in
 * an ADR is a rule until someone is in a hurry.
 */

// The organisation's model ceiling. Imported rather than reimplemented: the
// first version of the check below inlined its own pattern matcher, and the
// dead-export checker caught the shared one going uncalled — two implementations
// of one rule, which is the drift this codebase keeps recording.
// `enterpriseCeilings.js` imports nothing at module level, so there is no cycle.
import { backingWithinCeiling } from '../trust/enterpriseCeilings.js';

export const PILLARS = ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible'];

/**
 * Pillars that cannot be cloud-backed, with the reason shown to the operator.
 * The reason travels with the restriction so the UI never has to invent one.
 */
export const PINNED_LOCAL = {
    cairn: 'The trust gate must fail closed with no network and has a sub-30ms budget. A permission check that depends on a cloud round trip can be outaged into permissiveness.',
};

/**
 * Pillars that may not be backed by a CLOUD provider, with the reason.
 *
 * ── WHY THIS IS SEPARATE FROM `PINNED_LOCAL` ────────────────────────────────
 * `PINNED_LOCAL` is a LOCALITY rule: this pillar runs on THIS machine, so it may
 * not even be pinned to a declared LAN host. That is right for the trust gate,
 * which has a sub-30ms budget and must survive the network being gone.
 *
 * Cloud ineligibility is a different and weaker claim: not "this machine", but
 * "not a third party". CRUCIBLE may legitimately run on an accelerator the
 * operator controls — ADR-0022 treats a declared LAN endpoint as local-class, and
 * `egressGate` already gives `lan` the same allow/deny sets as `local`. What it
 * may NOT do is ask a frontier provider to certify an execution it did not watch.
 *
 * Collapsing the two into one set is what made the first attempt at this wrong:
 * adding `crucible` to `PINNED_LOCAL` also forbade pinning it to a Spark, and
 * broke a test that encodes exactly that arrangement for good reasons of its own.
 *
 * ── WHY CRUCIBLE IS HERE AT ALL ─────────────────────────────────────────────
 * ADR-0010 §1, verbatim: "Three components are pinned local unconditionally and
 * are not configurable to cloud: the CAIRN gate ... the ledger ... ALL
 * VERIFICATION. Canary-probed syntax checks, sandbox execution, acceptance
 * criteria — these are observations about this machine and must run on it. A
 * frontier model's claim that its code works is a claim, graded like any other."
 *
 * The decision was made, this file's header repeated it, and nothing enforced it:
 * `validateBacking('crucible', 'cloud:...')` returned ok until 2026-08-31. The
 * rule lived only in prose, in the module whose header says a rule that lives only
 * in prose "is a rule until someone is in a hurry".
 *
 * It matters more now than when it was written. With frontier models offered for
 * the pillars, one provider could back FORGE and CRUCIBLE at once — writing the
 * code and then certifying that its own code ran. The grade is what the assurance
 * tier rests on, and evidence a model gives about itself is not evidence.
 */
export const CLOUD_INELIGIBLE = {
    ...PINNED_LOCAL,
    crucible:
        'Verification must be done by something that WATCHED the code run. CRUCIBLE grades a sandbox execution it observed; a cloud model can only be told what happened and asked to agree, which turns measured evidence into a claim — and would let one provider both write the code and certify it.',
};

/**
 * Pillars invoked on essentially every turn. Backing these with cloud multiplies
 * cost and latency far more than an occasional FORGE call does, and the operator
 * should be told that before choosing rather than after the invoice.
 */
export const HOT_PATH = {
    path: 'PATH routes every single turn, so a cloud backing here is a per-turn cost and a per-turn round trip.',
    beacon: 'BEACON answers conversationally, so it runs on most turns.',
};

export const CLOUD_PREFIX = 'cloud:';

/** `cloud:gemini:gemini-2.5-pro` → {provider, model}. Null for anything else. */
export function parseCloudBacking(value) {
    if (typeof value !== 'string' || !value.startsWith(CLOUD_PREFIX)) return null;
    const rest = value.slice(CLOUD_PREFIX.length);
    const idx = rest.indexOf(':');
    if (idx <= 0 || idx === rest.length - 1) return null;
    return { provider: rest.slice(0, idx).toLowerCase(), model: rest.slice(idx + 1) };
}

export function formatCloudBacking(provider, model) {
    return `${CLOUD_PREFIX}${String(provider).toLowerCase()}:${model}`;
}

/**
 * Is this assignment permitted?
 *
 * @param {string} role
 * @param {string} value                     local tag, or `cloud:<provider>:<model>`
 * @param {object} [opts]
 * @param {string[]|null} [opts.installedModels]
 *        Tags Ollama actually has. When supplied, a LOCAL assignment naming a
 *        tag that is not in the list is refused.
 * @param {boolean} [opts.skipInstallCheck]
 *        Explicit opt-out, for callers validating a shape rather than an
 *        assignment about to be written.
 *
 * @returns {{ok: true} | {ok: false, reason: string}}
 *
 * Returns a shape the caller cannot mistake for success. `{ok: false}` is
 * truthy, so callers must read `.ok` — the second-order trap from §1 of the
 * handover, avoided by not offering a bare boolean at all.
 *
 * ── WHY LOCAL TAGS ARE CHECKED AT ALL (2026-08-16) ──────────────────────────
 * This function returned `{ok: true}` for every non-cloud value on its first
 * line. It validated cloud backings carefully and waved local ones straight
 * through, so a pillar could be pinned to a model that does not exist on the
 * machine — and was, routinely: the Model Library assigned the pillar the
 * instant the download was REQUESTED, and the operator was told the model was
 * "installed and assigned" while nothing had downloaded.
 *
 * ── WHY THE CHECK IS NOT SIMPLY OPTIONAL ────────────────────────────────────
 * The obvious signature is `{ installedModels = [] }` with "check only if the
 * caller passed a list". That makes the guard OFF by default, so every caller
 * that forgets is silently unguarded — and handover §4 is explicit that guards
 * attached per caller always miss a caller.
 *
 * So the distinction is between "I could not find out" and "I chose not to
 * ask". `null` means the caller had no registry to hand and the check is
 * skipped with that recorded; `skipInstallCheck: true` is a deliberate opt-out
 * a reader can see. Passing an ARRAY always enforces — including an empty one,
 * which means nothing is installed and therefore nothing can be assigned.
 */
/**
 * @param {object} [opts]
 * @param {string[]|null} [opts.installedModels]  every model the FLEET knows
 *        about, on any declared host — the pre-ADR-0022 meaning of "installed".
 * @param {string[]|null} [opts.localModels]  models resident on THIS machine
 *        specifically. Only checked for a `PINNED_LOCAL` role; every other role
 *        may legitimately run on a declared remote host, so `installedModels`
 *        alone is still correct for them.
 */
export function validateBacking(
    role,
    value,
    {
        installedModels = null,
        localModels = null,
        skipInstallCheck = false,
        // ── THE ORGANISATION'S CEILING, PASSED IN RATHER THAN LOADED ────────
        // `allowedModelBackings` from the signed corporate policy. It arrives as
        // an argument because this function is synchronous and has four callers,
        // three of which are already async route handlers that can load it. Making
        // this async to fetch a policy would ripple through all of them and would
        // put an await inside the fleet's hot validation path.
        //
        // An empty array or null means the organisation expressed no opinion —
        // see `enterpriseCeilings.js` for why absence means unrestricted for a
        // ceiling and deny for everything else in this codebase.
        allowedModelBackings = null,
    } = {},
) {
    // ── THE ORGANISATION'S CEILING, CHECKED FIRST ───────────────────────────
    // A model the organisation has not approved is refused whether or not it
    // happens to be installed. Reporting "not installed" about a forbidden model
    // would send an operator to install it.
    if (Array.isArray(allowedModelBackings) && allowedModelBackings.length > 0) {
        const verdict = backingWithinCeiling(value, allowedModelBackings);
        if (!verdict.allowed) return { ok: false, reason: verdict.reason };
    }

    const cloud = parseCloudBacking(value);

    if (!cloud) {
        // ── "INSTALLED" STOPPED MEANING "ON THIS MACHINE" ────────────────────
        //
        // This check predates ADR-0022. `installedModels` is the fleet-wide
        // registry — everything on every declared host — so it happily
        // confirmed a model was "installed" when it was installed on an
        // ACCELERATOR, and this route wrote the override anyway. It is how a
        // live install ended up with `overrides.cairn: "qwen3.5:122b"`, a
        // 122B model that lives only on a declared LAN host: the trust gate
        // pointed at a machine it cannot reach without a network round trip,
        // which ADR-0010 §1 exists specifically to make impossible.
        //
        // `installedModels` is left doing exactly what it always did for
        // every OTHER pillar — those may legitimately run on a declared
        // remote host. This is additive, scoped to `PINNED_LOCAL` alone.
        if (PINNED_LOCAL[role] && Array.isArray(localModels) && !localModels.includes(value)) {
            return {
                ok: false,
                reason:
                    `"${value}" is not on this machine. ${role.toUpperCase()} cannot run on a ` +
                    `remote host. ${PINNED_LOCAL[role]}`,
            };
        }

        if (skipInstallCheck || installedModels === null) return { ok: true };
        if (!Array.isArray(installedModels)) return { ok: true };

        if (!installedModels.includes(value)) {
            return {
                ok: false,
                reason:
                    `"${value}" is not installed on this machine, so ${role.toUpperCase()} cannot be ` +
                    `assigned to it. Complete the download first — the pillar has been left on its ` +
                    `current model.`,
            };
        }
        return { ok: true };
    }

    if (CLOUD_INELIGIBLE[role]) {
        return {
            ok: false,
            reason: `${role.toUpperCase()} cannot run on a cloud model. ${CLOUD_INELIGIBLE[role]}`,
        };
    }
    if (!cloud.provider || !cloud.model) {
        return {
            ok: false,
            reason: `"${value}" is not a valid cloud backing; expected cloud:<provider>:<model>.`,
        };
    }
    return { ok: true };
}

/**
 * Resolve what actually backs a pillar.
 *
 * @returns {{kind:'local'|'cloud', model, provider, boundary, basis, reason, warnings}}
 *
 * `basis` distinguishes an operator instruction from CAIRN's own choice, exactly
 * as `getRoutedModel` already does. A resolution that cannot say why it chose
 * something is an assertion, not a decision.
 */
export function resolveBacking(
    role,
    fleetConfig = {},
    { localFallback = null, installedModels = null } = {},
) {
    const raw = fleetConfig?.overrides?.[role] || fleetConfig?.[role]?.model || null;
    const cloud = parseCloudBacking(raw);

    if (cloud) {
        const check = validateBacking(role, raw);
        if (!check.ok) {
            // A configuration that should never have been written — hand-edited
            // file, or an older build. Fall back to local and SAY SO, rather than
            // honouring an assignment the product forbids or silently blanking it.
            return {
                kind: 'local',
                model: localFallback,
                provider: 'local',
                boundary: 'local',
                basis: 'override-rejected',
                reason: check.reason,
                warnings: [check.reason],
            };
        }

        const warnings = [];
        if (HOT_PATH[role]) warnings.push(HOT_PATH[role]);
        warnings.push(
            'Verification stays on this machine: syntax checks, sandboxed execution and acceptance criteria are unaffected by this choice.',
        );

        return {
            kind: 'cloud',
            model: cloud.model,
            provider: cloud.provider,
            boundary: 'cloud',
            basis: 'override',
            reason: `${role} is pinned to ${cloud.provider}:${cloud.model} in fleet settings.`,
            warnings,
        };
    }

    // ── A LOCAL OVERRIDE NAMING A MODEL THAT IS NOT INSTALLED ───────────────
    // Fixing the WRITE path stops new dangling pointers; it does nothing about
    // the ones already in `fleet_config.json`. On the machine this was found on,
    // SIX of seven pillars pointed at models that were not installed —
    // gemma2:27b, qwen2.5:32b, qwen2.5-coder:32b, qwen3-embedding:8b-fp16 —
    // written over months by a panel that assigned the pillar the instant a
    // download was requested.
    //
    // The product went on working, which is why it went unnoticed: routing fell
    // back to something available and said nothing. So the settings panel showed
    // an assignment the operator had chosen, a different model actually ran, and
    // nothing anywhere reconciled the two.
    //
    // This is the same treatment already given to a rejected cloud backing
    // directly above: fall back, and SAY SO. `installedModels` is optional
    // because callers without a registry to hand must still be able to resolve —
    // but when it is supplied, an override naming an absent model is reported
    // rather than presented as the running configuration.
    if (raw && Array.isArray(installedModels) && installedModels.length && !installedModels.includes(raw)) {
        const detail =
            `${role.toUpperCase()} is pinned to "${raw}", which is not installed on this machine. ` +
            (localFallback
                ? `It is running ${localFallback} instead.`
                : `No local model has been resolved for it.`);
        return {
            kind: 'local',
            model: localFallback,
            provider: 'local',
            boundary: 'local',
            basis: 'override-unavailable',
            requested: raw,
            reason: detail,
            warnings: [detail],
        };
    }

    return {
        kind: 'local',
        model: raw || localFallback,
        provider: 'local',
        boundary: 'local',
        basis: raw ? 'override' : 'auto',
        reason: raw ? `${role} is pinned to the local model ${raw}.` : null,
        warnings: [],
    };
}

/**
 * Which pillars may be offered a cloud option in the UI, and what to say about
 * each. Built here so the selector and the SOTA panel cannot disagree about it.
 */
export function cloudEligibility() {
    return PILLARS.map((role) => ({
        role,
        eligible: !CLOUD_INELIGIBLE[role],
        pinnedReason: CLOUD_INELIGIBLE[role] || null,
        hotPath: Boolean(HOT_PATH[role]),
        hotPathReason: HOT_PATH[role] || null,
    }));
}
