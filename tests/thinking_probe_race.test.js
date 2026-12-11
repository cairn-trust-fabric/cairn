/**
 * tests/thinking_probe_race.test.js
 * ----------------------------------
 * A call dispatched before its model's capability probe finishes must still get
 * the thinking headroom, and a refresh must not lose what an earlier probe found.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 *
 * `refreshModels()` returns before its capability probes finish (Phase 3 is
 * non-blocking), and `budgetFor` reads `MODEL_REGISTRY[name].thinks`, which only
 * a completed probe sets. Measured live on 2026-09-30 against qwen3.5:122b on the
 * DGX Spark, through the ssh bridge, with the operator's pins in a temporary
 * vault: a chat-shaped call dispatched straight after `refreshModels()` saw
 * `thinks=undefined`, the probes finished 0.4 s later, and the call was sent
 * 2048 tokens and spent every one of them reasoning, with no answer.
 *
 * And a second defect on the same field: the seeded registry copied
 * `nativeToolCalling` from the probe cache but not `thinks`, and a cached model
 * is skipped by Phase 3. So every refresh after the first (the WebSocket
 * welcome runs one per connection) left a LOCAL reasoning model with `thinks`
 * undefined for the rest of the process. Measured the same day: qwen3.8:latest
 * and deepseek-r1:8b true after the first refresh, undefined after the second.
 *
 * ── HOW THIS SUITE REACHES NO REAL HOST ─────────────────────────────────────
 *
 * `fetch` is replaced for every URL, `child_process` is mocked so the local
 * probe's `ollama show` never runs, and the hardware profile is set so the
 * hardware probe is skipped. The remote `/api/show` is held behind a gate the
 * test opens, which is what makes the window between "refresh returned" and
 * "probe finished" deterministic instead of a race the test might lose.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import util from 'util';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `thinking-race-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const LOCAL = 'http://127.0.0.1:11434';
const SPARK = 'http://10.0.0.5:11434';
const REMOTE_THINKER = 'big:122b';
const LOCAL_THINKER = 'small-thinker:8b';

// ── THE LOCAL PROBE'S `ollama show`, WITHOUT OLLAMA ─────────────────────────
// `execPromise` is `util.promisify(exec)`, and the real `exec` resolves to
// `{stdout, stderr}` only through its `util.promisify.custom` implementation. A
// bare mock would resolve to a string, and the probe would throw reading
// `.stdout` — failing closed, and silently testing nothing.
const actualCp = await import('node:child_process');
let localShowCalls = 0;
const exec = jest.fn();
exec[util.promisify.custom] = async (cmd) => {
    localShowCalls += 1;
    if (cmd.includes('--modelfile')) return { stdout: 'FROM x\nTEMPLATE {{ .Tools }}\n', stderr: '' };
    return {
        stdout: '  Model\n    context length    32768\n\n  Capabilities\n    completion\n    tools\n    thinking\n',
        stderr: '',
    };
};
const cpMock = { ...actualCp, exec };
cpMock.default = cpMock;
jest.unstable_mockModule('child_process', () => cpMock);
jest.unstable_mockModule('node:child_process', () => cpMock);

// A namespace, not destructured: MODEL_REGISTRY is reassigned by every refresh,
// and only the live binding sees the new one.
const config = await import('../config/index.js');
const { initLedger } = await import('../src/trust/ledgerStore.js');
const { clearInferenceEndpointCache } = await import('../src/fleet/inferenceEndpoint.js');
const fleet = await import('../src/fleet/index.js');
const { THINKING_HEADROOM_TOKENS } = await import('../src/fleet/thinkingBudget.js');

// ── THE REMOTE PROBE, HELD UNTIL THE TEST SAYS SO ───────────────────────────
let openShowGate;
let showGate;
function closeShowGate() {
    showGate = new Promise((resolve) => {
        openShowGate = resolve;
    });
}

let chatBodies = [];
const realFetch = globalThis.fetch;

function jsonResponse(body) {
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

beforeAll(async () => {
    initLedger();
    await fs.writeFile(
        path.join(SUITE_VAULT, 'inferenceEndpoints.json'),
        JSON.stringify({
            endpoints: [
                { id: 'local', url: LOCAL, boundary: 'local', label: 'This machine' },
                { id: 'spark', url: SPARK, boundary: 'lan', label: 'Spark' },
            ],
            default: 'local',
        }),
        'utf8',
    );
    clearInferenceEndpointCache();
    // Skips `ensureHardwareProfile`'s real probe of this machine.
    config.setSystemHardwareProfile({
        effectiveMemoryGB: 64,
        ramGB: 64,
        vramGB: null,
        isUnifiedMemory: true,
    });

    globalThis.fetch = async (input, init = {}) => {
        const url = String(input?.url || input);
        if (url === `${LOCAL}/api/tags`) {
            return jsonResponse({ models: [{ name: LOCAL_THINKER, size: 5e9 }] });
        }
        if (url === `${SPARK}/api/tags`) {
            return jsonResponse({ models: [{ name: REMOTE_THINKER, size: 80e9 }] });
        }
        if (url === `${SPARK}/api/show`) {
            await showGate;
            return jsonResponse({
                capabilities: ['completion', 'tools', 'thinking'],
                model_info: { 'qwen35moe.context_length': 32768 },
            });
        }
        if (url.endsWith('/api/chat')) {
            chatBodies.push(JSON.parse(init.body));
            // Captured; the call goes no further. Not a connect error, so no
            // failover is attempted.
            throw new Error('captured by test');
        }
        return jsonResponse({ models: [] });
    };
});

afterAll(async () => {
    openShowGate?.();
    globalThis.fetch = realFetch;
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

beforeEach(() => {
    chatBodies = [];
    closeShowGate();
});

afterEach(() => {
    // Never leave a probe hanging into the next test.
    openShowGate();
});

const dispatch = (model) =>
    fleet
        .runLocalModel(model, [{ role: 'user', content: 'hello' }], '', null, null, null, false, null, {})
        .catch(() => {});

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

describe('a call inside the probe window waits for its own model', () => {
    test('[1] dispatched straight after refresh, it is budgeted as the thinking model it is', async () => {
        await fleet.refreshModels();

        // Proves the test is inside the window the defect lived in: the probe
        // is held, so nothing has told the registry this model thinks.
        expect(config.MODEL_REGISTRY[REMOTE_THINKER]).toBeDefined();
        expect(config.MODEL_REGISTRY[REMOTE_THINKER].thinks).toBeUndefined();

        const call = dispatch(REMOTE_THINKER);
        await settle(100);
        // Waiting, not sent with a guessed budget.
        expect(chatBodies).toHaveLength(0);

        openShowGate();
        await call;

        expect(chatBodies).toHaveLength(1);
        expect(chatBodies[0].options.num_predict).toBe(2048 + THINKING_HEADROOM_TOKENS);
        // The other half of what `thinks` governs: a reasoning model is sent no
        // stop strings, which it would otherwise match inside its reasoning.
        expect(chatBodies[0].options.stop).toEqual([]);
    }, 30000);

    test('[2] a model with no probe pending does not wait at all', async () => {
        const r = await fleet.awaitCapabilityProbe('never-enumerated:1b');
        expect(r).toEqual({ waited: false, settled: true });
    });

    test('[3] a probe that never finishes does not hold the call for ever', async () => {
        await fleet.refreshModels();
        const t0 = Date.now();
        const r = await fleet.awaitCapabilityProbe(REMOTE_THINKER, { timeoutMs: 50 });
        expect(r).toEqual({ waited: true, settled: false });
        expect(Date.now() - t0).toBeLessThan(2000);
    });

    test('[4] ...and the call still goes out after the bound, budgeted without headroom and saying so', async () => {
        // Real time, because the bound is the production constant. The probe's
        // own fetch never answers here, which is the hung-host case.
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await fleet.refreshModels();
            const t0 = Date.now();
            await dispatch(REMOTE_THINKER);
            const elapsed = Date.now() - t0;

            expect(elapsed).toBeGreaterThanOrEqual(fleet.CAPABILITY_PROBE_WAIT_MS - 100);
            expect(elapsed).toBeLessThan(fleet.CAPABILITY_PROBE_WAIT_MS + 5000);
            expect(chatBodies).toHaveLength(1);
            expect(chatBodies[0].options.num_predict).toBe(2048);
            expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
                new RegExp(`${REMOTE_THINKER.replace(/[.:]/g, '\\$&')}'s capability probe had not finished`),
            );
        } finally {
            warn.mockRestore();
        }
    }, 30000);

    test('[5] the bound outlasts both probes’ own limits, so a probe that will finish is waited for', () => {
        // 8 s is probeRemoteCapabilities' AbortSignal; 4.5 s the local probe.
        expect(fleet.CAPABILITY_PROBE_WAIT_MS).toBeGreaterThan(8000);
    });
});

describe('a refresh does not forget what an earlier probe measured', () => {
    test('[6] a cached local reasoning model keeps `thinks` across a second refresh', async () => {
        await fleet.refreshModels();
        openShowGate();
        // Let this refresh's probes land, including the local one that fills
        // the cache.
        await fleet.awaitCapabilityProbe(LOCAL_THINKER);
        await fleet.awaitCapabilityProbe(REMOTE_THINKER);
        expect(config.MODEL_REGISTRY[LOCAL_THINKER].thinks).toBe(true);

        const callsBefore = localShowCalls;
        closeShowGate();
        await fleet.refreshModels();
        openShowGate();
        await fleet.awaitCapabilityProbe(REMOTE_THINKER);

        // The local probe was skipped as cached — the condition the defect
        // needed — and the capability survived anyway.
        expect(localShowCalls).toBe(callsBefore);
        expect(config.MODEL_REGISTRY[LOCAL_THINKER].thinks).toBe(true);
    }, 30000);

    test('[7] an uncached, unprobed model has no `thinks` at all, not a false one', async () => {
        await fleet.refreshModels();
        // "Not yet measured" and "measured, does not think" are different facts.
        expect(Object.prototype.hasOwnProperty.call(config.MODEL_REGISTRY[REMOTE_THINKER], 'thinks')).toBe(
            false,
        );
    });
});
