/**
 * tests/status_matches_dispatch.test.js
 * --------------------------------------
 * What CAIRN SAYS a pillar is set to must be what CAIRN USES.
 *
 * ── THE DEFECT, CAUGHT BY RUNNING THE PRODUCT ───────────────────────────────
 *
 * Asked "which model is currently assigned to the BEACON pillar?" on 2026-09-02,
 * CAIRN answered **qwen3.8:latest** — in a turn its own log records as composed by
 * **qwen3.5:122b on the DGX Spark**. Seconds apart, same turn:
 *
 *     [FLEET] beacon ran on DGX Spark ... qwen3.5:122b
 *     [TRUST] BEACON -> contract valid (model: qwen3.5:122b)
 *     answer: "The model currently assigned to the BEACON pillar is qwen3.8:latest."
 *
 * `gatherConfigState` read `fleetCfg[key].model` and nothing else. Every other
 * reader of that decision — `resolveBacking`, `getBestModelForCapability`, the
 * Settings panel — gives `overrides` precedence.
 *
 * ── WHY THIS ONE MATTERS MORE THAN ITS SIZE ─────────────────────────────────
 *
 * §76 recorded that answering wrongly about its OWN configuration is the most
 * trust-destroying thing this product can do: a reader cannot tell it from a lie,
 * and the layer they installed is the thing that got it wrong. That entry was
 * about a router answering "I don't have that information". This is worse — it
 * answered confidently, and was wrong.
 *
 * The rule under both: two implementations of one decision drift, and the copy on
 * the path somebody reads is the one that will be wrong.
 */

import { pinnedModelFor } from '../src/fleet/pinAudit.js';

/** The operator's real configuration, where the two readings disagreed. */
const CONFIG = {
    beacon: { model: 'qwen3.8:latest' },
    compass: { model: 'qwen3.8:latest' },
    path: { model: 'qwen2.5-coder:14b' },
    cairn: { model: 'llama3.2:1b' },
    overrides: {
        beacon: 'qwen3.5:122b',
        compass: 'qwen3.5:122b',
        path: 'qwen3.5:35b-a3b',
        cairn: 'llama3.2:1b',
    },
};

/**
 * `resolveBacking`'s rule, restated independently.
 *
 * Deliberately NOT imported from the same module as `pinnedModelFor`: this test
 * exists to prove two readings agree, and sharing the implementation would make
 * it pass by construction — the exact mistake that let the original defect ship.
 */
function whatDispatchWouldUse(role, cfg) {
    return cfg?.overrides?.[role] || cfg?.[role]?.model || null;
}

describe('the reported model is the dispatched model', () => {
    test('[1] the case that was actually wrong', () => {
        expect(pinnedModelFor('beacon', CONFIG)).toBe('qwen3.5:122b');
        // Not the base pin, which is what was being reported.
        expect(pinnedModelFor('beacon', CONFIG)).not.toBe('qwen3.8:latest');
    });

    test('[2] every pillar agrees with what dispatch would use', () => {
        for (const role of ['cairn', 'path', 'beacon', 'compass']) {
            expect(pinnedModelFor(role, CONFIG)).toBe(whatDispatchWouldUse(role, CONFIG));
        }
    });

    test('[3] with no override, the base pin is still reported', () => {
        // The other direction. A "fix" that always read overrides would report
        // nothing for a pillar configured the ordinary way.
        const cfg = { beacon: { model: 'qwen3.8:latest' } };
        expect(pinnedModelFor('beacon', cfg)).toBe('qwen3.8:latest');
        expect(pinnedModelFor('beacon', cfg)).toBe(whatDispatchWouldUse('beacon', cfg));
    });

    test('[4] an unconfigured pillar reports nothing, rather than guessing', () => {
        expect(pinnedModelFor('forge', {})).toBeNull();
        expect(pinnedModelFor('forge', {})).toBe(whatDispatchWouldUse('forge', {}));
    });

    test('[5] the status surface reads the shared helper, not its own copy', async () => {
        // The structural half. A future edit that reintroduces a local
        // `fleetCfg[key]?.model` read would pass every assertion above while
        // putting the defect straight back.
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const src = await fs.readFile(
            path.join(
                path.dirname(fileURLToPath(import.meta.url)),
                '..',
                'src',
                'onboarding',
                'firstRunGuide.js',
            ),
            'utf8',
        );
        expect(src).toMatch(/pinnedModelFor/);
        expect(src).not.toMatch(/const model = fleetCfg\[key\]\?\.model \|\| null;/);
    });
});
