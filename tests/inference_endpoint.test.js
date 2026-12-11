/**
 * tests/inference_endpoint.test.js
 * ---------------------------------
 * ADR-0022. Where inference runs, and saying so.
 *
 * ── THE DEFECT THIS CLOSES ──────────────────────────────────────────────────
 *
 * `privacyPosture.js` derived everything from whether a CLOUD provider was
 * configured and never consulted `OLLAMA_URL`. Pointing that variable at another
 * machine already worked — it is one environment variable — so CAIRN would report
 * *"every pillar runs on local models"* while every token crossed the network.
 * §56.13's "zero exfiltration to cloud endpoints" defect in a new location, in
 * the module written to prevent that class of over-claim.
 *
 * ── WHAT IS WEIGHTED HEAVIEST BELOW ─────────────────────────────────────────
 *
 * Not the routing. The DISCLOSURE, and the two ways it could go wrong: reporting
 * local when inference is remote (the original defect), and presenting a GUESSED
 * boundary as though the operator had declared it.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `inference-ep-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const {
    loadInferenceEndpoints,
    describeInferencePlacement,
    getEndpoint,
    inferenceBase,
    inferBoundary,
    clearInferenceEndpointCache,
    LOCAL_ENDPOINT_ID,
} = await import('../src/fleet/inferenceEndpoint.js');
const { derivePrivacyPosture, POSTURE } = await import('../src/trust/privacyPosture.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');

async function declare(body) {
    await fs.writeFile(REGISTRY, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    clearInferenceEndpointCache();
}
async function undeclare() {
    await fs.rm(REGISTRY, { force: true });
    clearInferenceEndpointCache();
}

const SPARK = { id: 'dgx-spark', url: 'http://192.168.68.115:11434', boundary: 'lan', label: 'DGX Spark' };

beforeEach(undeclare);
afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('an undeclared boundary is guessed, and the guess is honest about itself', () => {
    test.each([
        ['http://127.0.0.1:11434', 'local'],
        ['http://localhost:11434', 'local'],
        ['http://192.168.68.115:11434', 'lan'],
        ['http://10.1.2.3:11434', 'lan'],
        ['http://172.16.0.9:11434', 'lan'],
        ['http://172.31.255.1:11434', 'lan'],
    ])('%s infers %s', (url, expected) => {
        expect(inferBoundary(url)).toBe(expected);
    });

    // ── CONTAINERS AND ORCHESTRATORS ────────────────────────────────────────
    //
    // The first version sent every one of these to CLOUD, and because a cloud
    // endpoint over plain http is refused, `http://ollama:11434` in a
    // docker-compose deployment would not have worked AT ALL. A classifier can be
    // conservative and still be wrong in a way that blocks a real deployment.
    test.each([
        ['http://ollama:11434', 'a Compose service or container name — no TLD, so it cannot be public'],
        ['http://ollama.default.svc.cluster.local:11434', 'Kubernetes cluster-internal DNS'],
        ['http://spark.local:11434', 'mDNS, RFC 6762'],
        ['http://gpu01.corp.internal:11434', 'a private internal zone'],
        ['http://gpu.home.arpa:11434', 'RFC 8375, reserved for home networks'],
        ['http://172.17.0.4:11434', 'the Docker bridge network'],
        ['http://[fd00::1]:11434', 'IPv6 unique local, RFC 4193'],
        ['http://[fe80::1]:11434', 'IPv6 link-local'],
    ])('%s infers lan (%s)', (url) => {
        expect(inferBoundary(url)).toBe('lan');
    });

    test('an overlay range stays cloud, because the address cannot tell you', () => {
        // 100.64/10 is carrier-grade NAT space that overlays such as Tailscale
        // repurpose. It may be a private mesh the operator controls, or their ISP.
        // Guessing "private" is the one direction that silently widens what is
        // permitted, so it is left to be declared.
        expect(inferBoundary('http://100.100.5.9:11434')).toBe('cloud');
    });

    test.each([
        ['http://172.32.0.1:11434', 'not RFC1918 — 172.32 is outside the private range'],
        ['https://ollama.example.com', 'a public host'],
        ['http://8.8.8.8:11434', 'a public IPv4 literal'],
        ['not a url', 'unparseable'],
    ])('%s infers cloud (%s)', (url) => {
        // The most restrictive reading, matching `boundaryOf()`'s rule for an
        // undeclared endpoint. A near-miss on a private range must not round down.
        expect(inferBoundary(url)).toBe('cloud');
    });
});

describe('a declared registry', () => {
    test('offers what it declares, and marks the boundary as declared', async () => {
        await declare({ endpoints: [SPARK], default: 'dgx-spark' });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.state).toBe('DECLARED');
        expect(reg.defaultId).toBe('dgx-spark');
        expect(getEndpoint().boundaryDeclared).toBe(true);
        expect(inferenceBase()).toBe(SPARK.url);
    });

    test('always offers local, even when the registry forgot to', async () => {
        // An operator must never be unable to fall back to their own machine.
        await declare({ endpoints: [SPARK], default: 'dgx-spark' });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.endpoints.some((e) => e.id === LOCAL_ENDPOINT_ID)).toBe(true);
        expect(getEndpoint('local').url).toMatch(/127\.0\.0\.1/);
    });

    test('the switch is a runtime resolution, not a restart', async () => {
        // The reason `inferenceBase` is a function. A module-level constant is read
        // once at import, which is what made this an env-var-and-restart before.
        await declare({ endpoints: [SPARK], default: 'dgx-spark' });
        expect(inferenceBase()).toBe(SPARK.url);
        await declare({ endpoints: [SPARK], default: 'local' });
        expect(inferenceBase()).toMatch(/127\.0\.0\.1/);
    });

    test('an unknown default falls back to local rather than to the first entry', async () => {
        await declare({ endpoints: [SPARK], default: 'does-not-exist' });
        expect(getEndpoint().id).toBe(LOCAL_ENDPOINT_ID);
    });
});

describe('what the registry refuses', () => {
    test('a cloud endpoint over plain http is refused, not warned about', async () => {
        // Ollama has no authentication. Declared `cloud` on http, conversation
        // would cross the open internet in clear text.
        await declare({ endpoints: [{ id: 'x', url: 'http://ollama.example.com', boundary: 'cloud' }] });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.rejected.join(' ')).toMatch(/clear text/i);
        expect(reg.endpoints.some((e) => e.id === 'x')).toBe(false);
    });

    test('the same host over https is accepted', async () => {
        await declare({ endpoints: [{ id: 'x', url: 'https://ollama.example.com', boundary: 'cloud' }] });
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.endpoints.some((e) => e.id === 'x')).toBe(true);
    });

    test('an unrecognised boundary is refused rather than defaulted', async () => {
        await declare({ endpoints: [{ id: 'x', url: 'http://10.0.0.1:11434', boundary: 'internal' }] });
        expect(loadInferenceEndpoints({ force: true }).rejected.join(' ')).toMatch(/not one of/i);
    });

    test('an endpoint with no boundary is treated as cloud, per boundaryOf', async () => {
        // And is therefore refused on plain http, which is the point: an
        // unlabelled endpoint silently inheriting local-class policy would be an
        // undetectable leak.
        await declare({ endpoints: [{ id: 'x', url: 'http://192.168.1.5:11434' }] });
        expect(loadInferenceEndpoints({ force: true }).endpoints.some((e) => e.id === 'x')).toBe(false);
    });

    test('a malformed registry falls back to local, never to the last remote', async () => {
        await declare('{ not json');
        const reg = loadInferenceEndpoints({ force: true });
        expect(reg.state).toBe('INVALID');
        expect(reg.defaultId).toBe(LOCAL_ENDPOINT_ID);
        expect(inferenceBase()).toMatch(/127\.0\.0\.1/);
        expect(reg.reason).toMatch(/falls back to this machine/i);
    });

    test('a registry declaring nothing usable is not a registry', async () => {
        await declare({ endpoints: [] });
        expect(loadInferenceEndpoints({ force: true }).state).toBe('INVALID');
    });
});

describe('the posture follows placement — the defect this closes', () => {
    test('loopback inference with no cloud key is local_only', async () => {
        await declare({ endpoints: [SPARK], default: 'local' });
        const p = derivePrivacyPosture({ cloudKeyPresent: false, inference: describeInferencePlacement() });
        expect(p.state).toBe(POSTURE.LOCAL_ONLY);
        expect(p.headline).toMatch(/nothing leaves this machine/i);
    });

    test('remote inference with no cloud key is NOT local_only', async () => {
        // The regression this file exists for. Before ADR-0022 this returned
        // local_only and told the operator nothing left the machine.
        await declare({ endpoints: [SPARK], default: 'dgx-spark' });
        const p = derivePrivacyPosture({ cloudKeyPresent: false, inference: describeInferencePlacement() });
        expect(p.state).toBe(POSTURE.PRIVATE_INFERENCE);
        expect(p.state).not.toBe(POSTURE.LOCAL_ONLY);
        expect(p.headline).toMatch(/inside your own network/i);
        expect(p.details.join(' ')).toMatch(/192\.168\.68\.115/);
    });

    test('a declared boundary is not presented as a guess', async () => {
        await declare({ endpoints: [SPARK], default: 'dgx-spark' });
        const p = derivePrivacyPosture({ cloudKeyPresent: false, inference: describeInferencePlacement() });
        expect(p.details.join(' ')).toMatch(/because you declared that boundary/i);
        expect(p.details.join(' ')).not.toMatch(/INFERRED from the address/);
        // The copy must not claim a declaration in one sentence and deny it in the
        // next, which the first version of this wording did.
        expect(p.details.join(' ')).not.toMatch(/CAIRN is guessing/i);
    });

    test('a guessed boundary says so, and says it is guessing', async () => {
        // A guess and a declaration must not read alike.
        const guessed = {
            offMachine: true,
            boundary: 'lan',
            boundaryDeclared: false,
            active: { url: 'http://192.168.68.115:11434', label: 'OLLAMA_URL (192.168.68.115)' },
        };
        const p = derivePrivacyPosture({ cloudKeyPresent: false, inference: guessed });
        expect(p.details.join(' ')).toMatch(/INFERRED from the address rather than declared/);
        expect(p.details.join(' ')).toMatch(/CAIRN is guessing/i);
        // Caught by running it: the first version of this copy opened with "which
        // you declared as a lan endpoint" and then said it had been inferred.
        expect(p.details.join(' ')).not.toMatch(/you declared/i);
    });

    test('a third-party inference host is NOT reported as private inference', async () => {
        // Corrected 2026-08-24. The first version lumped every off-machine endpoint
        // into one state, so somebody else's hosted GPU reported identically to an
        // accelerator in the operator's own rack.
        const thirdParty = {
            offMachine: true,
            boundary: 'cloud',
            boundaryDeclared: true,
            active: { url: 'https://gpu.example.com', label: 'Rented GPU' },
        };
        const p = derivePrivacyPosture({ cloudKeyPresent: false, inference: thirdParty });
        expect(p.state).not.toBe(POSTURE.PRIVATE_INFERENCE);
        expect(p.state).toBe(POSTURE.CLOUD_PILLARS);
        expect(p.headline).toMatch(/third-party/i);
        expect(p.details.join(' ')).toMatch(/somebody else's machine/i);
    });

    test('a private endpoint is not framed as a loss', async () => {
        // An accelerator on your own network is a first-class deployment. The
        // headline once read "not on this machine", which framed it as a deviation.
        await declare({ endpoints: [SPARK], default: 'dgx-spark' });
        const p = derivePrivacyPosture({ cloudKeyPresent: false, inference: describeInferencePlacement() });
        expect(p.headline).toMatch(/inside your own network/i);
        expect(p.details.join(' ')).toMatch(/no third party is involved/i);
    });

    test('the invariant survives a remote endpoint unchanged', async () => {
        // Verification, sandboxing and the ledger are pinned local by ADR-0010 §1
        // and must stay pinned however inference is placed. This is the sentence a
        // remote accelerator must not be allowed to weaken.
        await declare({ endpoints: [SPARK], default: 'dgx-spark' });
        const p = derivePrivacyPosture({ cloudKeyPresent: false, inference: describeInferencePlacement() });
        expect(p.invariant).toMatch(/audit ledger always run on this machine/i);
        expect(p.details.join(' ')).toMatch(/audit ledger always run on this machine/i);
    });

    test('callers that pass no placement keep their existing behaviour exactly', async () => {
        // Every existing call site predates this parameter.
        const p = derivePrivacyPosture({ cloudKeyPresent: false });
        expect(p.state).toBe(POSTURE.LOCAL_ONLY);
    });

    test('secrets are stated as never leaving, at every boundary', async () => {
        await declare({ endpoints: [SPARK], default: 'dgx-spark' });
        const p = derivePrivacyPosture({ cloudKeyPresent: false, inference: describeInferencePlacement() });
        expect(p.details.join(' ')).toMatch(/secrets never do/i);
    });
});
