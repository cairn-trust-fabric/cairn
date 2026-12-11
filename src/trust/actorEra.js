/**
 * src/trust/actorEra.js
 * ----------------------
 * What does the `actor` on this decision record actually mean?
 *
 * ADR-0021 §5. v3.0 V1.
 *
 * ── WHY THIS IS A READER AND NOT A MIGRATION ────────────────────────────────
 *
 * `appendDecision` writes `actor` into the hashed body of every record, so it is
 * inside the chain. **It therefore cannot be restated.** Rewriting it to mean
 * something new is not a migration; it is indistinguishable from tampering, and
 * the chain is the product. Anyone can recompute the hashes and find that the
 * history changed under them, which is precisely the property CAIRN sells.
 *
 * So the field's meaning is versioned rather than its contents. Two eras:
 *
 *   before 2.6.0   `actor` is the operating-system user who was logged in. CAIRN
 *                  had no principal model, so it names a LOGIN SESSION, not
 *                  anybody CAIRN had established anything about.
 *   2.6.0 onward   `actor` is the acting principal, and the record states the
 *                  BASIS of the identity attributes the decision consumed.
 *
 * The discriminator was already there and already chain-protected:
 * `payload.cairnBuild`, stamped into every record by `appendDecision` for exactly
 * this class of question. Nothing new had to be written into the ledger to make
 * this answerable — which is the whole reason §5 was cheap once a version
 * boundary existed, and why it was blocked until 2.6.0 shipped.
 *
 * ── THE PRECEDENT ───────────────────────────────────────────────────────────
 *
 * §29.5. Records written before 2026-08-20 carry a corporate `ruleCount` that
 * counted rule types nothing enforced. The chain is intact and the records are
 * genuine; the field is not evidence of what was enforced. The answer then was to
 * state what the field means per era rather than to falsify the chain, and this is
 * that answer applied to a second field.
 *
 * ── WHAT THIS REFUSES TO DO ─────────────────────────────────────────────────
 *
 * It does not guess. A record with no `cairnBuild` at all predates the build
 * stamp, and this reports that it cannot name the build rather than assuming one
 * — §55.4's rule, that a number you cannot compute is never zero, applied to a
 * provenance question. Such a record is still definitely pre-V1, because the
 * stamp is older than 2.6.0, and that much IS stated.
 *
 * ── AND ONE THING IT COULD NOT ANSWER AT ALL ────────────────────────────────
 *
 * The era says WHEN the field was written and therefore what it meant. It never
 * said what SORT of thing the field names — and B2's T0 found the column holds
 * people, pillars, subsystems and placeholders on a single-operator desktop, so
 * an era summary on its own reports a mixture and calls it principals. That is
 * `actorSubject.js`, composed in below as `subject`. Separate modules because
 * they are separate questions: a pillar record has an era too, and a 2.9.0
 * record naming `PATH` is `principal`-era and not a principal.
 */

import { describeActorSubject, summariseActorSubjects, ACTOR_SUBJECT } from './actorSubject.js';

/**
 * The version at which `actor` began naming a principal rather than a login.
 *
 * A constant rather than a lookup of "the current version": the boundary is a
 * historical fact about when the meaning changed, and tying it to whatever is
 * running would silently re-date every past record on the next release.
 */
export const ACTOR_PRINCIPAL_SINCE = '2.6.0';

export const ACTOR_ERA = Object.freeze({
    /** Recorded by a build at or after {@link ACTOR_PRINCIPAL_SINCE}. */
    PRINCIPAL: 'principal',
    /** Recorded before it. `actor` is the OS login, and nothing more. */
    OS_LOGIN: 'os-login',
    /** Recorded before the build stamp existed. Pre-V1, and the build is unknown. */
    UNSTAMPED: 'unstamped',
});

/** Numeric compare of two dotted versions. Returns <0, 0 or >0. */
function compareVersions(a, b) {
    const pa = String(a)
        .split('.')
        .map((n) => parseInt(n, 10) || 0);
    const pb = String(b)
        .split('.')
        .map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (d !== 0) return d;
    }
    return 0;
}

/**
 * Read one decision record and say what its `actor` means.
 *
 * Takes a record rather than an id so it can be used over `listDecisions`,
 * `getTrace` and an evidence bundle without any of them growing a dependency on
 * the ledger's read path.
 *
 * @param {object} record a row from `listDecisions` / `getTrace`
 * @returns {{actor: string|null, subject: object, era: string, build: string|null,
 *            basis: string|null, authenticated: boolean, meaning: string}}
 */
export function describeActor(record = {}) {
    const actor = record?.actor ?? null;
    const build = record?.payload?.cairnBuild?.version ?? null;

    // WHAT the actor names, beside WHEN it was written. Carried on every branch,
    // including the pre-V1 ones: a 2.2.1 record naming `PATH` is a login-era
    // record that names no login, and reporting only the era would let a reader
    // take it for one.
    const subject = describeActorSubject(record);

    // The identity basis the ladder recorded for this decision, where there was
    // one. Absent on every pre-V1 record, and absent on a V1 record whose ladder
    // read no identity attribute — those are different things and neither is
    // reported as `asserted`.
    const basis = record?.payload?.policyContext?.autonomy?.identityBasis ?? null;

    if (!build) {
        return {
            actor,
            subject,
            era: ACTOR_ERA.UNSTAMPED,
            build: null,
            basis: null,
            authenticated: false,
            meaning:
                'This record predates the build stamp, so the software that wrote it cannot be named. ' +
                'Its actor is the operating-system user who was logged in — CAIRN had no principal ' +
                'model at the time, so it identifies a login session rather than anyone CAIRN checked.',
        };
    }

    if (compareVersions(build, ACTOR_PRINCIPAL_SINCE) < 0) {
        return {
            actor,
            subject,
            era: ACTOR_ERA.OS_LOGIN,
            build,
            basis: null,
            authenticated: false,
            meaning:
                `Written by ${build}, before CAIRN had a principal model. Its actor is the ` +
                'operating-system user who was logged in: a login session, not an identity CAIRN ' +
                'established anything about. Do not read it as the person who is accountable.',
        };
    }

    return {
        actor,
        subject,
        era: ACTOR_ERA.PRINCIPAL,
        build,
        basis,
        // `authenticated` here describes what the RECORD claims about its own
        // decision, and stays false for `asserted` and for `null` alike. A ladder
        // that read no identity attribute established nothing about the principal,
        // which is not the same as establishing that it was unverified — but it is
        // equally not a check, and reporting it as one would be the overstatement
        // this whole ADR exists to remove.
        authenticated: basis === 'authenticated',
        meaning:
            // A V1 record whose actor is a PILLAR is still a V1 record, and
            // saying "its actor is the acting principal" over `PATH` would be the
            // overstatement this module exists to remove — repeated at the one
            // point where a reader is most likely to believe it. Only the two
            // kinds that CAN be a principal keep the original sentence: a person,
            // and one this reader declines to classify.
            (subject.kind !== ACTOR_SUBJECT.PERSON && subject.kind !== ACTOR_SUBJECT.UNKNOWN
                ? `Written by ${build}. Its actor is NOT a person. ${subject.note} `
                : `Written by ${build}. Its actor is the acting principal. `) +
            (basis === 'authenticated'
                ? 'Every identity attribute the autonomy decision consumed came from the operating ' +
                  'system or from an operator-declared vault file.'
                : basis === 'asserted'
                  ? 'At least one identity attribute the autonomy decision rested on was an ' +
                    'unverified claim rather than a checked value. The ceiling was honoured, not enforced.'
                  : 'No autonomy rule read an identity attribute for this decision, so nothing is ' +
                    'claimed about how well the principal was established.'),
    };
}

/**
 * Summarise a whole window of records by era.
 *
 * The number an auditor asks for first — *"how much of this ledger predates the
 * identity model?"* — and one nobody could answer before, because the eras were
 * indistinguishable.
 */
export function summariseActorEras(records = []) {
    const counts = { [ACTOR_ERA.PRINCIPAL]: 0, [ACTOR_ERA.OS_LOGIN]: 0, [ACTOR_ERA.UNSTAMPED]: 0 };
    let authenticated = 0;
    for (const r of records) {
        const d = describeActor(r);
        counts[d.era]++;
        if (d.authenticated) authenticated++;
    }
    const total = records.length;
    const preV1 = counts[ACTOR_ERA.OS_LOGIN] + counts[ACTOR_ERA.UNSTAMPED];
    return {
        total,
        ...counts,
        authenticated,
        boundary: ACTOR_PRINCIPAL_SINCE,
        // ── AND WHAT THOSE ACTORS ARE ───────────────────────────────────────
        // Carried here rather than left for each caller to fetch separately,
        // because the era counts are the exact number a reader is most tempted to
        // read as a headcount. On the install this was measured against, "1,501
        // principal-era records" covers 17 actor strings, four kinds of subject
        // and one human. The two answers belong in the same object.
        subjects: summariseActorSubjects(records),
        note:
            total === 0
                ? 'No records were examined, so nothing is claimed about this ledger.'
                : `${preV1} of ${total} record(s) predate ${ACTOR_PRINCIPAL_SINCE} and name a ` +
                  `login session rather than a principal. Their actor is genuine and the chain over ` +
                  `them is intact — the field simply meant something weaker when it was written, and ` +
                  `it is not rewritten, because a hashed field that changed would be indistinguishable ` +
                  `from tampering.`,
    };
}
