/**
 * src/memory/vaultSync.js
 * ------------------------
 * Makes vault/Knowledge an OPEN, Obsidian-compatible substrate.
 *
 * WHY THIS EXISTS
 * ATLAS already stores knowledge as markdown with YAML frontmatter in
 * vault/Knowledge/{category}/{title}.md — which is, structurally, the Obsidian
 * format. But the relationship was one-way: CAIRN wrote files and indexed them
 * into SQLite, and if a human edited a note the index silently went stale. The
 * markdown was an export, not a substrate.
 *
 * That matters more than convenience. CAIRN's entire commercial thesis is that it
 * is auditable and correctable rather than infallible. Knowledge you cannot open,
 * read and fix is knowledge you have to take on faith — which is exactly the
 * posture the product claims to reject. Trust through legibility beats trust
 * through assertion.
 *
 * WHAT THIS ADDS
 *   1. FILE → INDEX sync. A chokidar watcher (already a dependency) reindexes any
 * note edited outside CAIRN, so Obsidian becomes a first-class editor.
 *   2. [[wikilinks]] parsed into real knowledge-graph edges, so Obsidian's graph
 * view and CAIRN's entity graph are two views of ONE dataset rather than two
 * unrelated graphs over the same folder.
 *   3. Provenance in frontmatter — where a fact came from, how confident CAIRN is,
 * and what it was derived from. Without this a reader cannot tell what the
 * agent inferred from what it was told, which is the difference between a
 * knowledge base and a pile of assertions.
 *
 * CONFLICT POLICY (deliberate)
 * The file on disk always wins. A human edit is an intentional act; the index is
 * derived data and can always be rebuilt. Any other choice would mean CAIRN could
 * silently overwrite a correction, which is the specific failure this is built to
 * prevent.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { upsertKnowledgeNote as dbUpsertNote } from './db.js';
import { rememberEntity, rememberRelation } from './graph.js';

const KNOWLEDGE_DIR = () => path.join(VAULT_DIR, 'Knowledge');

// ── Frontmatter ──────────────────────────────────────────────────────────────

/**
 * Minimal YAML frontmatter parser — deliberately not a YAML library.
 * Obsidian frontmatter in practice is flat scalars plus simple lists, and adding
 * a YAML dependency to parse that would be a supply-chain cost for no benefit.
 * Anything more exotic is passed through untouched rather than mangled.
 */
export function parseFrontmatter(raw) {
    const text = String(raw ?? '');
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!m) return { frontmatter: {}, body: text };

    const fm = {};
    let currentList = null;

    for (const line of m[1].split(/\r?\n/)) {
        if (!line.trim()) continue;

        const listItem = line.match(/^\s+-\s+(.*)$/);
        if (listItem && currentList) {
            fm[currentList].push(stripQuotes(listItem[1]));
            continue;
        }

        const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (!kv) continue;

        const [, key, rawVal] = kv;
        const val = rawVal.trim();

        if (val === '') {
            fm[key] = [];
            currentList = key;
            continue;
        }
        currentList = null;

        if (val.startsWith('[') && val.endsWith(']')) {
            fm[key] = val
                .slice(1, -1)
                .split(',')
                .map((s) => stripQuotes(s.trim()))
                .filter(Boolean);
        } else if (val === 'true' || val === 'false') {
            fm[key] = val === 'true';
        } else if (/^-?\d+(\.\d+)?$/.test(val)) {
            fm[key] = Number(val);
        } else {
            fm[key] = stripQuotes(val);
        }
    }
    return { frontmatter: fm, body: m[2] };
}

function stripQuotes(s) {
    return String(s).replace(/^['"]|['"]$/g, '');
}

/**
 * Serialise frontmatter including provenance.
 *
 * `source`, `confidence` and `derived_from` are the fields that let a human tell
 * "the user told me this" from "I inferred this from three episodes" — the
 * distinction that makes a knowledge base auditable.
 */
export function buildFrontmatter({
    title,
    category,
    tags = [],
    project = null,
    source = 'cairn',
    confidence = 1.0,
    derivedFrom = [],
    updated = null,
}) {
    const lines = [
        '---',
        `title: ${title}`,
        `category: ${category}`,
        `project: ${project || 'none'}`,
        `source: ${source}`,
        `confidence: ${Number(confidence).toFixed(2)}`,
        `updated: ${updated || new Date().toISOString().slice(0, 10)}`,
    ];

    lines.push('tags:');
    for (const t of tags.length ? tags : ['general']) lines.push(`  - ${t}`);

    if (derivedFrom.length) {
        lines.push('derived_from:');
        for (const d of derivedFrom) lines.push(`  - ${d}`);
    }

    lines.push('---');
    return lines.join('\n');
}

// ── Wikilinks ────────────────────────────────────────────────────────────────

/**
 * Extract [[wikilinks]], supporting Obsidian's [[Target|display]] and
 * [[Target#heading]] forms. Code fences are stripped first so that documentation
 * containing bracket syntax does not manufacture phantom graph edges.
 */
export function extractWikilinks(markdown) {
    const withoutCode = String(markdown ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`\n]*`/g, ' ');

    const links = new Set();
    for (const m of withoutCode.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
        const target = m[1].trim();
        if (target) links.add(target);
    }
    return [...links];
}

/** Render an entity reference as a wikilink so Obsidian renders the graph. */
export function toWikilink(name) {
    return `[[${String(name).trim()}]]`;
}

// ── Indexing ─────────────────────────────────────────────────────────────────

/**
 * Index one markdown file into SQLite and the knowledge graph.
 * Idempotent — safe to call repeatedly for the same file.
 */
export async function indexNoteFile(filePath) {
    const raw = await fs.readFile(filePath, 'utf8');
    const { frontmatter, body } = parseFrontmatter(raw);

    const rel = path.relative(KNOWLEDGE_DIR(), filePath);
    const category = frontmatter.category || path.dirname(rel).split(path.sep)[0] || 'general';
    const title = frontmatter.title || path.basename(filePath, '.md').replace(/_/g, ' ');

    dbUpsertNote({
        category,
        title,
        content: body.trim(),
        project_id: null,
        tags: Array.isArray(frontmatter.tags) ? frontmatter.tags : [],
    });

    // Wikilinks become graph edges. This is what unifies Obsidian's graph view
    // with CAIRN's entity graph instead of leaving two disconnected pictures.
    const links = extractWikilinks(body);
    let edges = 0;
    if (links.length) {
        try {
            rememberEntity(title, 'note');
            for (const target of links) {
                rememberEntity(target, 'note');
                rememberRelation(title, 'links_to', target, {
                    fromType: 'note',
                    toType: 'note',
                    // Human-authored links are stronger evidence than model-inferred
                    // ones; scoring them identically would let inference dilute fact.
                    confidence: frontmatter.source === 'human' ? 1.0 : 0.9,
                });
                edges++;
            }
        } catch (e) {
            console.warn(`[VAULT SYNC] Graph update failed for '${title}': ${e.message}`);
        }
    }

    return { title, category, links: links.length, edges, source: frontmatter.source || 'unknown' };
}

/** Walk vault/Knowledge and index everything. Used at startup and after edits. */
export async function reindexVault() {
    const root = KNOWLEDGE_DIR();
    const results = { files: 0, notes: 0, links: 0, errors: [] };

    async function walk(dir) {
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
                await walk(full);
                continue;
            }
            if (!e.name.endsWith('.md')) continue;
            results.files++;
            try {
                const r = await indexNoteFile(full);
                results.notes++;
                results.links += r.links;
            } catch (err) {
                results.errors.push({ file: path.relative(root, full), error: err.message });
            }
        }
    }

    await walk(root);
    return results;
}

// ── Watcher ──────────────────────────────────────────────────────────────────

let _watcher = null;

/**
 * Watch the Knowledge directory and reindex on external change.
 *
 * This is what makes the vault bidirectional: edit a note in Obsidian (or any
 * editor) and CAIRN's index follows. Writes made BY CairN also fire the watcher,
 * which is harmless — indexing is idempotent, so a redundant reindex costs a
 * little I/O and nothing else. Suppressing self-writes would need write-tracking
 * state whose failure mode is a MISSED human edit, which is far worse than a
 * duplicated index pass.
 */
export async function startVaultWatcher({ onChange = null } = {}) {
    if (_watcher) return _watcher;

    const chokidar = (await import('chokidar')).default;
    await fs.mkdir(KNOWLEDGE_DIR(), { recursive: true });

    _watcher = chokidar.watch(KNOWLEDGE_DIR(), {
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 400, pollInterval: 100 },
        depth: 6,
    });

    const handle = async (filePath) => {
        if (!filePath.endsWith('.md')) return;
        try {
            const r = await indexNoteFile(filePath);
            console.log(`[VAULT SYNC] Reindexed '${r.title}' (${r.links} wikilink(s)) after external edit.`);
            onChange?.({ event: 'indexed', file: filePath, ...r });
        } catch (e) {
            console.warn(`[VAULT SYNC] Could not index ${path.basename(filePath)}: ${e.message}`);
        }
    };

    _watcher.on('add', handle).on('change', handle);
    _watcher.on('unlink', (filePath) => {
        // The note stays in the index deliberately: deleting a file should not
        // silently erase knowledge the agent may be mid-way through using. The
        // divergence is logged so it is visible and can be reconciled explicitly.
        console.log(
            `[VAULT SYNC] Note deleted on disk: ${path.basename(filePath)} (index entry retained — run reindex to reconcile).`,
        );
        onChange?.({ event: 'deleted', file: filePath });
    });

    console.log('[VAULT SYNC] Watching vault/Knowledge for external edits (Obsidian-compatible).');
    return _watcher;
}

export async function stopVaultWatcher() {
    if (_watcher) {
        await _watcher.close();
        _watcher = null;
    }
}
