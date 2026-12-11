/**
 * src/trust/principal.js
 * -----------------------
 * The operator's declaration of who they are, in a file they govern.
 *
 * ADR-0021 §3. v3.0 V1.
 *
 * ── WHAT THIS MOVES, AND WHAT IT HONESTLY DOES NOT ──────────────────────────
 *
 * `role` and `clearance` came from `CAIRN_ROLE` and `CAIRN_CLEARANCE`. The
 * autonomy ladder matches rules against the role, so that made the identity axis
 * settable by anything that could set an environment variable: a desktop
 * shortcut, a shell, a parent process, a scheduled task, or two lines written
 * into `vault/.env`, which `config/index.js` loads into `process.env`.
 *
 * **This does not authenticate anybody, and saying otherwise would be the whole
 * defect this ADR exists to correct.** An operator declaring their own role in
 * their own vault is still an operator declaring their own role. What changes is
 * the SET OF ACTORS who can do it: the file narrows that set to exactly the
 * parties who can already rewrite `autonomyPolicy.json` — which is the ladder the
 * role is evaluated against, so it is the same trust class rather than a weaker
 * one. The launcher, the shortcut and the scheduled task drop out.
 *
 * That is a smaller claim than "identity is now trustworthy" and it is a real
 * one. Authentication is V3.
 *
 * ── WHAT THE FILE MAY NOT DECLARE ───────────────────────────────────────────
 *
 * **The username.** It comes from the operating system, it is the one attribute
 * on the principal that cannot be forged from inside CAIRN, and it is what the
 * ledger records as `actor`. Letting a vault file override it would DOWNGRADE the
 * only `os`-graded attribute to a `vault`-graded one, and hand anyone who can
 * write the vault a way to attribute their actions to somebody else. A file that
 * names a username is rejected rather than ignored, because ignoring it silently
 * would let an operator believe an impersonation had taken effect.
 *
 * ── ROLES ARE PLURAL FROM THE FIRST VERSION ─────────────────────────────────
 *
 * ADR-0021's V2 readiness finding 1. Real role models are plural — *developer*
 * and *on-call* at once — and with a scalar an operator has to invent a composite
 * role per combination. Shipping this file with a scalar and widening it later is
 * a migration nobody needs to schedule, so `roles` is an array on day one.
 * `identity.role` remains the first element, because it is what already-written
 * code and already-written ladders read.
 *
 * ── A MALFORMED FILE DROPS THE GRADE; IT DOES NOT SILENTLY BECOME A DEFAULT ─
 *
 * There is no arrangement that makes an unreadable principal file safe, and it is
 * worth being precise about why rather than picking a posture that sounds strict.
 * The ladder's ceilings only ever LOWER, so an unknown role matches fewer
 * restrictive rules and therefore raises the ceiling. Falling back to a default
 * role, refusing to match anything, and inventing an "unknown" role are all the
 * same outcome: less restriction than the operator declared.
 *
 * So the honest response is not to pretend, but to say so. A malformed file
 * leaves role and clearance graded `asserted` rather than `vault`, and the reason
 * travels on the identity — `provenance` is exactly the vocabulary §1 built for
 * this. Refusing to start is the one option not taken: an unsigned local file that
 * can only restrict must not be able to stop all work on a node, which is the same
 * reasoning `autonomy.js` uses for a malformed ladder and `docs/CLAIMS.md` states
 * for the register.
 */

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

const PRINCIPAL_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'principal.json');

export const PRINCIPAL_STATE = Object.freeze({
    /** A file was read and is usable. */
    DECLARED: 'DECLARED',
    /** No file. Not an error — this is every existing installation. */
    UNDECLARED: 'UNDECLARED',
    /** A file exists and could not be used. Reported, never guessed at. */
    INVALID: 'INVALID',
});

/**
 * The clearances the ABAC path understands, from `identityEngine.js`. Declared
 * here as a list rather than imported as a lookup so an unrecognised value is
 * REFUSED rather than silently scoring 2 through that engine's `|| 2` fallback —
 * a typo'd clearance must not quietly become INTERNAL.
 */
export const CLEARANCES = Object.freeze(['UNCLASSIFIED', 'INTERNAL', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET']);

/** Keys a principal file may not set, and why each is refused. */
const FORBIDDEN_KEYS = Object.freeze({
    username: 'the username comes from the operating system and may not be declared',
    id: 'the principal id is derived from the OS identity and may not be declared',
    sid: 'the SID comes from the operating system and may not be declared',
    provenance: 'provenance is computed from where each attribute came from, never declared',
    identityAuthenticated: 'whether an identity is authenticated is computed, never declared',
});

/**
 * The capability names a principal file may narrow to.
 *
 * Declared here as a literal rather than imported from `governanceGate.js`, and
 * NOT because of the import cycle — that could be broken a dozen ways. It is the
 * same reasoning `corporate_policy_enforcement.test.js` applies to the schema and
 * its enforcement registry: a guard that derives its expectations from the thing
 * it is checking cannot fail. `tests/capability_narrowing.test.js` cross-checks
 * the two lists, so adding a capability on either side forces a decision about
 * the other instead of silently passing.
 */
export const CAPABILITY_NAMES = Object.freeze(['read', 'write', 'execute']);

function invalid(reason) {
    return { state: PRINCIPAL_STATE.INVALID, roles: [], clearance: null, capabilities: null, reason };
}

/**
 * Read a principal declaration from TEXT, with no file and no cache.
 *
 * Exported for the same reason `parseAutonomyPolicy` is: a surface that wants to
 * validate what an operator typed before writing it must run the real parser, or
 * it will accept something the loader then rejects.
 */
export function parsePrincipal(raw, { source = 'candidate' } = {}) {
    let parsed;
    try {
        parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) {
        return invalid(`The ${source} principal file is not valid JSON (${e.message}).`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return invalid(`The ${source} principal file is not a JSON object.`);
    }

    for (const [key, why] of Object.entries(FORBIDDEN_KEYS)) {
        if (key in parsed) {
            return invalid(`The ${source} principal file declares "${key}", and ${why}.`);
        }
    }

    // `roles` is the declared form. A scalar `role` is accepted and lifted, so an
    // operator who writes the obvious thing is not punished for it.
    let roles;
    if ('roles' in parsed) {
        if (!Array.isArray(parsed.roles)) {
            return invalid(`The ${source} principal file's "roles" is not an array.`);
        }
        roles = parsed.roles;
    } else if ('role' in parsed) {
        roles = [parsed.role];
    } else {
        roles = [];
    }

    const cleaned = [];
    for (const r of roles) {
        if (typeof r !== 'string' || !r.trim()) {
            return invalid(`The ${source} principal file lists a role that is not a non-empty string.`);
        }
        const name = r.trim();
        // A role containing a colon cannot be written as a `role:` ladder selector,
        // so it could never be matched by a rule. Refused at declaration rather
        // than becoming a role that silently no rule can name.
        if (name.includes(':')) {
            return invalid(
                `The ${source} principal file declares the role "${name}", which contains a colon. ` +
                    `A ladder selector is written "role:<name>", so a role containing a colon can never be matched.`,
            );
        }
        if (!cleaned.some((c) => c.toLowerCase() === name.toLowerCase())) cleaned.push(name);
    }

    let clearance = null;
    if ('clearance' in parsed) {
        if (typeof parsed.clearance !== 'string') {
            return invalid(`The ${source} principal file's "clearance" is not a string.`);
        }
        clearance = parsed.clearance.trim().toUpperCase();
        if (!CLEARANCES.includes(clearance)) {
            return invalid(
                `The ${source} principal file's clearance "${parsed.clearance}" is not one of ` +
                    `${CLEARANCES.join(', ')}.`,
            );
        }
    }

    // ── CAPABILITIES NARROW; THEY NEVER WIDEN (ADR-0021 §4) ────────────────
    //
    // What is parsed here is a request to hold LESS than the build grants. The
    // intersection happens in `resolveIdentity`, so a file listing a capability
    // the build does not grant gains nothing by listing it — but an unrecognised
    // NAME is still refused, because `capabilities: ["exec"]` would otherwise
    // narrow to nothing silently while reading like a grant of execution.
    let capabilities = null;
    if ('capabilities' in parsed) {
        if (!Array.isArray(parsed.capabilities)) {
            return invalid(`The ${source} principal file's "capabilities" is not an array.`);
        }
        if (parsed.capabilities.length === 0) {
            // A principal holding nothing can invoke no tool at all. That is a
            // node that does not work, and it reads like a configuration slip
            // rather than an intention — the same judgement §3 makes for a file
            // that declares nothing. An operator who wants to stop all work stops
            // the product.
            return invalid(
                `The ${source} principal file declares an empty "capabilities" list, which would refuse ` +
                    `every tool. Remove the key to hold the full set, or list the ones to keep.`,
            );
        }
        const caps = [];
        for (const c of parsed.capabilities) {
            if (typeof c !== 'string') {
                return invalid(`The ${source} principal file lists a capability that is not a string.`);
            }
            const name = c.trim().toLowerCase();
            if (!CAPABILITY_NAMES.includes(name)) {
                return invalid(
                    `The ${source} principal file's capability "${c}" is not one of ` +
                        `${CAPABILITY_NAMES.join(', ')}.`,
                );
            }
            if (!caps.includes(name)) caps.push(name);
        }
        capabilities = caps;
    }

    if (!cleaned.length && clearance === null && capabilities === null) {
        return invalid(
            `The ${source} principal file declares neither roles, a clearance nor capabilities, so it ` +
                `states nothing. Remove it, or declare what it is for.`,
        );
    }

    return {
        state: PRINCIPAL_STATE.DECLARED,
        roles: cleaned,
        clearance,
        capabilities,
        reason:
            `Declared in the vault: ${cleaned.length ? `role(s) ${cleaned.join(', ')}` : 'no roles'}` +
            `${clearance ? `, clearance ${clearance}` : ''}.`,
    };
}

let _cache = null;

/** Clear the cached declaration. Test seam, and used after a write. */
export function clearPrincipalCache() {
    _cache = null;
}

/**
 * The principal declaration in force on this node.
 *
 * Cached like the ladder and the register. Unlike the corporate policy there is
 * no expiry to re-check — ADR-0016's finding was about a signed artefact with a
 * validity window, and this is neither signed nor time-bounded. It is a local
 * file in the operator's own vault, and its trust class is stated above.
 */
export function loadPrincipal({ force = false } = {}) {
    if (_cache && !force) return _cache;

    let raw;
    try {
        raw = fs.readFileSync(PRINCIPAL_PATH(), 'utf8');
    } catch {
        _cache = {
            state: PRINCIPAL_STATE.UNDECLARED,
            roles: [],
            clearance: null,
            capabilities: null,
            reason:
                'No principal is declared on this node, so role and clearance come from the environment ' +
                'or from build defaults. That is a claim rather than a declaration, and every decision ' +
                'record says so.',
        };
        return _cache;
    }

    _cache = parsePrincipal(raw, { source: 'installed' });
    return _cache;
}
