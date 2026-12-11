/**
 * tests/fleet_multi_endpoint.test.js
 * -----------------------------------
 * ADR-0022 §8. A model on another host is a first-class fleet member.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 *
 * The fleet enumerated ONE host, so a model on an accelerator could not be
 * assigned to a pillar, benchmarked, or chosen by the model advisor. The host was
 * reachable and its models were unusable, which is a strange halfway state to
 * leave an operator in — and it meant an operator had to pin BOTH a model and an
 * endpoint, with a wrong combination failing at generation time with a 404.
 *
 * ── THE PROPERTY THAT MAKES IT USABLE ───────────────────────────────────────
 *
 * **Pick a model; CAIRN finds the host.** `baseForModel` resolves generation to
 * whichever endpoint holds the chosen weights, so a pillar assignment is one
 * decision rather than two that can disagree.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `fleet-multi-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const {
    setModelIndex,
    baseForModel,
    endpointsForModel,
    modelIndexSnapshot,
    clearInferenceEndpointCache,
    LOCAL_ENDPOINT_ID,
} = await import('../src/fleet/inferenceEndpoint.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');
const LOCAL = 'http://127.0.0.1:11434';
const SPARK = 'http://10.0.0.5:11434';

async function declare(body) {
    await fs.writeFile(REGISTRY, JSON.stringify(body), 'utf8');
    clearInferenceEndpointCache();
}

beforeEach(async () => {
    await declare({
        endpoints: [
            { id: 'local', url: LOCAL, boundary: 'local', label: 'This machine' },
            { id: 'spark', url: SPARK, boundary: 'lan', label: 'Spark' },
        ],
        default: 'local',
        pillars: { forge: 'spark' },
    });
    setModelIndex({});
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the index records where each model was seen', () => {
    test('a model can be held by more than one host', () => {
        setModelIndex({ 'shared:7b': ['local', 'spark'], 'big:122b': ['spark'] });
        expect(endpointsForModel('shared:7b')).toEqual(['local', 'spark']);
        expect(endpointsForModel('big:122b')).toEqual(['spark']);
        expect(endpointsForModel('nowhere:1b')).toEqual([]);
    });

    test('the snapshot is readable by the panel and the API', () => {
        setModelIndex({ 'a:1b': ['local'] });
        expect(modelIndexSnapshot()).toEqual({ 'a:1b': ['local'] });
    });
});

describe('picking a model is enough — CAIRN finds the host', () => {
    test('a model only on the accelerator routes there, with no endpoint pinned', () => {
        // The property that makes the feature usable. `beacon` has no endpoint
        // assignment at all.
        setModelIndex({ 'big:122b': ['spark'] });
        expect(baseForModel('big:122b', 'beacon')).toBe(SPARK);
    });

    test('a model only on this machine runs here even when the pillar is pinned away', () => {
        // FORGE is assigned `spark`, but the weights are not there. Sending it to
        // spark would 404 — the exact failure a separate model and endpoint pin
        // produces when they disagree.
        setModelIndex({ 'small:2b': ['local'] });
        expect(baseForModel('small:2b', 'forge')).toBe(LOCAL);
    });

    test("a model on both hosts prefers the pillar's declared endpoint", () => {
        // The operator's explicit instruction wins where it can be honoured.
        setModelIndex({ 'shared:7b': ['local', 'spark'] });
        expect(baseForModel('shared:7b', 'forge')).toBe(SPARK);
    });

    test('a model on both hosts runs locally for a pillar with no assignment', () => {
        // Discovery records local first, and crossing a network for weights that
        // are on this machine would be a slower answer for no gain.
        setModelIndex({ 'shared:7b': ['local', 'spark'] });
        expect(baseForModel('shared:7b', 'beacon')).toBe(LOCAL);
    });

    test("an unknown model falls back to the pillar's endpoint, not to loopback", () => {
        // The index is an OBSERVATION and may be stale. Refusing to try the host
        // the operator chose would turn a stale cache into an outage.
        setModelIndex({});
        expect(baseForModel('brand-new:8b', 'forge')).toBe(SPARK);
    });

    test('with no index and no assignment, the default endpoint is used', () => {
        setModelIndex({});
        expect(baseForModel('anything:1b', 'beacon')).toBe(LOCAL);
    });
});

describe("the operator's default outranks discovery order", () => {
    /*
     * ── WHAT THIS BLOCK USED TO ASSERT, AND WHY IT WAS THE DEFECT ──────────
     *
     * It asserted "the first recorded holder wins", both directions, to prove
     * the preference for this machine was emergent from enumeration order
     * rather than a hard-coded branch. That was a good property and it is still
     * true — but it was the ONLY rule `baseForModel` had for an unpinned
     * pillar, and `reg.defaultId` was not consulted anywhere in the function.
     *
     * Because `refreshModels()` deliberately enumerates this machine first,
     * `holders[0]` is `local` for every model that exists in both places. So an
     * operator who declared an accelerator and pressed "Make default" got their
     * desktop on every turn, with nothing anywhere saying why. Reported live on
     * 2026-08-24: *"the model ran locally even though I'd set the spark to be
     * used."*
     *
     * The ordering rule now applies where it is the only information available.
     * A default is a declaration and outranks it.
     */
    test('a model on both hosts runs on the default, whichever way discovery recorded it', async () => {
        await declare({
            endpoints: [
                { id: 'local', url: LOCAL, boundary: 'local' },
                { id: 'spark', url: SPARK, boundary: 'lan' },
            ],
            default: 'spark',
        });
        // Both orderings, so this cannot pass by accident of enumeration.
        setModelIndex({ 'shared:7b': ['local', 'spark'] });
        expect(baseForModel('shared:7b', 'beacon')).toBe(SPARK);
        setModelIndex({ 'shared:7b': ['spark', 'local'] });
        expect(baseForModel('shared:7b', 'beacon')).toBe(SPARK);
    });

    test('and on this machine when this machine is the default', async () => {
        // The shipped value. Nothing changes for an operator who never declared
        // an accelerator, which is the other half of the claim.
        await declare({
            endpoints: [
                { id: 'local', url: LOCAL, boundary: 'local' },
                { id: 'spark', url: SPARK, boundary: 'lan' },
            ],
            default: 'local',
        });
        setModelIndex({ 'shared:7b': ['spark', 'local'] });
        expect(baseForModel('shared:7b', 'beacon')).toBe(LOCAL);
    });

    test('a pillar assignment still outranks the default', async () => {
        // Three-level order: assignment, then default, then discovery. The
        // middle one was the missing rung.
        await declare({
            endpoints: [
                { id: 'local', url: LOCAL, boundary: 'local' },
                { id: 'spark', url: SPARK, boundary: 'lan' },
            ],
            default: 'spark',
            pillars: { beacon: 'local' },
        });
        setModelIndex({ 'shared:7b': ['spark', 'local'] });
        expect(baseForModel('shared:7b', 'beacon')).toBe(LOCAL);
    });

    test('discovery order decides when the default does not hold the model', async () => {
        // The original property, in the case where it is the only information
        // there is: the default has nothing to say about a model it lacks.
        await declare({
            endpoints: [
                { id: 'local', url: LOCAL, boundary: 'local' },
                { id: 'spark', url: SPARK, boundary: 'lan' },
            ],
            default: 'local',
        });
        setModelIndex({ 'big:122b': ['spark'] });
        expect(baseForModel('big:122b', 'beacon')).toBe(SPARK);
    });

    test('local is always addressable even when the registry omits it', async () => {
        await declare({ endpoints: [{ id: 'spark', url: SPARK, boundary: 'lan' }], default: 'spark' });
        setModelIndex({ 'small:2b': [LOCAL_ENDPOINT_ID] });
        expect(baseForModel('small:2b', 'beacon')).toMatch(/127\.0\.0\.1/);
    });
});
