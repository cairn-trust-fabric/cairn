/**
 * src/forge/assuranceGrades.js
 * ----------------------------
 * THE assurance vocabulary. One ladder, one spelling, one place.
 *
 * WHY THIS FILE EXISTS
 * CAIRN had two vocabularies for the same fact, and nothing connected them:
 *
 *   src/utils/sandbox.js, windowsSandbox.js  emitted  'sandbox_verified'
 *   src/forge/verifiedExecution.js           defined  'sandbox_executed'
 *
 * Both named the identical rung — code ran once in an isolated environment
 * without throwing — so a result graded by one half of the system could not be
 * compared with a result graded by the other. `gradeAtLeast('sandbox_verified',
 * 'sandbox_executed')` was false, because `indexOf` returned -1 for a grade that
 * was not on the ladder at all. A policy demanding sandbox execution would have
 * rejected genuine sandbox execution, and silently: -1 >= 2 is just `false`, not
 * an error. The operator-facing test plan asked for `sandbox_executed`, which the
 * sandbox path never emitted, so a correct pass read as a failure.
 *
 * WHY 'sandbox_executed' IS THE SURVIVING NAME
 * Not arbitrary. `sandbox_verified` overstates the evidence: running once without
 * throwing verifies nothing about whether the code does what was asked. A script
 * that returns the wrong answer earns this rung. "Executed" is what actually
 * happened; "verified" is a claim the rung cannot support, and the tiers above it
 * (behaviour_checked, deterministic, idempotent) are precisely the ones that can.
 * Keeping the over-claiming name on the weakest executed tier would have been
 * ADR-0006 violated in its own vocabulary.
 *
 * NOTHING MAY REDEFINE THESE STRINGS. `tests/assurance_vocabulary.test.js` scans
 * src/ and tools/ for a literal 'sandbox_verified' and fails on any reappearance,
 * rather than trusting reviewers to notice a second ladder being born. A
 * maintained list of allowed spellings would have to be updated by whoever just
 * introduced the drift, which is exactly when it will not be.
 *
 * This module is a LEAF — it imports nothing. sandbox.js and verifiedExecution.js
 * both depend on it, and verifiedExecution.js already imports sandbox.js, so the
 * constants could not live in either without creating a cycle.
 */

export const GRADE = {
    /** Nothing was executed and nothing was checked. */
    UNVERIFIED: 'unverified',
    /** Parsed and pattern-checked. Nothing ran. */
    STATIC_ONLY: 'static_only',
    /** Ran once in an isolated environment without throwing. Says nothing about correctness. */
    SANDBOX_EXECUTED: 'sandbox_executed',
    /** Produced correct output for checks derived from the instruction. */
    BEHAVIOUR_CHECKED: 'behaviour_checked',
    /** Repeated runs agree — no hidden clock/random/network dependence. */
    DETERMINISTIC: 'deterministic',
    /** Running twice does not compound side effects. */
    IDEMPOTENT: 'idempotent',
};

/** Strictly ascending. Index is the comparison; never reorder without a migration. */
export const GRADE_ORDER = [
    GRADE.UNVERIFIED,
    GRADE.STATIC_ONLY,
    GRADE.SANDBOX_EXECUTED,
    GRADE.BEHAVIOUR_CHECKED,
    GRADE.DETERMINISTIC,
    GRADE.IDEMPOTENT,
];

/**
 * The subset CRUCIBLE itself can emit. CRUCIBLE runs code; it does not derive
 * acceptance checks, so it cannot honestly award anything above SANDBOX_EXECUTED.
 * The higher rungs are verifiedExecution.js's to award.
 *
 * This is deliberately NARROWER than GRADE_ORDER. Validating CRUCIBLE against the
 * full ladder would let a malformed result claim `idempotent` from a component
 * that never ran an idempotence check.
 */
export const CRUCIBLE_TIERS = [GRADE.STATIC_ONLY, GRADE.SANDBOX_EXECUTED];

/**
 * Is `actual` at least as strong as `required`?
 *
 * Throws on an unknown grade rather than returning false. An unrecognised grade
 * is a bug in the caller, and answering "no" to it silently is how the two-ladder
 * problem stayed invisible: the comparison kept working, it just kept being wrong.
 */
export function gradeAtLeast(actual, required) {
    const a = GRADE_ORDER.indexOf(actual);
    const r = GRADE_ORDER.indexOf(required);
    if (a === -1) throw new Error(`Unknown assurance grade: '${actual}'. Valid: ${GRADE_ORDER.join(', ')}`);
    if (r === -1) throw new Error(`Unknown assurance grade: '${required}'. Valid: ${GRADE_ORDER.join(', ')}`);
    return a >= r;
}

/** True when the grade means code actually ran somewhere isolated. */
export function isExecuted(grade) {
    return GRADE_ORDER.indexOf(grade) >= GRADE_ORDER.indexOf(GRADE.SANDBOX_EXECUTED);
}
