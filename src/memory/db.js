/**
 * db.js
 * -----
 * CAIRN Memory Fabric — SQLite layer.
 * Uses the built-in `node:sqlite` module (Node 22 LTS+).
 * Opens vault/memory.db, runs migrations, and exposes all low-level
 * DB operations used by the episodic, semantic, and graph layers.
 *
 * No npm dependencies. No native compilation. No ABI issues.
 */

let DatabaseSync;
let sqliteLoadError = null;

try {
    const sqliteMod = await import('node:sqlite');
    DatabaseSync = sqliteMod.DatabaseSync || sqliteMod.default?.DatabaseSync;
} catch (e) {
    sqliteLoadError = e;
}

// Jest's ESM VM context does not expose every Node built-in to dynamic import(),
// so `import('node:sqlite')` can fail inside the test runner on a Node version
// where the module is perfectly available. createRequire bypasses the VM module
// registry and reaches the real built-in.
//
// This is NOT the silent fallback that H-8 removed: it is a second way of loading
// THE SAME real SQLite implementation, not a fake one. If it also fails we still
// refuse to start.
if (typeof DatabaseSync !== 'function') {
    try {
        const { createRequire } = await import('node:module');
        const req = createRequire(import.meta.url);
        const sqliteMod = req('node:sqlite');
        DatabaseSync = sqliteMod.DatabaseSync || sqliteMod.default?.DatabaseSync;
    } catch (e) {
        sqliteLoadError = sqliteLoadError || e;
    }
}

// ── NO SILENT FALLBACK (assessment finding H-8) ──────────────────────────────
// There was previously an in-memory surrogate here whose prepare() returned
// `run: () => ({changes: 1})`, `get: () => null`, `all: () => []`. If node:sqlite
// was unavailable for any reason, every memory write reported success, every read
// returned empty, and the product carried on claiming "Persistent Local Memory"
// and "I will remember that forever" while storing nothing at all.
//
// That is the worst available failure mode: not an outage, which is visible, but
// a convincing imitation of working software. The user has no way to discover it
// until they rely on a memory that was never saved.
//
// Memory is load-bearing for CAIRN, so its absence is a startup failure, not a
// degraded mode. Fail loudly, name the cause, and state the remedy.
if (typeof DatabaseSync !== 'function') {
    // Diagnose before advising. The first version of this guard told the user to
    // "install Node 22 or newer" regardless of what they were running — so a user
    // on Node 24, where node:sqlite is present and fine, was handed advice that
    // was confidently wrong and could not possibly help. Stating a cause you have
    // not established is the exact failure this codebase exists to avoid, and it
    // is no more acceptable in an error message than in a verification result.
    const major = Number(process.versions.node.split('.')[0]);
    const cause =
        major < 22
            ? `Node ${process.version} is too old — node:sqlite requires Node 22 LTS or newer. Upgrade Node.`
            : `Node ${process.version} should provide node:sqlite, so this is an environment problem rather than a version one. ` +
              `Loading failed with: ${sqliteLoadError?.message || 'unknown error'}. ` +
              `If this is a test runner, the built-in may not be reachable from its module sandbox.`;

    throw new Error(
        '[CAIRN] FATAL: node:sqlite is unavailable, so the Memory Fabric cannot start.\n' +
            `  ${cause}\n` +
            ' CAIRN will not run with a non-functional memory layer, because doing so would\n' +
            ' silently discard every episode, knowledge note and decision while continuing to\n' +
            ' report success. Install Node 22+ and restart.',
    );
}
import { randomUUID } from 'node:crypto';
import path from 'path';
import fs from 'fs/promises';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';

const DB_PATH = path.join(VAULT_DIR, 'memory.db');

/** Singleton DB handle — opened once, reused everywhere. */
let _db = null;

// ── Schema ────────────────────────────────────────────────────────────────────

const SCHEMA = `
-- Projects: first-class citizens that episodes, knowledge, and entities belong to
CREATE TABLE IF NOT EXISTS projects (
 id TEXT PRIMARY KEY,
 name TEXT NOT NULL UNIQUE,
 summary TEXT,
 status TEXT NOT NULL DEFAULT 'active',
 last_updated TEXT NOT NULL
);

-- Episodes: time-stamped events with memory scoring metadata
CREATE TABLE IF NOT EXISTS episodes (
 id TEXT PRIMARY KEY,
 date TEXT NOT NULL,
 summary TEXT NOT NULL,
 project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
 task TEXT,
 result TEXT,
 importance INTEGER NOT NULL DEFAULT 5,
 recency_score REAL NOT NULL DEFAULT 1.0,
 confidence REAL NOT NULL DEFAULT 1.0,
 frequency INTEGER NOT NULL DEFAULT 1,
 archived INTEGER NOT NULL DEFAULT 0
);

-- Normalised tags (no comma strings)
CREATE TABLE IF NOT EXISTS episode_tags (
 episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
 tag TEXT NOT NULL,
 PRIMARY KEY (episode_id, tag)
);

-- FTS5 standalone (own index copy — no 'content=' to avoid external-content rebuild issues)
-- Triggers keep the FTS index in sync with the episodes table.
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
 episode_id UNINDEXED,
 summary, task, result, project_id
);

-- Sync triggers for episodes_fts
CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
 INSERT INTO episodes_fts(episode_id, summary, task, result, project_id)
 VALUES (new.id, new.summary, new.task, new.result, new.project_id);
END;
CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON episodes BEGIN
 DELETE FROM episodes_fts WHERE episode_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE ON episodes BEGIN
 DELETE FROM episodes_fts WHERE episode_id = old.id;
 INSERT INTO episodes_fts(episode_id, summary, task, result, project_id)
 VALUES (new.id, new.summary, new.task, new.result, new.project_id);
END;

-- Knowledge notes index (search never touches filesystem)
CREATE TABLE IF NOT EXISTS knowledge_notes (
 id TEXT PRIMARY KEY,
 category TEXT NOT NULL,
 title TEXT NOT NULL,
 content TEXT NOT NULL,
 project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
 tags TEXT,
 updated TEXT NOT NULL,
 UNIQUE (category, title)
);

-- FTS5 standalone for knowledge notes
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
 note_id UNINDEXED,
 title, content, category
);

CREATE TRIGGER IF NOT EXISTS knowledge_ai AFTER INSERT ON knowledge_notes BEGIN
 INSERT INTO knowledge_fts(note_id, title, content, category)
 VALUES (new.id, new.title, new.content, new.category);
END;
CREATE TRIGGER IF NOT EXISTS knowledge_ad AFTER DELETE ON knowledge_notes BEGIN
 DELETE FROM knowledge_fts WHERE note_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS knowledge_au AFTER UPDATE ON knowledge_notes BEGIN
 DELETE FROM knowledge_fts WHERE note_id = old.id;
 INSERT INTO knowledge_fts(note_id, title, content, category)
 VALUES (new.id, new.title, new.content, new.category);
END;

-- Entities for the knowledge graph
CREATE TABLE IF NOT EXISTS entities (
 id TEXT PRIMARY KEY,
 name TEXT NOT NULL UNIQUE,
 type TEXT NOT NULL
);

-- Relationships with full provenance metadata
CREATE TABLE IF NOT EXISTS relationships (
 id TEXT PRIMARY KEY,
 from_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
 to_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
 relation TEXT NOT NULL,
 confidence REAL NOT NULL DEFAULT 1.0,
 created TEXT NOT NULL,
 updated TEXT NOT NULL,
 source_episode TEXT REFERENCES episodes(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_relationships_from ON relationships(from_id);
CREATE INDEX IF NOT EXISTS idx_relationships_to ON relationships(to_id);
CREATE INDEX IF NOT EXISTS idx_episodes_project ON episodes(project_id);
CREATE INDEX IF NOT EXISTS idx_episodes_date ON episodes(date);
CREATE INDEX IF NOT EXISTS idx_episodes_archived ON episodes(archived);
CREATE INDEX IF NOT EXISTS idx_knowledge_category ON knowledge_notes(category);

-- CAIRN V2 Trust Operating System Infrastructure Tables
CREATE TABLE IF NOT EXISTS evidence (
 id TEXT PRIMARY KEY,
 source TEXT NOT NULL,
 author TEXT NOT NULL,
 timestamp TEXT NOT NULL,
 owner TEXT NOT NULL,
 classification TEXT NOT NULL DEFAULT 'INTERNAL',
 hash TEXT NOT NULL UNIQUE,
 confidence REAL NOT NULL DEFAULT 1.0,
 content TEXT NOT NULL,
 metadata TEXT,
 created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trust_scores (
 entity_id TEXT PRIMARY KEY,
 score REAL NOT NULL,
 verified INTEGER NOT NULL DEFAULT 1,
 freshness REAL NOT NULL DEFAULT 1.0,
 source_reputation REAL NOT NULL DEFAULT 0.9,
 policy_alignment REAL NOT NULL DEFAULT 1.0,
 conflict_count INTEGER NOT NULL DEFAULT 0,
 last_calculated TEXT NOT NULL
);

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

/*
 * evidence_items — what each identified evidence item currently asserts.
 *
 * §29 Phase 5 built findStaleDecisions(currentEvidence): given the evidence set
 * as it now stands, it scans the ledger for decisions formed on fingerprints that
 * no longer hold. It had no production caller, and could not have had one — the
 * caller must supply "the evidence set as it now stands" and NOTHING STORED IT.
 * The hashed ledger payload records each item's id, label, kind and fingerprint,
 * deliberately not its value, so the ledger cannot answer what an item says now.
 *
 * This table is that missing half. One row per evidence identifier, carrying what
 * it currently asserts and when it was first and last seen.
 *
 * ── IT IS A WORKING SET, NOT EVIDENCE ───────────────────────────────────────
 * Deliberately NOT hash-chained and deliberately NOT part of the compliance
 * bundle. The chained ledger is what a decision rests on and what an auditor is
 * handed; this is mutable current state, and a mutable table inside an evidence
 * export would be a record that can change after it is exported.
 *
 * retracted_at rather than DELETE: a retracted fact invalidates a decision as
 * surely as a corrected one, and it is the case most easily forgotten. Deleting
 * the row would make a retracted item indistinguishable from one this registry
 * has simply never seen — and those two must never be confused, because the
 * first is a staleness finding and the second is a question nobody can answer.
 */
CREATE TABLE IF NOT EXISTS evidence_items (
 id TEXT PRIMARY KEY,
 label TEXT NOT NULL,
 value TEXT,
 kind TEXT,
 fingerprint TEXT NOT NULL,
 first_seen TEXT NOT NULL,
 last_seen TEXT NOT NULL,
 retracted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_evidence_items_fingerprint ON evidence_items(fingerprint);

CREATE TABLE IF NOT EXISTS policies (
 id TEXT PRIMARY KEY,
 category TEXT NOT NULL,
 name TEXT NOT NULL UNIQUE,
 rules TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'active',
 priority INTEGER NOT NULL DEFAULT 10,
 updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS identities (
 id TEXT PRIMARY KEY,
 username TEXT NOT NULL UNIQUE,
 role TEXT NOT NULL,
 clearance TEXT NOT NULL DEFAULT 'CONFIDENTIAL',
 projects TEXT,
 capabilities TEXT
);

CREATE TABLE IF NOT EXISTS canonical_relationships (
 id TEXT PRIMARY KEY,
 source_id TEXT NOT NULL,
 relation TEXT NOT NULL,
 target_id TEXT NOT NULL,
 trust_score REAL NOT NULL DEFAULT 1.0,
 created_at TEXT NOT NULL
);

-- ── Durable agent sessions ───────────────────────────────────────────────────
-- Agent state lived in a history array inside one function and died with the
-- process. A crash, a restart or a closed window lost a long-running task
-- entirely, and there was no way to answer "what state was the agent in when it
-- did that" after the fact.
--
-- ledger_hash is the point of difference. A checkpoint records the hash of the
-- ledger record written alongside it, so a resumed run can be tied to a
-- tamper-evident chain rather than to a file anyone could edit. Nothing else in
-- the local-first market has a chain to hang this on.
--
-- NOTE: no backticks in this block. SCHEMA is a JS template literal, so a
-- backtick here terminates the string mid-comment and the file stops parsing.
CREATE TABLE IF NOT EXISTS agent_sessions (
 id TEXT PRIMARY KEY,
 goal TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'running',
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 stop_reason TEXT
);

CREATE TABLE IF NOT EXISTS agent_checkpoints (
 id TEXT PRIMARY KEY,
 session_id TEXT NOT NULL,
 seq INTEGER NOT NULL,
 created_at TEXT NOT NULL,
 state TEXT NOT NULL,
 -- What this step changed, and how to put it back. Null where the step changed
 -- nothing, which must be distinguishable from "we did not record it".
 effects TEXT,
 ledger_hash TEXT,
 FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON agent_checkpoints(session_id, seq);

-- ── CODE ATLAS (src/forge/codeAtlas.js) ──────────────────────────────────────
-- A REBUILDABLE cache of one repository's file/folder structure, exactly the
-- same distinction evidence_items already draws above for a working set
-- versus evidence: deliberately not hash-chained, not part of the compliance
-- bundle, and safe to delete and rescan at any time. It records what a scan
-- OBSERVED, not a decision anything rests on.
--
-- Deliberately NOT the entities/relationships graph above: those rows are
-- actively read across the orchestrator, agent sessions and the trust/
-- evidence subsystem as CAIRN's own conceptual memory, entities.name is
-- globally unique, and neither is project-scoped. Indexing a codebase's files
-- into that table would mean thousands of path-shaped entities competing in
-- the same namespace as genuine concept memory, for a question — "what does
-- this repository look like" — that memory was never asked. A second,
-- explicitly-scoped table pair keeps the two apart.
CREATE TABLE IF NOT EXISTS code_files (
 id TEXT PRIMARY KEY,
 project_root TEXT NOT NULL,
 path TEXT NOT NULL,
 kind TEXT NOT NULL DEFAULT 'file',
 language TEXT,
 size_bytes INTEGER,
 content_hash TEXT,
 -- Null by default, deliberately — CAIRN does not guess what a file is for.
 -- Set only through code_atlas_set_purpose, the same "suggested, only
 -- authoritative once reviewed" distinction ProjectAtlas itself draws between
 -- a generated purpose and a curated one.
 purpose TEXT,
 purpose_basis TEXT,
 scanned_at TEXT NOT NULL,
 UNIQUE (project_root, path)
);

CREATE INDEX IF NOT EXISTS idx_code_files_root ON code_files(project_root);
CREATE INDEX IF NOT EXISTS idx_code_files_root_path ON code_files(project_root, path);

-- Standalone FTS5, same reasoning as episodes_fts/knowledge_fts above: no
-- 'content=' external-content table, to avoid its rebuild hazards.
--
-- 'content' has NO matching column on code_files — file bodies are not
-- duplicated onto the row table, only into this search index, so a
-- codebase's full text is not held twice on disk for no reason. That is
-- exactly why the triggers below cannot follow episodes_ai/knowledge_ai's
-- shape: those tables' FTS columns all mirror a real base-table column, so a
-- DELETE-then-reINSERT on update rebuilds every field correctly. Content has
-- no new.content to reinsert from (no backticks in this block — SCHEMA is a
-- JS template literal, same note as agent_checkpoints above), so an AFTER
-- UPDATE trigger built that way would silently wipe the indexed file body
-- every time a later code_atlas_set_purpose() call touched the row. The AU
-- trigger below updates only the columns that DO have a source of truth in
-- code_files, and leaves 'content' alone — insertCodeFile() sets it once,
-- directly.
CREATE VIRTUAL TABLE IF NOT EXISTS code_files_fts USING fts5(
 file_id UNINDEXED, path, purpose, content, language
);

CREATE TRIGGER IF NOT EXISTS code_files_ai AFTER INSERT ON code_files BEGIN
 INSERT INTO code_files_fts(file_id, path, purpose, content, language)
 VALUES (new.id, new.path, new.purpose, '', new.language);
END;
CREATE TRIGGER IF NOT EXISTS code_files_ad AFTER DELETE ON code_files BEGIN
 DELETE FROM code_files_fts WHERE file_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS code_files_au AFTER UPDATE ON code_files BEGIN
 UPDATE code_files_fts SET path = new.path, purpose = new.purpose, language = new.language WHERE file_id = new.id;
END;

-- One import/reference edge, derived from source text rather than resolved
-- symbols — see src/forge/codeAtlas.js for exactly what this does and does
-- not claim. 'resolved' distinguishes an edge that lands on another file this
-- same scan found from one that does not (an external package, or a path
-- outside the scanned tree), because those are different kinds of fact and
-- must not be presented as the same shape of arrow.
CREATE TABLE IF NOT EXISTS code_edges (
 id TEXT PRIMARY KEY,
 project_root TEXT NOT NULL,
 from_path TEXT NOT NULL,
 to_path TEXT NOT NULL,
 relation TEXT NOT NULL DEFAULT 'imports',
 resolved INTEGER NOT NULL DEFAULT 0,
 scanned_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_code_edges_from ON code_edges(project_root, from_path);
CREATE INDEX IF NOT EXISTS idx_code_edges_to ON code_edges(project_root, to_path);

-- Which knowledge note each episode was compiled into. The memory compiler
-- keeps episodes in recall (the recall lens does not read knowledge notes), so
-- this is how it knows not to summarise an episode twice, and it is the
-- provenance of every compiled note: which episodes, which model, when.
CREATE TABLE IF NOT EXISTS episode_compilations (
 episode_id TEXT PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
 note_category TEXT NOT NULL,
 note_title TEXT NOT NULL,
 model TEXT,
 compiled_at TEXT NOT NULL
);
`;

// ── Initialisation ────────────────────────────────────────────────────────────

/**
 * Opens the database and applies the schema.
 * Idempotent — safe to call multiple times.
 * @returns {DatabaseSync}
 */
export function initDb() {
    if (_db) return _db;

    _db = new DatabaseSync(DB_PATH);

    // PRAGMAs must be applied before any DDL/DML to take full effect.
    // Run them individually, not bundled with CREATE TABLE statements.
    _db.exec('PRAGMA journal_mode = WAL;');
    _db.exec('PRAGMA foreign_keys = ON;');
    _db.exec('PRAGMA synchronous = NORMAL;');

    // ── THE PAGE CACHE, SIZED FOR THE LEDGER TAIL (2026-09-16) ──────────────
    // SQLite's default is -2000: 2 MB, shared by every table in this file.
    //
    // Every ledger append counts the rows written since the last checkpoint
    // (`chainedRowsSinceCheckpoint` in src/trust/ledgerStore.js), which is
    // bounded at CHECKPOINT_EVERY = 1000 rows by design. A real gate record is
    // ~2 KB, so that tail is ~2 MB of pages — the whole default cache, before
    // any other table gets a page.
    //
    // Measured against the SHIPPED 2.10.1, extracted from the published .deb,
    // while re-taking the homepage's gate-cost figure for A3: a WRITE decision
    // cost 0.22 ms p50 for the first ~500 decisions after a checkpoint, then
    // stepped to 1.4 ms and climbed to 2.1 ms by the 1,000th, resetting at each
    // checkpoint. A CPU profile put 673 ms of a 1,000-decision run in that one
    // COUNT. The same query on the same file: 1.59 ms at -2000, 0.058 ms at
    // -16000. The published figure (docs/GATE-PERFORMANCE.md, 2026-08-22) was
    // taken when the payload was smaller, and never saw it.
    //
    // 16 MB per connection is a small price in a process that also hosts
    // Electron, and leaves headroom as the record grows. Pinned by
    // tests/db_page_cache.test.js.
    _db.exec('PRAGMA cache_size = -16000;');

    // Run schema DDL (table/trigger/index creation) separately
    _db.exec(SCHEMA);

    return _db;
}

/** Returns the open DB handle, initialising if needed. */
export function getDb() {
    if (!_db) initDb();
    return _db;
}

/**
 * Close the database handle and release its file locks.
 *
 * Needed on Windows, which refuses to unlink a file that is still open — SQLite
 * keeps `memory.db`, `-wal` and `-shm` held, so a test cleaning up its temp vault
 * hit EBUSY/EPERM and the whole suite was reported as "failed to run" even though
 * every assertion had passed. That is a misleading failure: it says the code is
 * broken when only the teardown was.
 *
 * Also the correct thing to call on graceful shutdown so the WAL is checkpointed
 * rather than left for recovery on next start.
 */
export function closeDb() {
    if (!_db) return false;
    try {
        _db.close();
    } catch {
        /* already closed, or never fully opened */
    }
    _db = null;
    return true;
}

// ── Project Operations ────────────────────────────────────────────────────────

export function upsertProject({ name, summary = null, status = 'active' }) {
    const db = getDb();
    const now = new Date().toISOString();
    const existing = db.prepare('SELECT id FROM projects WHERE name = ?').get(name);
    if (existing) {
        db.prepare(`UPDATE projects SET summary=?, status=?, last_updated=? WHERE id=?`).run(
            summary,
            status,
            now,
            existing.id,
        );
        return existing.id;
    }
    const id = randomUUID();
    db.prepare(`INSERT INTO projects (id, name, summary, status, last_updated) VALUES (?,?,?,?,?)`).run(
        id,
        name,
        summary,
        status,
        now,
    );
    return id;
}

export function getProjectByName(name) {
    return getDb().prepare('SELECT * FROM projects WHERE name = ?').get(name) ?? null;
}

export function getProjectById(id) {
    return getDb().prepare('SELECT * FROM projects WHERE id = ?').get(id) ?? null;
}

export function listProjects(status = 'active') {
    return getDb().prepare('SELECT * FROM projects WHERE status = ? ORDER BY last_updated DESC').all(status);
}

// ── Episode Operations ────────────────────────────────────────────────────────

/**
 * Inserts a new episode. FTS5 triggers handle indexing automatically.
 */
export function insertEpisode({
    summary,
    date,
    project_id = null,
    task = null,
    result = null,
    importance = 5,
    confidence = 1.0,
    tags = [],
}) {
    const db = getDb();
    const id = randomUUID();
    db.prepare(
        `
 INSERT INTO episodes (id, date, summary, project_id, task, result, importance, confidence)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(id, date, summary, project_id, task, result, importance, confidence);

    // Insert normalised tags
    const tagStmt = db.prepare('INSERT OR IGNORE INTO episode_tags (episode_id, tag) VALUES (?, ?)');
    for (const tag of tags) {
        if (tag && tag.trim()) tagStmt.run(id, tag.trim().toLowerCase());
        if (tag && tag.trim()) tagStmt.run(id, tag.trim().toLowerCase());
    }
    return id;
}

// Words that carry no retrieval signal in an operator's question, plus the
// FTS5 operator keywords. Keys are lowercased with apostrophes removed, so
// "What's" and "don't" are checked as "whats" and "dont".
const FTS_STOP_WORDS = new Set(
    [
        // FTS5 operators (only live uppercase and unquoted, but never useful as terms)
        'and or not near',
        // English function words and question scaffolding
        'a an the this that these those there here',
        'i me my we us our you your he she it its they them their',
        'is am are was were be been being do does did done',
        'have has had will would shall should can could may might must',
        'of to in on at by for with from about into onto over as',
        'if so but than then too very just also any some all',
        'what which who whom whose when where why how',
        'whats dont didnt doesnt isnt wasnt im ive weve youre',
        'please tell again remind',
    ]
        .join(' ')
        .split(' '),
);

// A long pasted message would otherwise become an OR of hundreds of terms.
const FTS_MAX_TERMS = 32;

/**
 * Turns free text into an FTS5 MATCH expression, or null when nothing in it
 * is searchable.
 *
 * The text is split on whitespace; each chunk has its edge punctuation
 * stripped, stop words and FTS5 operator keywords are dropped, and every
 * surviving chunk is double-quoted (internal quotes doubled) and joined with
 * OR. Quoting each chunk is what keeps this injection-safe: inside a quoted
 * string FTS5 treats `*`, `:`, `^`, `(`, `NEAR` and the rest as literal text.
 * It also keeps a hyphenated or dotted chunk ("searchable-marker-token",
 * "src/memory/db.js") as one adjacent-token phrase rather than scattering
 * it into unrelated words. A segment the caller wrapped in double quotes
 * ("memory layer") is kept as one exact phrase and is not stop-word
 * filtered, so an exact-phrase search is still available — code_atlas_search
 * promises "a word or phrase". BM25 (`ORDER BY rank`) then puts documents
 * that match more, and rarer, terms first.
 *
 * The previous form quoted the whole input as a single phrase, so a stored
 * episode was only recalled when it contained the operator's entire message
 * verbatim — in practice, never.
 */
export function buildFtsQuery(query) {
    if (typeof query !== 'string') return null;
    const terms = [];
    const seen = new Set();
    // A closed "..." segment is one phrase; anything else is one whitespace chunk.
    for (const [, phrase, chunk] of query.matchAll(/"([^"]*)"|(\S+)/g)) {
        const word = (phrase ?? chunk).trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        if (!word) continue;
        const key = word.toLowerCase().replace(/['’]/g, '');
        if ((phrase === undefined && FTS_STOP_WORDS.has(key)) || seen.has(key)) continue;
        seen.add(key);
        terms.push('"' + word.replace(/"/g, '""') + '"');
        if (terms.length >= FTS_MAX_TERMS) break;
    }
    return terms.length ? terms.join(' OR ') : null;
}

/**
 * Full-text search over episodes using FTS5, with optional metadata filters.
 * Returns rows joined with their tags, ready for scoring.
 *
 * NOTE: FTS5 external content tables require that the MATCH condition be the
 * only predicate on the FTS virtual table. Additional filters (archived, project,
 * tags) are applied in the outer query after the FTS rowids are resolved.
 */
export function searchEpisodesFTS(
    query,
    { projectId = null, tags = [], limit = 20, includeArchived = false } = {},
) {
    const db = getDb();

    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) return [];

    // Step 1: Get matching episode UUIDs from FTS (MATCH only — no other predicates)
    const ftsRows = db
        .prepare(
            `
 SELECT episode_id, rank
 FROM episodes_fts
 WHERE episodes_fts MATCH ?
 ORDER BY rank
 LIMIT ?
    `,
        )
        .all(ftsQuery, limit * 2);

    if (ftsRows.length === 0) return [];

    // Step 2: Fetch full episode rows with metadata filters
    const ids = ftsRows.map((r) => r.episode_id);
    const rankMap = Object.fromEntries(ftsRows.map((r) => [r.episode_id, r.rank]));

    const placeholders = ids.map(() => '?').join(',');
    const archivedFilter = includeArchived ? '' : 'AND e.archived = 0';
    const projectFilter = projectId ? 'AND e.project_id = ?' : '';
    const tagFilter =
        tags.length > 0
            ? `AND e.id IN (SELECT episode_id FROM episode_tags WHERE tag IN (${tags.map(() => '?').join(',')}))`
            : '';

    const params = [...ids];
    if (projectId) params.push(projectId);
    if (tags.length > 0) params.push(...tags);
    params.push(limit);

    const episodes = db
        .prepare(
            `
 SELECT e.*,
               (SELECT GROUP_CONCAT(tag, ',') FROM episode_tags WHERE episode_id = e.id) AS tag_list
 FROM episodes e
 WHERE e.id IN (${placeholders})
          ${archivedFilter}
          ${projectFilter}
          ${tagFilter}
 LIMIT ?
    `,
        )
        .all(...params);

    // Re-attach FTS rank to each episode
    return episodes.map((ep) => ({ ...ep, fts_rank: rankMap[ep.id] ?? 0 }));
}

export function getRecentEpisodes(limit = 10, includeArchived = false) {
    const db = getDb();
    const archivedFilter = includeArchived ? '' : 'WHERE archived = 0';
    return db
        .prepare(
            `
 SELECT e.*,
               (SELECT GROUP_CONCAT(tag, ',') FROM episode_tags WHERE episode_id = e.id) AS tag_list
 FROM episodes e
        ${archivedFilter}
 ORDER BY e.date DESC
 LIMIT ?
    `,
        )
        .all(limit);
}

/**
 * Unarchived episodes no knowledge note has been compiled from yet, oldest
 * first. What the memory compiler reads. Not an FTS query: the compiler used
 * `searchEpisodesFTS('*')`, and `buildFtsQuery('*')` is null, so it would have
 * found nothing.
 */
export function listUncompiledEpisodes({ limit = 200 } = {}) {
    return getDb()
        .prepare(
            `
 SELECT e.*,
               (SELECT GROUP_CONCAT(tag, ',') FROM episode_tags WHERE episode_id = e.id) AS tag_list
 FROM episodes e
 WHERE e.archived = 0
   AND e.id NOT IN (SELECT episode_id FROM episode_compilations)
 ORDER BY e.date ASC
 LIMIT ?
    `,
        )
        .all(limit);
}

/**
 * How a compiled note's provenance footer begins. The compiler writes it; the
 * prompt formatter (semantic.js) strips it, because it states the same thing
 * the formatter's label does and sits past the 600-character cut.
 */
export const COMPILED_NOTE_FOOTER_LEAD = "Compiled by CAIRN's memory compiler";

/**
 * Was this note compiled from episodes, and by what? Null for a note written
 * any other way (the upsert_knowledge tool, an operator).
 * @returns {{ model: string|null, episodes: number, compiledAt: string } | null}
 */
export function getCompilation(category, title) {
    const row = getDb()
        .prepare(
            `SELECT MAX(model) AS model, COUNT(*) AS episodes, MAX(compiled_at) AS compiledAt
 FROM episode_compilations WHERE note_category = ? AND note_title = ?`,
        )
        .get(category, title);
    return row && row.episodes > 0
        ? { model: row.model, episodes: row.episodes, compiledAt: row.compiledAt }
        : null;
}

/** Record that these episodes were compiled into one knowledge note. */
export function recordCompilation(episodeIds, { category, title, model = null }) {
    const db = getDb();
    const insert = db.prepare(
        `INSERT OR IGNORE INTO episode_compilations (episode_id, note_category, note_title, model, compiled_at)
 VALUES (?, ?, ?, ?, ?)`,
    );
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
        for (const id of episodeIds) insert.run(id, category, title, model, now);
        db.exec('COMMIT');
    } catch (e) {
        db.exec('ROLLBACK');
        throw e;
    }
}

// archiveEpisode() was removed in 2.10.15. Its only caller was the memory
// compiler, which archived every episode it summarised — out of recall, since
// the recall lens does not read knowledge notes. The operator chose to keep
// episodes in recall (2026-09-30); episode_compilations records what was
// compiled instead. The `archived` column stays: search still honours it.

export function incrementFrequency(id) {
    getDb().prepare('UPDATE episodes SET frequency = frequency + 1 WHERE id = ?').run(id);
}

/**
 * Decay recency scores — run by the memory compiler. Returns the rows updated.
 *
 * new_score = 2^(-ageDays / halfLife), floored at 0.1: a half-life, as the
 * parameter says and scorer.js's constant says. It was EXP(-age/halfLife),
 * which is 0.37 at one "half-life", and it had never run, because the compiler
 * had no caller until 2.10.15. Same formula as scorer.computeRecency.
 */
export function decayRecencyScores(halfLifeDays = 45) {
    const db = getDb();
    const r = db
        .prepare(
            `
 UPDATE episodes
 SET recency_score = MAX(0.1, POWER(2.0, -((julianday('now') - julianday(date)) / ?)))
 WHERE archived = 0
    `,
        )
        .run(halfLifeDays);
    return Number(r.changes);
}

// ── Knowledge Note Operations ─────────────────────────────────────────────────

/**
 * Inserts or replaces a knowledge note.
 * FTS5 triggers (DELETE + INSERT) maintain the search index automatically.
 */
export function upsertKnowledgeNote({ category, title, content, project_id = null, tags = [] }) {
    const db = getDb();
    const now = new Date().toISOString();
    const tagJson = JSON.stringify(tags);

    const existing = db
        .prepare('SELECT id FROM knowledge_notes WHERE category = ? AND title = ?')
        .get(category, title);
    if (existing) {
        db.prepare(
            `
 UPDATE knowledge_notes SET content=?, project_id=?, tags=?, updated=? WHERE id=?
        `,
        ).run(content, project_id, tagJson, now, existing.id);
        return existing.id;
    }

    const id = randomUUID();
    db.prepare(
        `
 INSERT INTO knowledge_notes (id, category, title, content, project_id, tags, updated)
 VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(id, category, title, content, project_id, tagJson, now);
    return id;
}

/**
 * Remove one knowledge note from the index.
 *
 * ── WHY THIS DID NOT EXIST ──────────────────────────────────────────────────
 *
 * `semantic.js` could add knowledge and never remove it: upsert, search, get,
 * list, format — and no delete, at either layer. So when
 * `scripts/enforcement/knowledge-lint.mjs` found a note in the index with no
 * markdown file behind it, **the product had no way to repair what the check had
 * found.** A linter that reports a state nothing can fix is half a tool.
 *
 * The FTS row goes with it automatically: `knowledge_ad AFTER DELETE ON
 * knowledge_notes` deletes the matching `knowledge_fts` row, so this must not
 * also delete it by hand — doing both would be two mechanisms for one decision.
 *
 * @returns {boolean} true when a row was removed; false when there was nothing
 *   to remove, which is not an error.
 */
export function deleteKnowledgeNote(category, title) {
    const info = getDb()
        .prepare('DELETE FROM knowledge_notes WHERE category = ? AND title = ?')
        .run(category, title);
    return info.changes > 0;
}

export function searchKnowledgeFTS(query, { category = null, limit = 10 } = {}) {
    const db = getDb();

    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) return [];

    // Step 1: Get matching note UUIDs from FTS
    const ftsRows = db
        .prepare(
            `
 SELECT note_id, rank
 FROM knowledge_fts
 WHERE knowledge_fts MATCH ?
 ORDER BY rank
 LIMIT ?
    `,
        )
        .all(ftsQuery, limit * 2);

    if (ftsRows.length === 0) return [];

    const ids = ftsRows.map((r) => r.note_id);
    const rankMap = Object.fromEntries(ftsRows.map((r) => [r.note_id, r.rank]));

    const placeholders = ids.map(() => '?').join(',');
    const catFilter = category ? 'AND kn.category = ?' : '';
    const params = [...ids];
    if (category) params.push(category);
    params.push(limit);

    const notes = db
        .prepare(
            `
 SELECT kn.*
 FROM knowledge_notes kn
 WHERE kn.id IN (${placeholders})
          ${catFilter}
 LIMIT ?
    `,
        )
        .all(...params);

    return notes.map((n) => ({ ...n, fts_rank: rankMap[n.id] ?? 0 }));
}

export function getKnowledgeNote(category, title) {
    return (
        getDb()
            .prepare('SELECT * FROM knowledge_notes WHERE category = ? AND title = ?')
            .get(category, title) ?? null
    );
}

export function listKnowledgeByCategory(category) {
    return getDb()
        .prepare(
            'SELECT id, title, updated, tags FROM knowledge_notes WHERE category = ? ORDER BY updated DESC',
        )
        .all(category);
}

// ── Graph Operations ──────────────────────────────────────────────────────────

/**
 * Upserts an entity by name, returning its UUID.
 */
export function upsertEntity(name, type = 'concept') {
    const db = getDb();
    const existing = db.prepare('SELECT id FROM entities WHERE name = ?').get(name);
    if (existing) return existing.id;
    const id = randomUUID();
    db.prepare('INSERT INTO entities (id, name, type) VALUES (?, ?, ?)').run(id, name, type);
    return id;
}

/**
 * Upserts a relationship between two named entities.
 * Auto-creates entities if they don't exist.
 */
export function upsertRelationship(
    fromName,
    relation,
    toName,
    { fromType = 'concept', toType = 'concept', confidence = 1.0, sourceEpisodeId = null } = {},
) {
    const db = getDb();
    const now = new Date().toISOString();
    const fromId = upsertEntity(fromName, fromType);
    const toId = upsertEntity(toName, toType);

    const existing = db
        .prepare(
            `
 SELECT id FROM relationships WHERE from_id=? AND to_id=? AND relation=?
    `,
        )
        .get(fromId, toId, relation);

    if (existing) {
        db.prepare(
            `
 UPDATE relationships SET confidence=?, updated=?, source_episode=? WHERE id=?
        `,
        ).run(confidence, now, sourceEpisodeId, existing.id);
        return existing.id;
    }

    const id = randomUUID();
    db.prepare(
        `
 INSERT INTO relationships (id, from_id, to_id, relation, confidence, created, updated, source_episode)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(id, fromId, toId, relation, confidence, now, now, sourceEpisodeId);
    return id;
}

/**
 * Graph traversal using a recursive CTE — follows relationships up to `depth` hops.
 * Returns a flat list of { from_name, relation, to_name, confidence, source_episode } rows.
 */
export function traverseGraph(entityName, depth = 2) {
    const db = getDb();
    const root = db.prepare('SELECT id FROM entities WHERE name = ?').get(entityName);
    if (!root) return [];

    return db
        .prepare(
            `
 WITH RECURSIVE traverse(from_id, to_id, relation, confidence, source_episode, depth) AS (
 SELECT from_id, to_id, relation, confidence, source_episode, 1
 FROM relationships
 WHERE from_id = ?
 UNION ALL
 SELECT r.from_id, r.to_id, r.relation, r.confidence, r.source_episode, t.depth + 1
 FROM relationships r
 JOIN traverse t ON r.from_id = t.to_id
 WHERE t.depth < ?
        )
 SELECT
 ef.name AS from_name,
 t.relation,
 et.name AS to_name,
 t.confidence,
 t.source_episode,
 t.depth
 FROM traverse t
 JOIN entities ef ON ef.id = t.from_id
 JOIN entities et ON et.id = t.to_id
 ORDER BY t.depth, t.confidence DESC
    `,
        )
        .all(root.id, depth);
}

export function getEntityByName(name) {
    return getDb().prepare('SELECT * FROM entities WHERE name = ?').get(name) ?? null;
}

// ── Code Atlas Operations (src/forge/codeAtlas.js) ────────────────────────────

/**
 * Clear one project's prior scan before writing a fresh one.
 *
 * A full replace, not an incremental diff: v1 correctness over v1 speed. A
 * file deleted since the last scan must not linger as a row pointing at
 * nothing, which incremental upsert-only would allow. FTS rows follow via the
 * DELETE trigger on code_files; code_edges has no FTS index to clean.
 */
export function clearCodeAtlas(projectRoot) {
    const db = getDb();
    db.prepare('DELETE FROM code_files WHERE project_root = ?').run(projectRoot);
    db.prepare('DELETE FROM code_edges WHERE project_root = ?').run(projectRoot);
}

export function insertCodeFile({
    projectRoot,
    filePath,
    kind = 'file',
    language = null,
    sizeBytes = null,
    contentHash = null,
    content = null,
    scannedAt,
}) {
    const db = getDb();
    const id = randomUUID();
    db.prepare(
        `
 INSERT INTO code_files (id, project_root, path, kind, language, size_bytes, content_hash, purpose, purpose_basis, scanned_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
    `,
    ).run(id, projectRoot, filePath, kind, language, sizeBytes, contentHash, scannedAt);
    // code_files_ai creates the FTS row with content = '' (see the schema
    // comment on why the trigger cannot populate it — code_files has no
    // content column of its own). This is the one place that fills it in.
    if (content) {
        db.prepare('UPDATE code_files_fts SET content = ? WHERE file_id = ?').run(content, id);
    }
    return id;
}

export function insertCodeEdge({ projectRoot, fromPath, toPath, relation = 'imports', resolved, scannedAt }) {
    const db = getDb();
    const id = randomUUID();
    db.prepare(
        `
 INSERT INTO code_edges (id, project_root, from_path, to_path, relation, resolved, scanned_at)
 VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(id, projectRoot, fromPath, toPath, relation, resolved ? 1 : 0, scannedAt);
    return id;
}

export function getCodeFile(projectRoot, filePath) {
    return (
        getDb()
            .prepare('SELECT * FROM code_files WHERE project_root = ? AND path = ?')
            .get(projectRoot, filePath) ?? null
    );
}

/** Every scanned file/folder for a project — the whole set, for overview stats. */
export function listCodeFiles(projectRoot) {
    return getDb().prepare('SELECT * FROM code_files WHERE project_root = ? ORDER BY path').all(projectRoot);
}

export function setCodeFilePurpose(projectRoot, filePath, purpose, basis = 'agent-reviewed') {
    const db = getDb();
    const row = getCodeFile(projectRoot, filePath);
    if (!row) return false;
    db.prepare('UPDATE code_files SET purpose = ?, purpose_basis = ? WHERE id = ?').run(
        purpose,
        basis,
        row.id,
    );
    // The FTS row's `purpose` column is only ever written at insert time
    // (above) — this keeps it truthful after a later edit, the same
    // reason knowledge_notes' AFTER UPDATE trigger re-inserts rather than
    // leaving the search index holding what a file used to be for.
    db.prepare('UPDATE code_files_fts SET purpose = ? WHERE file_id = ?').run(purpose, row.id);
    return true;
}

export function searchCodeFilesFTS(projectRoot, query, { limit = 20 } = {}) {
    const db = getDb();
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) return [];
    const rows = db
        .prepare(
            `
 SELECT cf.path, cf.kind, cf.language, cf.purpose, cf.purpose_basis, f.rank
 FROM code_files_fts f
 JOIN code_files cf ON cf.id = f.file_id
 WHERE code_files_fts MATCH ? AND cf.project_root = ?
 ORDER BY f.rank
 LIMIT ?
    `,
        )
        .all(ftsQuery, projectRoot, limit);
    return rows;
}

/**
 * Every direct and transitive edge from (or into) one file, `depth` hops out.
 *
 * `direction` mirrors the two questions a caller actually has: "what does
 * this file pull in" (outgoing, follow from_path -> to_path) and "what
 * would a change here ripple into" (incoming, the same walk reversed).
 */
export function traverseCodeEdges(projectRoot, filePath, { direction = 'outgoing', depth = 2 } = {}) {
    const db = getDb();
    const [startCol, nextCol, farCol] =
        direction === 'incoming'
            ? ['to_path', 'from_path', 'to_path']
            : ['from_path', 'to_path', 'from_path'];
    return db
        .prepare(
            `
 WITH RECURSIVE walk(path, relation, resolved, hop) AS (
 SELECT ${nextCol}, relation, resolved, 1
 FROM code_edges
 WHERE project_root = ? AND ${startCol} = ?
 UNION ALL
 SELECT e.${nextCol}, e.relation, e.resolved, w.hop + 1
 FROM code_edges e
 JOIN walk w ON e.${farCol} = w.path AND e.project_root = ?
 WHERE w.hop < ?
        )
 SELECT DISTINCT path, relation, resolved, MIN(hop) AS hop FROM walk GROUP BY path ORDER BY hop, path
    `,
        )
        .all(projectRoot, filePath, projectRoot, depth);
}

/** Cheap summary — no rescan, no directory walk. The "session brief" equivalent. */
export function codeAtlasOverview(projectRoot) {
    const db = getDb();
    const totals = db
        .prepare(
            `
 SELECT
 COUNT(*) FILTER (WHERE kind = 'file') AS files,
 COUNT(*) FILTER (WHERE kind = 'folder') AS folders,
 COUNT(*) FILTER (WHERE purpose IS NOT NULL) AS purposed,
 MAX(scanned_at) AS last_scanned_at
 FROM code_files WHERE project_root = ?
    `,
        )
        .get(projectRoot);
    const byLanguage = db
        .prepare(
            `
 SELECT language, COUNT(*) AS n FROM code_files
 WHERE project_root = ? AND kind = 'file' AND language IS NOT NULL
 GROUP BY language ORDER BY n DESC
    `,
        )
        .all(projectRoot);
    const edgeCount = db
        .prepare('SELECT COUNT(*) AS n FROM code_edges WHERE project_root = ?')
        .get(projectRoot).n;
    return { ...totals, byLanguage, edgeCount };
}
