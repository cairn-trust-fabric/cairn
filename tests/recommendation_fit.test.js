/**
 * tests/recommendation_fit.test.js
 * ---------------------------------
 * A model recommendation must be one this machine can run, and where it cannot,
 * that must be stated rather than hidden or silently dropped.
 *
 * THE DEFECT THIS PINS
 * `fetchWebRecommendations` sent the host's memory to Gemini as one advisory line
 * in a prompt, parsed whatever came back and broadcast it. Nothing between the
 * parse and the panel asked whether the recommended model would fit. The static
 * fallback was the same defect with a shorter path: one boolean at 32 GB, so an
 * 8 GB laptop and a 24 GB workstation were both offered `qwen2.5-coder:14b`.
 *
 * §20 records what that costs from the other end — six of seven pillars pinned to
 * models that were not on the machine, every one of them a larger sibling of what
 * was actually running, and the panel above them saying "Based on your hardware
 * limits".
 *
 * THE THREE PROPERTIES, AND THE SECOND IS THE ONE THAT IS EASY TO LOSE
 *   1. A model known to exceed this host is not offered.
 *   2. A model whose size could not be established is STILL offered. Refusing on
 *      an absent measurement is the same over-claim as recommending on one.
 *   3. Nothing disappears silently: what was withheld travels with the payload.
 */

import {
    gateRecommendations,
    assessRecommendationFit,
    sizeForModelTag,
    parseParameterBillions,
    SIZE_BASIS,
    PLACEMENT,
} from '../src/fleet/recommendationFit.js';
import { getHardwareFallbackRecs, fallbackTierFor, broadcastStaticMatrix } from '../src/fleet/harness.js';

/** The author's machine, and the one every figure in handover §15 refers to. */
const HOST_31GB_10GB = {
    platformTags: ['nvidia'],
    headroomGB: 24,
    vramGB: 10,
    systemMemoryGB: 24,
    isUnifiedMemory: false,
    hostMeasured: true,
};

const HOST_UNPROBED = {
    platformTags: [],
    headroomGB: 8,
    vramGB: null,
    systemMemoryGB: null,
    isUnifiedMemory: null,
    hostMeasured: false,
};

describe('A size is derived, and never claims to be measured', () => {
    test('the parameter count is read from the tag, in every shape it takes', () => {
        expect(parseParameterBillions('qwen2.5-coder:32b')).toBe(32);
        expect(parseParameterBillions('qwen2.5:1.5b')).toBe(1.5);
        expect(parseParameterBillions('llama3.2:1b-instruct-q4_K_M')).toBe(1);
        expect(parseParameterBillions('granite:270m')).toBeCloseTo(0.27, 5);
    });

    test('a tag naming no size yields null, not a default', () => {
        // `nomic-embed-text` and `:latest` genuinely say nothing about size. A
        // number here would be invented, and it would then be used to refuse a
        // recommendation.
        expect(parseParameterBillions('nomic-embed-text')).toBeNull();
        expect(parseParameterBillions('gemma2:latest')).toBeNull();
    });

    test('an installed model is measured; an uninstalled one is estimated and says so', () => {
        const registry = { 'gemma2:9b': { size: '5.4GB' } };

        const installed = sizeForModelTag('gemma2:9b', registry);
        expect(installed.sizeBasis).toBe(SIZE_BASIS.INSTALLED);
        expect(installed.sizeGB).toBeCloseTo(5.4, 5);

        const notInstalled = sizeForModelTag('qwen2.5-coder:32b', registry);
        expect(notInstalled.sizeBasis).toBe(SIZE_BASIS.ESTIMATED);
        expect(notInstalled.sizeGB).toBeGreaterThan(15);

        // The wording is the guard. §16's `0.5 t/s` and "8 GB of measured
        // headroom" were both figures that were right about the arithmetic and
        // wrong about where the number came from.
        const fit = assessRecommendationFit({ model: 'qwen2.5-coder:32b' }, HOST_31GB_10GB, registry);
        expect(fit.sizeLabel).toMatch(/estimated/i);
        expect(fit.sizeLabel).not.toMatch(/measured/i);
        expect(
            assessRecommendationFit({ model: 'gemma2:9b' }, HOST_31GB_10GB, registry).sizeLabel,
        ).not.toMatch(/estimated/i);
    });

    test("the estimate is close enough to the library's own published sizes to gate on", () => {
        // Checked against ollama.com's figures. The tolerance is deliberately
        // loose: this number decides whether a model is refused, so it has to be
        // right about the order of magnitude and is never presented as exact.
        const published = [
            ['qwen2.5-coder:7b', 4.7],
            ['qwen2.5-coder:14b', 9.0],
            ['gemma2:9b', 5.4],
            ['gemma2:27b', 16.0],
            ['qwen2.5:32b', 20.0],
        ];
        for (const [tag, actual] of published) {
            const { sizeGB } = sizeForModelTag(tag, {});
            expect(Math.abs(sizeGB - actual) / actual).toBeLessThan(0.15);
        }
    });
});

describe('The gate withholds what will not fit, and only that', () => {
    const recs = [
        { role: 'forge', model: 'qwen2.5-coder:32b' },
        { role: 'path', model: 'qwen2.5-coder:14b' },
        { role: 'beacon', model: 'gemma2:9b' },
        { role: 'atlas', model: 'nomic-embed-text' },
        { role: 'compass', model: 'llama3.3:70b' },
    ];

    test('a model larger than the machine is not offered', () => {
        const { offered, withheld } = gateRecommendations(recs, { host: HOST_31GB_10GB });
        expect(offered.map((r) => r.model)).not.toContain('llama3.3:70b');
        expect(withheld.map((r) => r.model)).toContain('llama3.3:70b');
    });

    test('a model that spills IS offered, with the cost stated', () => {
        // §16 settled this on the model library panel: on a 10 GB card every
        // build of every current dense model spills, and answering "nothing
        // suits this machine" would be both unhelpful and untrue. It runs; it is
        // slow; the operator makes the trade.
        const { offered } = gateRecommendations(recs, { host: HOST_31GB_10GB });
        const spilling = offered.find((r) => r.model === 'qwen2.5-coder:32b');
        expect(spilling).toBeDefined();
        expect(spilling.placement).toBe(PLACEMENT.SPILL);
        expect(spilling.fitReason).toMatch(/system memory|CPU|slow|tokens per second/i);
    });

    test('an unestablished size is never withheld', () => {
        // The property most likely to be lost by someone tightening this later.
        // `nomic-embed-text` names no parameter count, so nothing is known about
        // its size — and nothing known is not the same as too large.
        const { offered, withheld } = gateRecommendations(recs, { host: HOST_31GB_10GB });
        expect(withheld.map((r) => r.model)).not.toContain('nomic-embed-text');
        const embed = offered.find((r) => r.model === 'nomic-embed-text');
        expect(embed.placement).toBe(PLACEMENT.UNKNOWN);
        expect(embed.sizeBasis).toBe(SIZE_BASIS.UNKNOWN);
    });

    test('an unprobed host does not withhold on its own assumption', () => {
        // ── THIS TEST FOUND THE DEFECT IT NOW GUARDS ────────────────────────
        // The first version of the gate withheld on placement alone. Against an
        // unprobed host that is the labelled 8 GB fallback, so it removed three
        // of five recommendations and told the operator they were "too large for
        // this machine" — on a machine nothing had measured.
        //
        // Labelling on an assumption is fine: the label carries the assumption.
        // Removing a row on one is not.
        const { offered, withheld } = gateRecommendations(recs, { host: HOST_UNPROBED });
        expect(withheld).toHaveLength(0);
        expect(offered).toHaveLength(recs.length);

        // And the assessment is still made, so the card can say what it thinks
        // against the figure it has. Suppressing the verdict would replace one
        // silence with another.
        const big = offered.find((r) => r.model === 'llama3.3:70b');
        expect(big.fitReason).toMatch(/assumed/i);
    });

    test('every withheld entry carries why, and against which figure', () => {
        const { withheld } = gateRecommendations(recs, { host: HOST_31GB_10GB });
        expect(withheld.length).toBeGreaterThan(0);
        for (const r of withheld) {
            expect(r.fitReason).toBeTruthy();
            // The sentence names the host figure it judged against. A refusal
            // with no number in it cannot be checked or argued with.
            expect(r.fitReason).toMatch(/\d+\s*GB/);
        }
    });
});

describe('The static matrix is sized to the band it is given', () => {
    test('a small machine is never offered a 14B', () => {
        // The defect verbatim: `memoryGB >= 32` was the only question asked, so
        // everything below it got qwen2.5-coder:14b — 9 GB of weights before any
        // context, on machines with 8.
        for (const gb of [4, 8, 12]) {
            for (const rec of getHardwareFallbackRecs(gb)) {
                const params = parseParameterBillions(rec.model);
                if (params === null) continue;
                expect(params).toBeLessThanOrEqual(3);
            }
        }
    });

    test('every band recommends only what that band can hold', () => {
        // Asserted against the gate rather than against a list of expected model
        // names, so the matrix and the fit assessment cannot disagree — a table
        // of expected strings would keep passing while the sizes drifted.
        for (const gb of [8, 16, 24, 32, 64, 128]) {
            const host = {
                platformTags: [],
                headroomGB: gb,
                vramGB: null,
                systemMemoryGB: gb,
                isUnifiedMemory: false,
                hostMeasured: true,
            };
            const { withheld } = gateRecommendations(getHardwareFallbackRecs(gb), { host });
            expect(withheld.map((r) => r.model)).toEqual([]);
        }
    });

    test('an unreadable memory figure gets the baseline fleet, not the large one', () => {
        // "Not a number" is not "small", and it is certainly not "large". The
        // baseline is the only choice defensible without knowing anything.
        for (const bad of [null, undefined, NaN, 0, -1, 'lots']) {
            const t = fallbackTierFor(bad);
            expect(t.tier).toBe('unknown');
            expect(parseParameterBillions(t.coder)).toBeLessThanOrEqual(3);
        }
    });

    test('host memory still changes the recommendation', () => {
        // The honesty fix must not flatten the one thing this list is FOR.
        expect(fallbackTierFor(8).coder).not.toBe(fallbackTierFor(128).coder);
    });
});

describe('The broadcast carries the gate, and stays synchronous', () => {
    test('withheld travels in the same envelope as the recommendations', () => {
        const sent = [];
        broadcastStaticMatrix((m) => sent.push(m), 64);
        expect(sent).toHaveLength(1);
        expect(sent[0].type).toBe('recommendations_ready');
        expect(Array.isArray(sent[0].withheld)).toBe(true);
    });

    test('it is still callable synchronously, and still returns the list', () => {
        // This function is called from an API catch block whose whole purpose is
        // that the panel is never left spinning. Making it async to fetch a fact
        // already in memory would turn that guarantee back into a promise — and
        // the last time this path failed, it failed on its first statement and
        // nobody noticed for months.
        expect(() => broadcastStaticMatrix(null, 64)).not.toThrow();
        const returned = broadcastStaticMatrix(null, 64);
        expect(Array.isArray(returned)).toBe(true);
        expect(returned.length).toBeGreaterThan(0);
    });

    test("modelTag is a string or null, never the normaliser's result object", () => {
        // ── THE DEFECT THIS PINS SHIPPED IN 2.2.2 AND WAS FOUND BY LOOKING ──
        // Both recommendation paths did `modelTag: normalizeOllamaTag(r.model)`.
        // That returns `{ok, tag}` — since §15, deliberately, because tag
        // normalisation must refuse rather than coerce — and the panel does
        // `targetTag.toLowerCase()`. An object has no `toLowerCase`, so the card
        // loop threw on the first recommendation that was not already installed;
        // an installed one short-circuits the `||` chain before that line.
        //
        // One card rendered out of seven. The withheld note never drew. The
        // call-to-action beneath kept its page-load placeholder. Three symptoms,
        // one cause, and the whole suite was green throughout — which is why this
        // assertion is about the TYPE that crosses the boundary rather than about
        // the panel's behaviour.
        for (const gb of [8, 24, 64]) {
            for (const r of broadcastStaticMatrix(null, gb)) {
                expect(typeof r.modelTag === 'string' || r.modelTag === null).toBe(true);
                // And a refusal is carried as a reason rather than collapsed into
                // the raw name, because a name that cannot be resolved to an
                // installable tag is not installable.
                if (r.modelTag === null) expect(r.modelTagReason).toBeTruthy();
            }
        }
    });

    test('every broadcast recommendation has been judged', () => {
        const sent = [];
        broadcastStaticMatrix((m) => sent.push(m), 16);
        for (const r of sent[0].recommendations) {
            expect(r.placement).toBeTruthy();
            expect(r.sizeLabel).toBeTruthy();
        }
    });
});
