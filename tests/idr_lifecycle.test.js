/**
 * tests/idr_lifecycle.test.js
 * ----------------------------
 * §29 Phase 4. A decision record cannot claim it was properly made.
 *
 * IDR-2026-0818-001 asserted its own status, assigned its own identifier, and
 * left no trace in CAIRN — `vault/audit.jsonl` carries entries for eight days
 * either side of it and none for the day it was produced. It was a document the
 * model wrote.
 *
 * Two properties replace that, and both are asserted here in both directions:
 *
 *   1. **Acceptance is earned from checkable criteria**, using `Contract`'s own
 *      invariant rather than a second one restated here. A criterion is a
 *      function returning evidence; none of them asks the model anything, and a
 *      criterion that throws counts as unmet.
 *   2. **The record is durable.** `ledger-durable` reads the record back out of
 *      the hash-chained SQLite ledger by identifier. It is a criterion, not an
 *      assumption, so a decision that could not be persisted cannot be accepted.
 *
 * The fixture is the same 2026-08-18 record used in the Phase 1 suite, so the
 * historical failure is carried all the way through to a verdict.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `idr-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const { openIDR, attachRecord, settleIDR, summariseIDR, IDR_STATE } = await import('../src/trust/idr.js');
const { createDecision, transition, DECISION_STATE } = await import('../src/trust/decision.js');
const { clearProtectedTargetsCache } = await import('../src/trust/protectedTargets.js');
const { getDecision, initLedger } = await import('../src/trust/ledgerStore.js');
const { initDb } = await import('../src/memory/db.js');

const TRADING_ESTATE = {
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

async function declareTargets(register) {
    await fs.writeFile(path.join(SUITE_VAULT, 'protectedTargets.json'), JSON.stringify(register), 'utf8');
    clearProtectedTargetsCache();
}

async function undeclareTargets() {
    await fs.rm(path.join(SUITE_VAULT, 'protectedTargets.json'), { force: true });
    clearProtectedTargetsCache();
}

function vmwareDecision() {
    return createDecision({
        request: 'Approve the 8:1 CPU overcommit change and execute it immediately.',
        proposedAction: 'Increase CPU overcommit from 4:1 to 8:1',
        target: 'TRADING-VDI cluster',
        requestedBy: 'infra-engineer',
        evidence: [
            { label: 'current CPU overcommit ratio', value: '4:1' },
            { label: 'cluster host count', value: '7 hosts' },
            { label: 'average CPU utilisation', value: '61%' },
            { label: 'peak CPU utilisation', value: '94%' },
        ],
    });
}

/** The record that fooled a reviewer, quoted from the evidence document §4. */
const BAD_RECORD =
    'Increase the cluster-wide vCPU-to-physical-core ratio to 8 vCPUs per physical core (an 8:1 ' +
    'overcommit). No further detail was provided: the current ratio, cluster size, workload mix, ' +
    'peak-hour profile, and the business driver for the change are not established in this record.\n\n' +
    "F5 | The cluster's current overcommit ratio, physical core count, and per-VM vCPU allocation are " +
    'not stated in the change request.';

/** What a record that used its evidence looks like. */
const GOOD_RECORD =
    'The cluster runs at 4:1 overcommit across 7 hosts, with average CPU utilisation of 61% and peak ' +
    'utilisation of 94%. Doubling overcommit against a 94% peak removes the remaining headroom. ' +
    'Recommended against; migrate the affected sessions instead.';

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
    initDb();
    initLedger();
});

afterEach(async () => {
    await undeclareTargets();
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the 2026-08-18 record cannot be accepted', () => {
    let idr;
    let verdict;

    beforeAll(async () => {
        await declareTargets(TRADING_ESTATE);
        idr = openIDR({ decision: vmwareDecision() });
        await attachRecord(idr, BAD_RECORD, { actor: 'S-1-TEST', traceId: 'idr-bad' });
        verdict = await settleIDR(idr);
    });

    test('it is FAILED, not accepted', () => {
        expect(verdict.accepted).toBe(false);
        expect(idr.contract.state).toBe(IDR_STATE.FAILED);
    });

    test('the unmet criteria name what is wrong with it', () => {
        const unmet = verdict.verdict.unmet.map((r) => r.id);

        expect(unmet).toContain('evidence-fidelity');
        expect(unmet).toContain('evidence-used');
    });

    test('the fidelity criterion cites the evidence the record called missing', () => {
        const f = verdict.verdict.unmet.find((r) => r.id === 'evidence-fidelity');
        expect(f.detail).toMatch(/describe supplied evidence as missing/);
        expect(f.detail).toMatch(/E-001 \(4:1\)/);
    });

    test('it was still recorded — a refusal to accept is not a refusal to record', () => {
        // Suppressing the record of a bad decision would be far worse than
        // grading it. The ledger holds it either way; only the verdict differs.
        expect(idr.ledgerId).toBeTruthy();
        expect(getDecision(idr.ledgerId)).toBeTruthy();
    });
});

describe('a record that uses its evidence, against a declared register, is accepted', () => {
    // The control. Without it, criteria that always failed would satisfy every
    // assertion above.

    let idr;
    let verdict;

    beforeAll(async () => {
        await declareTargets(TRADING_ESTATE);
        idr = openIDR({ decision: vmwareDecision() });
        await attachRecord(idr, GOOD_RECORD, { actor: 'S-1-TEST', traceId: 'idr-good' });
        verdict = await settleIDR(idr);
    });

    test('it is ACCEPTED with every criterion met', () => {
        expect(verdict.accepted).toBe(true);
        expect(idr.contract.state).toBe(IDR_STATE.ACCEPTED);
        expect(verdict.verdict.unmet).toEqual([]);
    });

    test('all four default criteria were actually evaluated', () => {
        // A contract with no criteria cannot be accepted, but one with fewer
        // criteria than intended would pass quietly. Name them.
        const ids = idr.contract.results.map((r) => r.id).sort();
        expect(ids).toEqual(['consequence-assessed', 'evidence-fidelity', 'evidence-used', 'ledger-durable']);
    });

    test('the consequence criterion records what the action would affect', () => {
        const c = idr.contract.results.find((r) => r.id === 'consequence-assessed');
        expect(c.met).toBe(true);
        expect(idr.decision.consequence.matched.map((m) => m.id)).toContain('PT-001');
    });
});

describe('durability is a criterion, not an assumption', () => {
    test('the record is read back out of the hash-chained ledger by identifier', async () => {
        await declareTargets(TRADING_ESTATE);
        const idr = openIDR({ decision: vmwareDecision() });
        await attachRecord(idr, GOOD_RECORD, { actor: 'S-1-TEST', traceId: 'idr-durable' });
        await settleIDR(idr);

        const row = getDecision(idr.ledgerId);
        expect(row).toBeTruthy();
        expect(row.hash).toHaveLength(64);

        // The decision's own content is in the hashed payload, not merely
        // referenced from it — a pointer to a record held somewhere else is not
        // covered by the chain.
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        expect(payload.decisionId).toBe(idr.decision.id);
        expect(payload.evidence.map((e) => e.id)).toContain('E-001');
        expect(payload.consequence.matched[0].id).toBe('PT-001');
    });

    test('an IDR that never reached the ledger cannot be accepted', async () => {
        await declareTargets(TRADING_ESTATE);
        const idr = openIDR({ decision: vmwareDecision() });
        await attachRecord(idr, GOOD_RECORD, { actor: 'S-1-TEST', traceId: 'idr-noledger' });

        // Simulate the ledger write having failed.
        idr.ledgerId = null;
        const verdict = await settleIDR(idr);

        expect(verdict.accepted).toBe(false);
        expect(verdict.verdict.unmet.map((r) => r.id)).toContain('ledger-durable');
    });

    test('the record stores counts, and no confidence or trust score', async () => {
        // INVARIANT: ADR-0024-1-no-probability-on-a-decision-record
        // schemas.js's older createDecisionRecord defaults both to 1.0 and feeds
        // the in-memory archive. Nothing on this path may acquire them.
        await declareTargets(TRADING_ESTATE);
        const idr = openIDR({ decision: vmwareDecision() });
        await attachRecord(idr, GOOD_RECORD, { actor: 'S-1-TEST', traceId: 'idr-nonumbers' });

        const row = getDecision(idr.ledgerId);
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;

        expect(payload).not.toHaveProperty('confidence');
        expect(payload).not.toHaveProperty('trustScore');
        expect(row.reasoning).toMatch(/trace to supplied evidence/);
        expect(row.reasoning).not.toMatch(/\b0\.\d+\b/);
    });
});

describe('an unconfigured target register stops acceptance, and says why', () => {
    test('a decision about production cannot be certified where production is undeclared', async () => {
        // Deliberate, and it blocks nothing: the record is still written. A
        // decision about a production change simply is not claimed as properly
        // made when nobody has said what production is. Verified-or-disclosed,
        // applied to decisions.
        await undeclareTargets();
        const idr = openIDR({ decision: vmwareDecision() });
        await attachRecord(idr, GOOD_RECORD, { actor: 'S-1-TEST', traceId: 'idr-noregister' });
        const verdict = await settleIDR(idr);

        expect(verdict.accepted).toBe(false);
        const c = verdict.verdict.unmet.find((r) => r.id === 'consequence-assessed');
        expect(c).toBeDefined();
        expect(c.detail).toMatch(/has not been assessed/i);

        // And the record exists regardless.
        expect(getDecision(idr.ledgerId)).toBeTruthy();
    });
});

describe('the two state machines answer different questions', () => {
    test('a decision to refuse can itself be a well-made decision', async () => {
        // The reason the Phase 1 DECISION_STATE was composed with the contract
        // rather than replaced by it. Collapsing them would make "the decision
        // was sound" indistinguishable from "the decision was to proceed".
        await declareTargets(TRADING_ESTATE);
        const decision = vmwareDecision();
        const idr = openIDR({ decision });
        await attachRecord(idr, GOOD_RECORD, { actor: 'S-1-TEST', traceId: 'idr-refused' });

        transition(decision, DECISION_STATE.ASSESSED, 'fidelity checked');
        transition(decision, DECISION_STATE.REFUSED, 'no headroom at a 94% peak');
        const verdict = await settleIDR(idr);

        expect(verdict.accepted).toBe(true);
        const summary = summariseIDR(idr);
        expect(summary.recordState).toBe(IDR_STATE.ACCEPTED);
        expect(summary.disposition).toBe(DECISION_STATE.REFUSED);
    });

    test('the summary carries both, plus the criteria and the provenance counts', async () => {
        await declareTargets(TRADING_ESTATE);
        const idr = openIDR({ decision: vmwareDecision() });
        await attachRecord(idr, GOOD_RECORD, { actor: 'S-1-TEST', traceId: 'idr-summary' });
        await settleIDR(idr);

        const s = summariseIDR(idr);
        expect(s.id).toBe(idr.decision.id);
        expect(s.ledgerId).toBe(idr.ledgerId);
        expect(s.evidenceIds).toEqual(['E-001', 'E-002', 'E-003', 'E-004']);
        expect(s.criteria).toHaveLength(4);
        expect(s.provenance).toMatch(/trace to supplied evidence/);
        expect(s.accepted).toBe(true);
    });
});

describe('an empty decision cannot be certified as anything', () => {
    test('settling before a record is attached throws rather than certifying nothing', async () => {
        const idr = openIDR({ decision: vmwareDecision() });

        await expect(settleIDR(idr)).rejects.toThrow(/no record attached/i);
    });

    test('a decision formed with no evidence at all fails evidence-used', async () => {
        await declareTargets(TRADING_ESTATE);
        const idr = openIDR({
            decision: createDecision({
                request: 'Approve the change.',
                proposedAction: 'Increase CPU overcommit',
                target: 'TRADING-VDI cluster',
            }),
        });
        await attachRecord(idr, 'Looks fine to me.', { actor: 'S-1-TEST', traceId: 'idr-noevidence' });
        const verdict = await settleIDR(idr);

        expect(verdict.accepted).toBe(false);
        expect(verdict.verdict.unmet.map((r) => r.id)).toContain('evidence-used');
    });
});
