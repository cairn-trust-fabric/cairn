/**
 * src/trust/vaultOwner.js
 * ------------------------
 * Whose vault is this?
 *
 * ADR-0021 §4. v3.0 V1.
 *
 * ── WHAT HAD BEEN TRUE ──────────────────────────────────────────────────────
 *
 * A vault was a directory. `CAIRN_VAULT_DIR`, and nothing else. `OWNER_NAME` in
 * `config/index.js` looks like an owner and is not: it is a greeting string, read
 * by fleet notifications to say "Hey <name>", settable to anything, and consulted
 * by nothing that decides. A shared or copied data directory was therefore
 * ambiguous in a way nothing could report.
 *
 * ── WHY THIS IS A SEPARATE FILE FROM `principal.json`, AND ADR-0021 §4 SAID
 *    OTHERWISE ─────────────────────────────────────────────────────────────────
 *
 * The ADR proposed recording the owner inside `vault/principal.json`. Building §3
 * first showed that to be wrong, and the correction is worth more than the
 * original text: **the two files have opposite authorship.**
 *
 * `principal.json` is written by the OPERATOR and REFUSES a declared `username` —
 * that is one of its load-bearing rules, because the username comes from the OS
 * and is what the ledger records as `actor`. This file is written by CAIRN and is
 * ABOUT a username. Putting a CAIRN-authored username inside the file that exists
 * partly to reject operator-authored usernames would be a rule contradicting
 * itself one nesting level down, and the first person to hand-edit it would have
 * no way to know which halves were theirs to touch.
 *
 * So: `principal.json` is what the operator declares. `owner.json` is what CAIRN
 * recorded. One file per author.
 *
 * ── ADOPTED, NEVER ASSUMED, AND NEVER REFUSED ───────────────────────────────
 *
 * Every existing vault has no owner, so the migration has to be READABLE — §43.2
 * is this project's scar from a migration that would have encrypted and then
 * discarded the operator's settings. Three rules follow:
 *
 *   1. **An unowned vault is adopted by the first principal to open it**, and the
 *      adoption is written to the ledger naming the vault as previously unowned.
 *      Silent adoption would make the record indistinguishable from a vault that
 *      had always been owned.
 *   2. **A vault owned by somebody else is NOT refused.** Refusing to open an
 *      existing vault on upgrade is a product-breaking change shipped inside a
 *      governance feature — the same objection `autonomy.js` raises against
 *      defaulting the ladder to RECOMMEND. It is recorded and disclosed instead.
 *   3. **Nothing here ever overwrites an existing owner record**, including an
 *      unreadable one. A damaged record is evidence; replacing it destroys the
 *      only thing that could explain what happened.
 *
 * **This is attribution, not access control, and the difference is the whole
 * honest claim.** Anyone who can write the vault can rewrite this file, so it
 * cannot keep anybody out and is not offered as though it could. What it does is
 * make "this directory belongs to somebody else" a statement the product can
 * make, where previously there was nothing to compare against. Enforcement needs
 * an authenticated principal, which is V3.
 */

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { appendDecision } from './ledgerStore.js';
import { actorForIdentity, subjectForIdentity } from './actorSubject.js';
import { buildIdentity } from '../version.js';

const OWNER_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'owner.json');

export const OWNERSHIP_STATE = Object.freeze({
    /** No owner record. Every vault created before v3.0. */
    UNOWNED: 'UNOWNED',
    /** The record names the principal asking. */
    OWNED_BY_CALLER: 'OWNED_BY_CALLER',
    /** The record names somebody else. Disclosed, never refused. */
    OWNED_BY_ANOTHER: 'OWNED_BY_ANOTHER',
    /** A record exists and could not be read. Never overwritten. */
    UNREADABLE: 'UNREADABLE',
});

/**
 * Do these two principals match?
 *
 * **SID first, and only then the name.** A Windows SID survives a rename; a
 * username does not survive an account being recreated. Comparing names when both
 * sides have a SID would answer a weaker question than the data supports.
 *
 * Name comparison is case-insensitive on Windows and exact everywhere else,
 * because that is what each platform actually means by an account name — Windows
 * account names are case-insensitive, POSIX usernames are not. The failure
 * directions are not symmetric and that is why this is worth the branch: a false
 * MATCH says "you own this" to somebody who does not, while a false MISMATCH
 * produces a spurious disclosure. Only the first is dangerous.
 */
export function principalsMatch(recorded, caller, platform = process.platform) {
    if (recorded?.sid && caller?.sid) return recorded.sid === caller.sid;
    if (!recorded?.username || !caller?.username) return false;
    return platform === 'win32'
        ? recorded.username.toLowerCase() === caller.username.toLowerCase()
        : recorded.username === caller.username;
}

/** The owner record on disk, with no comparison and no side effects. */
export function readVaultOwner() {
    let raw;
    try {
        raw = fs.readFileSync(OWNER_PATH(), 'utf8');
    } catch {
        return {
            state: OWNERSHIP_STATE.UNOWNED,
            owner: null,
            reason:
                'This vault has no owner record. That is every vault created before v3.0, and it is ' +
                'adopted by the first principal to open it rather than assumed to belong to them.',
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return {
            state: OWNERSHIP_STATE.UNREADABLE,
            owner: null,
            reason: `This vault's owner record is not valid JSON (${e.message}). It is left in place rather than replaced.`,
        };
    }

    if (!parsed || typeof parsed !== 'object' || typeof parsed.username !== 'string' || !parsed.username) {
        return {
            state: OWNERSHIP_STATE.UNREADABLE,
            owner: null,
            reason: "This vault's owner record names no username. It is left in place rather than replaced.",
        };
    }

    return {
        state: OWNERSHIP_STATE.OWNED_BY_CALLER, // provisional; resolved by describeVaultOwnership
        owner: {
            username: parsed.username,
            sid: typeof parsed.sid === 'string' && parsed.sid ? parsed.sid : null,
            platform: typeof parsed.platform === 'string' ? parsed.platform : null,
            adoptedAt: typeof parsed.adoptedAt === 'string' ? parsed.adoptedAt : null,
        },
        reason: null,
    };
}

/**
 * How does the owner record relate to this principal?
 *
 * Read-only, and deliberately NOT folded into `resolveIdentity()`. Identity is
 * cached for the process lifetime, adoption happens at startup, and an identity
 * resolved before adoption would carry a stale answer for the rest of the run —
 * a field that is right on Tuesday and wrong on Wednesday is worse than no field.
 * Callers ask when they want to know.
 */
export function describeVaultOwnership(identity = {}) {
    const record = readVaultOwner();
    if (record.state !== OWNERSHIP_STATE.OWNED_BY_CALLER) return record;

    const mine = principalsMatch(record.owner, identity);
    if (mine) {
        return {
            state: OWNERSHIP_STATE.OWNED_BY_CALLER,
            owner: record.owner,
            reason: `This vault was adopted by ${record.owner.username}, which is the principal now using it.`,
        };
    }

    const platformNote =
        record.owner.platform && record.owner.platform !== process.platform
            ? ` It was adopted on ${record.owner.platform} and is being opened on ${process.platform}.`
            : '';

    return {
        state: OWNERSHIP_STATE.OWNED_BY_ANOTHER,
        owner: record.owner,
        reason:
            `This vault was adopted by ${record.owner.username}, and is being opened by ` +
            `${identity.username || 'an unknown principal'}.${platformNote} ` +
            'CAIRN does not refuse this — the record is attribution, not access control — but every ' +
            'decision written here will name the principal that acted, not the one that owns the vault.',
    };
}

/**
 * Bind an unowned vault to this principal, once.
 *
 * Idempotent, and never destructive: an owner record that already exists is left
 * exactly as it is, whether it names this principal, another one, or nothing
 * readable. Returns what it found and what it did, so a caller can disclose it.
 */
export function adoptVault(identity = {}) {
    const before = describeVaultOwnership(identity);

    if (before.state !== OWNERSHIP_STATE.UNOWNED) {
        // Somebody else's vault, or already ours, or damaged. None of those is a
        // reason to write. A mismatch IS worth recording, so the ledger can answer
        // "when did this vault start being opened by somebody else".
        if (before.state === OWNERSHIP_STATE.OWNED_BY_ANOTHER) {
            recordOwnershipEvent(identity, 'VAULT_OPENED_BY_NON_OWNER', before.reason, {
                owner: before.owner,
            });
        }
        return { adopted: false, ...before };
    }

    if (!identity.username) {
        return {
            adopted: false,
            state: OWNERSHIP_STATE.UNOWNED,
            owner: null,
            reason: 'The acting principal has no username, so there is nothing to record as an owner.',
        };
    }

    // ── A DEGRADED RESOLUTION IS RECORDED, NOT PAPERED OVER ─────────────────
    //
    // On Windows a missing SID is not normal, and this record is permanent: the
    // vault is bound by name alone from here on, and §4's SID-first matching
    // never applies to it. Adoption still PROCEEDS — refusing would make a shell
    // with an unusual PATH able to stop a node working, which is the same
    // objection `autonomy.js` raises to a ladder that fails closed — but the
    // record says what it could not establish, so nobody later reads the absence
    // as "this platform has no SIDs".
    const sidDegraded = process.platform === 'win32' && !identity.sid;

    const record = {
        ownerVersion: 1,
        username: identity.username,
        sid: identity.sid || null,
        sidLookup: identity.sidLookup ?? null,
        boundByNameOnly: sidDegraded || undefined,
        platform: process.platform,
        adoptedAt: new Date().toISOString(),
        adoptedBy: buildIdentity(),
        _note:
            'Written by CAIRN when it first opened this vault, which had no owner. This is ATTRIBUTION, ' +
            'not access control: anyone who can write this directory can rewrite this file, so it cannot ' +
            'keep anybody out. It exists so that "this vault belongs to somebody else" is a statement ' +
            'CAIRN can make. See docs/adr/ADR-0021.',
    };

    try {
        // `wx` — create, and fail if it appeared since the read above. This guards a
        // RACE, not the ordinary case: the state check above already refuses to
        // reach this line when a record exists, so removing `wx` fails no test in
        // a single-threaded suite. It is defence in depth against two processes
        // both seeing UNOWNED, and it is labelled as such rather than left looking
        // like the thing doing the work — see §57.6's finding on exactly that.
        fs.writeFileSync(OWNER_PATH(), JSON.stringify(record, null, 2), { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
        return {
            adopted: false,
            state: OWNERSHIP_STATE.UNOWNED,
            owner: null,
            reason: `This vault could not be adopted: ${e.message}. CAIRN continues without an owner record.`,
        };
    }

    const reason =
        `This vault had no owner and has been adopted by ${identity.username}. It was created before ` +
        'v3.0, or by a build that did not record one.' +
        (sidDegraded
            ? ` **The Windows account identifier could not be resolved (${identity.sidLookup ?? 'reason not recorded'}), ` +
              `so this vault is bound by username alone.** Delete vault/owner.json and reopen CAIRN from ` +
              `Explorer or the Start Menu to record it properly.`
            : '');
    recordOwnershipEvent(identity, 'VAULT_ADOPTED', reason, { owner: record.username });

    return {
        adopted: true,
        state: OWNERSHIP_STATE.OWNED_BY_CALLER,
        owner: {
            username: record.username,
            sid: record.sid,
            platform: record.platform,
            adoptedAt: record.adoptedAt,
        },
        reason,
    };
}

/**
 * Put an ownership event in the hash-chained record.
 *
 * Never the reason a node fails to start. A vault whose ledger cannot be written
 * has a larger problem than its owner record, and throwing from here would turn a
 * disclosure into an outage.
 */
function recordOwnershipEvent(identity, decision, reasoning, payload) {
    try {
        appendDecision({
            // The second copy of `identity.sid || identity.username` — the
            // expression that wrote one operator into the chain under two names
            // depending on which shell launched CAIRN. Both sites now go through
            // the one rule, so a fix to it cannot reach only half the ledger.
            actor: actorForIdentity(identity),
            decision,
            outcome: 'EXECUTED',
            reasoning,
            payload: { ...payload, vaultOwnership: true, actorSubject: subjectForIdentity(identity) },
        });
    } catch {
        /* disclosure is best-effort; startup is not */
    }
}
