/**
 * tests/answering_backing.test.js
 * --------------------------------
 * ADR-0010 Phase 3 — a frontier-backed pillar that actually answers.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * Cloud backing for a pillar was declared, validated, offered in the settings
 * panel and read by the privacy card. It changed what CAIRN SAID and never which
 * model answered, because `resolveBacking()` had no caller. The orchestrator and
 * vaultScriptContext.js both said so, unprompted:
 *
 *     "cloud is called for routing, planning and repair, and `resolveBacking`
 *      has no caller. When a cloud-backed answering pillar is dispatched
 *      (ADR-0010 Phase 3), this content must be declared with
 *      `includesVaultContext: true` and the gate's verdict honoured."
 *
 * An operator selecting gemini-2.5-pro for BEACON got a panel that agreed with
 * them and a local model that answered — the ATLAS defect of §71.1 with a bigger
 * blast radius, because the privacy card then reported egress that was not
 * happening.
 */

import {
    decideAnsweringEngine,
    renderBackingDisclosure,
    promptCarriesVaultContent,
    toCloudContents,
} from '../src/orchestrator/answeringBacking.js';
import { VAULT_CONTENT_HEADING } from '../src/orchestrator/vaultScriptContext.js';

const LOCAL = 'qwen3.8:latest';
const cloudCfg = (role, v = 'cloud:gemini:gemini-2.5-pro') => ({ overrides: { [role]: v } });

describe('Which engine answers', () => {
    test('an unbacked pillar answers locally, as it always did', () => {
        const d = decideAnsweringEngine('beacon', {}, LOCAL);
        expect(d.kind).toBe('local');
        expect(d.model).toBe(LOCAL);
    });

    test('a frontier-backed BEACON resolves to the provider and model chosen', () => {
        const d = decideAnsweringEngine('beacon', cloudCfg('beacon'), LOCAL);
        expect(d.kind).toBe('cloud');
        expect(d.provider).toBe('gemini');
        expect(d.model).toBe('gemini-2.5-pro');
        expect(d.boundary).toBe('cloud');
    });

    test('a cloud backing on CRUCIBLE resolves LOCAL and says it was rejected', () => {
        // ADR-0010 §1 pins all verification. The refusal has to survive the whole
        // way to the dispatch decision, not merely to the settings form — a
        // hand-edited fleet_config.json reaches here without passing that form.
        const d = decideAnsweringEngine('crucible', cloudCfg('crucible'), 'qwen2.5-coder:14b');
        expect(d.kind).toBe('local');
        expect(d.basis).toBe('override-rejected');
        expect(d.model).toBe('qwen2.5-coder:14b');
    });

    test('a hot-path pillar carries its cost warning', () => {
        const d = decideAnsweringEngine('beacon', cloudCfg('beacon'), LOCAL);
        expect(d.warnings.join(' ')).toMatch(/runs on most turns/i);
    });

    test('the warning that verification stays local travels with every cloud choice', () => {
        const d = decideAnsweringEngine('beacon', cloudCfg('beacon'), LOCAL);
        expect(d.warnings.join(' ')).toMatch(/[Vv]erification stays on this machine/);
    });
});

describe('The answer says where it came from', () => {
    test('a cloud answer discloses the provider and model', () => {
        const line = renderBackingDisclosure(decideAnsweringEngine('beacon', cloudCfg('beacon'), LOCAL));
        expect(line).toMatch(/gemini:gemini-2\.5-pro/);
        expect(line).toMatch(/not by a model on this machine/);
    });

    test('it states what did NOT move, because that is the product’s claim', () => {
        const line = renderBackingDisclosure(decideAnsweringEngine('beacon', cloudCfg('beacon'), LOCAL));
        expect(line).toMatch(/ledger/i);
        expect(line).toMatch(/verification stayed local/i);
    });

    test('a local answer discloses nothing at all', () => {
        // A disclosure on every turn is one nobody reads by the third day — the
        // argument resolveForPillar makes about failover notices crying wolf.
        expect(renderBackingDisclosure(decideAnsweringEngine('beacon', {}, LOCAL))).toBe('');
    });
});

describe('Vault CONTENT is declared to the egress gate', () => {
    test('a prompt carrying script bodies is detected', () => {
        // The cloud policy allows `vault_index` (names) and DENIES `vault_content`
        // (bodies). Getting this wrong sends the bodies out classified as names.
        const prompt = `base rules\n\n${VAULT_CONTENT_HEADING}\n--- backup.ps1 (900 bytes) ---\nGet-ChildItem`;
        expect(promptCarriesVaultContent(prompt)).toBe(true);
    });

    test('an ordinary prompt is not', () => {
        expect(promptCarriesVaultContent('You are a helpful assistant.')).toBe(false);
        expect(promptCarriesVaultContent('')).toBe(false);
        expect(promptCarriesVaultContent(null)).toBe(false);
    });

    test('the heading is IMPORTED, not a second copy', () => {
        // A duplicate of this string over in answeringBacking.js would keep matching
        // until someone improved the wording here, at which point vault content
        // would be sent classified as an index and the DENY would never fire.
        // Silent, and on the egress path.
        const src = promptCarriesVaultContent.toString();
        expect(src).not.toMatch(/SCRIPTS FROM THIS OPERATOR/);
        expect(src).toMatch(/VAULT_CONTENT_HEADING/);
    });
});

describe('The shape handed to every provider', () => {
    test('assistant turns become `model`, which is what the API expects', () => {
        const out = toCloudContents([
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hello' },
        ]);
        expect(out).toEqual([
            { role: 'user', parts: [{ text: 'hi' }] },
            { role: 'model', parts: [{ text: 'hello' }] },
        ]);
    });

    test('empty turns are dropped rather than sent as blank parts', () => {
        // An empty `parts[{text:''}]` is rejected by the API, and a history with a
        // blank turn in it is an ordinary thing to have.
        const out = toCloudContents([
            { role: 'user', content: '   ' },
            { role: 'user', content: 'real' },
            { role: 'assistant', content: '' },
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].parts[0].text).toBe('real');
    });

    test('no messages is an empty list, not a crash', () => {
        expect(toCloudContents(null)).toEqual([]);
        expect(toCloudContents([])).toEqual([]);
    });
});
