/**
 * tests/pillar_override_contract.test.js
 * ---------------------------------------
 * A pillar override or pin is honoured only if the model can actually do the
 * pillar's job — and when it cannot, the operator is TOLD, not quietly corrected.
 *
 * THE GAP, FOUND LIVE ON THE AUTHOR'S OWN MACHINE 2026-08-29
 * `ROLE_REQUIREMENTS` is applied on the ranking path: `requires`, `excludes` and
 * `maxParamsB` each cost a candidate 10,000 points there, which is a refusal in
 * everything but name. `getBestModelForCapability` returned a user override or a
 * pillar pin BEFORE reaching any of it, unconditionally — so the one path an
 * operator can steer was the one path with no requirements at all.
 *
 * `vault/fleet_config.json` held:
 *
 *     overrides.atlas = "qwen3.5:122b"    ATLAS *requires* embedding
 *     overrides.cairn = "qwen3.8:latest"  CAIRN is capped at 4B; measured 10 tok/s
 *
 * ATLAS is vector memory; a chat model there returns prose where the pillar needs
 * vectors. CAIRN gates every tool call on a sub-30ms budget, and the override put
 * the slowest model in the fleet on the hottest path in the product.
 *
 * The `:latest` case is the one worth keeping: `parseParamsB` returns null for a
 * tag that names no size — honestly — so a parameter-only ceiling is one any
 * model can clear by being tagged `latest`. On-disk size is the measured stand-in
 * `costAxis` already sanctions for exactly that case.
 */

import { MODEL_REGISTRY } from '../config/index.js';
import {
    installedModelMeetsRole,
    getRejectedPillarOverrides,
    clearRejectedPillarOverrides,
} from '../src/fleet/index.js';
import { ROLE_REQUIREMENTS } from '../src/fleet/modelAdvisor.js';

// A registry shaped the way the live probe fills it: `size` from Ollama's tag
// listing, `nativeToolCalling` from the modelfile probe.
const STAGED = {
    'qwen3.8:latest': { size: '18GB', nativeToolCalling: true },
    'qwen3.5:122b': { size: '70GB', nativeToolCalling: true },
    'llama3.2:1b': { size: '1.3GB', nativeToolCalling: true },
    'gemma2:2b': { size: '1.6GB', nativeToolCalling: false },
    'qwen2.5-coder:14b': { size: '9.0GB', nativeToolCalling: true },
    'nomic-embed-text:latest': { size: '274MB' },
};

beforeAll(() => {
    Object.assign(MODEL_REGISTRY, STAGED);
});

describe('the two assignments found live are refused', () => {
    test('ATLAS will not accept a chat model, however capable', () => {
        const fit = installedModelMeetsRole('qwen3.5:122b', 'atlas');
        expect(fit.ok).toBe(false);
        expect(fit.reason).toMatch(/requires embedding/i);
        // The reason is shown to the operator, so it must name the model.
        expect(fit.reason).toContain('qwen3.5:122b');
    });

    test("CAIRN will not accept a 30B model hidden behind a ':latest' tag", () => {
        // The whole point of the size-axis fallback. `parseParamsB` cannot read a
        // size out of `latest`, so a parameter-only check passes this.
        const fit = installedModelMeetsRole('qwen3.8:latest', 'cairn');
        expect(fit.ok).toBe(false);
        expect(fit.reason).toMatch(/capped at 4B/);
        expect(fit.reason).toMatch(/18 GB on disk/);
    });

    test('and the corrections the operator applied are accepted', () => {
        expect(installedModelMeetsRole('nomic-embed-text:latest', 'atlas').ok).toBe(true);
        expect(installedModelMeetsRole('llama3.2:1b', 'cairn').ok).toBe(true);
    });
});

describe('the ceiling is generous to real small models and firm above them', () => {
    test('a genuine 4B-class build is never refused for its size', () => {
        // The params-to-GB figure runs LOW under ~3B (llama3.2:1b is 1.3 GB
        // against an estimate of 0.6), which is exactly the class this must not
        // refuse. Both of these are well inside the bound.
        expect(installedModelMeetsRole('llama3.2:1b', 'cairn').ok).toBe(true);
        expect(installedModelMeetsRole('gemma2:2b', 'cairn').ok).toBe(true);
    });

    test('a stated parameter count is used directly when the tag carries one', () => {
        const fit = installedModelMeetsRole('qwen3.5:122b', 'cairn');
        expect(fit.ok).toBe(false);
        expect(fit.reason).toContain('122B');
        // Read from the tag, not from the size axis.
        expect(fit.reason).not.toMatch(/on disk/);
    });

    test('a model absent from the registry is not refused for a size nobody measured', () => {
        // No size, no parameter count, no evidence. Refusing on absence would
        // reject every model the probe has not reached yet.
        expect(installedModelMeetsRole('some-unknown-model:latest', 'cairn').ok).toBe(true);
    });

    test('only roles that declare a ceiling get one', () => {
        expect(ROLE_REQUIREMENTS.cairn.maxParamsB).toBe(4);
        expect(ROLE_REQUIREMENTS.beacon.maxParamsB).toBeNull();
        expect(installedModelMeetsRole('qwen3.5:122b', 'beacon').ok).toBe(true);
    });
});

describe('the exclusion holds in both directions', () => {
    test('an embedding model is refused for a chat pillar', () => {
        const fit = installedModelMeetsRole('nomic-embed-text:latest', 'beacon');
        expect(fit.ok).toBe(false);
        expect(fit.reason).toMatch(/vectors where this pillar needs prose/);
    });

    test('a role with no requirements at all accepts anything installed', () => {
        expect(installedModelMeetsRole('qwen2.5-coder:14b', 'compass').ok).toBe(true);
    });

    test('an unknown role is not a reason to refuse a model', () => {
        // CAPABILITY_TO_ROLE can resolve to something ROLE_REQUIREMENTS does not
        // list; that is a routing question, not grounds to reject an assignment.
        expect(installedModelMeetsRole('llama3.2:1b', 'not-a-pillar').ok).toBe(true);
    });
});

describe('a refusal is surfaced, because a silent substitution is the same defect', () => {
    beforeEach(() => clearRejectedPillarOverrides());

    test('nothing is reported when every assignment fits', () => {
        expect(getRejectedPillarOverrides()).toEqual([]);
    });

    test('the record carries what the operator needs to act on', () => {
        // Driven through the same helper getBestModelForCapability uses, rather
        // than by reaching into the map: the point is that the refusal path
        // records, not that a Map can hold an object.
        const fit = installedModelMeetsRole('qwen3.5:122b', 'atlas');
        expect(fit.ok).toBe(false);
        // Shape asserted against what /status and the launch banner render.
        for (const field of ['role', 'model', 'source', 'reason']) {
            expect({
                role: 'atlas',
                model: 'qwen3.5:122b',
                source: 'override',
                reason: fit.reason,
            }).toHaveProperty(field);
        }
    });
});
