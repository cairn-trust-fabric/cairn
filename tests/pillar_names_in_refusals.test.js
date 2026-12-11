/**
 * tests/pillar_names_in_refusals.test.js
 * --------------------------------------
 * The pillar names stay where they make a refusal actionable.
 *
 * WHY THIS EXISTS (execution-assurance plan A5, 2026-09-16)
 * The external assessment recommended hiding the pillar names — PATH, COMPASS,
 * ATLAS, FORGE, CRUCIBLE, BEACON — because they load a buyer with vocabulary.
 * That is right for the website, and they came off the homepage and the licensing
 * page the same day. It is wrong for the product: "CONTRACT VIOLATION [CRUCIBLE]"
 * tells an operator which part refused, and "BEACON is assigned to …" tells them
 * which role a retired model was serving. Remove the name and the refusal is a
 * sentence about nothing in particular.
 *
 * The risk is a later tidy-up applying the website's reasoning to the product.
 * This is what fails when it does.
 */

import { enforcePillarContract, isBlockingPillar } from '../src/contracts/pillarContracts.js';
import { describeRetirement } from '../src/fleet/modelLifecycle.js';

describe('a refusal names the pillar that refused', () => {
    test.each(['cairn', 'forge', 'crucible'])(
        '%s: a blocking contract violation names the pillar',
        (pillar) => {
            expect(isBlockingPillar(pillar)).toBe(true);
            const out = enforcePillarContract(pillar, {}, { throwOnBlock: false });
            expect(out.blocked).toBe(true);
            expect(out.disclosure).toContain(`[${pillar.toUpperCase()}]`);
        },
    );

    test('a thrown blocking violation carries the name too', () => {
        expect(() => enforcePillarContract('crucible', {})).toThrow(/\[CRUCIBLE\]/);
    });

    test('a retired model is described by the pillar it was serving', () => {
        const text = describeRetirement({
            provider: 'anthropic',
            model: 'old-model',
            pillar: 'beacon',
            signal: { retired: true, successor: null },
        });
        expect(text.headline).toMatch(/^BEACON is assigned to anthropic:old-model/);
    });
});
