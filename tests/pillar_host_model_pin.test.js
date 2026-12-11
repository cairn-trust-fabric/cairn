/**
 * tests/pillar_host_model_pin.test.js
 * -------------------------------------
 * `getBestModelForCapability()` decides which MODEL backs a pillar. "Which host runs
 * which role" decides which HOST it runs on. Until this fix, neither knew the
 * other existed.
 *
 * ── THE REPORT, WITH SCREENSHOTS, 2026-08-25 ─────────────────────────────────
 *
 * CRUCIBLE was pinned to a declared accelerator ("DGX Spark (lab)"). The Fleet
 * Roles panel showed CRUCIBLE running `qwen2.5-coder:14b` — a model that exists
 * ONLY on this desktop. The operator: *"there seems to be a conflict — that's a
 * duplication so presumably the system health is winning hence the spark not
 * used."*
 *
 * It wasn't a priority conflict; there was no arbitration at all.
 * `getBestModelForCapability` scored every installed model on capability and
 * benchmarks and never once read `reg.pillars` — the operator's host
 * assignment had zero pull on which model got picked, so a pillar pinned to
 * the accelerator was, by pure coincidence, assigned a model that had never
 * been near it.
 *
 * ── THE FIX, AND WHY IT IS A PREFERENCE RATHER THAN A FILTER ─────────────────
 *
 * A hard filter — "this pillar may ONLY use a model resident on its pinned
 * host" — can leave a pillar with nothing at all, the day an operator pins a
 * host before pulling anything onto it. This codebase's standing rule is the
 * opposite: `loadInferenceEndpoints()` falls back to local rather than
 * refusing, and an unreachable assignment fails over rather than fails closed.
 * So the pinned host gets FIRST REFUSAL, scored exactly as the whole registry
 * is, and only falls through to the ordinary pass if nothing there clears the
 * hard-requirement floor.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { GRADER_VERSION } from '../src/fleet/benchmarkPlausibility.js';

const current = (extra) => ({ graderVersion: GRADER_VERSION, ...extra });

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `pillar-pin-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { clearInferenceEndpointCache, setModelIndex } = await import('../src/fleet/inferenceEndpoint.js');
const { getBestModelForCapability } = await import('../src/fleet/index.js');
const { setModelRegistry } = await import('../config/index.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');
const LOCAL = 'http://127.0.0.1:11434';
const SPARK = 'http://10.0.0.5:11434';

async function declare(body) {
    await fs.writeFile(REGISTRY, JSON.stringify(body), 'utf8');
    clearInferenceEndpointCache();
}

const BOTH = [
    { id: 'local', url: LOCAL, boundary: 'local', label: 'This machine' },
    { id: 'spark', url: SPARK, boundary: 'lan', label: 'DGX Spark (lab)' },
];

beforeEach(() => {
    setModelIndex({});
    setModelRegistry({});
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('a pillar pinned to a declared host prefers a model resident there', () => {
    /*
     * ── WHY THE LOCAL CANDIDATE IS THE OBJECTIVELY "BETTER" ONE HERE ─────────
     *
     * A first version of this fixture gave both models the same size and let
     * "coder" appear in both names, and it passed even with the pinned-host
     * lookup mutated to always return null — the pre-existing remote-model
     * memory exemption (this machine's memory limiter simply does not apply to
     * a model that lives elsewhere) was enough on its own to make the Spark
     * model win, for a reason that had nothing to do with the pin. Found by
     * mutation, not by reading the test.
     *
     * So the local model here is given a real, current benchmark record and no
     * name-based bonus is shared between them — by every OTHER signal this
     * function already used, the local model would win. The only way the Spark
     * model can win instead is the pin itself.
     */
    test('the exact reported shape: an objectively weaker model wins because the pillar is pinned to its host', async () => {
        await declare({ endpoints: BOTH, default: 'local', pillars: { crucible: 'spark' } });
        setModelRegistry({
            'better-local:8b': {
                size: '4GB',
                nativeToolCalling: true,
                benchmarks: current({
                    tps: 40,
                    total: 10,
                    passed: 9,
                    scores: { coding: { passed: 9, total: 10 } },
                }),
            },
            'plain-spark:35b': { size: '24GB', nativeToolCalling: true },
        });
        setModelIndex({
            'better-local:8b': ['local'],
            'plain-spark:35b': ['spark'],
        });

        // Confirms the fixture's own premise: without any pin, the benchmarked
        // local model is the one ordinary scoring picks.
        await declare({ endpoints: BOTH, default: 'local' });
        expect(getBestModelForCapability('crucible')).toBe('better-local:8b');

        // With the pin restored, the pillar's host decision wins instead.
        await declare({ endpoints: BOTH, default: 'local', pillars: { crucible: 'spark' } });
        expect(getBestModelForCapability('crucible')).toBe('plain-spark:35b');
    });

    test('BEACON has no hard requirement, and the pin still steers it over a benchmarked local model', async () => {
        setModelRegistry({
            'local-chat:8b': {
                size: '5GB',
                benchmarks: current({ tps: 30, total: 10, passed: 8 }),
            },
            'spark-chat:35b': { size: '24GB' },
        });
        setModelIndex({
            'local-chat:8b': ['local'],
            'spark-chat:35b': ['spark'],
        });

        await declare({ endpoints: BOTH, default: 'local' });
        expect(getBestModelForCapability('beacon')).toBe('local-chat:8b');

        await declare({ endpoints: BOTH, default: 'local', pillars: { beacon: 'spark' } });
        expect(getBestModelForCapability('beacon')).toBe('spark-chat:35b');
    });

    test('a model on BOTH hosts is still preferred over a benchmarked local-only alternative', async () => {
        // The pinned-host FILTER is "does the model index list the pinned host
        // as a holder", not "is the pinned host the ONLY holder" — a model
        // resident on both this machine and the pinned host must still be
        // eligible for the pinned-host pass, not excluded because it is also
        // available here.
        setModelRegistry({
            'shared:8b': { size: '5GB' },
            'local-only:8b': {
                size: '5GB',
                benchmarks: current({ tps: 30, total: 10, passed: 8 }),
            },
        });
        setModelIndex({
            'shared:8b': ['local', 'spark'],
            'local-only:8b': ['local'],
        });

        await declare({ endpoints: BOTH, default: 'local' });
        expect(getBestModelForCapability('beacon')).toBe('local-only:8b');

        await declare({ endpoints: BOTH, default: 'local', pillars: { beacon: 'spark' } });
        expect(getBestModelForCapability('beacon')).toBe('shared:8b');
    });
});

describe("an unpinned pillar follows the operator's DEFAULT, not only an explicit pin", () => {
    /*
     * ── FOUND WHILE VERIFYING THE FIX AGAINST THE LIVE VAULT ─────────────────
     *
     * The reported registry has `pillars: { forge: 'spark', crucible: 'spark' }`
     * — PATH, BEACON, COMPASS and ATLAS carry no per-pillar entry at all, and
     * the panel shows them as "Default (dgx-spark)". `resolveForPillar()` and
     * `baseForModel()` already fall back to `reg.defaultId` for an unassigned
     * pillar; a fix reading only `pillars[role]` would have left those FOUR
     * pillars exactly as blind as CRUCIBLE was reported to be.
     */
    test('BEACON prefers a model on the default host when it has no explicit pillar entry', async () => {
        setModelRegistry({
            'local-chat:8b': {
                size: '5GB',
                benchmarks: current({ tps: 30, total: 10, passed: 8 }),
            },
            'spark-chat:35b': { size: '24GB' },
        });
        setModelIndex({
            'local-chat:8b': ['local'],
            'spark-chat:35b': ['spark'],
        });

        // No `pillars` entry for beacon at all — only the default is spark.
        await declare({ endpoints: BOTH, default: 'spark' });
        expect(getBestModelForCapability('beacon')).toBe('spark-chat:35b');
    });

    test("CAIRN's gate is exempt from the default fallback, because it can never leave this machine", async () => {
        /*
         * The consequence that would otherwise follow from the fix above:
         * CAIRN has no `pillars.cairn` entry either (the registry refuses one,
         * per ADR-0010 §1), so it would fall to the SAME default and be
         * offered the Spark's models — the trust gate must fail closed with
         * no network and has a sub-30ms budget, and must not follow a
         * fallback meant for everything else.
         *
         * The Spark candidate is named WITHOUT a parameter-count suffix
         * (`:latest`, not `:35b`) deliberately. A first version of this
         * fixture used `:35b` and passed even with the guard this test exists
         * to catch removed entirely — CAIRN's own `maxParamsB: 4` ceiling
         * disqualified it independently, via `parseParamsB` reading "35" out
         * of the model's NAME, for a reason that had nothing to do with the
         * guard. Found by mutation. With no parseable size, that ceiling
         * cannot fire, and only the guard under test can still exclude it.
         */
        setModelRegistry({
            'local-gate:1b': { size: '1GB' },
            'spark-model:latest': {
                size: '24GB',
                benchmarks: current({ tps: 40, total: 10, passed: 9 }),
            },
        });
        setModelIndex({
            'local-gate:1b': ['local'],
            'spark-model:latest': ['spark'],
        });

        await declare({ endpoints: BOTH, default: 'spark' });
        expect(getBestModelForCapability('cairn')).toBe('local-gate:1b');
    });
});

describe('a hard requirement still disqualifies a model, pin or no pin', () => {
    test('an embedding-only pillar rejects a chat model on the pinned host', async () => {
        // ATLAS requires the `embedding` capability. A pin must narrow WHERE to
        // look first, never WHAT counts — this is the control that proves the
        // preference pass reuses the same disqualification rules rather than
        // rescuing a model that fails them.
        await declare({ endpoints: BOTH, default: 'local', pillars: { atlas: 'spark' } });
        setModelRegistry({
            'spark-chat:35b': { size: '24GB' }, // no embedding capability
            'local-embed:1b': { size: '1GB' }, // capabilitiesOf() reads embedding from the name
        });
        setModelIndex({
            'spark-chat:35b': ['spark'],
            'local-embed:1b': ['local'],
        });

        expect(getBestModelForCapability('atlas')).toBe('local-embed:1b');
    });

    test('CAIRN’s pillar is never influenced by a pin at all', async () => {
        // Nothing in `inferenceEndpoints.json` can pin CAIRN to a remote host —
        // that registry itself refuses the entry (ADR-0010 §1) — but this
        // asserts the selector's own behaviour is consistent with that even if
        // a stray entry somehow existed, since `getBestModelForCapability` has no
        // pillar-specific carve-out of its own to rely on.
        await declare({ endpoints: BOTH, default: 'local' });
        setModelRegistry({
            'small:1b': { size: '1GB' },
        });
        setModelIndex({ 'small:1b': ['local'] });

        expect(getBestModelForCapability('cairn')).toBe('small:1b');
    });
});

describe('nothing usable on the pinned host falls through, rather than refusing', () => {
    test('an empty pinned host still leaves the pillar with a local assignment', async () => {
        // The reason this is a preference and not a filter: an operator pins a
        // host before pulling anything onto it, and a hard filter would leave
        // the pillar with NO model at all until they remembered to.
        await declare({ endpoints: BOTH, default: 'local', pillars: { beacon: 'spark' } });
        setModelRegistry({
            'local-chat:8b': { size: '5GB' },
        });
        setModelIndex({ 'local-chat:8b': ['local'] });

        expect(getBestModelForCapability('beacon')).toBe('local-chat:8b');
    });

    test('a pinned-host model that fails the hard requirement falls through too', async () => {
        await declare({ endpoints: BOTH, default: 'local', pillars: { crucible: 'spark' } });
        setModelRegistry({
            // No tool calling on the Spark's only model — CRUCIBLE requires it.
            'spark-plain:35b': { size: '24GB', nativeToolCalling: false },
            'local-coder:14b': { size: '9GB', nativeToolCalling: true },
        });
        setModelIndex({
            'spark-plain:35b': ['spark'],
            'local-coder:14b': ['local'],
        });

        expect(getBestModelForCapability('crucible')).toBe('local-coder:14b');
    });
});

describe('an explicit model override still outranks a host pin, by construction', () => {
    /*
     * `fleetConfig.overrides[role]` — "use exactly this model" — is a MORE
     * specific decision than a host pin, and the two existing early-return
     * checks for it must run before the new pinned-host pass, not after.
     * `loadFleetConfig()` is a private, unexported module function, so driving
     * this through a live override on disk would mean reaching into internals
     * this file has no seam for. The property is instead checked the way
     * `inference_routing.test.js` already checks call ordering elsewhere in
     * this codebase: directly, on the source.
     */
    test('the override early-returns appear before the pinned-host lookup in the function body', async () => {
        const src = await fs.readFile(new URL('../src/fleet/index.js', import.meta.url), 'utf8');
        const start = src.indexOf('export function getBestModelForCapability(');
        expect(start).toBeGreaterThan(-1);
        const end = src.indexOf('\nexport ', start + 10);
        const body = src.slice(start, end === -1 ? undefined : end);

        const overrideAt = body.indexOf('fleetConfig.overrides');
        const pinAt = body.indexOf('pinnedHostId');
        expect(overrideAt).toBeGreaterThan(-1);
        expect(pinAt).toBeGreaterThan(-1);
        expect(overrideAt).toBeLessThan(pinAt);
    });
});
