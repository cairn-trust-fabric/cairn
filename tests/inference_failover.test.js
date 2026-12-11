/**
 * tests/inference_failover.test.js
 * ---------------------------------
 * ADR-0022 §3 and §6. Which host runs which role, and what happens when it does
 * not answer.
 *
 * ── THE PROPERTY THIS DEFENDS ───────────────────────────────────────────────
 *
 * **Failover is disclosed, never absorbed.** A 36B model and a 2B model
 * answering the same question are not interchangeable, so an operator who
 * believes the first got the second has been misled by silence — HANDOVER §1's
 * pattern with model quality as its subject. Every fallback therefore carries
 * `fellBack` and a `reason` naming what actually answered.
 *
 * A reachable endpoint that lacks the assigned model counts as a failure of that
 * endpoint. It is reachable and useless, which from the pillar's point of view is
 * the same thing — and the remedy differs, so the two are worded distinctly.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `inference-fo-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const {
    loadInferenceEndpoints,
    clearInferenceEndpointCache,
    clearEndpointProbes,
    resolveForPillar,
    probeEndpoint,
} = await import('../src/fleet/inferenceEndpoint.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');

/** A port nothing is listening on, so the probe fails fast and for real. */
const DEAD = 'http://127.0.0.1:9';

async function declare(body) {
    await fs.writeFile(REGISTRY, JSON.stringify(body), 'utf8');
    clearInferenceEndpointCache();
    clearEndpointProbes();
}

const realFetch = globalThis.fetch;
/** Answer as a fake Ollama for named hosts; everything else really fails. */
function stubOllama(map) {
    globalThis.fetch = async (input) => {
        const url = String(input?.url || input);
        for (const [host, models] of Object.entries(map)) {
            if (url.startsWith(host)) {
                return { ok: true, json: async () => ({ models: models.map((n) => ({ name: n })) }) };
            }
        }
        throw new Error(`connect ECONNREFUSED ${url}`);
    };
}

afterEach(() => {
    globalThis.fetch = realFetch;
    clearEndpointProbes();
});
afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('a pillar runs where it was assigned', () => {
    test('an assigned live endpoint is used, with no fallback', async () => {
        await declare({
            endpoints: [
                { id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' },
                { id: 'spark', url: 'http://10.0.0.5:11434', boundary: 'lan', label: 'Spark' },
            ],
            default: 'local',
            pillars: { forge: 'spark' },
        });
        stubOllama({ 'http://10.0.0.5:11434': ['big:35b'], 'http://127.0.0.1:11434': ['small:2b'] });
        const r = await resolveForPillar('forge');
        expect(r.endpoint.id).toBe('spark');
        expect(r.fellBack).toBe(false);
        expect(r.reason).toBeNull();
    });

    test('an unassigned pillar uses the default', async () => {
        await declare({
            endpoints: [
                { id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' },
                { id: 'spark', url: 'http://10.0.0.5:11434', boundary: 'lan' },
            ],
            default: 'spark',
            pillars: { forge: 'spark' },
        });
        stubOllama({ 'http://10.0.0.5:11434': ['big:35b'] });
        expect((await resolveForPillar('beacon')).endpoint.id).toBe('spark');
    });
});

describe('the governance pillar cannot be sent away', () => {
    test('assigning CAIRN to a remote endpoint is refused at load', async () => {
        // ADR-0010 §1 applied to hosts. Refused where it is configured rather than
        // where it is used, so an operator cannot believe it took effect.
        await declare({
            endpoints: [
                { id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' },
                { id: 'spark', url: 'http://10.0.0.5:11434', boundary: 'lan' },
            ],
            default: 'local',
            pillars: { cairn: 'spark' },
        });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.pillars.cairn).toBeUndefined();
        expect(reg.rejected.join(' ')).toMatch(/stays on this machine/i);
        expect(reg.rejected.join(' ')).toMatch(/fail closed/i);
    });

    test('an assignment to a pillar that does not exist is refused', async () => {
        await declare({
            endpoints: [{ id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' }],
            pillars: { wizard: 'local' },
        });
        expect(loadInferenceEndpoints({ force: true }).rejected.join(' ')).toMatch(/not a pillar/i);
    });

    test('an assignment to an endpoint that does not exist is refused, not defaulted', async () => {
        // Silently falling through to the default would leave an operator who
        // pinned FORGE to an accelerator unable to tell from the outcome.
        await declare({
            endpoints: [{ id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' }],
            pillars: { forge: 'ghost' },
        });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.pillars.forge).toBeUndefined();
        expect(reg.rejected.join(' ')).toMatch(/no endpoint named "ghost"/i);
    });
});

describe('failover is disclosed', () => {
    test('an unreachable assignment falls back to this machine and says so', async () => {
        await declare({
            endpoints: [
                { id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local', label: 'This machine' },
                { id: 'dead', url: DEAD, boundary: 'lan', label: 'Unplugged box' },
            ],
            default: 'local',
            pillars: { forge: 'dead' },
        });
        stubOllama({ 'http://127.0.0.1:11434': ['small:2b'] });
        const r = await resolveForPillar('forge');
        expect(r.endpoint.id).toBe('local');
        expect(r.fellBack).toBe(true);
        expect(r.chain).toEqual(['dead', 'local']);
        // The sentence that matters: what answered is not what was assigned.
        expect(r.reason).toMatch(/did not answer/i);
        expect(r.reason).toMatch(/not the one that was assigned/i);
    });

    test('a reachable endpoint lacking the model is also a fallback', async () => {
        await declare({
            endpoints: [
                { id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local', label: 'This machine' },
                { id: 'spark', url: 'http://10.0.0.5:11434', boundary: 'lan', label: 'Spark' },
            ],
            default: 'local',
            pillars: { forge: 'spark' },
        });
        stubOllama({ 'http://10.0.0.5:11434': ['other:7b'], 'http://127.0.0.1:11434': ['big:35b'] });
        const r = await resolveForPillar('forge', { model: 'big:35b' });
        expect(r.endpoint.id).toBe('local');
        expect(r.fellBack).toBe(true);
    });

    test('when nothing answers, the cloud consequence is stated rather than taken', async () => {
        // This module knows nothing about cloud credentials, and must not imply a
        // cloud call happened. It names the consequence and leaves the decision.
        await declare({
            endpoints: [
                { id: 'local', url: DEAD, boundary: 'local', label: 'This machine' },
                { id: 'spark', url: DEAD + '0', boundary: 'lan', label: 'Spark' },
            ],
            default: 'local',
            pillars: { forge: 'spark' },
        });
        stubOllama({});
        const r = await resolveForPillar('forge');
        expect(r.endpoint).toBeNull();
        expect(r.fellBack).toBe(true);
        expect(r.reason).toMatch(/sends this turn to a third party/i);
    });

    test('a successful resolution never claims a fallback', async () => {
        // The flag must mean something. If it were always true, a decision record
        // carrying it would be noise.
        await declare({
            endpoints: [{ id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' }],
            default: 'local',
        });
        stubOllama({ 'http://127.0.0.1:11434': ['small:2b'] });
        const r = await resolveForPillar('beacon');
        expect(r.fellBack).toBe(false);
        expect(r.reason).toBeNull();
    });
});

describe('probing reports facts, never throws', () => {
    test('an unreachable endpoint is reported, not raised', async () => {
        await declare({ endpoints: [{ id: 'dead', url: DEAD, boundary: 'lan' }], default: 'dead' });
        stubOllama({});
        const p = await probeEndpoint('dead');
        expect(p.reachable).toBe(false);
        expect(typeof p.error).toBe('string');
        expect(p.error.length).toBeGreaterThan(0);
        expect(p.models).toEqual([]);
    });

    test('a reachable endpoint reports its model names', async () => {
        await declare({
            endpoints: [{ id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' }],
            default: 'local',
        });
        stubOllama({ 'http://127.0.0.1:11434': ['a:1b', 'b:2b'] });
        const p = await probeEndpoint('local', { force: true });
        expect(p.reachable).toBe(true);
        expect(p.models).toEqual(['a:1b', 'b:2b']);
        expect(p.latencyMs).toBeGreaterThanOrEqual(0);
    });
});
