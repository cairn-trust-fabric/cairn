/**
 * tests/pin_audit.test.js
 * ------------------------
 * The boot-time question: does every pillar point at something reachable?
 *
 * ── WHY THIS IS SEPARATE FROM THE PER-TURN CHECK ────────────────────────────
 *
 * `tests/pin_unreachable.test.js` covers the answer-time degradation. It is the
 * right safety net and the wrong place to LEARN.
 *
 * On the machine this comes from, five of seven pillars had been pinned to models
 * on an unreachable host for days. The per-turn notice would have told the
 * operator one pillar at a time, after each wait, so PATH answering badly and
 * FORGE answering badly read as two disappointments rather than one configuration
 * fact. What they actually reported was "we have lost the routing accuracy" —
 * three layers away from the cause.
 *
 * Everything needed to say it once, at boot, was already in memory: `refreshModels()`
 * had just enumerated every host that answered.
 */

import { auditPillarPins, renderPinAudit, pinnedModelFor, PILLAR_ROLES } from '../src/fleet/pinAudit.js';

/** The operator's real configuration on 2026-09-01, reduced to the pins. */
const REAL_CONFIG = {
    overrides: {
        beacon: 'qwen3.5:122b',
        cairn: 'llama3.2:1b',
        forge: 'qwen3.5:122b',
        compass: 'qwen3.5:122b',
        atlas: 'nomic-embed-text:latest',
        crucible: 'qwen3.5:122b',
        path: 'qwen3.5:35b-a3b',
    },
};

/** What that machine could actually dispatch to: local Ollama only. */
const LOCAL_ONLY = new Set(['llama3.2:1b', 'nomic-embed-text:latest', 'qwen3.8:latest']);
const dispatchable = (m) => LOCAL_ONLY.has(m);
const fallback = () => 'qwen3.8:latest';

describe('the boot check, against the configuration that caused this', () => {
    test('[1] it finds exactly the five pillars that were broken', () => {
        const r = auditPillarPins(REAL_CONFIG, { isDispatchable: dispatchable, localFallbackFor: fallback });
        expect(r.ok).toBe(false);
        expect(r.unavailable.map((u) => u.role).sort()).toEqual(
            ['beacon', 'compass', 'crucible', 'forge', 'path'].sort(),
        );
    });

    test('[2] the two that were fine are not reported', () => {
        // Load-bearing. A check that flags everything is as useless as one that
        // flags nothing, and would be switched off just as fast.
        const r = auditPillarPins(REAL_CONFIG, { isDispatchable: dispatchable, localFallbackFor: fallback });
        const flagged = r.unavailable.map((u) => u.role);
        expect(flagged).not.toContain('cairn');
        expect(flagged).not.toContain('atlas');
    });

    test('[3] a healthy fleet reports nothing at all', () => {
        const r = auditPillarPins(REAL_CONFIG, { isDispatchable: () => true, localFallbackFor: fallback });
        expect(r.ok).toBe(true);
        expect(renderPinAudit(r)).toBeNull();
    });

    test('[4] a cloud backing is not judged by a LOCAL model index', () => {
        // Without this, turning the check on would report every cloud-backed
        // pillar as broken on the first boot after it shipped.
        const r = auditPillarPins(
            { overrides: { beacon: 'cloud:gemini:gemini-3.6-flash' } },
            { isDispatchable: () => false, localFallbackFor: fallback },
        );
        expect(r.ok).toBe(true);
    });

    test('[5] a role with no reachable fallback is STRANDED, not merely degraded', () => {
        // It will refuse rather than answer, which is a different thing to tell
        // an operator.
        const r = auditPillarPins(REAL_CONFIG, {
            isDispatchable: dispatchable,
            localFallbackFor: () => null,
        });
        expect(r.stranded).toContain('beacon');
        expect(renderPinAudit(r)).toMatch(/NO fallback/);
    });

    test('[6] an unpinned role is not invented', () => {
        const r = auditPillarPins({}, { isDispatchable: () => false, localFallbackFor: fallback });
        expect(r.ok).toBe(true);
        expect(r.checkedRoles).toEqual([]);
    });
});

describe('what the operator is actually told', () => {
    test('[7] one statement about the fleet, not five separate warnings', () => {
        // Five warnings is a log somebody scrolls past. That is what happened.
        const summary = renderPinAudit(
            auditPillarPins(REAL_CONFIG, { isDispatchable: dispatchable, localFallbackFor: fallback }),
        );
        expect(summary.split('\n')[0]).toMatch(/5 of 7 pillars/);
    });

    test('[8] where one host explains all of them, it says to check the host', () => {
        // Telling somebody to re-pin seven pillars around an outage would have
        // them dismantle a correct configuration.
        const summary = renderPinAudit(
            auditPillarPins(REAL_CONFIG, { isDispatchable: dispatchable, localFallbackFor: fallback }),
        );
        expect(summary).toMatch(/that host is not/i);
        expect(summary).toMatch(/pins are probably correct/i);
    });

    test('[9] it names what is running now, not only what is not', () => {
        const summary = renderPinAudit(
            auditPillarPins(REAL_CONFIG, { isDispatchable: dispatchable, localFallbackFor: fallback }),
        );
        expect(summary).toContain('qwen3.5:122b');
        expect(summary).toContain('qwen3.8:latest');
    });
});

describe('precedence matches what Settings shows', () => {
    test('[10] an override outranks a pillar pin, as resolveBacking does', () => {
        // Two readings of "what is this pillar set to" would eventually disagree,
        // and the one the operator sees is this one.
        expect(pinnedModelFor('beacon', { overrides: { beacon: 'a' }, beacon: { model: 'b' } })).toBe('a');
        expect(pinnedModelFor('beacon', { beacon: { model: 'b' } })).toBe('b');
        expect(pinnedModelFor('beacon', {})).toBeNull();
    });

    test('[11] all seven pillars are in scope', () => {
        expect(PILLAR_ROLES).toHaveLength(7);
        expect(PILLAR_ROLES).toEqual(
            expect.arrayContaining(['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible']),
        );
    });
});
