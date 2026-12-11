/**
 * tests/inference_routing.test.js
 * --------------------------------
 * ADR-0022 §9. **Where an operator says inference runs is where it runs.**
 *
 * ── THE REPORT ──────────────────────────────────────────────────────────────
 *
 * 2026-08-24, from a live install with a DGX Spark declared on the LAN:
 *
 *     "after restart, CAIRN loads the desktop models into ollama and then uses
 *      those, it doesn't route to the spark"
 *     "the model ran locally even though I'd set the spark to be used"
 *
 * Four separate defects produced that one sentence, and each of them was
 * individually defensible:
 *
 *   1. `baseForModel()` never read `reg.defaultId`. Discovery enumerates this
 *      machine first, so `holders[0]` is `local` for any model present in both
 *      places — the operator's default was not outranked, it was not consulted.
 *   2. `baseForModel(modelName)` was called from the generation path with the
 *      PILLAR ARGUMENT OMITTED, so `reg.pillars` was matched against `null` and
 *      a per-pillar pin could never take effect either.
 *   3. `resolveForPillar()` — the whole disclosed-failover chain and its eight
 *      tests — was called by **nothing outside its own test file.**
 *   4. Boot loaded the best LOCAL models into local VRAM with `keep_alive:
 *      '24h'` before anything had been asked, so even a corrected router would
 *      have found the desktop warm and the accelerator cold.
 *
 * ── WHAT THIS FILE ASSERTS THAT THE OTHERS CANNOT ───────────────────────────
 *
 * `fleet_multi_endpoint.test.js` proves `baseForModel` resolves correctly and
 * `inference_failover.test.js` proves `resolveForPillar` falls back correctly.
 * **Both passed throughout the period the product was misrouting every turn**,
 * because neither drives the entry point that generation actually uses. That is
 * standing lesson 4 in the form it keeps recurring in: a guard proves the
 * property it was pointed at, and nothing about whether anything reaches it.
 *
 * So every routing test below goes through `runLocalModel` and asserts on the
 * URL the stubbed `fetch` was handed.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `inf-routing-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const {
    clearInferenceEndpointCache,
    clearEndpointProbes,
    setModelIndex,
    resolveForPillar,
    baseForModel,
    loadInferenceEndpoints,
} = await import('../src/fleet/inferenceEndpoint.js');
const fleet = await import('../src/fleet/index.js');
const { setModelRegistry } = await import('../config/index.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');
const LOCAL = 'http://127.0.0.1:11434';
const SPARK = 'http://10.0.0.5:11434';

async function declare(body) {
    await fs.writeFile(REGISTRY, JSON.stringify(body), 'utf8');
    clearInferenceEndpointCache();
    clearEndpointProbes();
}

/** Both hosts, with `local` as the shipped default unless a test says otherwise. */
const BOTH = [
    { id: 'local', url: LOCAL, boundary: 'local', label: 'This machine' },
    { id: 'spark', url: SPARK, boundary: 'lan', label: 'DGX Spark' },
];

const realFetch = globalThis.fetch;

/**
 * An Ollama that exists at the named URLs and holds the named models.
 *
 * Records every `/api/chat` it is asked for, which is the whole point: the
 * assertion is about the host that was ADDRESSED, not about the answer.
 */
function stubFleet(inventory) {
    const chats = [];
    globalThis.fetch = async (input) => {
        const url = String(input?.url || input);
        const base = Object.keys(inventory).find((b) => url.startsWith(b));
        if (!base) throw new Error(`connect ECONNREFUSED ${url}`);

        if (url.includes('/api/tags')) {
            return {
                ok: true,
                json: async () => ({ models: inventory[base].map((name) => ({ name })) }),
            };
        }
        if (url.includes('/api/chat')) {
            chats.push(base);
            const frames = [
                JSON.stringify({ message: { content: 'ok' }, done: false }),
                JSON.stringify({ done: true, eval_count: 1, prompt_eval_count: 1 }),
            ].join('\n');
            const bytes = new TextEncoder().encode(frames);
            let sent = false;
            return {
                ok: true,
                body: {
                    getReader: () => ({
                        read: async () => {
                            if (sent) return { done: true, value: undefined };
                            sent = true;
                            return { done: false, value: bytes };
                        },
                    }),
                },
            };
        }
        return { ok: true, json: async () => ({}) };
    };
    return chats;
}

/** One turn through the real entry point. */
function turn(model, options = {}) {
    return fleet.runLocalModel(
        model,
        [{ role: 'user', content: 'hello' }],
        '',
        null,
        null,
        null,
        false,
        null,
        {
            numPredict: 4,
            ...options,
        },
    );
}

beforeEach(async () => {
    setModelIndex({});
    setModelRegistry({});
    clearEndpointProbes();
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

afterAll(async () => {
    // ── CANCEL BEFORE DELETING, NOT AFTER ───────────────────────────────────
    //
    // This suite drives the real generation path, which calls
    // `recordPromptTokens()` and arms `contextDemand.js`'s debounced flush --
    // a real 10-second `setTimeout` against this suite's own vault. Deleting
    // the vault without cancelling it left that timer to fire minutes into
    // OTHER suites' runs, hit ENOENT against a directory already gone, and
    // console.warn into a Jest environment already torn down -- reported as
    // "Cannot log after tests are done" and, under CI's worker count, enough
    // to fail the whole run with every test green. Found by reproducing with
    // --runInBand, which serialises the whole suite the way CI's low worker
    // count does and made it fail 3 times out of 3.
    const { _cancelPendingFlush } = await import('../src/fleet/contextDemand.js');
    _cancelPendingFlush();
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('a remote endpoint is never the default unless somebody chose it', () => {
    /*
     * Asked for explicitly on 2026-08-25, after a sitting spent chasing problems
     * that all began with inference having moved off the operator's machine:
     *
     *     "the spark should not be default out the box — only default when user
     *      selects. The ability to discover is good."
     *
     * The default decides where an unpinned pillar runs, so it decides where
     * conversation goes. Discovery is a lookup; a default is a decision. Every
     * route by which one could become the other is closed below, and each was
     * reachable: a registry written without a `default`, one naming an endpoint
     * that has since been removed, and `OLLAMA_URL` pointing at a LAN box with
     * no registry at all — which made a remote host the default on its own.
     */
    test('a registry with no `default` field means this machine', async () => {
        await declare({ endpoints: BOTH });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.defaultId).toBe('local');
    });

    test('a `default` naming an endpoint that no longer exists means this machine', async () => {
        // Not a refusal — the registry is still usable. "Nobody has chosen" and
        // "the choice is gone" are the same fact from here.
        await declare({ endpoints: [BOTH[0]], default: 'spark' });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.defaultId).toBe('local');
    });

    test('a remote OLLAMA_URL with no registry is OFFERED, not adopted', async () => {
        // The out-of-the-box path the operator asked to be impossible. It is
        // listed so it can be selected in one click; it does not select itself.
        await fs.rm(REGISTRY, { force: true });
        clearInferenceEndpointCache();
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.defaultId).toBe('local');
        expect(reg.endpoints.some((e) => e.id === 'local')).toBe(true);
    });

    test('and a default the operator DID write is honoured', async () => {
        // The control. Without it every assertion above passes against a
        // function that has been hard-wired to loopback, which would break the
        // whole feature while looking like a safety fix.
        await declare({ endpoints: BOTH, default: 'spark' });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.defaultId).toBe('spark');
    });
});

describe('a turn goes where the operator declared it should', () => {
    test('the DEFAULT endpoint takes the turn, even when this machine holds the model', async () => {
        // The reported defect, at the entry point. `holders` lists local first
        // because discovery enumerates it first; before the fix that alone
        // decided, and the operator's default was never read.
        await declare({ endpoints: BOTH, default: 'spark' });
        setModelIndex({ 'shared:7b': ['local', 'spark'] });
        const chats = stubFleet({ [LOCAL]: ['shared:7b'], [SPARK]: ['shared:7b'] });

        await turn('shared:7b');
        expect(chats).toEqual([SPARK]);
    });

    test('and this machine takes it when this machine is the default', async () => {
        // The other direction, which is what makes the first assertion mean
        // something: a router hard-wired to the accelerator would pass that one.
        await declare({ endpoints: BOTH, default: 'local' });
        setModelIndex({ 'shared:7b': ['local', 'spark'] });
        const chats = stubFleet({ [LOCAL]: ['shared:7b'], [SPARK]: ['shared:7b'] });

        await turn('shared:7b');
        expect(chats).toEqual([LOCAL]);
    });

    test("a PILLAR's assigned host takes the turn, resolved from the model's role", async () => {
        // `runLocalModel` has no pillar parameter, and adding one to every caller
        // would be a second answer to a question the registry already answers.
        // The pillar comes from the model's assigned role — the same source the
        // egress check beside it already used.
        await declare({ endpoints: BOTH, default: 'local', pillars: { forge: 'spark' } });
        setModelRegistry({ 'coder:7b': { size: '4GB', role: 'forge' } });
        setModelIndex({ 'coder:7b': ['local', 'spark'] });
        const chats = stubFleet({ [LOCAL]: ['coder:7b'], [SPARK]: ['coder:7b'] });

        await turn('coder:7b');
        expect(chats).toEqual([SPARK]);
    });

    test('a model that lives only on the accelerator still runs there with nothing pinned', async () => {
        // The arrangement that must not regress: no pin, default is this machine,
        // and the weights are somewhere else.
        await declare({ endpoints: BOTH, default: 'local' });
        setModelIndex({ 'big:122b': ['spark'] });
        const chats = stubFleet({ [LOCAL]: ['small:2b'], [SPARK]: ['big:122b'] });

        await turn('big:122b');
        expect(chats).toEqual([SPARK]);
    });
});

describe('a model that backs two pillars still honours a pin on either', () => {
    /*
     * `_assignPillarRoles` writes `meta.role = roles.join(', ')`, so a model
     * serving two pillars carries `"forge, crucible"` and one serving none
     * carries the literal `"unassigned"`. Both were passed to `resolveForPillar`
     * as a pillar key, missed, and fell through to the default — silently, with
     * the panel still showing the pin as saved. The single-role case worked,
     * which is why nothing on a well-populated machine would have caught it.
     */
    test('a comma-joined role list resolves to the pinned pillar', async () => {
        await declare({ endpoints: BOTH, default: 'local', pillars: { crucible: 'spark' } });
        setModelRegistry({ 'coder:7b': { size: '4GB', role: 'forge, crucible' } });
        setModelIndex({ 'coder:7b': ['local', 'spark'] });
        const chats = stubFleet({ [LOCAL]: ['coder:7b'], [SPARK]: ['coder:7b'] });

        // `crucible` is second in the list and is the one with a host assignment.
        // Choosing by list order would send this to the default.
        await turn('coder:7b');
        expect(chats).toEqual([SPARK]);
    });

    test("the literal role 'unassigned' is not treated as a pillar", async () => {
        await declare({ endpoints: BOTH, default: 'spark' });
        setModelRegistry({ 'spare:7b': { size: '4GB', role: 'unassigned' } });
        setModelIndex({ 'spare:7b': ['local', 'spark'] });
        const chats = stubFleet({ [LOCAL]: ['spare:7b'], [SPARK]: ['spare:7b'] });

        // No pillar, so the operator's default decides — which is the whole
        // point of a default, and was unreachable while a non-pillar string was
        // being looked up in the pillar table.
        await turn('spare:7b');
        expect(chats).toEqual([SPARK]);
    });
});

describe('failover happens, and is disclosed to the operator rather than to a log', () => {
    test('an unreachable assignment falls back and the fallback is broadcast', async () => {
        await declare({ endpoints: BOTH, default: 'spark' });
        setModelIndex({ 'shared:7b': ['local', 'spark'] });
        // The Spark is switched off. Only this machine answers.
        const chats = stubFleet({ [LOCAL]: ['shared:7b'] });

        const said = [];
        await fleet.runLocalModel(
            'shared:7b',
            [{ role: 'user', content: 'hello' }],
            '',
            (m) => said.push(m),
            null,
            null,
            false,
            null,
            { numPredict: 4 },
        );

        expect(chats).toEqual([LOCAL]);
        // Not merely that it fell back — that the operator was TOLD. A 36B and a
        // 2B answering the same question are not interchangeable, and silence
        // about the substitution is the §1 pattern with model quality as its
        // subject.
        const text = said.map((m) => m.message || '').join(' ');
        expect(text).toMatch(/did not answer/i);
        expect(text).toMatch(/not the one that was assigned/i);
    });

    test('when no declared host answers, the model is not blamed', async () => {
        await declare({ endpoints: BOTH, default: 'spark' });
        setModelIndex({ 'shared:7b': ['local', 'spark'] });
        stubFleet({}); // nothing is up

        await expect(turn('shared:7b')).rejects.toThrow(/third party|answered/i);
    });
});

describe('a host that answers with an empty inventory is not a host that can serve', () => {
    test('an empty model list does not satisfy a request for a named model', async () => {
        // The single-pass resolver skipped the inventory check entirely when the
        // list was empty — `p.models.length && !p.models.includes(model)` — so a
        // desktop with an empty Ollama took a turn whose weights are on the
        // accelerator, and 404'd on it.
        await declare({ endpoints: BOTH, default: 'local' });
        setModelIndex({ 'big:122b': ['spark'] });
        const chats = stubFleet({ [LOCAL]: [], [SPARK]: ['big:122b'] });

        await turn('big:122b');
        expect(chats).toEqual([SPARK]);
    });

    test('but a stale inventory does not become an outage', async () => {
        // The opposite failure, and the worse one. No host reports holding the
        // model — the index is empty and both inventories disagree with it. The
        // resolution must still produce a host and say why, rather than refusing
        // to try.
        await declare({ endpoints: BOTH, default: 'spark' });
        setModelIndex({});
        const chats = stubFleet({ [LOCAL]: ['other:1b'], [SPARK]: ['other:1b'] });

        const r = await resolveForPillar('beacon', { model: 'ghost:7b' });
        expect(r.endpoint.id).toBe('spark');
        expect(r.reason).toMatch(/No declared endpoint reported holding/i);

        await turn('ghost:7b');
        expect(chats).toEqual([SPARK]);
    });

    test('a recorded holder outranks the default when neither can confirm', async () => {
        // The middle grade: nothing enumerated, but the fleet has seen this model
        // on the Spark before. A recorded observation beats a default that has
        // said nothing about this model.
        await declare({ endpoints: BOTH, default: 'local' });
        setModelIndex({ 'big:122b': ['spark'] });
        stubFleet({ [LOCAL]: [], [SPARK]: [] });

        const r = await resolveForPillar('beacon', { model: 'big:122b' });
        expect(r.endpoint.id).toBe('spark');
        expect(r.reason).toMatch(/where the fleet last saw it/i);
    });
});

describe('this machine measures models it will run, and only those', () => {
    /*
     * ── BOTH TESTS NEED A COMPETITOR, AND THE FIRST DRAFT DID NOT HAVE ONE ──
     *
     * The first version of this block put the oversized model in the registry
     * ALONE and asserted it was selected. It passed against the unfixed code:
     * the selector starts at `-Infinity` and takes the best score it sees, so a
     * model scoring -10000 still wins if it is the only candidate. The
     * disqualification was total and completely invisible.
     *
     * Found by mutation rather than by reading — standing lesson 5. A small
     * local model is therefore present in both cases, so "disqualified" has
     * something to lose to.
     */
    const TWO_MODELS = {
        'big:122b': { size: '81.4GB', role: null, numCtx: 8192, contextBasis: 'probed' },
        'small:2b': { size: '1.5GB', role: null, numCtx: 8192, contextBasis: 'probed' },
    };

    test('a model too large for this desktop is not disqualified when it lives elsewhere', async () => {
        // -10000 is the disqualification score, so this machine's memory limiter
        // was not a penalty on remote models, it was a ban. An operator who
        // bought an accelerator to run a 122B could not assign it to any pillar,
        // and the health panel explained why in a sentence about their desktop.
        await declare({ endpoints: BOTH, default: 'local' });
        setModelRegistry({ ...TWO_MODELS });
        setModelIndex({ 'big:122b': ['spark'], 'small:2b': ['local'] });

        expect(fleet.getBestModelForCapability('beacon')).toBe('big:122b');
    });

    test('and is still disqualified when it would run here', async () => {
        // The control case. Without it this would pass against a limiter that
        // had simply been deleted — standing lesson 4, in the small.
        await declare({ endpoints: [BOTH[0]], default: 'local' });
        setModelRegistry({ ...TWO_MODELS });
        setModelIndex({ 'big:122b': ['local'], 'small:2b': ['local'] });

        expect(fleet.getBestModelForCapability('beacon')).toBe('small:2b');
    });
});

describe('applying the fleet allocation loads nothing and touches no other host', () => {
    /*
     * ── FOUND BY RUNNING THE SERVER, NOT BY READING IT ──────────────────────
     *
     * With the splash pre-warm already removed, the boot log still said:
     *
     *     [FLEET] Warming up model: llama3.2:1b on local
     *     [FLEET] Warming up model: qwen2.5-coder:14b on local
     *     [FLEET] VRAM Budget cap (20.4GB) reached. Model qwen3.5:35b-a3b
     *             (23.9GB) deferred to JIT warm loading.
     *
     * `applyFleetState()` was a second boot warm-load, it rationed EVERY host's
     * models against this desktop's memory, and its unload sweep sent
     * `keep_alive: 0` to the accelerator for anything not in this node's active
     * set — at every boot, on a host CAIRN is a guest on.
     */
    test('no model is loaded, on any host', async () => {
        await declare({ endpoints: BOTH, default: 'local' });
        setModelRegistry({
            'small:2b': { size: '1.5GB', role: 'beacon', numCtx: 8192, contextBasis: 'probed' },
            'big:122b': { size: '81.4GB', role: 'forge', numCtx: 8192, contextBasis: 'probed' },
        });
        setModelIndex({ 'small:2b': ['local'], 'big:122b': ['spark'] });

        const loads = [];
        const unloads = [];
        globalThis.fetch = async (input, init) => {
            const url = String(input?.url || input);
            if (url.includes('/api/tags')) {
                const held = url.startsWith(SPARK) ? ['big:122b'] : ['small:2b'];
                return { ok: true, json: async () => ({ models: held.map((name) => ({ name })) }) };
            }
            if (url.includes('/api/generate')) {
                const body = JSON.parse(init?.body || '{}');
                (body.keep_alive === 0 ? unloads : loads).push({ url, model: body.model });
            }
            return { ok: true, json: async () => ({}) };
        };

        await fleet.applyFleetState();
        expect(loads).toEqual([]);
    });

    test('and VRAM is only ever reclaimed on this machine', async () => {
        await declare({ endpoints: BOTH, default: 'local' });
        // Enough models that the seven role lookups cannot claim all of them,
        // which the fixture then VERIFIES rather than assumes — see below.
        const registry = {};
        for (const n of ['a:1b', 'b:2b', 'c:3b']) {
            registry[n] = { size: '2GB', role: null, numCtx: 8192, contextBasis: 'probed' };
        }
        for (const n of ['r1:1b', 'r2:2b', 'r3:3b', 'r4:4b', 'r5:5b', 'r6:6b', 'r7:7b', 'r8:8b']) {
            registry[n] = { size: '3GB', role: null, numCtx: 8192, contextBasis: 'probed' };
        }
        setModelRegistry(registry);
        const index = {};
        for (const n of Object.keys(registry)) index[n] = [n.startsWith('r') ? 'spark' : 'local'];
        setModelIndex(index);

        globalThis.fetch = async (input) => {
            const url = String(input?.url || input);
            if (url.includes('/api/tags')) return { ok: true, json: async () => ({ models: [] }) };
            return { ok: true, json: async () => ({}) };
        };

        // ── THE FIXTURE CHECKS ITSELF ───────────────────────────────────────
        //
        // The first version of this test asserted that a specific remote model
        // was never unloaded, and PASSED against an unscoped sweep — because
        // `getBestModelForCapability` had picked that model for a pillar, so it was in
        // the active set and no sweep touched it either way. The assertion was
        // about a model nothing was going to unload. Found by mutation, which is
        // the only reason it is not still passing hollowly.
        const active = new Set(
            ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible']
                .map((r) => fleet.getBestModelForCapability(r))
                .filter(Boolean),
        );
        const inactiveRemote = Object.keys(index).filter((m) => index[m][0] === 'spark' && !active.has(m));
        const inactiveLocal = Object.keys(index).filter((m) => index[m][0] === 'local' && !active.has(m));
        expect(inactiveRemote.length).toBeGreaterThan(0);
        expect(inactiveLocal.length).toBeGreaterThan(0);

        const unloaded = [];
        globalThis.fetch = async (input, init) => {
            const url = String(input?.url || input);
            if (url.includes('/api/tags')) return { ok: true, json: async () => ({ models: [] }) };
            if (url.includes('/api/generate')) {
                const body = JSON.parse(init?.body || '{}');
                if (body.keep_alive === 0) {
                    unloaded.push({ host: url.startsWith(SPARK) ? 'spark' : 'local', model: body.model });
                }
            }
            return { ok: true, json: async () => ({}) };
        };

        await fleet.applyFleetState();

        // The control half: reclaiming this machine's VRAM is worth doing and
        // still happens. Without it this passes against a sweep that was deleted.
        expect(unloaded.some((u) => u.host === 'local' && inactiveLocal.includes(u.model))).toBe(true);
        // The half that was the defect: `keep_alive: 0` on somebody else's box.
        expect(unloaded.filter((u) => u.host === 'spark')).toEqual([]);
    });
});

describe('a benchmark measures a model against the host that would run it', () => {
    /*
     * ── THE THIRD COPY OF ONE DECISION ──────────────────────────────────────
     *
     * `isHardwareFeasible()` compared every model against THIS machine's memory,
     * as `getBestModelForCapability()` and `/api/system/health` both did. Seen in a boot
     * log on a node with a declared accelerator:
     *
     *     [Harness] Skipping qwen3.5:122b: Size 81.4GB > Available Memory 24GB
     *
     * The model is on the accelerator. Worse than a wasted skip: the lifecycle
     * check runs at every start, finds the model still has no benchmark, and
     * hands it back to a harness that refuses it again — **an unbenchmarkable
     * model in a loop that restarted on every boot**, which the operator saw as
     * a benchmark that never finished.
     */
    /** The body of `isHardwareFeasible`, which is module-private. */
    async function feasibilityBody() {
        const src = await fs.readFile(new URL('../src/fleet/harness.js', import.meta.url), 'utf8');
        const start = src.indexOf('function isHardwareFeasible(');
        expect(start).toBeGreaterThan(-1);
        const end = src.indexOf('\n}', start);
        expect(end).toBeGreaterThan(start);
        return src
            .slice(start, end)
            .split('\n')
            .filter((l) => !l.trim().startsWith('//'))
            .join('\n');
    }

    test('it resolves the host before it compares any size', async () => {
        const body = await feasibilityBody();
        const hostAt = body.indexOf('baseForModel');
        const memoryAt = body.indexOf('systemHardwareProfile');
        expect(hostAt).toBeGreaterThan(-1);
        expect(memoryAt).toBeGreaterThan(-1);
        // Order is the property. Reading this machine's memory first and then
        // deciding whether it was relevant is how the other two copies of this
        // decision were written, and both were wrong the same way.
        expect(hostAt).toBeLessThan(memoryAt);
    });

    test('and only this machine can fail the check', async () => {
        const body = await feasibilityBody();
        // A remote model returns feasible before the comparison is reached.
        expect(body).toMatch(/LOCAL_ENDPOINT_ID\)\s*return\s*\{\s*feasible:\s*true/);
        // The control: the check still exists for models that do run here.
        expect(body).toMatch(/feasible:\s*false/);
    });
});

describe('boot does not start minutes of work on hardware CAIRN does not own', () => {
    /*
     * ── WHAT MAKING THE HARNESS CORRECT EXPOSED ─────────────────────────────
     *
     * `isHardwareFeasible()` had refused the accelerator's 122B because of this
     * DESKTOP's RAM, so it was never benchmarked, the boot staleness check
     * re-queued it at the next start, and it was refused again — for ever, and
     * invisibly. Fixing that made the benchmark actually run: 81GB loaded over
     * the LAN, minutes of work, at every app start, with nobody having asked.
     *
     * Reported as **"CAIRN does not start"**. It had started — `/api/health`
     * answered in under five seconds and the window loaded — but the console
     * fell silent for minutes, and a product working silently is
     * indistinguishable from one that is hung.
     *
     * The rule is the one ADR-0022 §7 already made about discovery and §9.3a
     * applied to the VRAM flush: work on a machine CAIRN is a guest on is
     * operator-initiated. The deferral is NAMED, because a silent skip is
     * exactly what it replaced.
     */
    test('an unbenchmarked model on another host is deferred, not started', async () => {
        await declare({ endpoints: BOTH, default: 'local' });
        setModelRegistry({
            'big:122b': { size: '81.4GB', role: null, benchmarks: null },
            'small:2b': { size: '1.5GB', role: null, benchmarks: null },
        });
        setModelIndex({ 'big:122b': ['spark'], 'small:2b': ['local'] });

        const { untestedModels } = await import('../src/fleet/lifecycle.js');
        const { here, elsewhere } = untestedModels();

        expect(elsewhere).toEqual(['big:122b']);
        // The control: a model on this machine is still benchmarked at boot.
        // Without it this passes against a check that defers everything.
        expect(here).toEqual(['small:2b']);
    });

    test('a model that already has data is not queued at all', async () => {
        await declare({ endpoints: BOTH, default: 'local' });
        setModelRegistry({
            'big:122b': { size: '81.4GB', role: null, benchmarks: { tps: 12, total: 16 } },
        });
        setModelIndex({ 'big:122b': ['spark'] });

        const { untestedModels } = await import('../src/fleet/lifecycle.js');
        expect(untestedModels().all).toEqual([]);
    });
});

describe('boot resolves placement and loads nothing', () => {
    /*
     * A source-level guard, for the same reason `fleet_prewarm_honesty.test.js`
     * is one: the boot block runs at module scope inside a 5,700-line server that
     * opens sockets, and importing it to observe its behaviour would start the
     * product. What can be checked without running it is that the block does not
     * SELECT models and hand them to the pre-warmer, which is the shape of the
     * defect.
     */
    const SERVER = new URL('../src/api/server.js', import.meta.url);

    /** The boot block, comments stripped — they quote the defect at length. */
    async function bootBlock() {
        const src = await fs.readFile(SERVER, 'utf8');
        const start = src.indexOf('// ── BOOT RESOLVES PLACEMENT');
        expect(start).toBeGreaterThan(-1);
        const end = src.indexOf('// Now that wss exists', start);
        expect(end).toBeGreaterThan(start);
        return src
            .slice(start, end)
            .split('\n')
            .filter((l) => {
                const t = l.trim();
                return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
            })
            .join('\n');
    }

    test('boot does not choose models to load', async () => {
        const block = await bootBlock();
        // Both role lookups that used to pick the pre-warm set.
        expect(block).not.toMatch(/getBestModelForCapability/);
    });

    test('boot hands the pre-warmer an empty model list', async () => {
        const block = await bootBlock();
        // The TTS engine is still loaded here and legitimately so: it is not an
        // Ollama model, it has no endpoint to resolve, and voice output does not
        // work until it is up. What must not come back is a list of models.
        const calls = [...block.matchAll(/preWarmModels\(([^,]*),/g)].map((m) => m[1].trim());
        expect(calls.length).toBeGreaterThan(0);
        for (const arg of calls) expect(arg).toBe('[]');
    });

    test('boot probes the declared endpoints and says where inference will run', async () => {
        const block = await bootBlock();
        expect(block).toMatch(/probeAllEndpoints/);
        expect(block).toMatch(/fleet_resolution/);
    });
});
