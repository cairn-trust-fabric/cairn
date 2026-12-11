/**
 * tests/ledger_append_cost.test.js
 *
 * The cost of recording a decision must not depend on how many decisions have
 * already been recorded — and the thing that makes it cheap must not be a cache.
 *
 * ── WHAT WAS WRONG (1): THE SCAN ────────────────────────────────────────────
 * `appendDecision` decided whether it had reached a checkpoint boundary with
 *
 *     SELECT COUNT(*) FROM decision_ledger WHERE prev_hash != ?
 *
 * on EVERY append. `prev_hash` has no index and the predicate is an inequality,
 * so that is a full table scan per decision: O(n) per append, O(n**2) over the
 * life of an append-only store. Measured on a 12900K (ROADMAP-V3 R3):
 *
 *     rows in ledger        0     1,000    4,000    8,000
 *     append p50 ms     0.096     0.130    1.561    3.283      <- 34x
 *
 * The comment above that code claimed the work was "bounded ... amortised O(1)
 * per append". True of the checkpoint VERIFICATION, silent about the count that
 * gated it. Found by measuring, not by reading.
 *
 * ── WHAT WAS WRONG (2): THE FIRST FIX ───────────────────────────────────────
 * The first fix cached the total and incremented it per append. Fast, and wrong:
 * **a cache over a table that other statements can write needs an invalidation
 * path, and it had none.** Reproduced in review — 1500 appends, then a
 * `DELETE FROM decision_ledger` (which three suites in this repo do), then 500
 * appends, produced a checkpoint recording `ledger_count` **500**: not a multiple
 * of CHECKPOINT_EVERY, and LOWER than the checkpoint before it.
 *
 * ── WHAT IT IS NOW ──────────────────────────────────────────────────────────
 * No cache. The append asks a different and bounded question — "how many chained
 * rows since the last checkpoint" — anchored on `ledger_checkpoints.ledger_rowid`
 * and counted with `rowid >`, which uses the rowid index and reads only the tail.
 * Measured flat at ~0.10 ms from 0 to 16,000 rows, and self-correcting because it
 * reads the table rather than remembering it.
 *
 * ── WHY THESE TESTS AND NOT A TIMING ASSERTION ──────────────────────────────
 * A wall-clock threshold on a shared CI box is a flake generator, and a flaky
 * test in front of a control is worse than none: it trains people to re-run.
 *
 * So the properties are asserted without a stopwatch: checkpoints land on exact
 * multiples, one per completed block, the chain stays valid, a direct DELETE does
 * not corrupt the boundary, and the append path contains no unbounded scan and no
 * cached count. The last two are the only ones that catch a REINTRODUCTION.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-append-cost-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(TEST_VAULT, 'ledger-key.pem');

await fs.mkdir(TEST_VAULT, { recursive: true });

const { appendDecision, verifyChain } = await import('../src/trust/ledgerStore.js');
const { getDb } = await import('../src/memory/db.js');

const LEGACY_MARKER = 'legacy-unchained';
const CHECKPOINT_EVERY = 1000;

/** The query the append path used to run per call. Here it is the oracle. */
function trueChainedCount() {
    return getDb().prepare('SELECT COUNT(*) n FROM decision_ledger WHERE prev_hash != ?').get(LEGACY_MARKER)
        .n;
}

function seed(n, prefix) {
    for (let i = 0; i < n; i++) {
        appendDecision({
            decision: `${prefix} ${i}`,
            outcome: 'EXECUTED',
            reasoning: 'append cost suite',
        });
    }
}

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('appends land in the table exactly once', () => {
    // Baseline. If this drifts, everything below is measuring the wrong thing.
    test('the row count matches the number of appends, at every scale checked', () => {
        let expected = 0;
        for (const batch of [1, 9, 90, 400, 1500]) {
            seed(batch, 'count');
            expected += batch;
            expect(trueChainedCount()).toBe(expected);
        }
    });
});

describe('checkpoints still land where they landed before', () => {
    test('every checkpoint sits on an exact multiple of CHECKPOINT_EVERY', () => {
        // The boundary test is `chained % CHECKPOINT_EVERY === 0` over rows since
        // the last checkpoint. Anything that makes `chained` disagree with the
        // table shifts every boundary and stays invisible: the chain still
        // verifies, and the checkpoints simply commit to the wrong rows.
        const counts = getDb()
            .prepare('SELECT ledger_count FROM ledger_checkpoints ORDER BY seq')
            .all()
            .map((r) => r.ledger_count);

        expect(counts.length).toBeGreaterThan(0);
        for (const c of counts) expect(c % CHECKPOINT_EVERY).toBe(0);
    });

    test('there is one checkpoint per completed block of rows', () => {
        const total = trueChainedCount();
        const { n } = getDb().prepare('SELECT COUNT(*) n FROM ledger_checkpoints').get();
        expect(n).toBe(Math.floor(total / CHECKPOINT_EVERY));
    });

    test('the chain over all of it is still valid', () => {
        // The cheapest way for a performance fix to be wrong is to break the
        // thing being made fast.
        expect(verifyChain({ mode: 'full' }).valid).toBe(true);
    });
});

describe('a write that bypasses appendDecision cannot corrupt the boundary', () => {
    // THE REGRESSION TEST FOR WHAT REVIEW FOUND. The cached version failed this;
    // nothing else in the suite did, because every other assertion here passes
    // against a stale counter as happily as against a correct one.
    test('a direct DELETE does not shift the next checkpoint', () => {
        const db = getDb();

        // Get well past a checkpoint so a cached total would be large and wrong.
        seed(1500, 'bypass-a');
        expect(trueChainedCount()).toBeGreaterThanOrEqual(1500);

        // Exactly what tests/evidence_registry.test.js and two others do.
        db.exec('DELETE FROM decision_ledger');
        db.exec('DELETE FROM ledger_checkpoints');
        expect(trueChainedCount()).toBe(0);

        // 1,200 rows into an empty ledger must produce exactly one checkpoint,
        // at 1,000. The cached version produced one at 500 instead, because it
        // was still counting from before the delete.
        seed(1200, 'bypass-b');

        const counts = db
            .prepare('SELECT ledger_count FROM ledger_checkpoints ORDER BY seq')
            .all()
            .map((r) => r.ledger_count);

        expect(counts).toEqual([1000]);
        expect(trueChainedCount()).toBe(1200);
    });
});

describe('the append path holds no unbounded scan', () => {
    // The only assertion here that catches a REINTRODUCTION. The three above all
    // pass perfectly well against the O(n) version — it was correct, just
    // quadratic — so without this one the defect could come back green.
    test('appendDecision does not COUNT the ledger on every call', async () => {
        const src = await fs.readFile(new URL('../src/trust/ledgerStore.js', import.meta.url), 'utf8');

        const body = src.slice(
            src.indexOf('export function appendDecision('),
            src.indexOf('/** Rehydrate a row into the exact shape that was hashed at append time. */'),
        );
        expect(body.length).toBeGreaterThan(500);

        // Comments explain the defect at length and legitimately quote the query.
        const code = body
            .split('\n')
            .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
            .join('\n');

        expect(code).not.toMatch(/COUNT\(\*\)[\s\S]{0,120}decision_ledger/i);
        expect(code).not.toMatch(/SELECT[\s\S]{0,80}FROM decision_ledger/i);
    });

    test('the count is anchored on the last checkpoint, not on the whole table', async () => {
        // The bound is the whole point. `rowid >` uses the rowid index and reads
        // only the tail; the anchor comes from `ledger_checkpoints.ledger_rowid`,
        // reached through its `seq` primary key. Replace either with a bare
        // COUNT and the O(n) is back.
        const src = await fs.readFile(new URL('../src/trust/ledgerStore.js', import.meta.url), 'utf8');
        expect(src).toMatch(/function chainedRowsSinceCheckpoint\(db\)/);
        expect(src).toMatch(/rowid > \? AND prev_hash != \?/);
        expect(src).toMatch(/SELECT ledger_rowid FROM ledger_checkpoints ORDER BY seq DESC LIMIT 1/);
    });

    test('no cached row count survives anywhere in the module', async () => {
        // The first fix for the O(n) scan WAS a cache, and it was wrong: a cache
        // over a table other statements can write needs an invalidation path and
        // had none. A `DELETE FROM decision_ledger` followed by 500 appends
        // produced a checkpoint recording ledger_count 500 -- not a multiple of
        // CHECKPOINT_EVERY, and lower than the checkpoint before it.
        //
        // This asserts the shape that made that possible is gone, rather than
        // trusting that nobody reintroduces it for the same good reason.
        const src = await fs.readFile(new URL('../src/trust/ledgerStore.js', import.meta.url), 'utf8');
        const code = src
            .split('\n')
            .filter((l) => {
                const t = l.trim();
                return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
            })
            .join('\n');
        expect(code).not.toMatch(/_chainedCount/);
        expect(code).not.toMatch(/seedChainedCount/);
    });
});
