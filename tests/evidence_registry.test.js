/**
 * tests/evidence_registry.test.js
 * --------------------------------
 * The half of §29 Phase 5 that was missing, and the two ways of wiring it that
 * would have been worse than leaving it unwired.
 *
 * ── WHAT THE SUITE IS DEFENDING ─────────────────────────────────────────────
 *
 * `findStaleDecisions()` shipped in Phase 5 with no production caller, and could
 * not have had one: it takes the evidence set as it now stands, and nothing
 * stored it. The hashed ledger payload records what an item ASSERTED when a
 * decision was formed and deliberately not what it asserts now.
 *
 * Two obvious wirings both produce something worse than nothing:
 *
 *   1. Pass whatever is to hand. Against a partial or empty set, every
 *      referenced identifier reads as retracted — an alert on every fingerprinted
 *      decision in the ledger, until nobody reads the alert.
 *   2. Treat a partial set as "nothing changed". Then the check reports zero for
 *      ever: a green light nothing earned, which is §1 with a scheduler on it.
 *
 * So the assertions below are mostly about the THIRD population — decisions the
 * registry cannot speak about — and about `registryEmpty`, which is what stops a
 * zero from an empty registry being rendered as a clean result.
 *
 * See docs/NEXT-BUILD-PLAN.md A4.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `evidence-registry-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { createDecision, createEvidenceItem } = await import('../src/trust/decision.js');
const { appendDecision, initLedger } = await import('../src/trust/ledgerStore.js');
const { findStaleDecisions } = await import('../src/trust/revision.js');
const { recordEvidence, retractEvidence, currentEvidence, knownEvidenceIds, listEvidence, assessStaleness } =
    await import('../src/trust/evidenceRegistry.js');
const { getDb, closeDb } = await import('../src/memory/db.js');

/** An evidence item with a value we control, so drift can be staged exactly. */
const item = (id, label, value) => createEvidenceItem({ id, label, value });

/** Put a decision in the ledger that references the given items by fingerprint. */
function ledgerDecision(id, items) {
    return appendDecision({
        decision: `DECISION ${id}`,
        outcome: 'PENDING',
        reasoning: 'staged by the suite',
        payload: {
            decisionId: id,
            evidence: items.map((e) => ({
                id: e.id,
                label: e.label,
                kind: e.kind,
                fingerprint: e.fingerprint,
            })),
        },
    }).id;
}

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
    initLedger();
});

beforeEach(() => {
    getDb().exec('DELETE FROM evidence_items');
    getDb().exec('DELETE FROM decision_ledger');
});

afterAll(async () => {
    closeDb();
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

// ─────────────────────────────────────────────────────────────────────────────

describe('the registry records what evidence currently asserts', () => {
    test('recording an item makes it part of the current set', () => {
        const e = item('E-001', 'Peak utilisation', '94%');
        expect(recordEvidence([e])).toMatchObject({ recorded: 1, changed: [] });

        const current = currentEvidence();
        expect(current).toHaveLength(1);
        expect(current[0]).toMatchObject({ id: 'E-001', value: '94%', fingerprint: e.fingerprint });
    });

    test('a corrected value is recorded as a change, not refused', () => {
        // This is how a correction arrives. Refusing to overwrite would freeze
        // the registry at whatever it saw first and make drift undetectable,
        // which is the opposite of the point. The chained ledger still holds
        // what the item said when each decision was formed.
        recordEvidence([item('E-001', 'Peak utilisation', '94%')]);
        const result = recordEvidence([item('E-001', 'Peak utilisation', '41%')]);

        expect(result.changed).toEqual([{ id: 'E-001', from: '94%', to: '41%' }]);
        expect(currentEvidence()[0].value).toBe('41%');
    });

    test('re-recording an unchanged item is not reported as a change', () => {
        recordEvidence([item('E-001', 'Peak utilisation', '94%')]);
        expect(recordEvidence([item('E-001', 'Peak utilisation', '94%')]).changed).toEqual([]);
    });

    test('first seen is preserved across updates; last seen moves', async () => {
        // When a fact entered the system is not changed by seeing it again.
        recordEvidence([item('E-001', 'Ratio', '4:1')]);
        const before = listEvidence()[0];

        await new Promise((r) => setTimeout(r, 5));
        recordEvidence([item('E-001', 'Ratio', '8:1')]);
        const after = listEvidence()[0];

        expect(after.firstSeen).toBe(before.firstSeen);
        expect(new Date(after.lastSeen).getTime()).toBeGreaterThanOrEqual(
            new Date(before.lastSeen).getTime(),
        );
    });

    test('an item with no identifier cannot be tracked and is skipped', () => {
        expect(recordEvidence([{ label: 'nameless', value: '1' }])).toMatchObject({ recorded: 0 });
        expect(currentEvidence()).toEqual([]);
    });

    test('recording nothing is not an error', () => {
        expect(recordEvidence()).toEqual({ recorded: 0, changed: [] });
        expect(recordEvidence([])).toEqual({ recorded: 0, changed: [] });
    });
});

describe('a retraction is distinguishable from an absence', () => {
    test('a retracted item leaves the current set but stays known', () => {
        // The whole basis for telling "this fact was withdrawn" apart from "this
        // registry has never heard of it". The first makes dependent decisions
        // stale; the second makes them unassessable.
        recordEvidence([item('E-001', 'Peak utilisation', '94%')]);
        expect(retractEvidence('E-001')).toBe(true);

        expect(currentEvidence()).toEqual([]);
        expect(knownEvidenceIds().has('E-001')).toBe(true);
        expect(listEvidence()[0].retractedAt).toBeTruthy();
    });

    test('retracting twice reports that nothing changed the second time', () => {
        recordEvidence([item('E-001', 'X', '1')]);
        expect(retractEvidence('E-001')).toBe(true);
        expect(retractEvidence('E-001')).toBe(false);
    });

    test('retracting something unknown reports failure rather than inventing a row', () => {
        expect(retractEvidence('E-999')).toBe(false);
        expect(knownEvidenceIds().size).toBe(0);
    });

    test('a fact that comes back is current again', () => {
        recordEvidence([item('E-001', 'X', '1')]);
        retractEvidence('E-001');
        recordEvidence([item('E-001', 'X', '1')]);

        expect(currentEvidence().map((e) => e.id)).toEqual(['E-001']);
        expect(listEvidence()[0].retractedAt).toBeNull();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// The three populations
// ─────────────────────────────────────────────────────────────────────────────

describe('staleness is assessed in three populations, never two', () => {
    test('an empty registry reports zero stale AND says nothing was checked', () => {
        // The assertion this whole item turns on. A cron job reading only
        // `stale.length` here would log "0 stale decisions" on a node where
        // nothing had ever been checked, for ever.
        const e = item('E-001', 'Peak utilisation', '94%');
        ledgerDecision('D-1', [e]);

        const result = assessStaleness();

        expect(result.stale).toEqual([]);
        expect(result.registryEmpty).toBe(true);
        expect(result.registrySize).toBe(0);
        // And the decision is not silently counted as current either.
        expect(result.current).toEqual([]);
        expect(result.unassessable).toHaveLength(1);
        expect(result.unassessable[0].unknownIds).toEqual(['E-001']);
    });

    test('a changed fact makes the decisions that rested on it stale', () => {
        const original = item('E-001', 'Peak utilisation', '94%');
        recordEvidence([original]);
        const ledgerId = ledgerDecision('D-1', [original]);

        recordEvidence([item('E-001', 'Peak utilisation', '41%')]);

        const result = assessStaleness();
        expect(result.registryEmpty).toBe(false);
        expect(result.stale).toHaveLength(1);
        expect(result.stale[0].ledgerId).toBe(ledgerId);
        expect(result.stale[0].drifted[0]).toMatchObject({ id: 'E-001', reason: 'changed' });
        // Stated as no longer current, never as wrong.
        expect(result.stale[0].reason).toMatch(/no longer current/i);
        expect(result.stale[0].reason).not.toMatch(/\bwrong\b|\binvalid\b(?!\s*—)/i);
    });

    test('a retracted fact makes them stale too, for a named reason', () => {
        const e = item('E-001', 'Vendor commitment', 'signed');
        recordEvidence([e]);
        ledgerDecision('D-1', [e]);
        retractEvidence('E-001');

        const result = assessStaleness();
        expect(result.stale).toHaveLength(1);
        expect(result.stale[0].drifted[0].reason).toBe('retracted');
    });

    test('a decision on intact evidence is reported current, not merely absent', () => {
        const e = item('E-001', 'Ratio', '4:1');
        recordEvidence([e]);
        const ledgerId = ledgerDecision('D-1', [e]);

        const result = assessStaleness();
        expect(result.stale).toEqual([]);
        expect(result.current).toHaveLength(1);
        expect(result.current[0]).toMatchObject({ ledgerId, partial: false });
        expect(result.unassessable).toEqual([]);
    });

    test('a decision the registry has never seen is unassessable, not stale', () => {
        // The failure this design exists to prevent. Before `knownIds`, an
        // identifier missing from the current set was read as retracted — so a
        // registry that started recording after these decisions were made would
        // report every one of them as stale.
        const tracked = item('E-001', 'Tracked', '1');
        const stranger = item('E-900', 'Formed before the registry existed', '1');
        recordEvidence([tracked]);
        ledgerDecision('D-old', [stranger]);

        const result = assessStaleness();

        expect(result.stale).toEqual([]);
        expect(result.unassessable).toHaveLength(1);
        expect(result.unassessable[0].unknownIds).toEqual(['E-900']);
        expect(result.unassessable[0].reason).toMatch(/never seen/i);
        expect(result.unassessable[0].reason).toMatch(/neither stale nor confirmed current/i);
    });

    test('a partly-known decision is assessed on what is known and flagged as partial', () => {
        // A confirmed drift is a real finding regardless of what else could not
        // be checked — so it is reported, AND the incompleteness is reported.
        const known = item('E-001', 'Known', 'v1');
        const unknown = item('E-900', 'Unknown', 'v1');
        recordEvidence([known]);
        const ledgerId = ledgerDecision('D-mixed', [known, unknown]);

        recordEvidence([item('E-001', 'Known', 'v2')]);

        const result = assessStaleness();
        expect(result.stale.map((s) => s.ledgerId)).toContain(ledgerId);
        const note = result.unassessable.find((u) => u.ledgerId === ledgerId);
        expect(note.unknownIds).toEqual(['E-900']);
        expect(note.reason).toMatch(/incomplete rather than wrong/i);
    });

    test('a partly-known decision with nothing drifted says what "current" means here', () => {
        const known = item('E-001', 'Known', 'v1');
        const unknown = item('E-900', 'Unknown', 'v1');
        recordEvidence([known]);
        const ledgerId = ledgerDecision('D-mixed', [known, unknown]);

        const result = assessStaleness();
        expect(result.current.find((c) => c.ledgerId === ledgerId)).toMatchObject({ partial: true });
        const note = result.unassessable.find((u) => u.ledgerId === ledgerId);
        expect(note.reason).toMatch(/not "nothing has moved"/i);
    });

    test('a decision recorded before fingerprints existed is unassessable for its own reason', () => {
        appendDecision({
            decision: 'DECISION D-ancient',
            payload: {
                decisionId: 'D-ancient',
                evidence: [{ id: 'E-001', label: 'No fingerprint recorded' }],
            },
        });
        recordEvidence([item('E-001', 'No fingerprint recorded', 'whatever')]);

        const result = assessStaleness();
        expect(result.stale).toEqual([]);
        expect(result.unassessable).toHaveLength(1);
        expect(result.unassessable[0].reason).toMatch(/before evidence fingerprints existed/i);
    });

    test('every scanned decision lands in exactly one population', () => {
        // The arithmetic that makes the report readable: a decision cannot be
        // both counted as current and reported as stale.
        const a = item('E-001', 'A', '1');
        const b = item('E-002', 'B', '1');
        recordEvidence([a, b]);
        ledgerDecision('D-current', [a]);
        ledgerDecision('D-stale', [b]);
        ledgerDecision('D-unknown', [item('E-900', 'Never seen', '1')]);
        recordEvidence([item('E-002', 'B', '2')]);

        const result = assessStaleness();
        const staleIds = new Set(result.stale.map((s) => s.ledgerId));
        const currentIds = new Set(result.current.map((c) => c.ledgerId));

        for (const id of staleIds) expect(currentIds.has(id)).toBe(false);
        expect(result.stale).toHaveLength(1);
        expect(result.current).toHaveLength(1);
        expect(result.unassessable).toHaveLength(1);
        expect(result.scanned).toBe(3);
    });

    test('a decision with no evidence at all is not scanned', () => {
        // Governance authorisations share the ledger with decision records and
        // carry no evidence array. Counting them would inflate every population.
        appendDecision({ decision: 'ALLOW read_file', payload: { toolName: 'read_file' } });
        recordEvidence([item('E-001', 'A', '1')]);

        expect(assessStaleness().scanned).toBe(0);
    });
});

describe('findStaleDecisions without knownIds keeps its original meaning', () => {
    test('an absent identifier still reads as retracted for a caller holding the whole set', () => {
        // The existing contract is unchanged: `knownIds` is opt-in, so a caller
        // that genuinely holds every item keeps the behaviour Phase 5 built.
        const e = item('E-001', 'X', '1');
        const ledgerId = ledgerDecision('D-1', [e]);

        const stale = findStaleDecisions([]);
        expect(stale.map((s) => s.ledgerId)).toContain(ledgerId);
        expect(stale[0].drifted[0].reason).toBe('retracted');
    });
});
