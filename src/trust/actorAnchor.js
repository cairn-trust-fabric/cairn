/**
 * src/trust/actorAnchor.js
 * ------------------------
 * One machine, one principal, ONE name in the ledger — for good.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 *
 * `governanceGate.js` wrote `actor: identity.sid || identity.username`. The SID
 * comes from `whoami /user`, and `execFile` resolved `whoami` through PATH — so a
 * CAIRN launched from a shell carrying Git for Windows' Unix `whoami` got a binary
 * that rejects `/user`, the lookup threw, and the record was written under the
 * username instead. B2's T0 measured the result on this install
 * (`docs/B2-SEATS-PLAN.md` §T0): **1,455 records under `S-1-5-21-…-1001` and 46
 * under `alex`, interleaved in time, both at 2.9.0 / `6c2caa4`, both on the
 * identical decision string `ALLOW cairn_status`.** One human, two names, one
 * shipped version. This is not an era artefact `actorEra.js` discriminates; it is
 * a coin toss decided by which shell was open.
 *
 * ── WHY THE PATH FIX IS NOT THE WHOLE FIX ───────────────────────────────────
 *
 * `resolveIdentity` now runs `%SystemRoot%\System32\whoami.exe` by absolute path,
 * which removes the cause that was actually observed and was verified on the
 * machine that produced the measurement — bare `whoami` fails there today, the
 * absolute path returns the SID.
 *
 * That is not enough, and §102.6 says exactly why. `openCoverage` built a run id
 * that was unique *most of the time*, and an identifier that is unique most of the
 * time is indistinguishable from a correct one until a fast machine runs two opens
 * in a millisecond. The same shape is here: after the PATH fix the actor is stable
 * most of the time, and a five-second timeout under load, a hardened image with no
 * `whoami.exe`, or an unset `SystemRoot` would each flip it again — silently, into
 * the hash chain, where it cannot be corrected.
 *
 * So the answer is pinned rather than recomputed. The first time CAIRN establishes
 * a principal on this machine it writes down the name it will use, and it uses
 * that name afterwards whatever the environment does.
 *
 * ── THE THREE RULES, WHICH ARE `vaultOwner.js`'s RULES ──────────────────────
 *
 * 1. **An entry is written once and its `actor` is NEVER changed.** That is the
 *    ledger's own discipline applied to the key that names it. An anchor that
 *    "corrected itself" when a better identifier turned up would produce exactly
 *    the two-value history it exists to prevent — with the added insult of doing
 *    it deliberately.
 *
 * 2. **A disagreement is recorded as an ALIAS, not as a correction.** When the
 *    live lookup produces something other than the anchored value, that fact is
 *    appended and kept. It is how B2's roster reconciles a username-keyed
 *    observation onto a SID-keyed seat instead of refusing the operator for
 *    changing shell, and it is how an auditor sees that the ambiguity existed.
 *
 * 3. **A damaged anchor is never overwritten.** A damaged record is evidence.
 *    Replacing it destroys the only thing that could explain what happened, and
 *    the fallback is stated in the return value rather than being silently
 *    indistinguishable from a clean run.
 *
 * ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
 *
 * It is attribution, not access control, and it does not authenticate anybody.
 * Anyone who can write the vault can write this file, exactly as with
 * `vault/owner.json`, and the written file says so itself. What it buys is that
 * *"this machine has always called that person by this name"* becomes a statement
 * CAIRN can make.
 *
 * It is also CAIRN-authored, so it is its own file rather than a section of
 * `vault/principal.json` — ADR-0021 §4's one-file-per-author rule. `principal.json`
 * is the operator's and refuses to declare a username; this one is about a
 * username. Nesting them would be a rule contradicting itself one level down.
 */

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { buildIdentity } from '../version.js';
import { ATTRIBUTE_SOURCE } from './schemas.js';

const ANCHOR_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'actor-anchor.json');

export const ANCHOR_STATE = Object.freeze({
    /** An entry existed for this principal and its name was used. */
    ANCHORED: 'ANCHORED',
    /** No entry existed; this run wrote one. The name is now pinned. */
    ADOPTED: 'ADOPTED',
    /** A file exists and could not be read. Left in place; the actor is not pinned. */
    UNREADABLE: 'UNREADABLE',
    /** The entry could not be written. The actor for THIS run is not pinned, and says so. */
    UNWRITABLE: 'UNWRITABLE',
    /**
     * There is nothing to pin. An IdP subject is already stable everywhere, and a
     * username the OS declined to supply establishes nothing worth writing down.
     */
    NOT_APPLICABLE: 'NOT_APPLICABLE',
});

const NOTE =
    'Written by CAIRN the first time it established a principal on this machine. It pins the name ' +
    "used in the ledger's `actor` column so that one person cannot be recorded under two " +
    'identifiers when a SID lookup fails — see docs/adr/ADR-0021 and src/trust/actorAnchor.js. ' +
    "An entry's `actor` is never changed; a differing observation is appended to `aliases`. This " +
    'is ATTRIBUTION, not access control: anyone who can write this directory can rewrite this file.';

/** The observation this run would have written before anchoring existed. */
function observedActor(identity) {
    return identity?.sid || identity?.username || null;
}

/**
 * One entry per OS account per platform.
 *
 * Case-folded on Windows and exact elsewhere, for `principalsMatch`'s reason:
 * that is what each platform means by an account name. Folding everywhere would
 * merge two genuinely distinct POSIX users.
 */
function keyFor(identity, platform) {
    const name = identity?.username ?? '';
    return `${platform}/${platform === 'win32' ? name.toLowerCase() : name}`;
}

/** The file as it is on disk, with no comparison and no side effects. */
export function readActorAnchor() {
    let raw;
    try {
        raw = fs.readFileSync(ANCHOR_PATH(), 'utf8');
    } catch {
        return { ok: true, entries: [], existed: false, reason: null };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return {
            ok: false,
            entries: [],
            existed: true,
            reason: `This machine's actor anchor is not valid JSON (${e.message}). It is left in place rather than replaced.`,
        };
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.principals)) {
        return {
            ok: false,
            entries: [],
            existed: true,
            reason: "This machine's actor anchor has no `principals` list. It is left in place rather than replaced.",
        };
    }
    return {
        ok: true,
        entries: parsed.principals.filter(
            (p) => p && typeof p.key === 'string' && typeof p.actor === 'string',
        ),
        existed: true,
        reason: null,
    };
}

/**
 * The name this machine uses for this principal, pinned.
 *
 * Never throws: a filesystem problem must not be able to stop the gate from
 * authorising, and it must not be able to change who a decision is attributed to
 * either. Every degraded path returns the observation it would have used anyway,
 * with a state and a reason saying which path ran.
 *
 * @param {object} identity a resolved identity context
 * @returns {{actor: string|null, state: string, reason: string|null, aliases: string[]}}
 */
export function anchorActor(identity = {}, { platform = process.platform, now = new Date() } = {}) {
    const observed = observedActor(identity);

    // An IdP subject is provider-namespaced and globally stable. Pinning it per
    // machine would be wrong precisely where it matters: on a hub, many people
    // share one install, and a per-machine pin is a statement about the machine.
    if (identity?.provenance?.id === ATTRIBUTE_SOURCE.IDP) {
        return {
            actor: identity.id ?? observed,
            state: ANCHOR_STATE.NOT_APPLICABLE,
            reason: 'An identity provider named this principal. That subject is already stable and is not pinned per machine.',
            aliases: [],
        };
    }

    // The OS declined to say who this is. `resolveIdentity` falls back to the
    // string `unknown`, and writing that down as a machine's permanent name for
    // somebody would turn a fallback into a record — §55.4's rule, with a name
    // rather than a number as its subject.
    if (identity?.provenance?.username !== ATTRIBUTE_SOURCE.OS || !identity?.username) {
        return {
            actor: observed,
            state: ANCHOR_STATE.NOT_APPLICABLE,
            reason: 'The operating system did not name this principal, so there is nothing established to pin.',
            aliases: [],
        };
    }

    const file = readActorAnchor();
    if (!file.ok) {
        // Rule 3. The damaged file stays exactly as it is.
        return { actor: observed, state: ANCHOR_STATE.UNREADABLE, reason: file.reason, aliases: [] };
    }

    const key = keyFor(identity, platform);
    const existing = file.entries.find((e) => e.key === key);

    if (existing) {
        const aliases = Array.isArray(existing.aliases) ? existing.aliases : [];
        const known = new Set([existing.actor, ...aliases.map((a) => a?.value)]);
        if (observed && !known.has(observed)) {
            // Rule 2. Recorded, never promoted. `existing.actor` is untouched.
            const entry = {
                value: observed,
                firstSeen: now.toISOString(),
                reason:
                    identity.sidLookup && identity.sidLookup !== 'resolved'
                        ? `The SID lookup did not resolve (${identity.sidLookup}), so this run would have written this value instead.`
                        : 'This run resolved a different identifier for the same principal.',
            };
            const written = writeAnchor([
                ...file.entries.filter((e) => e.key !== key),
                { ...existing, aliases: [...aliases, entry] },
            ]);
            return {
                actor: existing.actor,
                state: ANCHOR_STATE.ANCHORED,
                reason:
                    `This run resolved "${observed}" for a principal this machine already records as ` +
                    `"${existing.actor}". The anchored name is used and the difference is kept as an alias, ` +
                    'because an actor that changed would put one person into the chain under two names — ' +
                    'which is the defect this file exists to end.' +
                    (written.ok ? '' : ` The alias could not be persisted (${written.reason}).`),
                aliases: [...aliases.map((a) => a?.value).filter(Boolean), observed],
            };
        }
        return {
            actor: existing.actor,
            state: ANCHOR_STATE.ANCHORED,
            reason: `This machine records this principal as "${existing.actor}", and this run agrees.`,
            aliases: aliases.map((a) => a?.value).filter(Boolean),
        };
    }

    const entry = {
        key,
        platform,
        username: identity.username,
        actor: observed,
        // What kind of identifier got pinned, so a reader knows whether this
        // machine's ledger is keyed on a SID or merely on a name — and B2's
        // roster knows what grade to report the seat at.
        actorKind: identity.sid && observed === identity.sid ? 'sid' : 'username',
        sid: identity.sid ?? null,
        sidLookup: identity.sidLookup ?? null,
        firstSeen: now.toISOString(),
        firstSeenBy: buildIdentity(),
        aliases: [],
    };
    const written = writeAnchor([...file.entries, entry]);
    if (!written.ok) {
        return {
            actor: observed,
            state: ANCHOR_STATE.UNWRITABLE,
            reason:
                `This machine has no anchor for this principal and one could not be written (${written.reason}). ` +
                'The actor for this run is whatever the environment resolved, and is therefore not pinned.',
            aliases: [],
        };
    }
    return {
        actor: observed,
        state: ANCHOR_STATE.ADOPTED,
        reason: `This machine had no name recorded for this principal and now records "${observed}".`,
        aliases: [],
    };
}

/** Whole-file replace. Never partial: a half-written anchor is a damaged one. */
function writeAnchor(principals) {
    try {
        const file = ANCHOR_PATH();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
            file,
            JSON.stringify({ anchorVersion: 1, _note: NOTE, principals }, null, 2) + '\n',
            'utf8',
        );
        return { ok: true, reason: null };
    } catch (e) {
        return { ok: false, reason: e.message };
    }
}
