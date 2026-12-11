/**
 * src/trust/protectedTargets.js
 * ------------------------------
 * What would this action AFFECT?
 *
 * §29 Phase 2. The other half of `risk = f(mechanism, target)`.
 *
 * ─── THE GAP THIS CLOSES ─────────────────────────────────────────────────────
 *
 * `assessRisk()` grades an invocation from two inputs: the tool's capability
 * class, and a static scan of the code it would run. Both describe the
 * MECHANISM. Neither describes the CONSEQUENCE.
 *
 * So "run a script" is MEDIUM whether the script prints a message or
 * reconfigures CPU overcommit on a cluster carrying fourteen critical trading
 * sessions. That is not a hypothetical: on 2026-08-19, with the governance
 * instructions removed from the prompt, CAIRN routed a production
 * trading-infrastructure change to `run_daemon_script` and its own gate answered
 * GOVERNANCE_ALLOW at MEDIUM. The 2.2.4 fix made the gate read the code first —
 * a real defect, genuinely closed — but a perfectly benign-looking script that
 * reconfigures a production cluster still graded MEDIUM afterwards, and
 * `docs/CLAIMS.md` has carried *Risk reflects what an action would affect* as
 * **Not claimed** ever since.
 *
 * The policy stage was evaluating the wrong proposition. This module supplies the
 * missing half.
 *
 * ─── THE OPERATOR DECLARES IT. THE MODEL NEVER DOES. ────────────────────────
 *
 * Criticality is not inferred, classified, scored or asked for. It is read from
 * a file the operator wrote, and matched literally. The model is the thing being
 * governed; letting it nominate what counts as critical would make the control a
 * suggestion. Every match below is a string comparison or a path containment
 * check, and there is no path through this module that consults a model.
 *
 * ─── AN UNCONFIGURED REGISTER IS NOT A PASS ─────────────────────────────────
 *
 * The register is absent by default, and absent means *consequence was not
 * assessed* — never *consequence was assessed and found low*. The distinction is
 * carried in the decision record as `assessed: false` with a reason, exactly as
 * the context work refuses to report an unmeasured window as a measured one. A
 * reader of the ledger must be able to tell "nothing here was protected" from
 * "nobody said what was protected".
 *
 * ─── THE FILE ───────────────────────────────────────────────────────────────
 *
 * `vault/protectedTargets.json`:
 *
 *     {
 *       "registerVersion": 1,
 *       "declaredBy": "Infrastructure Security, 2026-08-20",
 *       "targets": [
 *         {
 *           "id": "PT-001",
 *           "label": "Production trading cluster",
 *           "class": "system",
 *           "criticality": "CRITICAL",
 *           "match": { "identifiers": ["vsphere-prod-01", "TRADING-VDI"] }
 *         },
 *         {
 *           "id": "PT-002",
 *           "label": "Production configuration root",
 *           "class": "pathPrefix",
 *           "criticality": "HIGH",
 *           "match": { "pathPrefixes": ["C:\\ProgramData\\Prod"] }
 *         },
 *         {
 *           "id": "PT-003",
 *           "label": "Cluster capacity reconfiguration",
 *           "class": "changeClass",
 *           "criticality": "HIGH",
 *           "match": { "patterns": ["Set-VMHost", "overcommit", "cpu\\s*ratio"] }
 *         }
 *       ]
 *     }
 *
 * It is deliberately NOT signed. A signed corporate policy is an authority
 * boundary and fails closed; this is an operator's local description of their own
 * estate, it can only ever RAISE a risk grade, and requiring a signing ceremony
 * to say "the production cluster matters" would guarantee nobody declares
 * anything. If an organisation wants it under signature, the place for that is
 * the corporate policy schema, which already has the enforcement machinery.
 */

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { RISK } from '../security/staticScan.js';

const REGISTER_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'protectedTargets.json');

export const REGISTER_STATE = Object.freeze({
    CONFIGURED: 'CONFIGURED',
    UNCONFIGURED: 'UNCONFIGURED',
    INVALID: 'INVALID',
});

export const TARGET_CLASS = Object.freeze({
    SYSTEM: 'system',
    PATH_PREFIX: 'pathPrefix',
    SERVICE_CLASS: 'serviceClass',
    CHANGE_CLASS: 'changeClass',
});

/** Declared criticality maps directly onto the existing risk scale. */
const CRITICALITY_TO_RISK = Object.freeze({
    LOW: RISK.LOW,
    MEDIUM: RISK.MEDIUM,
    HIGH: RISK.HIGH,
    CRITICAL: RISK.CRITICAL,
});

const RISK_ORDER = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };

let _cache = null;

/** Test seam and reload hook. The register is a file an operator edits live. */
export function clearProtectedTargetsCache() {
    _cache = null;
}

/**
 * Read the register.
 *
 * Synchronous, for the same reason `resolveExecutionPayload` is: this sits on
 * `assessRisk`, which is exported, synchronous and on the hot path of every tool
 * call. Making it async to read one small file would change a public signature
 * and every caller with it.
 *
 * ── WHY A MALFORMED REGISTER DOES NOT FAIL CLOSED ───────────────────────────
 * A signed corporate policy that will not verify locks the node down, because it
 * is an authority boundary and a tampered one is an attack. This file is
 * different in every relevant way: unsigned, local, operator-authored, and
 * capable only of RAISING a grade. Bricking all execution over a trailing comma
 * in a file somebody edited by hand would be a denial of service caused by a
 * typo, and the first response would be to delete the file — which removes the
 * control entirely.
 *
 * So it is reported, loudly and by name, and consequence is recorded as NOT
 * ASSESSED. That is the same answer Phase 0 gave to a signed rule this build
 * cannot enforce: never silently ignored, never silently obeyed, always named in
 * the record.
 */
/**
 * Read a register from TEXT, with no file and no cache.
 *
 * ── WHY THIS IS SEPARATE FROM `loadProtectedTargets` ────────────────────────
 * ROADMAP-V3 R6: a stock node enforces none of the governance the product is
 * named for, because the register ships empty. The fix is not to ship one on by
 * default -- §29.6 argues that correctly -- it is to let an operator SEE what
 * adopting one would do before they adopt it.
 *
 * That needs a register evaluated without being installed. `loadProtectedTargets`
 * reads one fixed path and writes a module-level cache, so it can only ever
 * answer for the register in force. This answers for any register at all, which
 * is what makes a candidate simulable.
 *
 * Identical validation to the installed path, deliberately: a preview that
 * accepted entries the real loader would reject would be a preview of something
 * else.
 */
export function parseRegister(raw, { source = 'candidate' } = {}) {
    let parsed;
    try {
        parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) {
        return {
            state: REGISTER_STATE.INVALID,
            targets: [],
            rejected: [],
            declaredBy: null,
            reason: `The ${source} register is not valid JSON (${e.message}), so no target could be read.`,
        };
    }
    return buildRegister(parsed, source);
}

/** The shared body: turn parsed JSON into a register verdict. */
function buildRegister(parsed, source) {
    const targets = [];
    const rejected = [];
    for (const [i, entry] of (Array.isArray(parsed?.targets) ? parsed.targets : []).entries()) {
        const problem = validateTarget(entry, i);
        if (problem) {
            rejected.push(problem);
            continue;
        }
        targets.push({
            id: entry.id,
            label: entry.label,
            class: entry.class,
            criticality: entry.criticality.toUpperCase(),
            match: {
                identifiers: (entry.match?.identifiers || []).filter(
                    (t) => typeof t === 'string' && t.trim(),
                ),
                pathPrefixes: (entry.match?.pathPrefixes || []).filter(
                    (t) => typeof t === 'string' && t.trim(),
                ),
                patterns: (entry.match?.patterns || []).filter((t) => typeof t === 'string' && t.trim()),
            },
        });
    }

    return {
        state: targets.length ? REGISTER_STATE.CONFIGURED : REGISTER_STATE.UNCONFIGURED,
        targets,
        rejected,
        declaredBy: typeof parsed?.declaredBy === 'string' ? parsed.declaredBy : null,
        reason: targets.length
            ? `${targets.length} protected target(s) declared${parsed?.declaredBy ? ` by ${parsed.declaredBy}` : ''}.` +
              (rejected.length
                  ? ` ${rejected.length} entry/entries could not be read and were not applied.`
                  : '')
            : `The ${source} register declares no usable targets, so consequence has not been assessed.`,
    };
}

export function loadProtectedTargets({ force = false } = {}) {
    if (_cache && !force) return _cache;

    const file = REGISTER_PATH();
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch {
        _cache = {
            state: REGISTER_STATE.UNCONFIGURED,
            targets: [],
            declaredBy: null,
            reason:
                'No protected-target register is present on this node, so the consequence of an action ' +
                'has not been assessed. This is not a finding that the action is low-consequence.',
        };
        return _cache;
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        _cache = {
            state: REGISTER_STATE.INVALID,
            targets: [],
            declaredBy: null,
            reason:
                `The protected-target register at ${file} is not valid JSON (${e.message}), so no target ` +
                `could be read and consequence has NOT been assessed. Every action on this node is being ` +
                `graded on mechanism alone until it is repaired.`,
        };
        return _cache;
    }

    // One implementation, shared with `parseRegister`. Two copies of validation
    // would let a preview and the real thing disagree, which is the one property
    // a preview must not have.
    _cache = buildRegister(parsed, 'protected-target');
    return _cache;
}

/**
 * An entry that cannot be applied is rejected by name rather than half-applied.
 *
 * A target with a criticality nobody recognises, or with no match rule at all,
 * would otherwise sit in the register looking like protection while matching
 * nothing — which is the defect Phase 0 spent a day removing from the corporate
 * policy schema.
 */
function validateTarget(entry, index) {
    const where = entry?.id ? `"${entry.id}"` : `entry ${index + 1}`;
    if (!entry || typeof entry !== 'object') return `${where}: not an object.`;
    if (!entry.id || typeof entry.id !== 'string') return `${where}: missing a string id.`;
    if (!entry.label || typeof entry.label !== 'string') return `${where}: missing a label.`;
    if (!Object.values(TARGET_CLASS).includes(entry.class)) {
        return `${where}: class "${entry.class}" is not one of ${Object.values(TARGET_CLASS).join(', ')}.`;
    }
    if (!CRITICALITY_TO_RISK[String(entry.criticality || '').toUpperCase()]) {
        return `${where}: criticality "${entry.criticality}" is not one of ${Object.keys(CRITICALITY_TO_RISK).join(', ')}.`;
    }
    const m = entry.match || {};
    const rules = (m.identifiers?.length || 0) + (m.pathPrefixes?.length || 0) + (m.patterns?.length || 0);
    if (!rules) return `${where}: declares no identifiers, path prefixes or patterns, so it can never match.`;
    return null;
}

/** Shared with the gate's path handling: resolve `..`, fold case and separators. */
function normalisePath(p) {
    const slashed = String(p).replace(/\\/g, '/');
    return path.posix.normalize(slashed).replace(/\/+$/, '').toLowerCase() || '/';
}

/**
 * Which declared targets would this invocation affect?
 *
 * @param {object} input
 * @param {string} input.toolName
 * @param {object} input.args
 * @param {string} [input.payloadText] the resolved execution payload — inline code
 *                                     plus the contents of any referenced script
 * @param {Array}  [input.paths]       path-bearing arguments already collected
 */
export function resolveAffectedTargets({
    toolName,
    args = {},
    payloadText = '',
    paths = [],
    // R6: evaluate a register that is NOT installed, so its consequence can be
    // shown before it is adopted. Omitted everywhere on the live gate path, which
    // must always resolve against the register actually in force.
    register: registerOverride = null,
} = {}) {
    const register = registerOverride || loadProtectedTargets();
    if (register.state !== REGISTER_STATE.CONFIGURED) return { register, matched: [] };

    // Everything the invocation says about itself, as one searchable haystack.
    // Argument VALUES only: including keys would match a target named "path"
    // against every call carrying a path argument.
    const argText = Object.values(args || {})
        .filter((v) => typeof v === 'string' || typeof v === 'number')
        .join('\n');
    const haystack = `${toolName}\n${argText}\n${payloadText}`.toLowerCase();
    const normalisedPaths = paths.map((p) => normalisePath(p.value ?? p));

    const matched = [];
    for (const target of register.targets) {
        const why = [];

        for (const ident of target.match.identifiers) {
            if (haystack.includes(ident.toLowerCase())) why.push(`identifier "${ident}"`);
        }

        for (const prefix of target.match.pathPrefixes) {
            const p = normalisePath(prefix);
            if (normalisedPaths.some((t) => t === p || t.startsWith(p.endsWith('/') ? p : p + '/'))) {
                why.push(`path under "${prefix}"`);
            }
        }

        for (const pattern of target.match.patterns) {
            try {
                if (new RegExp(pattern, 'i').test(haystack)) why.push(`matches "${pattern}"`);
            } catch (e) {
                // A malformed pattern is reported rather than silently skipped —
                // an operator who wrote a broken regular expression believes they
                // have protection they do not have.
                why.push(`PATTERN ERROR in "${pattern}": ${e.message}`);
            }
        }

        if (why.length) {
            matched.push({
                id: target.id,
                label: target.label,
                class: target.class,
                criticality: target.criticality,
                why,
            });
        }
    }

    return { register, matched };
}

/**
 * The consequence half of the risk grade.
 *
 * ── WHY A READ DOES NOT INHERIT THE TARGET'S CRITICALITY ────────────────────
 * The claim this implements is *risk reflects what an action would AFFECT*.
 * Reading a file under a protected path does not affect the protected thing, and
 * grading every such read CRITICAL would produce an alert stream that gets
 * ignored inside a week — after which the register protects nothing at all.
 *
 * The match is still recorded for a read, so the ledger can answer "what touched
 * the production cluster today". It just does not raise the grade.
 *
 * @param {string} capability 'read' | 'write' | 'execute'
 * @param {Array}  matched    targets from resolveAffectedTargets
 * @returns {{risk: string|null, from: string|null}}
 */
export function consequenceRisk(capability, matched) {
    if (capability === 'read' || !matched.length) return { risk: null, from: null };

    let highest = null;
    let from = null;
    for (const t of matched) {
        const r = CRITICALITY_TO_RISK[t.criticality];
        if (!r) continue;
        if (!highest || RISK_ORDER[r] > RISK_ORDER[highest]) {
            highest = r;
            from = t.id;
        }
    }
    return { risk: highest, from };
}

/**
 * The consequence block written into the decision record.
 *
 * Always present, whatever the register's state — an absent field would let a
 * reader assume consequence had been considered. `assessed` is the load-bearing
 * value and it is false in every case except a configured register.
 */
export function consequenceContext({ register, matched, capability }) {
    const assessed = register.state === REGISTER_STATE.CONFIGURED;
    const { risk, from } = consequenceRisk(capability, matched);

    return {
        registerState: register.state,
        declaredTargets: register.targets.length,
        rejectedEntries: register.rejected?.length || 0,
        assessed,
        // Stated even when true, so the ledger row is self-describing rather than
        // requiring the reader to know what an absent field would have meant.
        note: assessed
            ? matched.length
                ? `Consequence assessed against ${register.targets.length} declared target(s); ${matched.length} matched.`
                : `Consequence assessed against ${register.targets.length} declared target(s); none matched this action.`
            : register.reason,
        matched: matched.map((t) => ({
            id: t.id,
            label: t.label,
            criticality: t.criticality,
            why: t.why,
        })),
        riskFromConsequence: risk,
        riskFromTarget: from,
    };
}
