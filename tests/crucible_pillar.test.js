import { validatePillarContract, PILLAR_SCHEMAS } from '../src/contracts/pillarContracts.js';
import { runInSandbox } from '../src/utils/sandbox.js';
import { GRADE, CRUCIBLE_TIERS } from '../src/forge/assuranceGrades.js';

describe('CRUCIBLE 7th Execution Pillar Contract & Behavior', () => {
    test('PILLAR_SCHEMAS includes crucible with conditional requirement for ranSuccessfully', () => {
        expect(PILLAR_SCHEMAS.crucible).toBeDefined();
        // ranSuccessfully is deliberately NOT in the blanket required array —
        // see conditionalRequired below. A prior version of this test locked
        // in the old, buggy shape where it WAS blanket-required, which meant
        // sandbox.js's own honest null (when sandboxed:false, nothing ran)
        // was wrongly flagged as a missing field. This assertion checks the
        // corrected design, not the old one.
        expect(PILLAR_SCHEMAS.crucible.required).toEqual(['sandboxed', 'method', 'assuranceTier']);
        expect(PILLAR_SCHEMAS.crucible.conditionalRequired).toBeDefined();
        expect(PILLAR_SCHEMAS.forge.types.crucibleResult).toBe('object');
    });

    test('ranSuccessfully IS required when sandboxed is true — a real execution happened and its outcome must be reported', () => {
        const missingOutcome = { sandboxed: true, method: 'docker', assuranceTier: GRADE.SANDBOX_EXECUTED }; // ran, but outcome not reported — should fail
        const validation = validatePillarContract('crucible', missingOutcome);
        expect(validation.valid).toBe(false);
        expect(validation.errors.some((e) => e.includes('ranSuccessfully'))).toBe(true);
    });

    test('ranSuccessfully is NOT required when sandboxed is false — null is the honest, correct value, not a violation', () => {
        const honestNA = {
            sandboxed: false,
            method: 'unavailable',
            assuranceTier: 'static_only',
            ranSuccessfully: null,
            reason: 'Docker absent',
        };
        const validation = validatePillarContract('crucible', honestNA);
        expect(validation.valid).toBe(true);
        expect(validation.errors.length).toBe(0);
    });

    test('validatePillarContract accepts valid crucible payload', () => {
        const validCrucible = {
            sandboxed: false,
            method: 'unavailable',
            assuranceTier: 'static_only',
            ranSuccessfully: false,
            reason: 'Docker absent',
        };
        const validation = validatePillarContract('crucible', validCrucible);
        expect(validation.valid).toBe(true);
        expect(validation.errors.length).toBe(0);
    });

    test('validatePillarContract rejects invalid crucible payload', () => {
        const invalidCrucible = {
            sandboxed: 'not-a-boolean', // wrong type
            // missing method
        };
        const validation = validatePillarContract('crucible', invalidCrucible);
        expect(validation.valid).toBe(false);
        expect(validation.errors.length).toBeGreaterThan(0);
    });

    test('validatePillarContract validates chained FORGE payload with crucibleResult', () => {
        const validForge = {
            code: 'console.log("hello")',
            language: 'javascript',
            targetPath: 'scratch/hello.js',
            crucibleResult: {
                sandboxed: false,
                method: 'unavailable',
                ranSuccessfully: null,
                reason: 'Docker absent',
            },
        };
        const validation = validatePillarContract('forge', validForge);
        expect(validation.valid).toBe(true);
    });

    test('runInSandbox returns payload compliant with CRUCIBLE pillar contract', async () => {
        const result = await runInSandbox('console.log("test");', 'javascript');
        const validation = validatePillarContract('crucible', result);
        expect(validation.valid).toBe(true);
        expect(typeof result.sandboxed).toBe('boolean');
        expect(typeof result.method).toBe('string');
    });
});
