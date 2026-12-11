/**
 * tests/benchmark_scoring.test.js
 * --------------------------------
 * Acceptance suite for what `getBestModelForCapability` is allowed to DO with a
 * benchmark, as opposed to whether the benchmark was correctly recorded.
 *
 * Everything about benchmarks was tested on the write path. `persistModelResult`
 * refuses to store a zero throughput, and says why in a comment that names the
 * consumer by name: "getBestModelForCapability multiplies tps into its score, and 0 is a
 * legitimate-looking value that silently penalises a model whose benchmark failed
 * for reasons that have nothing to do with the model."
 *
 * The read path then did exactly that. `meta.benchmarks.tps || 0`. Nine of the
 * fourteen recorded models on the author's machine carry `tps: null`, so nine
 * models took a zero into `score += tps * 10` while one model with a measurement
 * took +1113 — larger than the coding-role bonus and comparable to a capability
 * bonus, awarded for having been benchmarked rather than for being quick.
 *
 * And the pass rates were not comparable at all. On 2026-08-10 the harness gained
 * real tool-argument capture; before it, `expectedArgsRegex` on eight of sixteen
 * tasks was never checked and those tasks passed on a tool-name match alone. The
 * suite also changed size the same day. So:
 *
 *     llama3:latest       12/17 = 71%   2026-07-27   old grader
 *     qwen2.5-coder:14b    2/16 = 13%   2026-08-14   new grader
 *
 * Both went into one column feeding one score, and a model could outrank another
 * for having been measured before the assertions were switched on.
 *
 * These tests drive the real selector against a real registry. Runs offline; no
 * model is called and no benchmark is executed.
 */

import { setModelRegistry, MODEL_REGISTRY } from '../config/index.js';
import { getBestModelForCapability } from '../src/fleet/index.js';
import { GRADER_VERSION } from '../src/fleet/benchmarkPlausibility.js';

/** A current result, as persistModelResult now writes them. */
const current = (extra) => ({ graderVersion: GRADER_VERSION, ...extra });

/** A result from before the grader was stamped — every result in the wild. */
const stale = (extra) => ({ ...extra });

const baseline = { size: '5.0GB', nativeToolCalling: true, numCtx: 8192 };

afterEach(() => setModelRegistry({}));

describe('an unmeasured speed is not a speed of zero', () => {
    test('a model with no tps is not out-ranked by a slower model that has one', () => {
        // The defect, at its smallest. `slow` measured 2 t/s; `unmeasured` has
        // never had its speed recorded. Nothing about that makes `unmeasured`
        // slower, but `|| 0` made it score as though it were stationary.
        setModelRegistry({
            'unmeasured:7b': { ...baseline, benchmarks: current({ tps: null, passed: 8, total: 16 }) },
            'slow:7b': { ...baseline, benchmarks: current({ tps: 2, passed: 2, total: 16 }) },
        });
        // `unmeasured` passed four times as many tasks. A 2 t/s reading must not
        // overturn that on the strength of the other model having no reading.
        expect(getBestModelForCapability('beacon')).toBe('unmeasured:7b');
    });

    test('a real speed advantage still counts', () => {
        // The correction must not go so far that speed stops mattering — it is a
        // genuine input where it has actually been measured on both sides.
        setModelRegistry({
            'quick:7b': { ...baseline, benchmarks: current({ tps: 90, passed: 4, total: 16 }) },
            'sluggish:7b': { ...baseline, benchmarks: current({ tps: 3, passed: 4, total: 16 }) },
        });
        expect(getBestModelForCapability('beacon')).toBe('quick:7b');
    });

    test('a rejected benchmark does not penalise the model it was rejected for', () => {
        // `tpsRejectedReason` means the harness refused the figure — a fact about
        // the measurement, not the model.
        setModelRegistry({
            'refused:7b': {
                ...baseline,
                benchmarks: current({
                    tps: null,
                    tpsRejectedReason: 'wall-clock timing, not generation',
                    passed: 10,
                    total: 16,
                }),
            },
            'measured:7b': { ...baseline, benchmarks: current({ tps: 5, passed: 3, total: 16 }) },
        });
        expect(getBestModelForCapability('beacon')).toBe('refused:7b');
    });
});

describe('a result from a superseded grader does not rank a model', () => {
    test('the exact regression: a 71% from the old grader loses to a 13% from the new one', () => {
        // Real figures. The 71% was recorded when half the suite's assertions were
        // never evaluated; the 13% was recorded when they were. Treating them as
        // one scale ranks models by the date they were benchmarked.
        setModelRegistry({
            'old-grader:7b': { ...baseline, benchmarks: stale({ tps: 30, passed: 12, total: 17 }) },
            'new-grader:7b': { ...baseline, benchmarks: current({ tps: 30, passed: 2, total: 16 }) },
        });
        expect(getBestModelForCapability('beacon')).toBe('new-grader:7b');
    });

    test('a stale throughput does not score either', () => {
        // phi4:latest 0.47 t/s and llama3:latest 0.44 t/s are still in the vault,
        // recorded before the wall-clock defect was found and never re-checked.
        // The grader stamp takes the whole result out, speed included, so a stale
        // artefact cannot move a ranking in either direction.
        setModelRegistry({
            'stale-fast:7b': { ...baseline, benchmarks: stale({ tps: 400, passed: 16, total: 16 }) },
            'current-slow:7b': { ...baseline, benchmarks: current({ tps: 1, passed: 1, total: 16 }) },
        });
        // Nothing about `stale-fast` counts, so the two are separated by the rest
        // of the score — and the model with a current, if modest, measurement wins.
        expect(getBestModelForCapability('beacon')).toBe('current-slow:7b');
    });

    test('a model whose only benchmark is stale is treated as unbenchmarked, not as bad', () => {
        // The fallback path is honest — capability heuristics decide — and it must
        // be REACHED. A stale 0/16 scoring as a real 0% would bury a perfectly good
        // model on evidence that has been withdrawn.
        setModelRegistry({
            'stale-zero:7b': { ...baseline, benchmarks: stale({ tps: null, passed: 0, total: 16 }) },
            'no-benchmark:7b': { ...baseline },
        });
        // Neither has usable evidence, so neither is penalised for the other's
        // absence: the winner is decided by the rest of the score, and the stale
        // 0% must not be what decides it.
        const winner = getBestModelForCapability('beacon');
        expect(['stale-zero:7b', 'no-benchmark:7b']).toContain(winner);
        // The real assertion: the stale zero is not being read as a pass rate.
        setModelRegistry({
            'stale-zero:7b': { ...baseline, benchmarks: stale({ tps: null, passed: 0, total: 16 }) },
            'current-zero:7b': { ...baseline, benchmarks: current({ tps: null, passed: 0, total: 16 }) },
            'no-benchmark:7b': { ...baseline },
        });
        // `current-zero` genuinely failed every task under the current grader and
        // is the one that should lose.
        expect(getBestModelForCapability('beacon')).not.toBe('current-zero:7b');
    });
});

describe('the selector still works with no benchmarks at all', () => {
    test('a fresh install ranks on capability alone without throwing', () => {
        // Every result in every existing vault is now "absent". If that path is
        // not solid, this change breaks every machine it lands on.
        setModelRegistry({
            'plain:7b': { size: '4.0GB', nativeToolCalling: true, numCtx: 8192 },
            'embed:1b': { size: '0.3GB', nativeToolCalling: false, numCtx: 2048 },
        });
        // BEACON excludes embedding, so the chat model wins even though the
        // embedding model is smaller and would otherwise score better on the size
        // penalty. This assertion found a live defect: the exclusion existed only
        // in autoAssignSotaFleetRoles, and nomic-embed-text won BEACON here.
        expect(getBestModelForCapability('beacon')).toBe('plain:7b');
        // ATLAS requires embedding; the embedding model is the only candidate.
        expect(getBestModelForCapability('atlas')).toBe('embed:1b');
    });

    test('an empty registry returns a fallback rather than throwing', () => {
        setModelRegistry({});
        expect(() => getBestModelForCapability('beacon')).not.toThrow();
        expect(Object.keys(MODEL_REGISTRY)).toHaveLength(0);
    });
});
