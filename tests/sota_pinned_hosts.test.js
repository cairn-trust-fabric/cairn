/**
 * tests/sota_pinned_hosts.test.js
 * ----------------------------------
 * SOTA recommendations must know a declared remote host exists.
 *
 * ── THE REPORT, 2026-08-25 ───────────────────────────────────────────────────
 *
 * "SOTA recommends local desktop models only." `fetchWebRecommendations()`
 * sent Gemini one memory figure — `describeHost()`, this desktop's headroom —
 * with no mention that PATH/BEACON/COMPASS/ATLAS/FORGE/CRUCIBLE were pinned to
 * a declared accelerator with a great deal more of it. `gateRecommendations()`
 * then withheld anything "too large" against that same single figure. The
 * cloud model was never told a bigger machine existed, and the gate would have
 * incorrectly punished a recommendation sized for it even if it had guessed.
 *
 * ── WHY THIS IS A LABEL, NOT A SECOND MEMORY FIGURE ──────────────────────────
 *
 * CAIRN has no measurement of a remote host's memory (ADR-0022 §8 — Ollama does
 * not report it). So a role pinned to a declared non-local host is not judged
 * against a guessed number; its fit is `UNKNOWN`, with a reason naming which
 * host it actually runs on and stating plainly that CAIRN did not check.
 */

import { gateRecommendations, assessRecommendationFit, PLACEMENT } from '../src/fleet/recommendationFit.js';

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `sota-pin-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { clearInferenceEndpointCache } = await import('../src/fleet/inferenceEndpoint.js');
const { broadcastFallbackRecommendations, broadcastStaticMatrix } = await import('../src/fleet/harness.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');
const SPARK = 'http://10.0.0.5:11434';

async function declare(body) {
    await fs.writeFile(REGISTRY, JSON.stringify(body), 'utf8');
    clearInferenceEndpointCache();
}

const A_SMALL_HOST = {
    platformTags: [],
    headroomGB: 8,
    vramGB: 8,
    systemMemoryGB: 8,
    isUnifiedMemory: false,
    hostMeasured: true,
};

const PINNED = {
    forge: { id: 'spark', label: 'DGX Spark (lab)', boundary: 'lan' },
};

describe('assessRecommendationFit: a pinned role is judged against no size at all', () => {
    test('a huge model for a pinned role is UNKNOWN, not TOO_LARGE', () => {
        const rec = { role: 'forge', model: 'qwen3.5:122b', modelTag: 'qwen3.5:122b' };
        const assessed = assessRecommendationFit(rec, A_SMALL_HOST, {}, PINNED);

        expect(assessed.placement).toBe(PLACEMENT.UNKNOWN);
        expect(assessed.fitsInMemory).toBeNull();
        expect(assessed.fitReason).toMatch(/DGX Spark \(lab\)/);
        expect(assessed.fitReason).toMatch(/does not measure/i);
    });

    test('the SAME model for a role with no pin is judged normally, and withheld', () => {
        // The control: without a pin, this is exactly the pre-existing
        // behaviour recommendation_fit.test.js already covers. Asserted here
        // too so a change that made EVERYTHING unknown — silently disabling
        // the gate rather than fixing its blind spot — would be caught in the
        // same file as the fix.
        const rec = { role: 'beacon', model: 'qwen3.5:122b', modelTag: 'qwen3.5:122b' };
        const assessed = assessRecommendationFit(rec, A_SMALL_HOST, {}, PINNED);

        expect(assessed.placement).toBe(PLACEMENT.TOO_LARGE);
    });

    test('an unpinned recommendation with no pinnedHosts argument at all still works', () => {
        // Backward compatibility: every existing caller of this function
        // predates the fourth parameter.
        const rec = { role: 'beacon', model: 'llama3.2:1b', modelTag: 'llama3.2:1b' };
        expect(() => assessRecommendationFit(rec, A_SMALL_HOST, {})).not.toThrow();
    });
});

describe('gateRecommendations: a pinned role is never withheld as too large', () => {
    test('offered, not withheld, alongside an ordinary withheld entry', () => {
        const recs = [
            { role: 'forge', model: 'qwen3.5:122b', modelTag: 'qwen3.5:122b' },
            { role: 'beacon', model: 'qwen3.5:122b', modelTag: 'qwen3.5:122b' },
        ];
        const { offered, withheld } = gateRecommendations(recs, {
            host: A_SMALL_HOST,
            registry: {},
            pinnedHosts: PINNED,
        });

        expect(offered.some((r) => r.role === 'forge')).toBe(true);
        expect(withheld.some((r) => r.role === 'forge')).toBe(false);
        expect(withheld.some((r) => r.role === 'beacon')).toBe(true);
    });
});

describe('the fallback matrix discloses declared pinned hosts end to end', () => {
    /*
     * Exercises `declaredPinnedHosts()` — a private helper in harness.js — only
     * through its public effect, via `broadcastFallbackRecommendations()`, the
     * exact function the API layer calls on a live-search timeout. Not a unit
     * test of the helper because it has no export; this is the seam that
     * actually matters, since it is what an operator hits.
     */
    test('FORGE is not withheld when pinned to a declared host, even on an 8GB desktop', async () => {
        await declare({
            endpoints: [
                { id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' },
                { id: 'spark', url: SPARK, boundary: 'lan', label: 'DGX Spark (lab)' },
            ],
            default: 'local',
            pillars: { forge: 'spark' },
        });

        let sent = null;
        await new Promise((resolve) => {
            broadcastFallbackRecommendations((msg) => {
                if (msg.type === 'recommendations_ready') sent = msg;
                resolve();
            });
        });

        expect(sent).not.toBeNull();
        const forgeRow = sent.recommendations.find((r) => r.role === 'forge');
        expect(forgeRow).toBeDefined();
        expect(forgeRow.placement).toBe(PLACEMENT.UNKNOWN);
        expect(forgeRow.fitReason).toMatch(/DGX Spark \(lab\)/);

        // The control, in the same broadcast: a role with no pin is judged
        // normally by the same call, proving the pin is additive rather than
        // having disabled the gate wholesale.
        const cairnRow = sent.recommendations.find((r) => r.role === 'cairn');
        expect(cairnRow).toBeDefined();
        expect(cairnRow.placement).not.toBe(PLACEMENT.UNKNOWN);
    });

    test('with no declared pillars, broadcastStaticMatrix behaves exactly as before', () => {
        // Backward compatibility for every existing caller and test of this
        // function, none of which pass a fourth argument.
        const sent = [];
        expect(() => broadcastStaticMatrix((m) => sent.push(m), 64)).not.toThrow();
        expect(sent[0].recommendations.length).toBeGreaterThan(0);
    });
});
