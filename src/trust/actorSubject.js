/**
 * src/trust/actorSubject.js
 * -------------------------
 * WHAT KIND OF THING is named by a decision record's `actor`?
 *
 * ADR-0021 §5's companion. `actorEra.js` answers *when* the field was written and
 * therefore what it meant; this answers *what sort of subject* it names. Both are
 * readers, both are forward-only, and neither rewrites a byte of the chain.
 *
 * ── THE MEASUREMENT THAT MADE THIS NECESSARY ────────────────────────────────
 *
 * B2's T0 counted the `actor` column on a single-operator desktop
 * (`docs/B2-SEATS-PLAN.md` §T0). **17 distinct values, one human.** They were not
 * 17 principals; they were six different kinds of thing sharing one column:
 *
 *     1,455  S-1-5-21-…-1001                        the operator, by SID
 *        46  alex                                  THE SAME OPERATOR, by name
 *       228  PATH / path / forge / BEACON           pillars, not people
 *        73  path, beacon, compass, atlas, …        a comma-joined LIST of pillars
 *       182  unassigned / unknown / unattributed    placeholders
 *        42  cairn:lifecycle / a run name           subsystems
 *
 * Nothing in the product could tell those apart, so every reader that counted
 * `actor` — the evidence bundle, the era summary, and the seat roster B2 is about
 * to build — was counting a mixture and reporting it as principals.
 *
 * ── DOES A PILLAR BELONG IN A COLUMN CALLED `actor`? YES, AND IT IS SAID ────
 *
 * This was a real decision, taken here rather than left to be discovered.
 *
 * The tempting answer is no: `actor` names the accountable principal, so a
 * `CLOUD_SPEND` by PATH should be recorded against the operator. That answer is
 * wrong, and it is wrong in the direction this codebase spends most of its time
 * correcting. `meter.js` and `egressGate.js` write from background paths that
 * carry no session; resolving "the operator" there would return **the account the
 * server runs as** — which is exactly the hub-attribution defect `docs/CLAIMS.md`
 * already narrows a row for, and `tests/hub_attribution_limit.test.js` pins. It
 * would attribute a machine's spending to a human who may never have asked for
 * it, and it would do so with a straight face because the column would finally
 * look uniform.
 *
 * A pillar genuinely is what acted. The honest fix is not to launder it into a
 * person; it is to **say which one the record names**, so a reader counting people
 * can exclude what is not a person. Hence the closed set below and the stamp.
 *
 * ── WHY THE STAMP, AND WHY IT IS NOT A VERSION CONSTANT ─────────────────────
 *
 * `actorEra.js` could version the meaning of `actor` because a discriminator
 * already existed in the chain — `payload.cairnBuild`. Nothing in the chain
 * distinguishes a pillar from a person, so one is added: `payload.actorSubject`,
 * written by the writers going forward, inside the hashed body like everything
 * else.
 *
 * The discriminator is therefore **the presence of the stamp**, not a version
 * number. That is deliberate. A version constant would have to name a release
 * that has not shipped yet, and would then be a claim about the future sitting in
 * a module whose whole job is to refuse claims it cannot support.
 *
 * ── WHAT IT REFUSES TO DO ───────────────────────────────────────────────────
 *
 * For a record written before the stamp, this INFERS — and every answer says so,
 * and says what it inferred from. The order is strongest evidence first:
 *
 *   stamped   the record says so itself, in the hashed body.
 *   writer    another chain-protected field identifies the writer, and that
 *             writer's actor is one kind of thing by construction. A record with
 *             `policyContext.engine` was written by `authorizeAction`, whose actor
 *             is always the resolved principal; one with `payload.pillar` was
 *             written by the meter or the egress gate.
 *   shape     the string itself looks like a SID, a known pillar name, a
 *             `cairn:`-prefixed subsystem, or a known placeholder.
 *
 * Anything else is UNKNOWN. Not "probably a person" — `affectionate-sweet-sagan`
 * is in that column, and so is `ProbeOperator`, and a reader that called them
 * people would produce exactly the flattering headcount B2 must not ship.
 */

import { PILLARS } from '../fleet/pillarBacking.js';
import { ATTRIBUTE_SOURCE } from './schemas.js';

/**
 * What an `actor` names. Closed set — a seventh kind is a decision, in the same
 * way {@link ATTRIBUTE_SOURCE} is closed.
 */
export const ACTOR_SUBJECT = Object.freeze({
    /** A human principal: an OS login, or an identity a provider vouched for. */
    PERSON: 'person',
    /** One of CAIRN's own pillars, acting as a component of the product. */
    PILLAR: 'pillar',
    /**
     * SEVERAL pillars, comma-joined into one string. Its own kind rather than a
     * variant of PILLAR, because it is a shape the column should never have had:
     * 73 records on the measured install name six subjects in one field, and a
     * reader that counted them as one actor would be as wrong as one that counted
     * them as six.
     */
    PILLARS: 'pillars',
    /** CAIRN itself — `cairn:lifecycle`, `scheduler:proactive`. Not a person. */
    SUBSYSTEM: 'subsystem',
    /** A word standing in for an absent principal. Never evidence of one. */
    PLACEHOLDER: 'placeholder',
    /** Pre-stamp and unrecognised. The refusal to guess, not a sixth category. */
    UNKNOWN: 'unknown',
});

/** How an answer was reached. `stamped` is the record's own word; the rest are ours. */
export const SUBJECT_BASIS = Object.freeze({
    STAMPED: 'stamped',
    WRITER: 'writer',
    SHAPE: 'shape',
    NONE: 'none',
});

/** What sort of identifier the actor string is. Recorded, never inferred. */
export const ACTOR_ID_KIND = Object.freeze({
    /** A Windows security identifier. Survives a rename; PATH-independent since the anchor. */
    SID: 'sid',
    /** An identity provider's subject, namespaced by provider. Globally stable. */
    IDP_SUBJECT: 'idp-subject',
    /** An operating-system account name. Stable on one machine, ambiguous across a domain. */
    USERNAME: 'username',
});

const VALID_KINDS = new Set(Object.values(ACTOR_SUBJECT));

/** Lower-cased pillar names, for the shape test. */
const PILLAR_SET = new Set(PILLARS.map((p) => p.toLowerCase()));

/**
 * Placeholders seen in this ledger. A closed list rather than a pattern: these
 * are words CAIRN itself wrote, and treating any unrecognised short word as a
 * placeholder would swallow real usernames.
 *
 * `unknown` is in this list AND is `resolveIdentity`'s fallback username, so a
 * pre-stamp record whose actor is `unknown` is genuinely ambiguous between "no
 * principal was recorded" and "the OS would not name the principal". Both are
 * absences, neither is a person, and the stamp removes the ambiguity going
 * forward — which is the clearest single argument for having added it.
 */
const PLACEHOLDERS = new Set(['unassigned', 'unknown', 'unattributed', 'restricted', 'system']);

/** A Windows SID: `S-1-5-21-…`. Anchored at both ends so a name containing one does not match. */
const SID_PATTERN = /^S-\d+(-\d+)+$/i;

/** Subsystem actors are namespaced with a colon: `cairn:lifecycle`, `scheduler:proactive`. */
const SUBSYSTEM_PATTERN = /^(cairn|scheduler|agent|operator):/i;

/**
 * The string to write into `actor` for this identity.
 *
 * **The single place that decides.** It was `identity.sid || identity.username`,
 * inline at the one call site that mattered and duplicated at a second — and that
 * expression is the defect B2's T0 found: `sid` is resolved through `whoami`,
 * which fails when a shell puts Git for Windows' Unix `whoami` ahead of System32,
 * so the same human was written as `S-1-5-21-…-1001` from one shell and `alex`
 * from another. Both forms are current, both at 2.9.0, both on the identical
 * decision string.
 *
 * Two things fix it and they are different in kind:
 *
 *   1. `resolveIdentity` no longer asks PATH where `whoami` is (governanceGate.js),
 *      which removes the cause that was actually observed;
 *   2. `actorAnchor.js` pins the answer per machine, which removes the CLASS —
 *      a timeout, a hardened image with no `whoami.exe`, a stripped `SystemRoot`
 *      would each have flipped it again. §102.6's lesson, with attribution as its
 *      subject: an identifier that is stable most of the time is indistinguishable
 *      from a correct one until the day it is not.
 *
 * The anchored value arrives on the identity as `ledgerActor`. The fallback below
 * is not dead code — `__setIdentityForTests` and any caller constructing an
 * identity directly reach it — but it is a fallback, and a record written through
 * it carries `anchored: false` so a reader is never told otherwise.
 *
 * An IdP subject is never anchored: it is already stable everywhere, and pinning
 * it per machine would be wrong on the one deployment (a hub) where several
 * people share the install.
 */
export function actorForIdentity(identity = {}) {
    if (identity?.provenance?.id === ATTRIBUTE_SOURCE.IDP && identity.id) return identity.id;
    if (identity?.ledgerActor) return identity.ledgerActor;
    return identity?.sid || identity?.username || null;
}

/**
 * The discriminator stamped into `payload.actorSubject` for a person record.
 *
 * It carries the username ALONGSIDE the actor, deliberately. That is what makes a
 * name-keyed record and a SID-keyed record for one human reconcilable by a
 * reader — B2's T2 needs exactly this to avoid minting a second seat for an
 * operator who changed shell, and it needs it from the record rather than from a
 * file it has to trust separately.
 */
export function subjectForIdentity(identity = {}) {
    const idp = identity?.provenance?.id === ATTRIBUTE_SOURCE.IDP;
    const actor = actorForIdentity(identity);
    return {
        kind: ACTOR_SUBJECT.PERSON,
        idKind: idp
            ? ACTOR_ID_KIND.IDP_SUBJECT
            : actor && SID_PATTERN.test(actor)
              ? ACTOR_ID_KIND.SID
              : ACTOR_ID_KIND.USERNAME,
        // Was the value taken from this machine's anchor, or resolved fresh? A
        // reader must be able to tell a pinned actor from one that happened to
        // come out the same way twice.
        anchored: Boolean(identity?.ledgerActor) && !idp,
        username: identity?.username ?? null,
        // Both null off Windows and on an IdP identity. Written rather than
        // omitted: an absent key cannot distinguish "no SID here" from "this
        // record predates the field".
        sid: identity?.sid ?? null,
        // The lookup's own account of itself — `resolved`, `not-applicable`, or
        // the reason it failed. This is the field that would have made the
        // original defect visible in the ledger instead of in a census a
        // fortnight later.
        sidLookup: identity?.sidLookup ?? null,
        idBasis: identity?.provenance?.id ?? null,
    };
}

/**
 * The discriminator for a record written by a pillar.
 *
 * Accepts the comma-joined form because that is what is in the column, and splits
 * it rather than storing it whole: a reader asking "which pillars" should not have
 * to re-parse a display string.
 */
export function subjectForPillar(pillar) {
    const names = String(pillar ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
    return {
        kind: names.length > 1 ? ACTOR_SUBJECT.PILLARS : ACTOR_SUBJECT.PILLAR,
        pillars: names,
        // Said in the record, not only in this file's header: a pillar is a part
        // of CAIRN, and no human is named by this decision.
        note: 'A CAIRN pillar acted here. This record names a component of the product, not a person.',
    };
}

/**
 * What does this record's `actor` name, and how do we know?
 *
 * @param {object} record a row from `listDecisions` / `getTrace`
 * @returns {{kind: string, basis: string, actor: string|null, pillars: string[]|null,
 *            username: string|null, anchored: boolean, note: string}}
 */
export function describeActorSubject(record = {}) {
    const actor = record?.actor ?? null;
    const payload = record?.payload ?? {};
    const stamp = payload?.actorSubject;

    // 1. The record says so itself, inside the hashed body.
    if (stamp && VALID_KINDS.has(stamp.kind)) {
        return {
            kind: stamp.kind,
            basis: SUBJECT_BASIS.STAMPED,
            actor,
            pillars: Array.isArray(stamp.pillars) ? stamp.pillars : null,
            username: stamp.username ?? null,
            anchored: stamp.anchored === true,
            note:
                stamp.kind === ACTOR_SUBJECT.PERSON
                    ? `This record states that its actor is a person, identified by ${stamp.idKind ?? 'an unrecorded kind of id'}` +
                      (stamp.anchored
                          ? ', pinned to this machine so a failed SID lookup cannot rename them.'
                          : ', resolved at the time and NOT pinned — a differently-launched shell could have produced another value.')
                    : 'This record states what wrote it, so no inference was needed.',
        };
    }

    // 2. Another chain-protected field identifies the writer, and that writer's
    //    actor is one kind of thing by construction. Stronger than the string.
    if (payload?.policyContext?.engine) {
        return {
            kind: ACTOR_SUBJECT.PERSON,
            basis: SUBJECT_BASIS.WRITER,
            actor,
            pillars: null,
            username: null,
            anchored: false,
            note:
                'This record was written by the governance gate, whose actor is always the resolved ' +
                'principal, so it names a person. WHICH person is not settled by this: before the ' +
                'actor was pinned, one human could be written under their SID or under their ' +
                'username depending on which shell launched CAIRN.',
        };
    }

    if (payload?.pillar) {
        const s = subjectForPillar(payload.pillar);
        return {
            kind: s.kind,
            basis: SUBJECT_BASIS.WRITER,
            actor,
            pillars: s.pillars,
            username: null,
            anchored: false,
            note: 'The record carries a `pillar` in its payload, so a pillar acted here, not a person.',
        };
    }

    // 3. The shape of the string. Weakest, and labelled as such.
    if (actor && SID_PATTERN.test(actor)) {
        return shape(
            ACTOR_SUBJECT.PERSON,
            actor,
            'This actor is a Windows security identifier, which names an OS principal.',
        );
    }
    if (actor && SUBSYSTEM_PATTERN.test(actor)) {
        return shape(
            ACTOR_SUBJECT.SUBSYSTEM,
            actor,
            'This actor is namespaced to a CAIRN subsystem, not to a principal.',
        );
    }
    if (actor && PLACEHOLDERS.has(actor.toLowerCase())) {
        return shape(
            ACTOR_SUBJECT.PLACEHOLDER,
            actor,
            'This actor is a placeholder CAIRN wrote where it had no principal. It is not evidence of one.',
        );
    }
    if (actor) {
        const names = actor
            .split(',')
            .map((p) => p.trim().toLowerCase())
            .filter(Boolean);
        if (names.length && names.every((n) => PILLAR_SET.has(n))) {
            const r = shape(
                names.length > 1 ? ACTOR_SUBJECT.PILLARS : ACTOR_SUBJECT.PILLAR,
                actor,
                'Every name in this actor is a CAIRN pillar, so a component of the product acted here.',
            );
            r.pillars = names;
            return r;
        }
    }

    return {
        kind: ACTOR_SUBJECT.UNKNOWN,
        basis: actor ? SUBJECT_BASIS.SHAPE : SUBJECT_BASIS.NONE,
        actor,
        pillars: null,
        username: null,
        anchored: false,
        note: actor
            ? 'This record predates the actor stamp and its actor matches nothing this reader ' +
              'recognises. It is NOT reported as a person: a run name and a probe account are both ' +
              'in this column, and counting them as people would inflate a headcount.'
            : 'This record has no actor at all, so nothing is claimed about who or what acted.',
    };
}

function shape(kind, actor, why) {
    return {
        kind,
        basis: SUBJECT_BASIS.SHAPE,
        actor,
        pillars: null,
        username: null,
        anchored: false,
        note: `${why} Inferred from the actor string, because this record predates the stamp.`,
    };
}

/**
 * Summarise a window of records by what their actors NAME.
 *
 * The question B2's T0 had to answer by hand, and the one an auditor asks
 * immediately after "how much of this predates the identity model": *how many
 * people are in here?*
 *
 * ── WHY THIS REPORTS A BOUND AND NOT A COUNT ────────────────────────────────
 *
 * Because a count would be a lie on any ledger with pre-stamp records in it. On
 * the measured install, `alex` and `S-1-5-21-…-1001` are two actors and one
 * human, and no field in those 1,501 records says so — the payload of a 2.9.0
 * gate record carries `toolName`, `capability`, `risk`, `argKeys`, `findings`,
 * `structural`, `policyContext`, `client` and `cairnBuild`, and not one identity
 * attribute. The information was never written, so it cannot be recovered, and
 * the ledger must not be rewritten to add it.
 *
 * What CAN be said is said: distinct actors is an UPPER BOUND on people, the
 * stamped records reconcile by username, and the number of records for which
 * neither is possible is reported rather than absorbed.
 */
export function summariseActorSubjects(records = []) {
    const byKind = Object.fromEntries(Object.values(ACTOR_SUBJECT).map((k) => [k, 0]));
    const byBasis = Object.fromEntries(Object.values(SUBJECT_BASIS).map((b) => [b, 0]));
    const personActors = new Set();
    const reconciledPeople = new Set();
    let personRecords = 0;
    let unstampedPersonRecords = 0;

    for (const r of records) {
        const d = describeActorSubject(r);
        byKind[d.kind]++;
        byBasis[d.basis]++;
        if (d.kind !== ACTOR_SUBJECT.PERSON) continue;
        personRecords++;
        if (d.actor) personActors.add(d.actor);
        if (d.basis === SUBJECT_BASIS.STAMPED && d.username) reconciledPeople.add(d.username.toLowerCase());
        else unstampedPersonRecords++;
    }

    const total = records.length;
    return {
        total,
        byKind,
        byBasis,
        people: {
            records: personRecords,
            /** Distinct strings. An upper bound while `unstamped` is non-zero. */
            distinctActors: personActors.size,
            actors: [...personActors].sort(),
            /**
             * Distinct usernames across STAMPED records only. These genuinely are
             * people: the stamp carries the username beside the actor, so two
             * differently-keyed records for one human collapse here.
             */
            reconciled: reconciledPeople.size,
            unstamped: unstampedPersonRecords,
        },
        note:
            total === 0
                ? 'No records were examined, so nothing is claimed about this ledger.'
                : personRecords === 0
                  ? `None of these ${total} record(s) names a person. Every actor is a pillar, a subsystem, a ` +
                    'placeholder, or a value this reader will not guess at.'
                  : unstampedPersonRecords === 0
                    ? `${reconciledPeople.size} distinct person/people across ${personRecords} record(s). Every one ` +
                      'carries the actor stamp, so records keyed differently for the same human are reconciled by ' +
                      'username rather than counted twice.'
                    : `${personActors.size} distinct person ACTOR(S) across ${personRecords} record(s), of which ` +
                      `${unstampedPersonRecords} predate the actor stamp. Read the actor count as an UPPER BOUND on ` +
                      'the number of people, never as a headcount: before the actor was pinned to this machine, one ' +
                      'human was written under their Windows SID or under their username depending on which shell ' +
                      'launched CAIRN, and nothing in those records says the two are the same person. The records ' +
                      'are genuine and the chain over them is intact — they are not rewritten, because a hashed ' +
                      'field that changed would be indistinguishable from tampering.',
    };
}
