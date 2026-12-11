/**
 * semantic.js
 * -----------
 * CAIRN Semantic Memory — "what is known."
 *
 * Knowledge is stored in two places:
 *   1. Markdown files in vault/Knowledge/{category}/{title}.md  (human interface)
 *   2. SQLite knowledge_notes + knowledge_fts                   (retrieval engine)
 *
 * CRITICAL DESIGN RULE:
 *   - Write path: MD file → SQLite index
 *   - Read/search path: SQLite only. NEVER walk the filesystem at query time.
 *
 * Each note uses YAML front matter for structured metadata:
 * ---
 * title: Memory Architecture
 * category: AI
 * tags: [memory, retrieval, agent]
 * project: CAIRN
 * updated: 2026-07-20
 * ---
 */

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';
import {
    upsertKnowledgeNote as dbUpsertNote,
    deleteKnowledgeNote as dbDeleteNote,
    searchKnowledgeFTS,
    getKnowledgeNote,
    listKnowledgeByCategory,
    getProjectByName,
    upsertProject,
    getCompilation,
    COMPILED_NOTE_FOOTER_LEAD,
} from './db.js';
import { rankKnowledgeNotes } from './scorer.js';

const KNOWLEDGE_DIR = path.join(VAULT_DIR, 'Knowledge');

// ── Helpers ───────────────────────────────────────────────────────────────────

function slugify(text) {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .trim()
        .replace(/\s+/g, '_')
        .slice(0, 80);
}

function buildFrontmatter({ title, category, tags = [], project = null }) {
    const tagLines = tags.map((t) => `  - ${t}`).join('\n');
    return `---
title: ${title}
category: ${category}
project: ${project || 'none'}
tags:
${tagLines || '  - general'}
updated: ${new Date().toISOString().slice(0, 10)}
---`;
}

/**
 * Writes a Markdown file for a knowledge note.
 * Non-fatal — SQLite is the source of truth.
 */
async function writeKnowledgeMarkdown(category, title, content, frontmatter) {
    try {
        const dir = path.join(KNOWLEDGE_DIR, category);
        await fs.mkdir(dir, { recursive: true });
        const filePath = path.join(dir, `${slugify(title)}.md`);
        await fs.writeFile(filePath, `${frontmatter}\n\n${content}`, 'utf8');
    } catch (err) {
        console.warn('[Semantic] Failed to write Markdown file:', err.message);
    }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Creates or updates a knowledge note.
 * Writes the Markdown file first, then updates the SQLite index.
 *
 * @param {string} category  - Knowledge category (e.g. 'AI', 'CAIRN', 'Windows').
 * @param {string} title     - Note title (unique within category).
 * @param {string} content   - Markdown body (without front matter).
 * @param {object}   [meta]    - Optional metadata.
 * @param {string[]} [meta.tags]
 * @param {string}   [meta.project]
 * @returns {Promise<string>} Note UUID
 */
export async function upsertKnowledgeNote(category, title, content, meta = {}) {
    const { tags = [], project = null } = meta;

    if (!category || !title || !content)
        throw new Error('[Semantic] category, title, and content are required');

    // Resolve project
    let project_id = null;
    if (project) {
        const existing = getProjectByName(project);
        project_id = existing ? existing.id : upsertProject({ name: project });
    }

    const frontmatter = buildFrontmatter({ title, category, tags, project });

    // ── THE MARKDOWN WRITE IS ASYNCHRONOUS, AND SAYS WHAT ITS FAILURE COSTS ─
    //
    // Deliberately not awaited: this is the write path and a slow disk must not
    // hold up the caller. The SQLite index below is updated **synchronously**,
    // so a failed file write leaves a note that search returns and the human
    // interface cannot show — the divergence `knowledge-lint` found in the dev
    // vault on 2026-09-05, and this is how one gets made.
    //
    // `writeKnowledgeMarkdown` already logged the failure. What it did not say
    // is what the failure MEANS, and the outer handler here was a bare
    // `.catch(() => {})` that would have swallowed anything its inner try missed.
    // Now the consequence is stated: searchable, not readable, and how to see it.
    writeKnowledgeMarkdown(category, title, content, frontmatter).catch((e) => {
        console.warn(
            `[Semantic] '${title}' was indexed but its markdown file could not be written: ${e.message}. ` +
                `It is searchable and NOT readable or editable in the vault. ` +
                `Run 'npm run check:knowledge' to see the divergence.`,
        );
    });

    // Update SQLite index synchronously — this is what search uses
    const id = dbUpsertNote({ category, title, content: `${frontmatter}\n\n${content}`, project_id, tags });
    return id;
}

/**
 * Searches the knowledge vault using FTS5.
 * NEVER touches the filesystem.
 *
 * @param {string} query
 * @param {object} [options]
 * @param {string} [options.category]  - Limit to a specific category.
 * @param {number} [options.limit]     - Default 10.
 * @returns {Promise<object[]>} Ranked knowledge notes.
 */
export async function searchKnowledge(query, { category = null, limit = 10 } = {}) {
    if (!query || !query.trim()) return [];
    const rows = searchKnowledgeFTS(query, { category, limit });
    return rankKnowledgeNotes(rows);
}

/**
 * Retrieves a specific note by category + title.
 * @param {string} category
 * @param {string} title
 * @returns {Promise<object|null>}
 */
export async function getNote(category, title) {
    return getKnowledgeNote(category, title);
}

/**
 * Lists all notes in a category (titles only, for the agent's awareness).
 * @param {string} category
 * @returns {Promise<object[]>}
 */
export async function listCategory(category) {
    return listKnowledgeByCategory(category);
}

/**
 * Formats knowledge notes as a prompt-ready string.
 * @param {object[]} notes
 * @returns {string}
 */
export function formatKnowledgeForPrompt(notes) {
    if (!notes || notes.length === 0) return '';
    return notes.map(formatOneNote).join('\n\n---\n\n');
}

// ── A COMPILED NOTE IS LABELLED BEFORE THE CUT, NOT AFTER IT (2.10.15) ──────
//
// Each note is cut to 600 characters, and stored content begins with YAML
// front matter. A compiled note's provenance ("This is a model-written summary
// ... the episodes are the record") is its FOOTER, so the cut always removed it:
// any lens reading a compiled note handed the model a summary with its label
// stripped. It came to light making the recall lens read compiled notes, where
// it matters most, beside the episodes the note was written from.
//
// So a compiled note leads with a label saying what it is, from
// episode_compilations rather than from the note's text, and its front matter
// and footer are dropped so the 600 characters are spent on the summary. Any
// other note renders exactly as before.
const FRONT_MATTER = /^---\n[\s\S]*?\n---\n+/;

function formatOneNote(n) {
    const compiled = getCompilation(n.category, n.title);
    let body = n.content || '';
    let label = '';
    if (compiled) {
        body = body.replace(FRONT_MATTER, '');
        const at = body.indexOf(`\n---\n${COMPILED_NOTE_FOOTER_LEAD}`);
        if (at !== -1) body = body.slice(0, at).trimEnd();
        label =
            `(A model-written summary of ${compiled.episodes} recorded episode(s), by ${compiled.model ?? 'an unrecorded model'} ` +
            `on ${String(compiled.compiledAt).slice(0, 10)}. The episodes are the record: where they differ, they are right.)\n`;
    }
    return `[${n.category}] ${n.title}\n${label}${body.slice(0, 600)}${body.length > 600 ? '…' : ''}`;
}

/**
 * Remove a knowledge note, from both stores.
 *
 * Mirrors the write path — markdown file and SQLite index — because a delete
 * that removed only one of them would create precisely the divergence
 * `knowledge-lint` exists to catch, in the opposite direction.
 *
 * A missing file is not an error here: the commonest reason to call this is that
 * the file is ALREADY gone and the index row is the orphan.
 *
 * @returns {Promise<{removedIndex:boolean, removedFile:boolean}>}
 */
export async function deleteKnowledgeNote(category, title) {
    if (!category || !title) throw new Error('[Semantic] category and title are required');

    // `slugify(title)`, because that is what the WRITE path names the file.
    // The first version of this used the raw title and would have silently
    // failed to remove the file for any title needing slugification — leaving a
    // markdown file with no index row, which is this same divergence pointing
    // the other way. Caught by reading `writeKnowledgeMarkdown`, not by a test:
    // every title the test used happened to slugify to itself.
    let removedFile = false;
    try {
        await fs.unlink(path.join(KNOWLEDGE_DIR, category, `${slugify(title)}.md`));
        removedFile = true;
    } catch {
        /* already absent, which is the usual case when repairing an orphan */
    }

    return { removedIndex: dbDeleteNote(category, title), removedFile };
}
