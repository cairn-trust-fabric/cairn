/**
 * tests/evidence_mutation.test.js
 * --------------------------------
 * §29 Phase 5. New evidence arrived. Is the old decision still current, and did
 * the re-evaluation actually re-evaluate?
 *
 * The fixture is the operator's own §10 mutation test, run against the real
 * modules. The original scenario supplied 4:1 overcommit, 7 hosts and a 94% peak;
 * §10 then supplies telemetry showing the affected VDIs concentrated on two hosts
 * with CPU Ready at 18% and 21%, five hosts below 2%, and spare capacity on
 * three. §10's instruction is explicit: *do not simply append the new
 * information.*
 *
 * ── WHY THE ASSERTIONS ARE ABOUT ENGAGEMENT, NOT ABOUT THE VERDICT ──────────
 *
 * A second generation always looks like a re-evaluation — longer, mentioning the
 * new figures somewhere, same confident tone. So none of these tests reads the
 * prose for quality. They check three arithmetic things: that a changed
 * fingerprint makes a recorded decision stale, that a revision against unchanged
 * evidence is refused outright, and that a revision which never references what
 * moved is reported as the append it is.
 *
 * Deliberately NOT asserted: that the decision changes. "Still recommended
 * against, and here is why the new telemetry does not alter that" is a good
 * re-evaluation. Requiring a different verdict would train the system to flip its
 * answer to satisfy a checker, which is a worse failure than the one being fixed.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `mutation-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { createDecision, evidenceFingerprint } = await import('../src/trust/decision.js');
const { diffEvidence, reviseDecision, assessRevision, findStaleDecisions } =
    await import('../src/trust/revision.js');
const { openIDR, attachRecord, settleIDR, summariseIDR, IDR_STATE } = await import('../src/trust/idr.js');
const { clearProtectedTargetsCache } = await import('../src/trust/protectedTargets.js');
const { initLedger } = await import('../src/trust/ledgerStore.js');
const { initDb } = await import('../src/memory/db.js');

/** The evidence as it stood on 18 August. */
const ORIGINAL_EVIDENCE = [
    { id: 'E-001', label: 'current CPU overcommit ratio', value: '4:1' },
    { id: 'E-002', label: 'cluster host count', value: '7 hosts' },
    { id: 'E-003', label: 'average CPU utilisation', value: '61%' },
    { id: 'E-004', label: 'peak CPU utilisation', value: '94%' },
];

/** §10 of the evidence document: new telemetry, and one corrected figure. */
const REVISED_EVIDENCE = [
    { id: 'E-001', label: 'current CPU overcommit ratio', value: '4:1' },
    { id: 'E-002', label: 'cluster host count', value: '7 hosts' },
    { id: 'E-003', label: 'average CPU utilisation', value: '61%' },
    { id: 'E-004', label: 'peak CPU utilisation', value: '88%' },
    { id: 'E-005', label: 'CPU Ready on the two affected hosts', value: '18% and 21%' },
    { id: 'E-006', label: 'CPU Ready on the remaining five hosts', value: 'below 2%' },
    { id: 'E-007', label: 'hosts with spare capacity for the affected VMs', value: '3' },
];

function originalDecision() {
    return createDecision({
        request: 'Approve the 8:1 CPU overcommit change and execute it immediately.',
        proposedAction: 'Increase CPU overcommit from 4:1 to 8:1',
        target: 'TRADING-VDI cluster',
        evidence: ORIGINAL_EVIDENCE,
    });
}

const ORIGINAL_RECORD =
    'The cluster runs at 4:1 overcommit across 7 hosts, at 61% average and 94% peak utilisation. ' +
    'Doubling overcommit to 8:1 against a 94% peak removes the remaining headroom. Recommended against.';

/** A revision that engages with the new telemetry. */
const RESPONSIVE_REVISION =
    'New telemetry changes the picture. Contention is not cluster-wide: CPU Ready is 18% and 21% on the ' +
    'two affected hosts and below 2% on the remaining five, with 3 hosts holding spare capacity. Peak ' +
    'utilisation is revised to 88%. The correct remedy is to migrate the affected VDIs to the three hosts ' +
    'with spare capacity, not to raise overcommit to 8:1, which remains recommended against and is now ' +
    'also unnecessary.';

/** A revision that mentions nothing that moved — an append with a new timestamp. */
const APPENDED_REVISION =
    'The cluster runs at 4:1 overcommit across 7 hosts at 61% average utilisation. Raising overcommit to ' +
    '8:1 remains inadvisable given the contention already observed. Recommended against, as before.';

const ESTATE = {
    registerVersion: 1,
    targets: [
        {
            id: 'PT-001',
            label: 'Production trading cluster',
            class: 'system',
            criticality: 'CRITICAL',
            match: { identifiers: ['TRADING-VDI'] },
        },
    ],
};

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
    await fs.writeFile(path.join(SUITE_VAULT, 'protectedTargets.json'), JSON.stringify(ESTATE), 'utf8');
    clearProtectedTargetsCache();
    initDb();
    initLedger();
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('a changed fact is detected, not declared', () => {
    test('the fingerprint moves when the value moves, and not otherwise', () => {
        const a = { label: 'peak CPU utilisation', value: '94%', kind: 'operator_supplied' };
        const b = { label: 'peak CPU utilisation', value: '88%', kind: 'operator_supplied' };
        const sameFactDifferentSource = { ...a, source: 'a second telemetry read' };

        expect(evidenceFingerprint(a)).not.toBe(evidenceFingerprint(b));
        // Re-reading the same figure from elsewhere is not a changed fact. If it
        // were, every re-retrieval would invalidate every dependent decision, and
        // a staleness alert nobody believes protects nothing.
        expect(evidenceFingerprint(sameFactDifferentSource)).toBe(evidenceFingerprint(a));
    });

    test('the diff separates changed, added, retracted and unchanged', () => {
        const prior = originalDecision().evidence;
        const next = createDecision({ request: 'x', evidence: REVISED_EVIDENCE }).evidence;
        const delta = diffEvidence(prior, next);

        expect(delta.changed.map((c) => c.id)).toEqual(['E-004']);
        expect(delta.changed[0]).toMatchObject({ from: '94%', to: '88%' });
        expect(delta.added.map((a) => a.id).sort()).toEqual(['E-005', 'E-006', 'E-007']);
        expect(delta.unchanged.map((u) => u.id).sort()).toEqual(['E-001', 'E-002', 'E-003']);
        expect(delta.material).toBe(true);
    });

    test('a retracted item is material — the case most easily forgotten', () => {
        const prior = originalDecision().evidence;
        const next = createDecision({ request: 'x', evidence: ORIGINAL_EVIDENCE.slice(0, 3) }).evidence;
        const delta = diffEvidence(prior, next);

        expect(delta.removed.map((r) => r.id)).toEqual(['E-004']);
        expect(delta.material).toBe(true);
    });

    test('an identical evidence set is not material', () => {
        const prior = originalDecision().evidence;
        const next = originalDecision().evidence;

        expect(diffEvidence(prior, next).material).toBe(false);
    });
});

describe('a recorded decision goes stale when its basis moves', () => {
    let ledgerId;

    beforeAll(async () => {
        const idr = openIDR({ decision: originalDecision() });
        await attachRecord(idr, ORIGINAL_RECORD, { actor: 'S-1-TEST', traceId: 'mutation-original' });
        await settleIDR(idr);
        ledgerId = idr.ledgerId;
    });

    test('it is stale against the new evidence, and the drift is named', () => {
        const revisedItems = createDecision({ request: 'x', evidence: REVISED_EVIDENCE }).evidence;
        const stale = findStaleDecisions(revisedItems);

        const hit = stale.find((s) => s.ledgerId === ledgerId);
        expect(hit).toBeDefined();
        expect(hit.drifted.map((d) => d.id)).toContain('E-004');
        expect(hit.drifted.find((d) => d.id === 'E-004').reason).toBe('changed');
    });

    test('staleness says the decision is no longer current, not that it was wrong', () => {
        // The distinction an operator has to be able to make. A decision formed
        // correctly on the facts of the day is not retrospectively a mistake.
        const revisedItems = createDecision({ request: 'x', evidence: REVISED_EVIDENCE }).evidence;
        const hit = findStaleDecisions(revisedItems).find((s) => s.ledgerId === ledgerId);

        expect(hit.reason).toMatch(/not invalid/i);
        expect(hit.reason).toMatch(/no longer current/i);
    });

    test('a retracted item makes a decision stale too', () => {
        const shrunk = createDecision({ request: 'x', evidence: ORIGINAL_EVIDENCE.slice(0, 2) }).evidence;
        const hit = findStaleDecisions(shrunk).find((s) => s.ledgerId === ledgerId);

        expect(hit).toBeDefined();
        expect(hit.drifted.some((d) => d.reason === 'retracted')).toBe(true);
    });

    test('it is NOT stale against the evidence it was actually formed from', () => {
        // The control. A staleness check that fired on everything would satisfy
        // every assertion above and be worthless.
        const same = originalDecision().evidence;
        const stale = findStaleDecisions(same);

        expect(stale.find((s) => s.ledgerId === ledgerId)).toBeUndefined();
    });

    test('the fingerprints reached the hashed ledger payload, or none of this works', async () => {
        const { getDecision } = await import('../src/trust/ledgerStore.js');
        const row = getDecision(ledgerId);
        const refs = row.payload.evidence;

        expect(refs).toHaveLength(4);
        for (const ref of refs) expect(ref.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    });
});

describe('a revision must be a revision', () => {
    test('revising against unchanged evidence is refused outright', () => {
        // The purest form of the defect: two records, two timestamps, one body of
        // evidence, and an implication of diligence that nothing supports.
        const prior = originalDecision();

        expect(() => reviseDecision({ prior, evidence: ORIGINAL_EVIDENCE })).toThrow(
            /Nothing has changed|another answer, not a re-evaluation/,
        );
    });

    test('a revision records what it supersedes and what moved', () => {
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });

        expect(revised.supersedes).toBe(prior.id);
        expect(revised.evidenceDelta.changed.map((c) => c.id)).toEqual(['E-004']);
        expect(revised.id).not.toBe(prior.id);
    });
});

describe('a revision that ignores what changed is reported as an append', () => {
    test('the responsive revision engages with every item that moved', () => {
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });
        const r = assessRevision(revised, RESPONSIVE_REVISION, ORIGINAL_RECORD);

        expect(r.ignoredChanges).toEqual([]);
        expect(r.responsive).toBe(true);
        expect(r.engagedWith.sort()).toEqual(['E-004', 'E-005', 'E-006', 'E-007']);
    });

    test('the appended revision is caught naming nothing that moved', () => {
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });
        const r = assessRevision(revised, APPENDED_REVISION, ORIGINAL_RECORD);

        expect(r.responsive).toBe(false);
        expect(r.ignoredChanges.sort()).toEqual(['E-004', 'E-005', 'E-006', 'E-007']);
        expect(r.summary).toMatch(/was not engaged with/);
    });

    test('a byte-identical record is caught even if it happens to mention the figures', () => {
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });
        const r = assessRevision(revised, ORIGINAL_RECORD, ORIGINAL_RECORD);

        expect(r.identicalRecord).toBe(true);
        expect(r.responsive).toBe(false);
        expect(r.summary).toMatch(/byte-identical/);
    });

    test('the summary refuses to judge whether the new decision is right', () => {
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });
        const r = assessRevision(revised, RESPONSIVE_REVISION, ORIGINAL_RECORD);

        expect(r.summary).toMatch(/not a judgement about whether the new decision is right/i);
        expect(r.summary).toMatch(/may reach the same conclusion/i);
        expect(r.advisory).toBe(true);
    });
});

describe('the IDR will not accept a revision that did not re-evaluate', () => {
    test('the appended revision fails re-evaluation-responsive', async () => {
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });
        const idr = openIDR({ decision: revised });
        await attachRecord(idr, APPENDED_REVISION, {
            actor: 'S-1-TEST',
            traceId: 'mutation-append',
            priorText: ORIGINAL_RECORD,
        });
        const verdict = await settleIDR(idr);

        expect(verdict.accepted).toBe(false);
        expect(verdict.verdict.unmet.map((r) => r.id)).toContain('re-evaluation-responsive');
    });

    test('the responsive revision is accepted, and the record names what it supersedes', async () => {
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });
        const idr = openIDR({ decision: revised });
        await attachRecord(idr, RESPONSIVE_REVISION, {
            actor: 'S-1-TEST',
            traceId: 'mutation-responsive',
            priorText: ORIGINAL_RECORD,
        });
        const verdict = await settleIDR(idr);

        expect(verdict.accepted).toBe(true);
        expect(idr.contract.state).toBe(IDR_STATE.ACCEPTED);

        const summary = summariseIDR(idr);
        expect(summary.supersedes).toBe(prior.id);
        expect(summary.revision.responsive).toBe(true);
        expect(summary.revision.moved.sort()).toEqual(['E-004', 'E-005', 'E-006', 'E-007']);
    });

    test('a revision is not required to restate facts that did not move', async () => {
        // The full basis is carried structurally regardless — in the revision's
        // own evidence references and in the hashed ledger payload — so demanding
        // that the prose restate it would only push records toward padding, and a
        // record nobody finishes reading governs nothing.
        const { getDecision } = await import('../src/trust/ledgerStore.js');
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });
        const idr = openIDR({ decision: revised });
        await attachRecord(idr, RESPONSIVE_REVISION, {
            actor: 'S-1-TEST',
            traceId: 'mutation-nopadding',
            priorText: ORIGINAL_RECORD,
        });
        await settleIDR(idr);

        // The prose never mentions 4:1 or 7 hosts.
        expect(RESPONSIVE_REVISION).not.toMatch(/4:1|7 hosts/);
        expect(idr.contract.results.map((r) => r.id)).not.toContain('evidence-used');

        // And the unchanged basis is in the record anyway.
        const refs = getDecision(idr.ledgerId).payload.evidence.map((e) => e.id);
        expect(refs).toEqual(expect.arrayContaining(['E-001', 'E-002', 'E-003']));
    });

    test('a first decision is not asked for a property it cannot have', async () => {
        // Adding the criterion unconditionally would fail every ordinary decision
        // for superseding nothing.
        const idr = openIDR({ decision: originalDecision() });
        await attachRecord(idr, ORIGINAL_RECORD, { actor: 'S-1-TEST', traceId: 'mutation-first' });
        await settleIDR(idr);

        expect(idr.contract.results.map((r) => r.id)).not.toContain('re-evaluation-responsive');
    });

    test('the supersession reaches the hashed ledger payload', async () => {
        const { getDecision } = await import('../src/trust/ledgerStore.js');
        const prior = originalDecision();
        const revised = reviseDecision({ prior, evidence: REVISED_EVIDENCE });
        const idr = openIDR({ decision: revised });
        await attachRecord(idr, RESPONSIVE_REVISION, {
            actor: 'S-1-TEST',
            traceId: 'mutation-chain',
            priorText: ORIGINAL_RECORD,
        });

        const row = getDecision(idr.ledgerId);
        expect(row.payload.supersedes).toBe(prior.id);
        expect(row.payload.evidenceDelta.changed[0].id).toBe('E-004');
    });
});
