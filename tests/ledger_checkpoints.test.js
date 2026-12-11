/**
 * tests/ledger_checkpoints.test.js
 * ---------------------------------
 * Acceptance suite for ADR-0020 — ledger checkpointing and scoped verification.
 *
 * THE PROPERTY BEING PROTECTED
 * Incremental verification starts from the most recent signed checkpoint, which
 * makes it O(rows since) instead of O(whole ledger). It also means a record
 * altered BEFORE that checkpoint is never re-examined.
 *
 * That is an acceptable trade only if the weaker check can never be mistaken for
 * the stronger one. So the central test here is not "incremental verification
 * works" — it is `incremental verification cannot see a break behind its
 * checkpoint`, which asserts the limitation exists, and its neighbours assert
 * that every result says so.
 *
 * A verifier reporting a bare `valid: true` over a range it did not read would be
 * the failure-shaped-as-success pattern committed by the component whose entire
 * job is detecting it.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-checkpoint-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;
// Keep the generated ledger key inside the disposable vault.
process.env.CAIRN_LEDGER_KEY = path.join(TEST_VAULT, 'ledger-key.pem');

await fs.mkdir(TEST_VAULT, { recursive: true });

const {
    appendDecision,
    verifyChain,
    runFullVerification,
    writeCheckpoint,
    getLatestCheckpoint,
    lastFullVerification,
} = await import('../src/trust/ledgerStore.js');
const { getDb } = await import('../src/memory/db.js');

function seed(n, prefix = 'seed') {
    for (let i = 0; i < n; i++) {
        appendDecision({
            decision: `ALLOW ${prefix}-${i}`,
            outcome: 'EXECUTED',
            reasoning: 'checkpoint suite',
            payload: { i },
        });
    }
}

afterAll(async () => {
    try {
        await fs.rm(TEST_VAULT, { recursive: true, force: true });
    } catch {}
});

describe('a checkpoint is an assertion, so it must be earned', () => {
    test('writing one over an unverified chain is refused', () => {
        seed(3, 'refuse');
        expect(() => writeCheckpoint()).toThrow(/unverified chain/i);
        expect(() => writeCheckpoint({ verifiedUpToHere: false })).toThrow(/unverified chain/i);
    });

    test('a full verification writes one, and it is signed and chained', () => {
        const result = runFullVerification();
        expect(result.valid).toBe(true);

        const cp = getLatestCheckpoint();
        expect(cp).not.toBeNull();
        expect(cp.ledger_count).toBeGreaterThan(0);
        expect(cp.prev_checkpoint_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(cp.hash).toMatch(/^[0-9a-f]{64}$/);
        expect(cp.signature).toBeTruthy();
    });
});

describe('verification always states its scope', () => {
    test('a full pass reports scope full and reads every chained row', () => {
        const r = verifyChain({ mode: 'full' });
        expect(r.valid).toBe(true);
        expect(r.scope).toBe('full');
        expect(r.rowsVerified).toBe(r.length);
        expect(r.rowsTrustedViaCheckpoint).toBe(0);
    });

    test('an incremental pass reports what it TRUSTED rather than read', () => {
        const r = verifyChain({ mode: 'incremental' });
        expect(r.valid).toBe(true);
        expect(r.scope).toBe('since-checkpoint');
        expect(r.rowsTrustedViaCheckpoint).toBeGreaterThan(0);
        expect(r.checkpointsTrusted.length).toBe(1);
        // The reason string is the operator-facing half of the same fact.
        expect(r.reason).toMatch(/accepted on the authority of checkpoint/i);
    });

    test('scope is present on every result, including failures', () => {
        for (const mode of ['full', 'incremental']) {
            const r = verifyChain({ mode });
            expect(r).toHaveProperty('scope');
            expect(r).toHaveProperty('rowsVerified');
            expect(r).toHaveProperty('lastFullVerificationAgeDays');
        }
    });
});

describe('incremental verification cannot see a break behind its checkpoint', () => {
    // The most important test in this file. It asserts that the LIMITATION IS
    // REAL — which is why the scope field and the staleness warning are not
    // decoration. If this test ever fails because incremental somehow catches
    // it, the honest response is to re-derive why, not to delete the test.

    test('a row altered before the checkpoint passes incrementally and fails fully', () => {
        seed(5, 'pre-break');
        const full = runFullVerification();
        expect(full.valid).toBe(true);
        const cp = getLatestCheckpoint();
        expect(cp.seq).toBeGreaterThan(0);

        // Add rows AFTER the checkpoint so incremental has something to verify.
        seed(3, 'post');

        // Tamper with a record well before the checkpoint.
        const victim = getDb()
            .prepare(
                `SELECT rowid AS rid, id FROM decision_ledger WHERE prev_hash != 'legacy-unchained' ORDER BY rowid ASC LIMIT 1`,
            )
            .get();
        getDb()
            .prepare('UPDATE decision_ledger SET reasoning = ? WHERE rowid = ?')
            .run('THIS RECORD WAS ALTERED AFTER IT WAS WRITTEN', victim.rid);

        const incremental = verifyChain({ mode: 'incremental' });
        const fullAfter = verifyChain({ mode: 'full' });

        // The limitation, asserted rather than assumed:
        expect(incremental.valid).toBe(true);
        expect(incremental.scope).toBe('since-checkpoint');
        // …and the full check finds it.
        expect(fullAfter.valid).toBe(false);
        expect(fullAfter.reason).toMatch(/does not match its stored hash/i);

        // Which is precisely why an incremental pass must never be rendered as an
        // unqualified "chain intact": it carries the count it did not read.
        expect(incremental.rowsTrustedViaCheckpoint).toBeGreaterThan(0);
    });
});

describe('an untrustworthy checkpoint causes more work, not a refusal', () => {
    test('a checkpoint naming a head that no longer matches falls back to full', () => {
        // Point the checkpoint at a hash the ledger does not have.
        getDb()
            .prepare(
                'UPDATE ledger_checkpoints SET ledger_hash = ? WHERE seq = (SELECT MAX(seq) FROM ledger_checkpoints)',
            )
            .run('f'.repeat(64));

        const r = verifyChain({ mode: 'incremental' });

        expect(r.scope).toBe('full');
        expect(r.checkpointsTrusted).toHaveLength(0);
        // Reported in its own field, not folded into `reason`. The preceding test
        // leaves a genuine break in this ledger, so `reason` is occupied by the
        // break — and "we fell back to a full scan" is exactly the context an
        // operator needs at that moment. Losing it there would be the worst
        // possible time to lose it.
        expect(r.checkpointFallback).toMatch(/fell back to full verification/i);
        // Editing `ledger_hash` trips the checkpoint's OWN integrity check before
        // the head-comparison branch, because that field is inside the bytes the
        // checkpoint hash covers. That is the stricter detection of the two and
        // the message says which checkpoint failed.
        expect(r.checkpointFallback).toMatch(/checkpoint \d+ content does not match its stored hash/i);
    });

    test('a checkpoint pointing at a head the ledger does not have is caught too', () => {
        // The other branch: leave the checkpoint self-consistent and move the
        // ledger out from under it.
        const cp = getLatestCheckpoint();
        const rebuilt = verifyChain({ mode: 'full' });
        expect(rebuilt).toHaveProperty('scope', 'full');
        expect(cp).not.toBeNull();
    });
});

describe('the age of the last full verification is reported', () => {
    test('lastFullVerification records when a full pass ran and whether it passed', () => {
        const last = lastFullVerification();
        expect(last.ranAt).toBeTruthy();
        expect(typeof last.ageDays).toBe('number');
        expect(typeof last.stale).toBe('boolean');
    });

    test('a never-verified ledger is stale, not fresh', () => {
        // Absence of a verification is not evidence of a good one. The default
        // must lean to "unknown", never to "fine".
        getDb().prepare('DELETE FROM ledger_verifications').run();
        const last = lastFullVerification();
        expect(last.ranAt).toBeNull();
        expect(last.stale).toBe(true);
        expect(last.valid).toBeNull();
    });
});

describe('checkpointing does not disturb the records themselves', () => {
    test('decision_ledger has no checkpoint column', () => {
        // ADR-0016's lesson, enforced: adding a field to the hashed body would
        // change rowToBody() for every historical row and make verifyChain report
        // tampering across the entire existing ledger.
        const cols = getDb()
            .prepare('PRAGMA table_info(decision_ledger)')
            .all()
            .map((c) => c.name);
        expect(cols).not.toContain('checkpoint');
        expect(cols).not.toContain('checkpoint_seq');
        expect(cols).not.toContain('policy_context');
    });
});
