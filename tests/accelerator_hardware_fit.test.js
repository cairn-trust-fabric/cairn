/**
 * tests/accelerator_hardware_fit.test.js
 * ----------------------------------------
 * "Model library only assesses local, it doesn't assess what can be ran on
 * the accelerator" — the operator's question, 2026-08-26.
 *
 * ── WHY "DECLARE IT" AND NOT "PROBE IT" ──────────────────────────────────────
 *
 * Verified live against the operator's real declared endpoint before writing
 * any code here: `curl http://<spark>/api/ps`, `/api/version` and `/` all
 * checked — Ollama's own HTTP API, the only channel ADR-0022 permits CAIRN to
 * use with a declared endpoint, does not expose a host's total capacity
 * anywhere. `declaredPinnedHosts()` in src/fleet/harness.js already says why
 * in its own comment: CAIRN has no MEASUREMENT of a remote host's memory and
 * ADR-0022 §8 already declined to INVENT one. A declaration is neither —
 * "declared over inferred" is the same rule this file already applies to
 * `boundary`, now applied to capacity.
 *
 * ── WHAT THIS FILE COVERS, AND WHAT IT DOES NOT ──────────────────────────────
 *
 * `assessVariant()` (src/fleet/modelLibrary.js) already accepts an arbitrary
 * host shape — it has no local-machine special case at all. Nothing here
 * re-tests that function's own placement logic; tests/inference_endpoint.test.js
 * and the assessVariant call sites already do. This covers only the NEW
 * surface: parsing a declared hardware block, `hostFromEndpoint()` turning it
 * into that shape, the wording staying honest about WHERE a figure came from,
 * and a role pinned to a declared host getting a real assessment instead of
 * an unconditional UNKNOWN.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `accel-hw-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { loadInferenceEndpoints, hostFromEndpoint, getEndpoint, clearInferenceEndpointCache } =
    await import('../src/fleet/inferenceEndpoint.js');
const { assessVariant, PLACEMENT } = await import('../src/fleet/modelLibrary.js');
const { assessRecommendationFit } = await import('../src/fleet/recommendationFit.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');

async function declare(body) {
    await fs.writeFile(REGISTRY, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    clearInferenceEndpointCache();
}
async function undeclare() {
    await fs.rm(REGISTRY, { force: true });
    clearInferenceEndpointCache();
}

// NVIDIA DGX Spark's real published spec — GB10 Grace Blackwell, 128 GB
// unified LPDDR5x — used only as a plausible fixture, not read from the
// operator's actual vault (this suite runs against its own temp vault).
const SPARK_WITH_HARDWARE = {
    endpoints: [
        {
            id: 'dgx-spark',
            url: 'http://192.168.68.115:11434',
            boundary: 'lan',
            label: 'DGX Spark (lab)',
            hardware: { vramGB: 128, systemMemoryGB: 128, isUnifiedMemory: true, platformTags: ['nvidia'] },
        },
    ],
    default: 'local',
    pillars: {},
};

beforeEach(undeclare);
afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('a declared hardware block is parsed and validated like every other declared fact', () => {
    test('a well-formed block survives a round trip onto the endpoint', async () => {
        await declare(SPARK_WITH_HARDWARE);
        const reg = loadInferenceEndpoints();
        const ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
        expect(ep.hardware).toEqual({
            vramGB: 128,
            systemMemoryGB: 128,
            isUnifiedMemory: true,
            platformTags: ['nvidia'],
        });
    });

    test('systemMemoryGB defaults to vramGB when only vramGB is given', async () => {
        await declare({
            endpoints: [
                {
                    id: 'dgx-spark',
                    url: 'http://192.168.68.115:11434',
                    boundary: 'lan',
                    hardware: { vramGB: 64 },
                },
            ],
            default: 'local',
        });
        const ep = getEndpoint('dgx-spark');
        expect(ep.hardware).toEqual({
            vramGB: 64,
            systemMemoryGB: 64,
            isUnifiedMemory: false,
            platformTags: [],
        });
    });

    test.each([
        ['a non-object', { hardware: 'big' }],
        ['a negative vramGB', { hardware: { vramGB: -8 } }],
        ['a zero vramGB', { hardware: { vramGB: 0 } }],
        ['a non-numeric systemMemoryGB', { hardware: { systemMemoryGB: '128' } }],
        ['a non-boolean isUnifiedMemory', { hardware: { vramGB: 8, isUnifiedMemory: 'yes' } }],
        ['a non-array platformTags', { hardware: { vramGB: 8, platformTags: 'nvidia' } }],
        ['an empty block declaring nothing', { hardware: {} }],
    ])('rejects %s without dropping the endpoint it is attached to', async (_label, hardwareField) => {
        await declare({
            endpoints: [
                { id: 'dgx-spark', url: 'http://192.168.68.115:11434', boundary: 'lan', ...hardwareField },
            ],
            default: 'local',
        });
        const reg = loadInferenceEndpoints();
        // The endpoint itself is still usable — a malformed hardware block is
        // a defect in the extra fact, not in the endpoint declaration.
        const ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
        expect(ep).toBeTruthy();
        expect(ep.hardware).toBeUndefined();
        expect(reg.rejected.some((r) => r.includes('hardware'))).toBe(true);
    });

    test('an endpoint with no hardware field at all is unaffected — hardware is optional', async () => {
        await declare({
            endpoints: [{ id: 'dgx-spark', url: 'http://192.168.68.115:11434', boundary: 'lan' }],
            default: 'local',
        });
        const ep = getEndpoint('dgx-spark');
        expect(ep.hardware).toBeUndefined();
    });
});

describe('hostFromEndpoint() produces the shape assessVariant() already reads', () => {
    test('a declared endpoint reports hostMeasured true and hostSource "declared"', async () => {
        await declare(SPARK_WITH_HARDWARE);
        const ep = getEndpoint('dgx-spark');
        const host = hostFromEndpoint(ep);
        expect(host.hostMeasured).toBe(true);
        expect(host.hostSource).toBe('declared');
        expect(host.vramGB).toBe(128);
        expect(host.systemMemoryGB).toBe(128);
        expect(host.isUnifiedMemory).toBe(true);
        expect(host.platformTags).toEqual(['nvidia']);
        expect(host.headroomGB).toBe(128);
    });

    test('an undeclared endpoint reports every capacity field null, never an assumed number', async () => {
        await declare({
            endpoints: [{ id: 'dgx-spark', url: 'http://192.168.68.115:11434', boundary: 'lan' }],
            default: 'local',
        });
        const ep = getEndpoint('dgx-spark');
        const host = hostFromEndpoint(ep);
        expect(host.hostMeasured).toBe(false);
        expect(host.hostSource).toBe('undeclared');
        expect(host.vramGB).toBeNull();
        expect(host.systemMemoryGB).toBeNull();
        expect(host.headroomGB).toBeNull();
        // Named, not a generic fallback message — the operator needs to know
        // WHICH endpoint has no hardware declared when more than one exists.
        expect(host.hostNote).toMatch(/dgx-spark/i);
    });

    test('non-unified memory takes the larger of VRAM and system memory, matching hostFromProfile()', async () => {
        await declare({
            endpoints: [
                {
                    id: 'workstation',
                    url: 'http://192.168.1.50:11434',
                    boundary: 'lan',
                    hardware: { vramGB: 24, systemMemoryGB: 64, isUnifiedMemory: false },
                },
            ],
            default: 'local',
        });
        const host = hostFromEndpoint(getEndpoint('workstation'));
        expect(host.headroomGB).toBe(64);
    });

    test('an endpoint object with no hardware property at all (not just empty) is handled the same way', () => {
        const host = hostFromEndpoint({ id: 'x', label: 'X' });
        expect(host.hostMeasured).toBe(false);
        expect(host.hostSource).toBe('undeclared');
    });
});

describe('the fit wording names a declaration as a declaration, not a measurement', () => {
    test('a build that spills says "declared headroom" against a declared host', async () => {
        await declare(SPARK_WITH_HARDWARE);
        const host = hostFromEndpoint(getEndpoint('dgx-spark'));
        // 200 GB exceeds the declared 128 GB unified pool entirely.
        const assessed = assessVariant({ tag: '235b', sizeGB: 200 }, host);
        expect(assessed.placement).toBe(PLACEMENT.TOO_LARGE);
        expect(assessed.reason).toMatch(/declared headroom/);
        expect(assessed.reason).not.toMatch(/measured headroom/);
    });

    test('the same build against this machine\'s own probed profile still says "measured headroom"', () => {
        // hostSource absent — the local-machine shape from hostFromProfile()
        // never sets it, so existing behaviour for this machine is unchanged.
        const localHost = {
            vramGB: 10,
            systemMemoryGB: 24,
            isUnifiedMemory: false,
            hostMeasured: true,
            platformTags: [],
        };
        const assessed = assessVariant({ tag: '32b', sizeGB: 20 }, localHost);
        expect(assessed.placement).toBe(PLACEMENT.SPILL);
        expect(assessed.reason).toMatch(/measured headroom/);
    });
});

describe('a role pinned to a declared host is assessed for real, not left at a blanket UNKNOWN', () => {
    test('declared hardware produces a genuine placement', async () => {
        await declare(SPARK_WITH_HARDWARE);
        const host = hostFromEndpoint(getEndpoint('dgx-spark'));
        const pinnedHosts = { forge: { id: 'dgx-spark', label: 'DGX Spark (lab)', boundary: 'lan', host } };
        const fit = assessRecommendationFit({ model: 'qwen3.5:9b', role: 'forge' }, {}, {}, pinnedHosts);
        // A 9B model estimates to roughly 5.6 GB — comfortably inside a
        // declared 128 GB unified pool, so it fits cleanly and carries no
        // reason at all (assessVariant only writes one for SPILL/TOO_LARGE/
        // platform mismatch). Not UNKNOWN: a real judgement either way.
        expect(fit.placement).not.toBe(PLACEMENT.UNKNOWN);
        if (fit.fitReason) expect(fit.fitReason).not.toMatch(/does not measure that host's memory/);
    });

    test('a pin with no declared hardware keeps the original UNKNOWN-with-reason behaviour', () => {
        const pinnedHosts = {
            forge: { id: 'dgx-spark', label: 'DGX Spark (lab)', boundary: 'lan', host: null },
        };
        const fit = assessRecommendationFit({ model: 'qwen3.5:122b', role: 'forge' }, {}, {}, pinnedHosts);
        expect(fit.placement).toBe(PLACEMENT.UNKNOWN);
        expect(fit.fitReason).toMatch(/does not measure that host's memory/);
        expect(fit.fitReason).toMatch(/DGX Spark \(lab\)/);
    });

    test("an unpinned role is unaffected — this machine's own host is still what is judged", () => {
        const localHost = { vramGB: 10, systemMemoryGB: 24, isUnifiedMemory: false, hostMeasured: true };
        const fit = assessRecommendationFit({ model: 'qwen2.5:7b', role: 'beacon' }, localHost, {}, {});
        expect(fit.placement).not.toBe(PLACEMENT.UNKNOWN);
    });
});
