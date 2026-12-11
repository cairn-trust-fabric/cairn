/**
 * src/fleet/pinAudit.js
 * ----------------------
 * At boot: does every pillar point at a model this machine can actually reach?
 *
 * ── WHY A LAUNCH CHECK AND NOT ONLY A PER-TURN ONE ──────────────────────────
 *
 * §99 made a pin to an unreachable model degrade at ANSWER time, with a notice.
 * That stops the crash, and it is the wrong place to find out.
 *
 * By then the operator has typed a question and waited. They learn their fleet is
 * misconfigured one pillar at a time, in the middle of doing something else, and
 * only for pillars a given turn happens to touch — so PATH answering badly and
 * FORGE answering badly read as two separate disappointments rather than one
 * configuration fact. On the machine this was built for, FIVE of seven pillars
 * were pinned to models that had not been reachable for days, and the operator's
 * report was "we have lost the routing accuracy" — a symptom three layers away
 * from the cause.
 *
 * The information exists at startup. `refreshModels()` has just enumerated every
 * declared host that answered. Comparing that against the pins is one pass over
 * seven strings, and it turns a slow drip of degraded turns into one statement
 * made once, before anything is asked.
 *
 * ── WHY IT FALLS BACK RATHER THAN STOPPING TO ASK ───────────────────────────
 *
 * A deliberate choice, and the argument against it is real: a fallback nobody
 * notices is how this situation persisted for days. But refusing to start until
 * an operator resolves it is worse, for a specific reason — CAIRN is also
 * deployed headless, serving browser clients, where there is nobody at the
 * console to answer. Blocking startup on a configuration question would turn a
 * degraded fleet into a dead one, at the exact moment its users need it most.
 *
 * So: fall back so the product works, and make the disclosure impossible to miss
 * and PERSISTENT rather than a line that scrolls past. The failure mode being
 * avoided is silence, not fallback.
 *
 * This module decides nothing about dispatch. It reports, and the caller records
 * and surfaces. Pure, so the whole rule is readable in one place and testable
 * without a fleet, a network, or a running server.
 */

/** The seven pillars, in the order an operator sees them. */
export const PILLAR_ROLES = ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible'];

/**
 * Which model is this role pinned to, if any?
 *
 * Mirrors `resolveBacking`'s precedence exactly — an `overrides` entry outranks a
 * `<role>.model` pin — because two readings of "what is this pillar set to" would
 * eventually disagree, and the one the operator sees in Settings is this one.
 */
export function pinnedModelFor(role, fleetConfig = {}) {
    return fleetConfig?.overrides?.[role] || fleetConfig?.[role]?.model || null;
}

/**
 * Audit every pillar pin against what is actually dispatchable.
 *
 * @param {object} fleetConfig
 * @param {(model:string)=>boolean} isDispatchable
 *        Can the fleet SEND to this model right now? Not "is it known" — that is
 *        the question that was already being asked, and it answered yes for two
 *        models on a host that had been unreachable for days because their
 *        benchmark rows were still in `fleet_config.json`.
 * @param {(role:string)=>string|null} [localFallbackFor]
 *        What would answer instead. Reported so the notice can say what IS
 *        running, not only what is not.
 * @param {(model:string)=>boolean} [isCloudBacking]
 *        Cloud backings are not in any local model index and must not be judged
 *        by one — without this, enabling this check would report every
 *        cloud-backed pillar as broken.
 */
export function auditPillarPins(
    fleetConfig = {},
    {
        isDispatchable,
        localFallbackFor = () => null,
        isCloudBacking = (m) => String(m).startsWith('cloud:'),
    } = {},
) {
    const unavailable = [];
    const checked = [];

    for (const role of PILLAR_ROLES) {
        const pinned = pinnedModelFor(role, fleetConfig);
        if (!pinned) continue;
        checked.push(role);
        if (isCloudBacking(pinned)) continue;
        if (isDispatchable(pinned)) continue;

        const fallback = localFallbackFor(role) || null;
        unavailable.push({
            role,
            pinned,
            fallback,
            reason: fallback
                ? `${role.toUpperCase()} is pinned to "${pinned}", which nothing reachable is serving. It will answer with ${fallback}.`
                : `${role.toUpperCase()} is pinned to "${pinned}", which nothing reachable is serving, and no local model resolved for it.`,
        });
    }

    return {
        ok: unavailable.length === 0,
        checkedRoles: checked,
        unavailable,
        /** Roles with no fallback at all — these will refuse rather than degrade. */
        stranded: unavailable.filter((u) => !u.fallback).map((u) => u.role),
    };
}

/**
 * The operator-facing summary.
 *
 * One statement about the FLEET rather than one line per pillar. "Five of seven
 * pillars are pinned to models nothing is serving" is a fact somebody acts on;
 * five separate warnings are a log somebody scrolls past — which is what
 * happened, for days.
 *
 * Names the likely cause where every unavailable pin is a model no declared host
 * holds, because at that point the honest advice is to check the host rather than
 * to re-pin seven pillars around an outage.
 */
export function renderPinAudit(report, { totalRoles = PILLAR_ROLES.length } = {}) {
    if (report.ok) return null;
    const n = report.unavailable.length;
    const models = [...new Set(report.unavailable.map((u) => u.pinned))];

    const lines = [
        `${n} of ${totalRoles} pillars are pinned to models nothing reachable is serving.`,
        ...report.unavailable.map((u) => `  ${u.role.padEnd(9)} ${u.pinned}  ->  ${u.fallback || 'NOTHING'}`),
    ];

    if (models.length <= 2 && n > 1) {
        lines.push(
            `All of them want ${models.join(' / ')}. If those live on a declared host, that host is not`,
            `answering — check it before re-pinning anything, because the pins are probably correct.`,
        );
    }
    if (report.stranded.length) {
        lines.push(`${report.stranded.join(', ')} have NO fallback and will refuse rather than answer.`);
    }
    return lines.join('\n');
}
