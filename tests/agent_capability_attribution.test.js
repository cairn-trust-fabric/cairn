/**
 * tests/agent_capability_attribution.test.js
 *
 * An agent step must be scored under the capability its pillar actually has.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * `runAgentInner` derived the capability from one ternary:
 *
 *     const capability = pillarName.toLowerCase() === 'forge' ? 'coding' : 'reasoning';
 *
 * Two values for seven pillars. Measured on the operator's own machine after six
 * weeks of real use, `model_outcomes` held 23 rows across `coding` and
 * `reasoning` and **not one row under `general`** — because nothing could ever
 * write one.
 *
 * Four of the seven pillars were mis-keyed: CAIRN and BEACON are `general`,
 * CRUCIBLE is `coding`, and all three were recorded as `reasoning`.
 *
 * ── WHY IT MATTERED IN BOTH DIRECTIONS ──────────────────────────────────────
 * The value is the key for the READ as well as the write. CRUCIBLE — a coding
 * pillar — selected its model from evidence about reasoning, and contributed its
 * own results back into the pool PATH and COMPASS then read. So this was not only
 * two pillars with no evidence; it was two more with the wrong evidence.
 *
 * `recommendFleet` consumes these rows via `measuredFor(capability)`, keyed on
 * `ROLE_REQUIREMENTS[role].capability`. The writer and the reader disagreed about
 * the vocabulary, so the measurement could not have been used even once it existed.
 */

import { resolveAgentCapability } from '../src/agents/agentRunner.js';
import { ROLE_REQUIREMENTS } from '../src/fleet/modelAdvisor.js';

describe('resolveAgentCapability', () => {
    test('every pillar except ATLAS reports the capability ROLE_REQUIREMENTS declares', () => {
        // Driven from the table itself, so adding a pillar cannot silently escape
        // this assertion the way adding one escaped the ternary.
        for (const [role, spec] of Object.entries(ROLE_REQUIREMENTS)) {
            if (role === 'atlas') continue;
            expect(resolveAgentCapability(role).capability).toBe(spec.capability);
        }
    });

    test('the four pillars the old ternary got wrong', () => {
        // Named individually and not derived, because these are the regressions.
        // A loop over the table would pass again if the table itself were edited.
        expect(resolveAgentCapability('cairn').capability).toBe('general');
        expect(resolveAgentCapability('beacon').capability).toBe('general');
        expect(resolveAgentCapability('crucible').capability).toBe('coding');
        // ATLAS is the deliberate exception — see below.
        expect(resolveAgentCapability('researcher').capability).toBe('reasoning');
    });

    test('the pillars the old ternary got right still agree with it', () => {
        expect(resolveAgentCapability('coder').capability).toBe('coding');
        expect(resolveAgentCapability('forge').capability).toBe('coding');
        expect(resolveAgentCapability('planner').capability).toBe('reasoning');
        expect(resolveAgentCapability('compass').capability).toBe('reasoning');
    });

    test('`general` is now reachable, which is the whole point', () => {
        // The assertion this file exists for. Before the fix no input to this
        // function could produce 'general', so the pool CAIRN and BEACON are
        // ranked from could never gain a row.
        const reachable = new Set(
            Object.keys(ROLE_REQUIREMENTS).map((r) => resolveAgentCapability(r).capability),
        );
        expect(reachable).toContain('general');
        expect(reachable).toContain('reasoning');
        expect(reachable).toContain('coding');
    });

    test('an agent never resolves to a null capability, however odd its name', () => {
        // A null capability would silently skip recording — `recordAgentStepOutcome`
        // returns early without one — so an unrecognised agent would look like it
        // was being measured and never be. Every agent here drives a ReAct loop,
        // so 'reasoning' is the floor.
        for (const name of ['researcher', 'atlas', 'wibble', '', null, undefined]) {
            expect(resolveAgentCapability(name).capability).toBeTruthy();
        }
    });

    describe('ATLAS, the one pillar whose agent is not its backing', () => {
        test('the pillar requires an embedding model and declares no capability', () => {
            // Establishes the premise. If this stops being true, the exception
            // below is no longer justified and should be removed rather than kept.
            expect(ROLE_REQUIREMENTS.atlas.requires).toContain('embedding');
            expect(ROLE_REQUIREMENTS.atlas.capability).toBeNull();
        });

        test('but its AGENT reasons over retrieved context, so it is scored as reasoning', () => {
            for (const alias of ['researcher', 'rag', 'memory', 'knowledge', 'atlas']) {
                expect(resolveAgentCapability(alias).capability).toBe('reasoning');
            }
        });

        test('and it supplies no routing role, so the pin does not select a vector model', () => {
            // role 'atlas' is what makes both the pin and `getBestModelForCapability`
            // choose an embedding model. A null role lets the capability resolve
            // it to COMPASS instead.
            expect(resolveAgentCapability('researcher').routingRole).toBeNull();
            expect(resolveAgentCapability('coder').routingRole).toBe('forge');
            expect(resolveAgentCapability('crucible').routingRole).toBe('crucible');
        });
    });
});

describe('getRoutedModel honours an explicitly stated role', () => {
    test('a stated role selects on that role, not the capability-inferred one', async () => {
        // `CAPABILITY_TO_ROLE` is the inverse of a many-to-one map, so it must pick
        // one pillar per shared capability: 'general' resolves to BEACON, which
        // means a CAIRN step was selected as though it were BEACON. The caller
        // knows which pillar it is running and may now say so.
        //
        // Reproduces the actual regression. CRUCIBLE used to arrive here as
        // 'reasoning', which infers COMPASS — so the sandbox-repair pillar was
        // given whichever model suited governance reasoning, and the coding
        // preference that exists for it never applied.
        const cfg = await import('../config/index.js');
        const { getRoutedModel } = await import('../src/fleet/index.js');

        cfg.setModelRegistry({
            'plain:7b': { numCtx: 4096, size: '5GB' },
            'qwen-coder:7b': { numCtx: 4096, size: '5GB' },
        });

        // 'reasoning' alone infers COMPASS, which has no coding preference.
        const asCompass = getRoutedModel('reasoning');
        expect(asCompass.model).toBe('plain:7b');

        // Stating CRUCIBLE applies CRUCIBLE's, and the coder model wins.
        const asCrucible = getRoutedModel('reasoning', { role: 'crucible' });
        expect(asCrucible.model).toBe('qwen-coder:7b');

        // The two must genuinely differ or the assertions above prove nothing —
        // the §35.5 trap, checked rather than assumed.
        expect(asCompass.model).not.toBe(asCrucible.model);
    });

    test('a capability with no evidence pool routes on the heuristic and says so', async () => {
        const { getRoutedModel } = await import('../src/fleet/index.js');
        const r = getRoutedModel(null, { role: 'atlas' });
        expect(r.basis).toBe('heuristic');
        expect(r.reason).toContain('no measurable capability');
    });
});
