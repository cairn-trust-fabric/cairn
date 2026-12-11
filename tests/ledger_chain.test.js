/**
 * tests/ledger_chain.test.js
 * --------------------------
 * Acceptance suite for assessment finding C-2 (WS-2.1) — durable, tamper-evident
 * decision ledger.
 *
 * WHY THE FAILURE CASES ARE THE POINT
 * A tamper-evidence claim proven only by a happy-path test is worth nothing: an
 * empty function that always returns { valid: true } would pass it. The tests that
 * actually carry the claim are [3] and [4], which mutate and delete rows behind the
 * module's back and assert that verifyChain() CATCHES it and says WHERE.
 *
 * This mirrors the original defect: the old ledger claimed immutability and nothing
 * ever checked. Per ADR-0006, a guarantee is only as good as the check behind it.
 *
 * Runs fully offline against an isolated temp vault — no Ollama, no Docker, no cloud.
 */

import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-ledger-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

let ledger, db;

beforeAll(async () => {
    fs.rmSync(TEST_VAULT, { recursive: true, force: true });
    fs.mkdirSync(TEST_VAULT, { recursive: true });
    ledger = await import('../src/trust/ledgerStore.js');
    db = await import('../src/memory/db.js');
});

afterAll(() => {
    // Close SQLite BEFORE removing the temp vault: Windows will not unlink a file
    // that is still open, and the resulting EPERM was reported as "test suite
    // failed to run" even though every assertion had passed.
    try {
        db.closeDb();
    } catch {
        /* module may not have loaded */
    }
    // Cleanup failure must not fail the suite — the OS clears its own temp dir.
    try {
        fs.rmSync(TEST_VAULT, { recursive: true, force: true });
    } catch {
        /* locked; harmless */
    }
});

describe('C-2 — decision ledger is durable and hash-chained', () => {
    test('appends records and verifies a valid chain', () => {
        for (let i = 0; i < 25; i++) {
            ledger.appendDecision({
                traceId: i < 5 ? 'trace-A' : 'trace-B',
                actor: 'SID-S-1-5-21-test',
                decision: `Tool authorised: tool_${i}`,
                outcome: 'EXECUTED',
                policyIds: ['pol-sec-01'],
                payload: { tool: `tool_${i}`, idx: i },
            });
        }
        const v = ledger.verifyChain();
        expect(v.valid).toBe(true);
        expect(v.length).toBe(25);
        expect(v.legacyCount).toBe(0);
    });

    test('each record commits to its predecessor (chain is genuinely linked)', () => {
        const all = ledger.listDecisions({ limit: 1000 }).reverse();
        for (let i = 1; i < all.length; i++) {
            expect(all[i].prevHash).toBe(all[i - 1].hash);
        }
    });

    test('records are attributable and trace-scoped', () => {
        const traceA = ledger.getTrace('trace-A');
        expect(traceA).toHaveLength(5);
        expect(traceA[0].actor).toBe('SID-S-1-5-21-test');
    });

    // ── The tests that carry the claim ──────────────────────────────────────

    test('DETECTS content tampering and localises the offending record', () => {
        db.getDb().prepare("UPDATE decision_ledger SET decision = 'ROGUE' WHERE rowid = 12").run();

        const v = ledger.verifyChain();
        expect(v.valid).toBe(false);
        expect(v.brokenAt).toBe(12);
        expect(v.reason).toMatch(/does not match its stored hash/);
    });

    test('DETECTS record deletion', () => {
        // Rebuild a clean chain first so this asserts deletion, not the prior tamper.
        db.getDb().prepare('DELETE FROM decision_ledger').run();
        for (let i = 0; i < 10; i++) {
            ledger.appendDecision({ decision: `d${i}`, outcome: 'EXECUTED' });
        }
        expect(ledger.verifyChain().valid).toBe(true);

        db.getDb().prepare('DELETE FROM decision_ledger WHERE rowid = 5').run();
        expect(ledger.verifyChain().valid).toBe(false);
    });

    test('append is the only mutation exposed — no update/delete API', () => {
        expect(ledger.updateDecision).toBeUndefined();
        expect(ledger.deleteDecision).toBeUndefined();
    });
});
