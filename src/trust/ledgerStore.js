/**
 * src/trust/ledgerStore.js
 * ------------------------
 * Durable, hash-chained decision ledger  — fixes assessment finding C-2.
 *
 * WHAT WAS WRONG
 * src/trust/decisionLedger.js describes itself as an "immutable, cryptographically
 * hashed decision trail" while being `this.records = []` — an in-memory array with
 * no persistence and no chaining. It is emptied on every restart and is trivially
 * mutable by any code holding the reference. A governance claim backed by that is
 * not a weak control; it is no control.
 *
 * A `decision_ledger` TABLE already exists in src/memory/db.js, and it already
 * stores a per-record `hash`. But a per-record hash on its own proves nothing:
 * it is computed from the record's own content, so anyone editing the record can
 * recompute it. What makes a log tamper-evident is that each record commits to its
 * PREDECESSOR, so altering any row invalidates every row after it.
 *
 * WHAT THIS DOES
 * Migrates the existing table in place (additive ALTER TABLE — no data loss, no
 * parallel table) to add prev_hash / trace_id / actor / payload, then chains:
 *
 * hash = SHA256( prev_hash ‖ canonical_json(record_without_hash) )
 *
 * The property delivered is **tamper-EVIDENT**, which is the honest and achievable
 * one. It is deliberately NOT called tamper-PROOF: anyone with write access to the
 * database file can still alter a row. What they cannot do is alter it without
 * breaking the chain from that point onward — which verifyChain() detects and
 * localises. Per ADR-0006 the guarantee is stated at exactly the strength it has.
 *
 * Canonical JSON (recursively sorted keys) matters: JSON.stringify follows key
 * insertion order, so two logically identical records could otherwise hash
 * differently and raise a false tamper alarm.
 */

import {
    createHash,
    generateKeyPairSync,
    createPrivateKey,
    createPublicKey,
    sign,
    verify,
} from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { getDb, initDb } from '../memory/db.js';
import { buildIdentity } from '../version.js';

const GENESIS_HASH = '0'.repeat(64);
const GENESIS_CHECKPOINT = '0'.repeat(64);

/** Chained rows between checkpoints. See ADR-0020 — a guess until measured. */
const CHECKPOINT_EVERY = 1000;

/** A full verification older than this is reported as stale, never as a pass. */
export const FULL_VERIFY_STALE_DAYS = 7;

/** Rows written before this migration have no prev_hash and cannot be chain-verified.
 * They are reported honestly as legacy rather than silently passed or falsely failed. */
const LEGACY_MARKER = 'legacy-unchained';

let _initialised = false;

// ── HOW MANY CHAINED ROWS SINCE THE LAST CHECKPOINT ──────────────────────────
// Asked of the database every time, and still bounded, because it is a different
// question from the one the code used to ask.
//
// The old query counted the WHOLE table on every append (see `appendDecision`),
// which was O(n) per decision. The first fix cached that total and incremented
// it, which was fast and WRONG: a cache over a table that anything else can
// change needs an invalidation path, and there was none. Any write that did not
// go through `appendDecision` left the counter stale, and a stale counter moves a
// checkpoint boundary. Demonstrated: a `DELETE FROM decision_ledger` (which three
// test suites do) followed by 500 appends produced a checkpoint recording
// `ledger_count` 500 — not a multiple of CHECKPOINT_EVERY, and LOWER than the
// checkpoint before it.
//
// So the cache is gone. The question is now the one the checkpoint rule actually
// means — "have CHECKPOINT_EVERY chained rows accumulated SINCE the last
// checkpoint" — anchored on `ledger_checkpoints.ledger_rowid`, which is reached
// through the `seq` primary key, and counted with `rowid >`, which uses the rowid
// index and therefore reads only the tail.
//
// That bounds the scan at CHECKPOINT_EVERY rows instead of the whole ledger, and
// it is SELF-CORRECTING: it reads the table, so it cannot drift, cannot go stale,
// and does not care whether another process or another statement wrote the rows.
// On an unbroken ledger it fires on exactly the rows the original did.
function chainedRowsSinceCheckpoint(db) {
    const anchor = db.prepare('SELECT ledger_rowid FROM ledger_checkpoints ORDER BY seq DESC LIMIT 1').get();
    // Before the first checkpoint the anchor is 0 and the scan is the whole table
    // — which is at most CHECKPOINT_EVERY rows, because that is when the first
    // checkpoint gets written.
    const since = anchor?.ledger_rowid ?? 0;
    return db
        .prepare('SELECT COUNT(*) n FROM decision_ledger WHERE rowid > ? AND prev_hash != ?')
        .get(since, LEGACY_MARKER).n;
}

export function canonicalJson(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** The exact bytes hashed for a record. ONE definition, used by both append and
 * verify — if these ever diverge, every verification silently lies. */
function hashPayload(prevHash, body) {
    return createHash('sha256')
        .update(prevHash + canonicalJson(body))
        .digest('hex');
}

function existingColumns(db, table = 'decision_ledger') {
    return new Set(
        db
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .map((r) => r.name),
    );
}

/**
 * Additive, idempotent migration of the pre-existing decision_ledger table.
 * SQLite ALTER TABLE ADD COLUMN cannot add a UNIQUE/NOT NULL-without-default
 * column, so new columns carry defaults and existing rows are marked legacy.
 */
/**
 * The gate record that a later record belongs to (`src/trust/callRecord.js`), or
 * NULL. `json_valid` first: a malformed payload would otherwise make the index
 * reject the INSERT, and an index must never be able to stop a record being kept.
 */
const GATE_RECORD = "CASE WHEN json_valid(payload) THEN json_extract(payload,'$.gateRecord') END";

/** How a call can have been stopped, whether by the gate or after it. */
const STOPPED = "('REJECTED','DENIED','REFUSED','DECLINED','NOT_RUN')";

export function initLedger() {
    if (_initialised) return;
    initDb();
    const db = getDb();

    // Table may not exist yet if db.js schema changes; create the full shape.
    db.exec(`
 CREATE TABLE IF NOT EXISTS decision_ledger (
 id TEXT PRIMARY KEY,
 timestamp TEXT NOT NULL,
 decision TEXT NOT NULL,
 reasoning TEXT,
 evidence_ids TEXT,
 policy_ids TEXT,
 trust_score REAL NOT NULL DEFAULT 1.0,
 confidence REAL NOT NULL DEFAULT 1.0,
 outcome TEXT NOT NULL DEFAULT 'PENDING',
 review_date TEXT NOT NULL,
 hash TEXT NOT NULL UNIQUE
      );
    `);

    const cols = existingColumns(db);
    const additions = [
        ['prev_hash', `TEXT NOT NULL DEFAULT '${LEGACY_MARKER}'`],
        ['trace_id', 'TEXT'],
        ['actor', 'TEXT'],
        ['payload', "TEXT NOT NULL DEFAULT '{}'"],
    ];
    for (const [name, ddl] of additions) {
        if (!cols.has(name)) db.exec(`ALTER TABLE decision_ledger ADD COLUMN ${name} ${ddl};`);
    }

    db.exec(`
 CREATE INDEX IF NOT EXISTS idx_ledger_trace ON decision_ledger(trace_id);
 CREATE INDEX IF NOT EXISTS idx_ledger_time ON decision_ledger(timestamp);
 CREATE INDEX IF NOT EXISTS idx_ledger_gate_record ON decision_ledger(${GATE_RECORD});
    `);

    // ── CHECKPOINTS (ADR-0020) ──────────────────────────────────────────────
    // A SEPARATE TABLE, and that is the load-bearing decision rather than an
    // organisational preference. Adding a checkpoint column to decision_ledger
    // would change what `rowToBody()` returns for every historical row, so the
    // bytes each was hashed over would no longer be reproducible and
    // verifyChain() would report tampering across the entire existing ledger —
    // the mistake ADR-0016 caught before it shipped, applied here in advance.
    //
    // Checkpoints chain to each other for the same reason records do: without
    // it, a checkpoint could be removed or reordered undetected, and a stale
    // checkpoint would still look authoritative.
    db.exec(`
 CREATE TABLE IF NOT EXISTS ledger_checkpoints (
 seq INTEGER PRIMARY KEY,
 created_at TEXT NOT NULL,
 ledger_rowid INTEGER NOT NULL,
 ledger_count INTEGER NOT NULL,
 ledger_hash TEXT NOT NULL,
 prev_checkpoint_hash TEXT NOT NULL,
 hash TEXT NOT NULL UNIQUE,
 signature TEXT,
 signed_by TEXT
      );
 CREATE TABLE IF NOT EXISTS ledger_verifications (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 ran_at TEXT NOT NULL,
 scope TEXT NOT NULL,
 valid INTEGER NOT NULL,
 rows_verified INTEGER NOT NULL,
 reason TEXT
      );
    `);

    // ── ANCHOR (ADR-0020 §5, R4) ────────────────────────────────────────────
    // Added 2026-08-22. The ADR designed this column and then shipped without it,
    // recording the reason: "External timestamp anchoring is not implemented, so
    // the column would have been an empty promise in the schema." It is added now
    // because the feature it was waiting for exists.
    //
    // ── WHY IT IS OUTSIDE THE HASHED BODY ───────────────────────────────────
    // `checkpointBody()` lists its fields explicitly and `anchor` is not among
    // them. That is not an oversight, it is the only order the operation can
    // happen in: an anchor is a third party's attestation OVER the checkpoint
    // hash, so the hash must exist before the anchor can be requested. Including
    // it would be a circular definition.
    //
    // The consequence is stated rather than hidden: **the anchor is not covered
    // by the checkpoint's own signature.** It carries its own integrity — an
    // RFC 3161 token is signed by the timestamp authority over the hash it
    // attests — and `verifyChain` does not and must not treat its presence as
    // evidence of anything. See src/trust/ledgerAnchor.js.
    //
    // It is also the only mutable field on this table. Everything else is written
    // once at insert; the anchor arrives afterwards, by `setCheckpointAnchor`,
    // which refuses to overwrite one that is already there.
    const cpCols = existingColumns(db, 'ledger_checkpoints');
    if (!cpCols.has('anchor')) {
        db.exec('ALTER TABLE ledger_checkpoints ADD COLUMN anchor TEXT;');
    }

    _initialised = true;
}

/* ── LEDGER SIGNING KEY ──────────────────────────────────────────────────────
 *
 * Separate from the licence issuer key and from the release signing key: one
 * compromise must not forge licences, releases AND audit history.
 *
 * Stated plainly, because it would otherwise be an overclaim: a key stored on
 * the same machine as the database it protects adds nothing against an attacker
 * who already has host write access — they can rewrite rows and re-sign the
 * checkpoints that bless them. What it does defend is the narrower and real
 * case of a database altered without access to the key: a tampered backup, a
 * copied file, a restored snapshot. The guarantee remains tamper-EVIDENT.
 *
 * Absence is never fatal and never silent. An unsigned checkpoint is recorded
 * as unsigned and reported as unsigned.
 */
function ledgerKeyPath() {
    if (process.env.CAIRN_LEDGER_KEY) return process.env.CAIRN_LEDGER_KEY;
    return nodePath.join(os.homedir(), '.cairn', 'ledger-signing-key.pem');
}

function loadOrCreateLedgerKey() {
    const keyPath = ledgerKeyPath();
    try {
        return createPrivateKey(fsSync.readFileSync(keyPath, 'utf8'));
    } catch {
        /* fall through to generation */
    }
    try {
        const { privateKey } = generateKeyPairSync('ed25519');
        const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
        fsSync.mkdirSync(nodePath.dirname(keyPath), { recursive: true });
        fsSync.writeFileSync(keyPath, pem, { mode: 0o600 });
        return privateKey;
    } catch {
        // A read-only home, a locked-down service account, a container without a
        // writable HOME. Checkpoints still chain; they are simply unsigned, and
        // every surface says so rather than implying a signature exists.
        return null;
    }
}

/** SPKI fingerprint of the ledger key, or null when there is no key. */
export function ledgerKeyFingerprint() {
    const key = loadOrCreateLedgerKey();
    if (!key) return null;
    const pub = createPublicKey(key);
    return createHash('sha256')
        .update(pub.export({ type: 'spki', format: 'der' }))
        .digest('hex');
}

/** Hash of the most recent CHAINED record, or genesis when there is none.
 * rowid gives insertion order without needing an AUTOINCREMENT column. */
export function getHeadHash() {
    initLedger();
    const row = getDb()
        .prepare(`SELECT hash FROM decision_ledger WHERE prev_hash != ? ORDER BY rowid DESC LIMIT 1`)
        .get(LEGACY_MARKER);
    return row?.hash || GENESIS_HASH;
}

/**
 * Append a decision. Returns the persisted record including its chain hash.
 *
 * Append is the ONLY mutation exposed. There is deliberately no update() and no
 * delete() — an append-only store offering an edit method is just a table.
 */
export function appendDecision({
    id,
    traceId = null,
    actor = null,
    decision,
    outcome = 'PENDING',
    reasoning = '',
    policyIds = [],
    evidenceIds = [],
    payload = {},
    trustScore = 1.0,
    confidence = 1.0,
} = {}) {
    if (!decision || typeof decision !== 'string') {
        throw new Error('[Ledger] appendDecision requires a non-empty "decision" string.');
    }
    initLedger();

    const prevHash = getHeadHash();
    const timestamp = new Date().toISOString();

    // ── WHICH BUILD PRODUCED THIS RECORD ────────────────────────────────────
    // An audit record that cannot name the software that wrote it is weak
    // evidence: a reviewer asking "which version had the defect" has no way to
    // answer, and CAIRN sells its ledger as the artefact you hand to a third
    // party. Stamped into `payload` rather than into a new column deliberately —
    // payload is already inside the hashed body, so the identity is chain-
    // protected without a schema migration on a store that must stay readable
    // across versions.
    //
    // `cairnBuild` is reserved. A caller-supplied key of that name is overwritten
    // rather than merged, because a record that could lie about its own
    // provenance is worse than one that omits it.
    const stampedPayload = { ...payload, cairnBuild: buildIdentity() };

    // Hashed body excludes `hash` (self-reference impossible) and rowid.
    const body = {
        id: id || null,
        timestamp,
        traceId,
        actor,
        decision,
        outcome,
        reasoning,
        policyIds,
        evidenceIds,
        payload: stampedPayload,
        trustScore,
        confidence,
    };
    body.id = id || `dec-${hashPayload(prevHash, body).slice(0, 16)}`;

    const hash = hashPayload(prevHash, body);
    const reviewDate = new Date(Date.now() + 180 * 86400000).toISOString();

    getDb()
        .prepare(
            `
 INSERT INTO decision_ledger
          (id, timestamp, decision, reasoning, evidence_ids, policy_ids,
 trust_score, confidence, outcome, review_date, hash,
 prev_hash, trace_id, actor, payload)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `,
        )
        .run(
            body.id,
            timestamp,
            decision,
            reasoning,
            JSON.stringify(evidenceIds),
            JSON.stringify(policyIds),
            trustScore,
            confidence,
            outcome,
            reviewDate,
            hash,
            prevHash,
            traceId,
            actor,
            // The stamped payload, not the caller's. Writing the unstamped one
            // here would make the stored row disagree with the hash computed over
            // the stamped body, and every integrity check would then report
            // tampering on records nobody touched.
            JSON.stringify(stampedPayload),
        );

    // ── PERIODIC CHECKPOINT ─────────────────────────────────────────────────
    // Every CHECKPOINT_EVERY chained rows, verify the segment written since the
    // last checkpoint and commit to it. Verifying first is not optional: a
    // checkpoint asserts the chain was intact up to that point, and writing one
    // without checking would be manufacturing the very assertion the ledger
    // exists to earn.
    //
    // The work is bounded — at most CHECKPOINT_EVERY rows, once per
    // CHECKPOINT_EVERY appends, so amortised O(1) per append. It deliberately
    // cannot see a break that predates the previous checkpoint; that is what the
    // scheduled full verification is for, and why its age is reported.
    //
    // ── THE COUNT THAT DECIDED THIS WAS NOT BOUNDED ────────────────────
    // Until 2026-08-22 the boundary was found with
    //
    //     SELECT COUNT(*) FROM decision_ledger WHERE prev_hash != ?
    //
    // on EVERY append. `prev_hash` carries no index and the predicate is an
    // inequality, so that is a full table scan per decision: O(n) per append and
    // O(n**2) over the life of a ledger that, being append-only, only grows.
    //
    // The paragraph above was right about the checkpoint work and said nothing
    // about the count that gates it — the expensive-looking thing was reasoned
    // about and the cheap-looking one beside it was not. Measured on this host
    // (ROADMAP-V3 R3, docs/GATE-PERFORMANCE.md):
    //
    //     rows in ledger        0     1,000    4,000    8,000   16,000
    //     COUNT(*) p50 ms      —     0.037    0.142    1.901    4.094
    //     append   p50 ms   0.096     0.130    1.561    3.283        —
    //
    // So a node that had recorded 8,000 decisions paid ~34x per decision what a
    // fresh one paid, for arithmetic. `getHeadHash()` was measured beside it and
    // is FLAT at 0.006 ms — the hash chain was never the cost.
    //
    // `chainedRowsSinceCheckpoint` reads the tail of the table rather than all of
    // it, so the cost is bounded by CHECKPOINT_EVERY and does not grow with the
    // ledger. It holds no state, so there is nothing to invalidate.
    //
    // The boundary test is unchanged — it is the QUANTITY that changed, from a
    // running total to rows-since-checkpoint. That difference is what makes the
    // scan bounded, and keeping the modulus is what keeps the retry bounded too.
    //
    // `>=` was tried and rejected here. It recovers from a missed checkpoint on
    // the very next append, which sounds better and is not: when a checkpoint
    // cannot land — an incremental verification that keeps failing, i.e. a
    // tampered chain — `>=` re-runs `verifyChain` on EVERY append over a segment
    // that grows without bound. That turns a compromised ledger into an
    // unusable one.
    //
    // With the modulus, a missed checkpoint retries CHECKPOINT_EVERY rows later
    // and keeps retrying at each multiple. Verified: remove a written checkpoint
    // and the next one lands at 2000, recording 2000.
    //
    // That recovery behaviour is the SAME as the original's, not better than it —
    // an earlier draft of this comment claimed otherwise and was wrong. The
    // original counted the whole table, so it also fired again at the next
    // multiple. What changed is the COST of asking (bounded, not O(n)) and the
    // absence of any cached state to go stale.
    try {
        const chained = chainedRowsSinceCheckpoint(getDb());
        if (chained > 0 && chained % CHECKPOINT_EVERY === 0) {
            const segment = verifyChain({ mode: 'incremental' });
            if (segment.valid) writeCheckpoint({ verifiedUpToHere: true });
        }
    } catch (e) {
        // Checkpointing is an optimisation for verification cost. It must never
        // be able to fail an append — losing a decision record to protect a
        // performance feature would be the wrong trade in every direction.
        console.error('[Ledger] checkpoint skipped:', e.message);
    }

    return { ...body, prevHash, hash };
}

/** Rehydrate a row into the exact shape that was hashed at append time. */
function rowToBody(row) {
    return {
        id: row.id,
        timestamp: row.timestamp,
        traceId: row.trace_id ?? null,
        actor: row.actor ?? null,
        decision: row.decision,
        outcome: row.outcome,
        reasoning: row.reasoning ?? '',
        policyIds: JSON.parse(row.policy_ids || '[]'),
        evidenceIds: JSON.parse(row.evidence_ids || '[]'),
        payload: JSON.parse(row.payload || '{}'),
        trustScore: row.trust_score,
        confidence: row.confidence,
    };
}

/** The bytes a checkpoint commits to. One definition, used to write and to verify. */
function checkpointBody(cp) {
    return {
        seq: cp.seq,
        createdAt: cp.created_at ?? cp.createdAt,
        ledgerRowid: cp.ledger_rowid ?? cp.ledgerRowid,
        ledgerCount: cp.ledger_count ?? cp.ledgerCount,
        ledgerHash: cp.ledger_hash ?? cp.ledgerHash,
    };
}

function hashCheckpoint(prevCheckpointHash, body) {
    return createHash('sha256')
        .update(prevCheckpointHash + canonicalJson(body))
        .digest('hex');
}

/**
 * Attach an external attestation to a checkpoint that already exists.
 *
 * ── THE ONLY MUTATION ON THIS TABLE, AND WHY IT IS ALLOWED ──────────────────
 * Everything else about a checkpoint is written once. The anchor cannot be,
 * because it is a third party's statement ABOUT the checkpoint hash: the hash has
 * to exist before anyone can attest to it. That is an ordering constraint, not a
 * relaxation of the append-only rule.
 *
 * Three properties keep it from becoming one:
 *
 *   1. **It refuses to overwrite.** An anchor already present is evidence. A
 *      second call with a different token would replace one attestation with
 *      another and leave no trace that the first existed, which is precisely the
 *      shape this store exists to prevent.
 *   2. **It is outside the checkpoint's signature**, and `verifyChain` treats it
 *      as no evidence at all. An anchor carries its own integrity or it carries
 *      none; it can never make a checkpoint look more verified than it is.
 *   3. **It must be bound to THIS checkpoint.** The envelope's `messageImprint`
 *      has to equal the checkpoint hash, checked here rather than trusted, so an
 *      anchor for one checkpoint cannot be filed against another.
 */
export function setCheckpointAnchor(seq, anchor) {
    initLedger();
    const db = getDb();

    const row = db.prepare('SELECT seq, hash, anchor FROM ledger_checkpoints WHERE seq = ?').get(seq);
    if (!row) throw new Error(`[Ledger] no checkpoint with seq ${seq}.`);
    if (row.anchor) {
        throw new Error(
            `[Ledger] checkpoint ${seq} is already anchored. An anchor is evidence and is never replaced.`,
        );
    }
    if (!anchor || typeof anchor !== 'object') {
        throw new Error('[Ledger] an anchor must be an object.');
    }
    if (String(anchor.messageImprint || '').toLowerCase() !== String(row.hash).toLowerCase()) {
        throw new Error(
            `[Ledger] anchor does not attest checkpoint ${seq}: it names ${anchor.messageImprint}, the checkpoint hash is ${row.hash}.`,
        );
    }

    db.prepare('UPDATE ledger_checkpoints SET anchor = ? WHERE seq = ?').run(JSON.stringify(anchor), seq);
    return { seq, anchored: true };
}

/** Checkpoints with no external attestation yet, oldest first. */
export function unanchoredCheckpoints({ limit = 50 } = {}) {
    initLedger();
    return getDb()
        .prepare(
            'SELECT seq, hash, created_at, ledger_count FROM ledger_checkpoints WHERE anchor IS NULL ORDER BY seq ASC LIMIT ?',
        )
        .all(limit);
}

/**
 * How much of the ledger carries third-party attestation.
 *
 * Reports coverage rather than a boolean, because "anchored" is not a property
 * the ledger has or lacks — it is a property of each checkpoint, and a partially
 * anchored ledger is the normal state. A summary that flattened this to
 * `anchored: true` would let one token stand for a whole history.
 */
export function anchorCoverage() {
    initLedger();
    const db = getDb();
    const { total, anchored } = db
        .prepare('SELECT COUNT(*) total, COUNT(anchor) anchored FROM ledger_checkpoints')
        .get();

    const oldest = db
        .prepare(
            'SELECT seq, anchor FROM ledger_checkpoints WHERE anchor IS NOT NULL ORDER BY seq ASC LIMIT 1',
        )
        .get();
    const newest = db
        .prepare(
            'SELECT seq, anchor FROM ledger_checkpoints WHERE anchor IS NOT NULL ORDER BY seq DESC LIMIT 1',
        )
        .get();

    const parse = (r) => {
        if (!r?.anchor) return null;
        try {
            const a = JSON.parse(r.anchor);
            return { seq: r.seq, authority: a.authority ?? null, type: a.type ?? null };
        } catch {
            return { seq: r.seq, authority: null, type: 'unparseable' };
        }
    };

    return {
        checkpoints: total,
        anchored,
        unanchored: total - anchored,
        // Never "verified". CAIRN does not verify these; see ledgerAnchor.js.
        stored: anchored,
        oldestAnchored: parse(oldest),
        newestAnchored: parse(newest),
    };
}

/** The anchor envelope on a checkpoint, or null. Parsed, never re-encoded. */
export function getCheckpointAnchor(seq) {
    initLedger();
    const row = getDb().prepare('SELECT anchor FROM ledger_checkpoints WHERE seq = ?').get(seq);
    if (!row?.anchor) return null;
    try {
        return JSON.parse(row.anchor);
    } catch {
        // Stored bytes that will not parse are a fact about the store, reported
        // rather than swallowed into a null that reads as "not anchored".
        return { type: 'unparseable', raw: row.anchor };
    }
}

/** Most recent checkpoint, or null. */
export function getLatestCheckpoint() {
    initLedger();
    return getDb().prepare('SELECT * FROM ledger_checkpoints ORDER BY seq DESC LIMIT 1').get() || null;
}

/**
 * Write a checkpoint over the current chain head.
 *
 * Called opportunistically from appendDecision every CHECKPOINT_EVERY chained
 * rows, and directly by a full verification that has just proved the chain.
 * A checkpoint asserts "the chain was intact up to here", so writing one over a
 * chain nobody has verified would be asserting exactly what ADR-0020 forbids —
 * hence `verifiedUpToHere` is required rather than assumed.
 */
export function writeCheckpoint({ verifiedUpToHere = false } = {}) {
    initLedger();
    if (!verifiedUpToHere) {
        throw new Error(
            '[Ledger] refusing to write a checkpoint over an unverified chain. A checkpoint is an assertion that the chain was intact up to that point.',
        );
    }
    const db = getDb();
    const head = db
        .prepare(
            `SELECT rowid AS rid, hash FROM decision_ledger WHERE prev_hash != ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(LEGACY_MARKER);
    if (!head) return null;

    const count = db
        .prepare('SELECT COUNT(*) n FROM decision_ledger WHERE prev_hash != ?')
        .get(LEGACY_MARKER).n;

    const prev = getLatestCheckpoint();
    const body = {
        seq: (prev?.seq ?? 0) + 1,
        createdAt: new Date().toISOString(),
        ledgerRowid: head.rid,
        ledgerCount: count,
        ledgerHash: head.hash,
    };
    const prevHash = prev?.hash || GENESIS_CHECKPOINT;
    const hash = hashCheckpoint(prevHash, body);

    let signature = null;
    let signedBy = null;
    const key = loadOrCreateLedgerKey();
    if (key) {
        try {
            signature = sign(null, Buffer.from(hash, 'utf8'), key).toString('base64');
            signedBy = ledgerKeyFingerprint();
        } catch {
            signature = null;
        }
    }

    db.prepare(
        `INSERT INTO ledger_checkpoints
         (seq, created_at, ledger_rowid, ledger_count, ledger_hash, prev_checkpoint_hash, hash, signature, signed_by)
         VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
        body.seq,
        body.createdAt,
        body.ledgerRowid,
        body.ledgerCount,
        body.ledgerHash,
        prevHash,
        hash,
        signature,
        signedBy,
    );

    return { ...body, prevCheckpointHash: prevHash, hash, signed: Boolean(signature) };
}

/**
 * Is a checkpoint trustworthy enough to start verification from?
 *
 * Trusting a checkpoint means CHECKING it, not reading it. Three conditions, and
 * the third is the one that stops a checkpoint vouching for a chain it does not
 * match.
 */
function checkCheckpoint(cp, db) {
    const prev = db.prepare('SELECT hash FROM ledger_checkpoints WHERE seq = ?').get(cp.seq - 1);
    const expectedPrev = prev?.hash || GENESIS_CHECKPOINT;

    if (cp.prev_checkpoint_hash !== expectedPrev) {
        return { ok: false, reason: `checkpoint ${cp.seq} does not chain to its predecessor` };
    }
    if (hashCheckpoint(cp.prev_checkpoint_hash, checkpointBody(cp)) !== cp.hash) {
        return { ok: false, reason: `checkpoint ${cp.seq} content does not match its stored hash` };
    }
    const row = db.prepare('SELECT hash FROM decision_ledger WHERE rowid = ?').get(cp.ledger_rowid);
    if (!row || row.hash !== cp.ledger_hash) {
        return {
            ok: false,
            reason: `checkpoint ${cp.seq} names a chain head that no longer matches the ledger`,
        };
    }

    // Signature is checked when present. Its ABSENCE is reported, not treated as
    // a failure — an unsigned checkpoint is weaker, not invalid, and refusing it
    // would make a read-only home directory look like tampering.
    let signatureState = 'unsigned';
    if (cp.signature) {
        try {
            const key = loadOrCreateLedgerKey();
            const pub = key ? createPublicKey(key) : null;
            signatureState =
                pub && verify(null, Buffer.from(cp.hash, 'utf8'), pub, Buffer.from(cp.signature, 'base64'))
                    ? 'valid'
                    : 'invalid';
        } catch {
            signatureState = 'unverifiable';
        }
    }
    if (signatureState === 'invalid') {
        return { ok: false, reason: `checkpoint ${cp.seq} carries a signature that does not verify` };
    }

    return { ok: true, signatureState };
}

/** When a full verification last ran, and whether that was recently enough. */
export function lastFullVerification() {
    initLedger();
    const row = getDb()
        .prepare(`SELECT * FROM ledger_verifications WHERE scope = 'full' ORDER BY id DESC LIMIT 1`)
        .get();
    if (!row) return { ranAt: null, ageDays: null, stale: true, valid: null };
    const ageDays = (Date.now() - new Date(row.ran_at).getTime()) / 86400000;
    return {
        ranAt: row.ran_at,
        ageDays: +ageDays.toFixed(2),
        stale: ageDays > FULL_VERIFY_STALE_DAYS,
        valid: Boolean(row.valid),
    };
}

function recordVerification({ scope, valid, rowsVerified, reason }) {
    try {
        getDb()
            .prepare(
                `INSERT INTO ledger_verifications (ran_at, scope, valid, rows_verified, reason) VALUES (?,?,?,?,?)`,
            )
            .run(new Date().toISOString(), scope, valid ? 1 : 0, rowsVerified, reason || null);
    } catch {
        /* recording a verification must never break the verification */
    }
}

/**
 * Walk the chain and report the FIRST divergence.
 *
 * ── SCOPE IS NOT OPTIONAL (ADR-0020) ────────────────────────────────────────
 * This used to walk from genesis every time, which is correct and O(n): 632 rows
 * in 19ms, ~3s at 100k, ~30s at 1M. The evidence card calls it on every load, and
 * v3.0 makes CAIRN the gate for every tool call from every agent.
 *
 * So there are two modes — and the danger in adding the fast one is not
 * performance, it is that a fast pass could be reported as a full one. Consider a
 * row altered at position 50 with a checkpoint at row 1000: incremental
 * verification starts at 1000, finds everything after it consistent, and returns
 * valid FOREVER. It never looks at row 50 again.
 *
 * A verifier returning a bare `valid: true` over a range it did not examine would
 * be committing the §1 error inside the component whose entire job is detecting
 * it. Therefore every result carries `scope`, `rowsVerified`, what was TRUSTED
 * rather than derived, and the age of the last full verification — and callers
 * render it.
 *
 * @param {{mode?: 'full'|'incremental'}} [opts]
 */
export function verifyChain({ mode = 'full' } = {}) {
    initLedger();
    const db = getDb();

    const legacyCount = db
        .prepare('SELECT COUNT(*) n FROM decision_ledger WHERE prev_hash = ?')
        .get(LEGACY_MARKER).n;
    const totalChained = db
        .prepare('SELECT COUNT(*) n FROM decision_ledger WHERE prev_hash != ?')
        .get(LEGACY_MARKER).n;

    let startRowid = 0;
    let expectedPrev = GENESIS_HASH;
    let verifiedBefore = 0;
    const checkpointsTrusted = [];
    let scope = 'full';
    let checkpointNote = null;

    if (mode === 'incremental') {
        const cp = getLatestCheckpoint();
        if (cp) {
            const check = checkCheckpoint(cp, db);
            if (check.ok) {
                startRowid = cp.ledger_rowid;
                expectedPrev = cp.ledger_hash;
                verifiedBefore = cp.ledger_count;
                checkpointsTrusted.push({ seq: cp.seq, signature: check.signatureState });
                scope = 'since-checkpoint';
            } else {
                // An unverifiable checkpoint is a reason to do MORE work, not to
                // refuse to answer. Falls back to full and says why — in its own
                // field rather than only in the prose reason, because the reason
                // is replaced wholesale when a break is found, and "we fell back"
                // would then be lost exactly when it is most informative.
                checkpointNote = `Fell back to full verification: ${check.reason}.`;
            }
        }
    }

    const rows = db
        .prepare('SELECT * FROM decision_ledger WHERE prev_hash != ? AND rowid > ? ORDER BY rowid ASC')
        .all(LEGACY_MARKER, startRowid);

    const finish = (extra) => {
        const last = lastFullVerification();
        const result = {
            legacyCount,
            length: totalChained,
            scope,
            verifiedFromRowid: startRowid,
            rowsVerified: rows.length,
            rowsTrustedViaCheckpoint: verifiedBefore,
            checkpointsTrusted,
            checkpointFallback: checkpointNote,
            lastFullVerification: last.ranAt,
            lastFullVerificationAgeDays: last.ageDays,
            fullVerificationStale: scope === 'full' ? false : last.stale,
            ...extra,
        };
        recordVerification({
            scope,
            valid: result.valid,
            rowsVerified: rows.length,
            reason: result.reason,
        });
        return result;
    };

    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];

        if (row.prev_hash !== expectedPrev) {
            return finish({
                valid: false,
                brokenAt: verifiedBefore + i + 1,
                reason: `Record ${row.id} declares prev_hash ${row.prev_hash.slice(0, 12)}… but the preceding record hashes to ${expectedPrev.slice(0, 12)}… — a record was inserted, removed or reordered.`,
            });
        }

        if (hashPayload(row.prev_hash, rowToBody(row)) !== row.hash) {
            return finish({
                valid: false,
                brokenAt: verifiedBefore + i + 1,
                reason: `Record ${row.id} content does not match its stored hash — the row was modified after it was written.`,
            });
        }

        expectedPrev = row.hash;
    }

    const notes = [];
    if (checkpointNote) notes.push(checkpointNote);
    if (legacyCount) {
        notes.push(
            `${legacyCount} pre-migration record(s) present; these predate chaining and cannot be verified.`,
        );
    }
    if (scope === 'since-checkpoint') {
        notes.push(
            `${verifiedBefore} earlier record(s) were accepted on the authority of checkpoint ${checkpointsTrusted[0].seq} rather than re-verified.`,
        );
    }

    return finish({ valid: true, brokenAt: null, reason: notes.length ? notes.join(' ') : null });
}

/**
 * Verify from genesis and, if intact, checkpoint the result.
 *
 * This is the operation that makes incremental verification meaningful: without
 * it running periodically, "intact since checkpoint 47" hides everything before
 * checkpoint 47 indefinitely.
 */
export function runFullVerification() {
    const result = verifyChain({ mode: 'full' });
    if (result.valid && result.length > 0) {
        try {
            writeCheckpoint({ verifiedUpToHere: true });
        } catch {
            /* a checkpoint failing must not turn a good verification into a bad one */
        }
    }
    return result;
}

/**
 * Does this one record still match its own hash? Says nothing about its
 * neighbours: that is `verifyChain`. Uses the one definition of the hashed bytes.
 * `null` for a record from before chaining, which has no hash to match.
 */
export function recordMatchesItsHash(record) {
    const { hash, prevHash, ...body } = record;
    if (!prevHash || prevHash === LEGACY_MARKER) return null;
    return hashPayload(prevHash, body) === hash;
}

export function getDecision(id) {
    initLedger();
    const row = getDb().prepare('SELECT * FROM decision_ledger WHERE id = ?').get(id);
    return row ? { ...rowToBody(row), prevHash: row.prev_hash, hash: row.hash } : null;
}

export function listDecisions({ traceId = null, outcome = null, limit = 100 } = {}) {
    initLedger();
    const where = [];
    const params = [];
    if (traceId) {
        where.push('trace_id = ?');
        params.push(traceId);
    }
    if (outcome) {
        where.push('outcome = ?');
        params.push(outcome);
    }
    const sql = `SELECT * FROM decision_ledger ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY rowid DESC LIMIT ?`;
    params.push(Math.min(Math.max(parseInt(limit) || 100, 1), 1000));
    return getDb()
        .prepare(sql)
        .all(...params)
        .map((r) => ({ ...rowToBody(r), prevHash: r.prev_hash, hash: r.hash }));
}

/**
 * One page of the whole ledger, newest first, across every conversation.
 *
 * An entry is a call or an event. The records that say what became of a call come
 * back WITH it, in `after`, and not as entries of their own: three rows for one
 * call would bury the one a reader is looking for.
 *
 * Pages by rowid and not by offset: records are appended while somebody reads,
 * and an offset would then show one twice. `total`, `entries` and `matching` come
 * back together so a filtered page cannot be read as the whole record.
 */
export function browseDecisions({ before = null, limit = 50, show = 'all', q = '' } = {}) {
    initLedger();
    const where = [`${GATE_RECORD} IS NULL`];
    const params = [];
    if (show === 'refused') {
        where.push(
            `(outcome IN ${STOPPED} OR id IN (SELECT ${GATE_RECORD} FROM decision_ledger
              WHERE ${GATE_RECORD} IS NOT NULL AND outcome IN ${STOPPED}))`,
        );
    } else if (show === 'high-risk') {
        where.push("json_valid(payload) AND json_extract(payload,'$.risk') IN ('HIGH','CRITICAL')");
    } else if (show === 'gaps') where.push("outcome = 'NOT_OBSERVED'");
    else if (show !== 'all') throw new Error(`"${show}" is not a filter this knows`);
    const text = String(q || '').trim();
    if (text) {
        const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
        where.push(
            "(decision LIKE ? ESCAPE '\\' OR reasoning LIKE ? ESCAPE '\\' OR actor LIKE ? ESCAPE '\\' OR id = ?)",
        );
        params.push(like, like, like, text);
    }
    const from = before === null ? null : Number(before);
    if (from !== null && !Number.isSafeInteger(from)) throw new Error('"before" is not a record position');
    const size = Math.min(Math.max(parseInt(limit) || 50, 1), 200);

    const db = getDb();
    const count = (clause, args = []) =>
        db.prepare(`SELECT COUNT(*) n FROM decision_ledger ${clause}`).get(...args).n;
    const rows = db
        .prepare(
            `SELECT rowid AS position, * FROM decision_ledger
             WHERE ${[...where, ...(from === null ? [] : ['rowid < ?'])].join(' AND ')}
             ORDER BY rowid DESC LIMIT ?`,
        )
        .all(...params, ...(from === null ? [] : [from]), size + 1);
    const page = rows.slice(0, size);
    const withHashes = (r) => ({ ...rowToBody(r), prevHash: r.prev_hash, hash: r.hash });
    const later = db.prepare(
        `SELECT * FROM decision_ledger WHERE ${GATE_RECORD} = ? ORDER BY rowid ASC LIMIT 20`,
    );
    return {
        total: count(''),
        entries: count(`WHERE ${GATE_RECORD} IS NULL`),
        matching: count(`WHERE ${where.join(' AND ')}`, params),
        records: page.map((r) => ({
            position: r.position,
            record: withHashes(r),
            after: later.all(r.id).map(withHashes),
        })),
        older: rows.length > size ? page.at(-1).position : null,
    };
}

/** Full trace for one request: every decision, oldest first. */
export function getTrace(traceId) {
    initLedger();
    return getDb()
        .prepare('SELECT * FROM decision_ledger WHERE trace_id = ? ORDER BY rowid ASC')
        .all(traceId)
        .map((r) => ({ ...rowToBody(r), prevHash: r.prev_hash, hash: r.hash }));
}

export const LEDGER_GENESIS_HASH = GENESIS_HASH;
export const LEDGER_LEGACY_MARKER = LEGACY_MARKER;
