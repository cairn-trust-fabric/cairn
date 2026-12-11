/**
 * tests/fleet_role_selection.test.js
 *
 * Which model backs which pillar must be decided by what the model can do, not by
 * what its name contains.
 *
 * ── THE DEFECT (measured 2026-08-16) ────────────────────────────────────────
 * `getBestModelForCapability` and `autoAssignSotaFleetRoles` scored on `name.includes()`.
 * When two dense agentic models arrived five days apart, it failed both ways at
 * once:
 *
 *   muse-glimmer:30b   matched NONE of the seven roles, so it could never be
 *                      auto-assigned however well it performed.
 *   qwen3.8:27b        contained "qwen", worth +1500 for CAIRN — the trust gate
 *                      with a sub-30ms budget and a hard local pin.
 *
 * It was also wrong about models already installed: the fleet panel offered
 * `nomic-embed-text` as a candidate for FORGE.
 */

import { capabilitiesOf, CAIRN_MAX_PARAMS_B } from '../src/fleet/index.js';
import { ROLE_REQUIREMENTS, meetsRole } from '../src/fleet/modelAdvisor.js';
import { parseParamsB } from '../src/fleet/benchmarkPlausibility.js';

describe('capabilities of an installed model', () => {
    test('an embedding model is recognised as one', () => {
        expect(capabilitiesOf('nomic-embed-text:latest', {})).toContain('embedding');
        expect(capabilitiesOf('qwen3-embedding:8b', {})).toContain('embedding');
    });

    test('tool calling comes from the probe, not from the name', () => {
        // The probe reads `.Tools` in the modelfile. A name cannot establish this,
        // and guessing it would exclude a capable model from PATH and FORGE.
        expect(capabilitiesOf('muse-glimmer:30b', { nativeToolCalling: true })).toContain('tools');
        expect(capabilitiesOf('muse-glimmer:30b', { nativeToolCalling: false })).not.toContain('tools');
    });

    test('a chat model is not mistaken for an embedding model', () => {
        expect(capabilitiesOf('qwen3.8:27b', { nativeToolCalling: true })).not.toContain('embedding');
        expect(capabilitiesOf('gemma2:9b', {})).not.toContain('embedding');
    });
});

describe('role requirements are hard filters', () => {
    test('ATLAS requires embedding and nothing else satisfies it', () => {
        expect(ROLE_REQUIREMENTS.atlas.requires).toContain('embedding');
        expect(meetsRole({ capabilities: ['tools', 'thinking'] }, 'atlas').ok).toBe(false);
        expect(meetsRole({ capabilities: ['embedding'] }, 'atlas').ok).toBe(true);
    });

    test('an embedding model does not satisfy a coding or routing role', () => {
        const caps = capabilitiesOf('nomic-embed-text:latest', {});
        for (const role of ['forge', 'crucible', 'path']) {
            const missing = ROLE_REQUIREMENTS[role].requires.filter((c) => !caps.includes(c));
            expect(missing.length).toBeGreaterThan(0);
        }
    });
});

describe("CAIRN's latency ceiling", () => {
    test('a 27B or 30B model exceeds it', () => {
        expect(parseParamsB('qwen3.8:27b')).toBeGreaterThan(CAIRN_MAX_PARAMS_B);
        expect(parseParamsB('muse-glimmer:30b')).toBeGreaterThan(CAIRN_MAX_PARAMS_B);
    });

    test('a small classifier is within it', () => {
        expect(parseParamsB('llama3.2:1b')).toBeLessThanOrEqual(CAIRN_MAX_PARAMS_B);
        expect(parseParamsB('gemma2:2b')).toBeLessThanOrEqual(CAIRN_MAX_PARAMS_B);
    });

    test('the ceiling is a requirement, not a preference', async () => {
        // PINNED_LOCAL.cairn records why: the gate runs on every tool call, must
        // fail closed with no network, and has a sub-30ms budget.
        const { PINNED_LOCAL } = await import('../src/fleet/pillarBacking.js');
        expect(PINNED_LOCAL.cairn).toMatch(/sub-30ms|fail closed/i);
    });
});

describe('no name-substring bonuses remain in the selector', () => {
    test('the vendor substring table is gone', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/fleet/index.js'), 'utf8');

        // The exact shape that assigned a 27B dense model to the trust gate.
        const lines = src.split('\n').filter((l) => {
            const t = l.trim();
            if (t.startsWith('//') || t.startsWith('*')) return false;
            return /preferredRole === 'cairn'[\s\S]*includes\('qwen'\)/.test(l);
        });
        expect(lines).toEqual([]);
        expect(src).toMatch(/ROLE_REQUIREMENTS\[preferredRole\]/);
    });
});

describe('an embedding model is refused by every pillar that needs prose', () => {
    // ── THE RULE THAT EXISTED IN ONE OF TWO COPIES ──────────────────────────
    // `autoAssignSotaFleetRoles` enforced it inline:
    //     if (role !== 'atlas' && caps.includes('embedding')) return false;
    // `getBestModelForCapability` — the function that actually picks the model at
    // runtime — had no equivalent. Every non-ATLAS role declares `requires: []`
    // or `requires: ['tools']`, so an embedding model failed no filter and was
    // ranked on score alone.
    //
    // Demonstrated with a two-model registry: nomic-embed-text won BEACON, the
    // live chat pillar. And getBestModelForCapability's own comment claimed the opposite
    // — "an embedding model in a chat slot produces vectors where prose was
    // expected" — describing a filter that was not in that function.
    //
    // The rule is now declared once on ROLE_REQUIREMENTS and read by both.
    test('every pillar but ATLAS excludes embedding, and ATLAS requires it', () => {
        for (const [role, spec] of Object.entries(ROLE_REQUIREMENTS)) {
            const expected = role === 'atlas' ? [] : ['embedding'];
            expect({ role, excludes: spec.excludes }).toEqual({ role, excludes: expected });
        }
        expect(ROLE_REQUIREMENTS.atlas.requires).toContain('embedding');
    });

    test('meetsRole refuses an embedding model for a chat pillar, and says why', () => {
        const embedder = { capabilities: ['embedding'] };
        const chat = meetsRole(embedder, 'beacon');
        expect(chat.ok).toBe(false);
        // The panel shows this. "Not offered" with no reason reads as broken.
        expect(chat.reason).toMatch(/vectors where this pillar needs prose/);
        // And ATLAS, which wants exactly this, still accepts it.
        expect(meetsRole(embedder, 'atlas').ok).toBe(true);
    });

    test('both consumers read the spec rather than restating the rule', async () => {
        // The failure mode is not "the rule is wrong", it is "the rule is in one
        // place and the other place carries a stale copy". Restating it inline is
        // what created the defect, so restating it is what this forbids.
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/fleet/index.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // The inline form, in either of the two functions that used to hold it.
        expect(code).not.toMatch(/role !== 'atlas' && caps\.includes\('embedding'\)/);
        // Both decisions consult `excludes`.
        expect((code.match(/spec\.excludes \|\| \[\]/g) || []).length).toBeGreaterThanOrEqual(2);
    });
});
