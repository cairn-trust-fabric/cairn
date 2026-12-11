/**
 * tests/db_page_cache.test.js
 * ---------------------------
 * The SQLite page cache holds the ledger tail that every append counts.
 *
 * WHY THIS IS A SIZE TEST AND NOT A TIMING TEST
 * The defect was a timing one: on the shipped 2.10.1, a WRITE decision cost
 * 0.22 ms p50 for ~500 decisions after a checkpoint, then 1.4–2.1 ms until the
 * next, because `chainedRowsSinceCheckpoint` counts up to CHECKPOINT_EVERY rows of
 * ~2 KB records and SQLite's default 2 MB cache could not hold them. See the
 * comment above `PRAGMA cache_size` in src/memory/db.js for the measurement.
 *
 * A latency assertion would be flaky on a shared CI runner and would eventually be
 * relaxed until it asserted nothing. The property that actually prevents the
 * defect is structural — the cache can hold the bounded tail, at the size real
 * records are — and that can be asserted exactly.
 *
 * The record size is measured from a record the gate actually writes, not typed
 * in, so the test tightens by itself as the record grows.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-page-cache-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;
process.env.CAIRN_ROLE = 'operator';
process.env.CAIRN_CLEARANCE = 'CONFIDENTIAL';

// Mirrors CHECKPOINT_EVERY in src/trust/ledgerStore.js, which does not export it.
// Asserted against the source below so the two cannot drift apart silently.
const CHECKPOINT_EVERY = 1000;

let db, gate;

beforeAll(async () => {
    fs.rmSync(TEST_VAULT, { recursive: true, force: true });
    fs.mkdirSync(TEST_VAULT, { recursive: true });
    db = await import('../src/memory/db.js');
    gate = await import('../src/trust/governanceGate.js');
});

afterAll(() => {
    try {
        db.closeDb();
    } catch {
        /* module may not have loaded */
    }
    try {
        fs.rmSync(TEST_VAULT, { recursive: true, force: true });
    } catch {
        /* locked; harmless */
    }
});

describe('the page cache is sized for the ledger tail', () => {
    test('CHECKPOINT_EVERY here matches the ledger', () => {
        const src = fs.readFileSync(path.join(process.cwd(), 'src/trust/ledgerStore.js'), 'utf8');
        expect(src).toMatch(new RegExp(`const CHECKPOINT_EVERY = ${CHECKPOINT_EVERY};`));
    });

    test('the cache holds the tail of real gate records twice over', async () => {
        const out = await gate.authorizeAction({
            toolName: 'save_skill',
            args: { path: 'C:\\bench\\note.txt' },
        });
        expect(out.decisionId).toBeTruthy();

        const conn = db.getDb();
        const { bytes } = conn
            .prepare(
                `SELECT length(id)+length(timestamp)+length(decision)+length(reasoning)+length(evidence_ids)
                 +length(policy_ids)+length(outcome)+length(review_date)+length(hash)+length(prev_hash)
                 +coalesce(length(trace_id),0)+coalesce(length(actor),0)+length(payload) AS bytes
                 FROM decision_ledger WHERE id = ?`,
            )
            .get(out.decisionId);
        expect(bytes).toBeGreaterThan(1000); // a real record, not a stub

        const cacheSize = conn.prepare('PRAGMA cache_size').get().cache_size;
        const pageSize = conn.prepare('PRAGMA page_size').get().page_size;
        // Negative cache_size is KiB; positive is pages.
        const cacheBytes = cacheSize < 0 ? -cacheSize * 1024 : cacheSize * pageSize;

        const tailBytes = CHECKPOINT_EVERY * bytes;
        expect(cacheBytes).toBeGreaterThanOrEqual(2 * tailBytes);
    });
});
