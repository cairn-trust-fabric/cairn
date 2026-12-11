/**
 * tests/crucible_blocking.test.js
 * -------------------------------
 * E2 — CRUCIBLE is declared BLOCKING, and now blocks.
 *
 * WHAT WAS WRONG
 * `CONTRACT_ENFORCEMENT` has named CRUCIBLE `BLOCKING` since the table was
 * written — "execution stops rather than proceeding on an unverified result" —
 * and `enforcePillarContract`, the only function implementing the BLOCKING /
 * ADVISORY distinction, **had no caller anywhere in the tree**. Found by the
 * dead-export checker (E1b, handover §88.2).
 *
 * Every call site used `validatePillarContract`, which returns errors and blocks
 * nothing. FORGE had the identical defect, it was fixed, and the fix never
 * propagated to CRUCIBLE — the project's recurring drift, this time between
 * pillars rather than between orchestrator routes.
 *
 * WHY IT MATTERS MORE HERE THAN ANYWHERE
 * CRUCIBLE is the verification pillar. Its contract requires a result to declare
 * `assuranceTier`, and the schema says why: *"A result that doesn't declare its
 * own strength is exactly the kind of silent over-claim ADR-0006 exists to
 * prevent."* An undeclared result flowing on unchallenged is how unverified code
 * reaches the vault wearing a passing audit record.
 *
 * WHAT WOULD PASS A BAD VERSION OF THIS SUITE
 * An implementation that blocked everything. So the tests carrying the claim are
 * the ones asserting a WELL-FORMED result passes through untouched — [1] and [6] —
 * and the one asserting the demotion is to the floor rather than to a
 * plausible-looking weaker grade — [3].
 */

import {
    enforcePillarContract,
    validatePillarContract,
    isBlockingPillar,
    CONTRACT_ENFORCEMENT,
} from '../src/contracts/pillarContracts.js';
import { GRADE, GRADE_ORDER } from '../src/forge/assuranceGrades.js';

/** A CRUCIBLE result that satisfies its contract. */
const wellFormed = {
    sandboxed: true,
    method: 'docker',
    assuranceTier: GRADE.SANDBOX_EXECUTED,
    ranSuccessfully: true,
    output: 'ok',
};

/** The defect the contract exists to catch: strength never declared. */
const noAssuranceTier = {
    sandboxed: true,
    method: 'docker',
    ranSuccessfully: true,
    output: 'ok',
};

describe('E2 — the verification pillar enforces its own contract', () => {
    test('[1] a well-formed result is not blocked', () => {
        // The load-bearing negative. A gate that refuses everything would pass any
        // test asserting only that a malformed result is caught, and would also make
        // the sandbox useless — which is how a control gets switched off.
        const r = enforcePillarContract('crucible', wellFormed, { throwOnBlock: false });
        expect(r.valid).toBe(true);
        expect(r.blocked).toBe(false);
        expect(r.errors).toEqual([]);
    });

    test('[2] a result that does not declare its strength IS blocked', () => {
        const r = enforcePillarContract('crucible', noAssuranceTier, { throwOnBlock: false });
        expect(r.valid).toBe(false);
        expect(r.blocked).toBe(true);
        expect(r.errors.join(' ')).toMatch(/assuranceTier/);
        expect(r.disclosure).toMatch(/BLOCKING/);
    });

    // INVARIANT: ADR-0007-crucible-blocking-not-advisory
    // CRUCIBLE proves code before execution is trusted, so a violated CRUCIBLE
    // contract must stop the result being treated as a verification — never be
    // downgraded to a note appended to an answer.
    test('[3] CRUCIBLE is BLOCKING, not ADVISORY — and the table says so', () => {
        expect(CONTRACT_ENFORCEMENT.crucible).toBe('BLOCKING');
        expect(isBlockingPillar('crucible')).toBe(true);
        // An advisory pillar returns a disclosure and blocked:false. If CRUCIBLE
        // ever silently becomes advisory, the sandbox stops refusing and nothing
        // else in the tree would notice.
        const advisory = enforcePillarContract('beacon', { status: 'delivered' }, { throwOnBlock: false });
        expect(advisory.blocked).toBe(false);
    });

    test('[4] UNVERIFIED is the floor of the ladder, so a demotion cannot flatter', () => {
        // `runInSandbox` demotes a blocked result to GRADE.UNVERIFIED. That is only
        // an honest demotion if nothing sits below it — otherwise "unverified" would
        // still be claiming more than nothing.
        expect(GRADE_ORDER[0]).toBe(GRADE.UNVERIFIED);
        expect(GRADE_ORDER.indexOf(GRADE.UNVERIFIED)).toBeLessThan(GRADE_ORDER.indexOf(GRADE.STATIC_ONLY));
        expect(GRADE_ORDER.indexOf(GRADE.UNVERIFIED)).toBeLessThan(
            GRADE_ORDER.indexOf(GRADE.SANDBOX_EXECUTED),
        );
    });

    test('[5] throwOnBlock is available and throws, for callers that want it', () => {
        // FORGE's site wants a value it can shape into a refusal; a caller that
        // genuinely cannot continue wants the throw. Both must work, or the next
        // caller re-implements the half that does not.
        expect(() => enforcePillarContract('crucible', noAssuranceTier)).toThrow(/CONTRACT VIOLATION/);
        expect(() => enforcePillarContract('crucible', wellFormed)).not.toThrow();
    });

    test('[6] enforcement agrees with validation on what is valid', () => {
        // Two functions answering the same question must not drift, which is the
        // defect this whole track exists to catch. `enforcePillarContract` is a
        // decision layered on `validatePillarContract`, never a second opinion.
        for (const payload of [wellFormed, noAssuranceTier, {}, { sandboxed: true }]) {
            const v = validatePillarContract('crucible', payload);
            const e = enforcePillarContract('crucible', payload, { throwOnBlock: false });
            expect(e.valid).toBe(v.valid);
            expect(e.errors).toEqual(v.valid ? [] : v.errors);
        }
    });

    test('[7] a static-only result must still say why nothing ran', () => {
        // The conditional half of the contract. "static_only" with no reason is an
        // unexplained downgrade, and unexplained downgrades are how a weak check
        // comes to be read as a strong one.
        const unexplained = { sandboxed: false, method: 'none', assuranceTier: GRADE.STATIC_ONLY };
        expect(enforcePillarContract('crucible', unexplained, { throwOnBlock: false }).blocked).toBe(true);

        const explained = { ...unexplained, reason: 'Docker is not available on this host.' };
        expect(enforcePillarContract('crucible', explained, { throwOnBlock: false }).blocked).toBe(false);
    });
});
