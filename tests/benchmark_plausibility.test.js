/**
 * tests/benchmark_plausibility.test.js
 *
 * A throughput figure that cannot be a measurement must not reach the fleet
 * panel or the model selector.
 *
 * The fixture in the cohort test is the author's real `fleet_config.json` as read
 * on 2026-08-16, reduced. It is used verbatim rather than invented, because the
 * property being asserted is "this specific historical defect is now caught" and
 * a hand-built fixture would only prove the check agrees with its author.
 */

import {
    isPlausibleTps,
    findImplausibleCohort,
    deriveTps,
    parseParamsB,
    benchmarkIsCurrent,
    GRADER_VERSION,
} from '../src/fleet/benchmarkPlausibility.js';

describe('isPlausibleTps', () => {
    test('rejects non-numbers, zero and negatives with a reason', () => {
        for (const bad of [null, undefined, NaN, Infinity, 'fast', 0, -5]) {
            const r = isPlausibleTps(bad);
            expect(r.ok).toBe(false);
            expect(typeof r.reason).toBe('string');
        }
    });

    test('accepts genuinely slow but possible local throughput', () => {
        // A 70B on CPU really does run at about this rate. The bound must not
        // become a performance opinion.
        expect(isPlausibleTps(0.6).ok).toBe(true);
        expect(isPlausibleTps(30).ok).toBe(true);
        expect(isPlausibleTps(180).ok).toBe(true);
    });

    test('rejects figures beyond what local inference can reach', () => {
        expect(isPlausibleTps(50_000).ok).toBe(false);
    });

    test('returns a shape a caller cannot mistake for success', () => {
        // `{ok:false}` is truthy. Callers must read `.ok`, and the only way to
        // guarantee that is to never return a bare boolean.
        const r = isPlausibleTps(0);
        expect(typeof r).toBe('object');
        expect(r.ok).toBe(false);
    });
});

describe('parseParamsB', () => {
    test('reads the parameter count from the tag, not the on-disk size', () => {
        expect(parseParamsB('llama3.2:1b')).toBe(1);
        expect(parseParamsB('qwen2.5-coder:14b')).toBe(14);
        expect(parseParamsB('gemma2:2b')).toBe(2);
        expect(parseParamsB('mistral:7b-instruct-fp16')).toBe(7);
    });

    test('an unmarked tag is null, and null is never treated as small', () => {
        expect(parseParamsB('llama3:latest')).toBeNull();
        expect(parseParamsB('phi4:latest')).toBeNull();
        // A model with no size marker must be skipped by the cohort check rather
        // than compared on an invented value.
        const flagged = findImplausibleCohort({
            'llama3:latest': { benchmarks: { tps: 0.44 } },
            'deepseek-r1:8b': { benchmarks: { tps: 30.01 } },
        });
        expect(flagged.map((f) => f.model)).not.toContain('llama3:latest');
    });
});

describe('findImplausibleCohort — the 2026-08-14 regression', () => {
    // Reduced from the real vault/fleet_config.json.
    const REGISTRY = {
        'deepseek-r1:8b': { size: '5.2GB', benchmarks: { tps: 30.014124293785308 } },
        'deepseek-r1:14b': { size: '9.0GB', benchmarks: { tps: 12.52444840956662 } },
        'gemma2:9b': { size: '5.4GB', benchmarks: { tps: 1.1102886750555145 } },
        'llama3.2:1b': { benchmarks: { tps: 0.7871536523929471 } },
        'gemma2:2b': { benchmarks: { tps: 0.48344210780759006 } },
        'qwen2.5-coder:14b': { benchmarks: { tps: 0.5222 } },
    };

    const flagged = findImplausibleCohort(REGISTRY).map((f) => f.model);

    test('flags a 1B measuring slower than an 8B on the same host', () => {
        expect(flagged).toContain('llama3.2:1b');
        expect(flagged).toContain('gemma2:2b');
    });

    test('flags same-size-class models 27x apart', () => {
        expect(flagged).toContain('gemma2:9b');
    });

    test('does NOT flag a legitimately slower larger model', () => {
        // 14B at 12.5 t/s against 8B at 30 t/s is roughly what size predicts.
        // A check that cannot tell this apart from the defect is useless.
        expect(flagged).not.toContain('deepseek-r1:14b');
    });

    test('the reason names the likely cause rather than blaming the model', () => {
        const g = findImplausibleCohort(REGISTRY).find((f) => f.model === 'llama3.2:1b');
        expect(g.reason).toMatch(/load|generation/i);
        expect(g.reason).toMatch(/rather than at the model/i);
    });

    test('a coherent registry produces no findings', () => {
        expect(
            findImplausibleCohort({
                'llama3.2:1b': { benchmarks: { tps: 120 } },
                'qwen2.5:7b': { benchmarks: { tps: 22 } },
                'qwen2.5-coder:14b': { benchmarks: { tps: 11 } },
            }),
        ).toEqual([]);
    });
});

describe('deriveTps', () => {
    test('prefers the backend-reported generation time over host wall clock', () => {
        // The exact shape of the original defect: 200 tokens generated in 2s of
        // generation, behind an 18s cold load. Wall clock says 10 t/s; the truth
        // is 100 t/s.
        const r = deriveTps({ evalCount: 200, evalDurationMs: 2000, durationMs: 20000 });
        expect(r.basis).toBe('generation');
        expect(Math.round(r.tps)).toBe(100);
    });

    test('falls back to wall clock but labels it, never silently', () => {
        const r = deriveTps({ evalCount: 200, evalDurationMs: null, durationMs: 20000 });
        expect(r.basis).toBe('wall_clock');
        expect(r.reason).toMatch(/model load/i);
    });

    test('an implausible result is rejected rather than returned', () => {
        const r = deriveTps({ evalCount: 1, evalDurationMs: 600_000 });
        expect(r.tps).toBeNull();
        expect(r.basis).toBe('rejected');
    });

    test('no tokens generated is not a rate of zero', () => {
        const r = deriveTps({ evalCount: 0, durationMs: 5000 });
        expect(r.tps).toBeNull();
        expect(r.reason).toMatch(/no tokens/i);
    });
});

describe('the cohort check runs on a REAL fleet, not only a tidy one', () => {
    // ── WHY THIS SUITE WAS PASSING WHILE THE CHECK DID NOTHING ──────────────
    // Every registry above uses `:1b` / `:8b` / `:14b` tags, so every entry
    // resolved to the same `params` axis and the check compared them happily.
    // A real fleet is not like that. `costAxis` fell back to on-disk gigabytes
    // for any tag without a size marker — `llama3:latest`, `phi4:latest`,
    // `nomic-embed-text:latest` — and the function then grouped by axis and
    // skipped any group with fewer than two members.
    //
    // Run over the author's actual registry it flagged ZERO models, while this
    // file's own header claims it "flags ten of twelve". The two artefacts it
    // exists to catch were alone together in the gigabytes group, agreeing with
    // each other, while the one model fast enough to expose them sat in the
    // params group. A guard whose silence is indistinguishable from a pass.
    const MIXED = {
        // Tag states parameters.
        'qwen2.5:7b': { size: '4.7GB', benchmarks: { tps: 111.31 } },
        'deepseek-r1:8b': { size: '5.2GB', benchmarks: { tps: 30.01 } },
        // Tag states nothing; only the on-disk size is available. Both carry the
        // wall-clock artefact this module was written for.
        'llama3:latest': { size: '4.7GB', benchmarks: { tps: 0.44 } },
        'phi4:latest': { size: '9.1GB', benchmarks: { tps: 0.47 } },
    };

    test('a fleet mixing :7b and :latest tags is still checked', () => {
        const flagged = findImplausibleCohort(MIXED).map((f) => f.model);
        expect(flagged).toContain('llama3:latest');
        expect(flagged).toContain('phi4:latest');
    });

    test('one axis is chosen for the whole set, not per model', () => {
        // Per-model axes are what split the set into groups of one.
        const axes = new Set(findImplausibleCohort(MIXED).map((f) => f.axis));
        expect(axes.size).toBe(1);
    });

    test('parameters are still preferred when every entry states them', () => {
        // Gigabytes also move with quantisation, so parameters are the better
        // proxy where the whole set has them. They win on coverage, not on rank.
        const allParams = {
            'llama3.2:1b': { size: '1.3GB', benchmarks: { tps: 0.79 } },
            'deepseek-r1:8b': { size: '5.2GB', benchmarks: { tps: 30.01 } },
        };
        expect(findImplausibleCohort(allParams)[0].axis).toBe('params');
    });

    test('a set with nothing comparable still returns nothing, not an error', () => {
        expect(findImplausibleCohort({ 'a:latest': { benchmarks: { tps: 5 } } })).toEqual([]);
        expect(findImplausibleCohort({})).toEqual([]);
        expect(findImplausibleCohort(null)).toEqual([]);
    });
});

describe('a result from a superseded grader is absent, not low', () => {
    // ── THE COLUMN THAT COMPARED TWO DIFFERENT MEASUREMENTS ─────────────────
    // On 2026-08-10 the harness gained real tool-ARGUMENT capture. Before it,
    // `expectedArgsRegex` on eight of sixteen tasks was never checked and those
    // tasks passed on a tool-name match alone; the suite also went from 17 tasks
    // to 16 the same day. Scores from either side of that are not the same
    // measurement, and nothing marked which was which:
    //
    //     llama3:latest       12/17 = 71%   2026-07-27   old grader
    //     qwen2.5-coder:14b    2/16 = 13%   2026-08-14   new grader
    //
    // Both fed getBestModelForCapability, so a model could outrank another for having
    // been benchmarked before the assertions were turned on.
    test('a result with no grader version is not current', () => {
        // Every result written before this stamp existed.
        expect(benchmarkIsCurrent({ passed: 12, total: 17, tps: 30 })).toBe(false);
    });

    test('a result from an older grader is not current', () => {
        expect(benchmarkIsCurrent({ passed: 12, total: 17, graderVersion: GRADER_VERSION - 1 })).toBe(false);
    });

    test('a result from this grader is current', () => {
        expect(benchmarkIsCurrent({ passed: 2, total: 16, graderVersion: GRADER_VERSION })).toBe(true);
    });

    test('absent benchmarks are absent, not current', () => {
        expect(benchmarkIsCurrent(null)).toBe(false);
        expect(benchmarkIsCurrent(undefined)).toBe(false);
    });

    test('a version from the future is not treated as current either', () => {
        // Downgrading the app after a benchmark run. The stored result was graded
        // by rules this build does not have, which is the same problem pointing
        // the other way.
        expect(benchmarkIsCurrent({ graderVersion: GRADER_VERSION + 1 })).toBe(false);
    });
});
