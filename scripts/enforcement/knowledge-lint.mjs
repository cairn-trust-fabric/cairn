#!/usr/bin/env node
/**
 * scripts/enforcement/knowledge-lint.mjs
 * ---------------------------------------
 * Deterministic structural validation of the knowledge base.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * `docs/ATLAS-SECOND-BRAIN-ASSESSMENT.md` item 2. Meta's second-brain system
 * runs a linter over its knowledge files — dangling references, cycles, id
 * collisions — **before any model evaluates a change**, because a structural
 * defect is cheaper to catch than to reason about.
 *
 * CAIRN has exactly that discipline for code: `check:orphans` finds a function
 * nothing calls, `check:route-parity` finds a guard on one route and not its
 * twin, `check:adr-invariants` finds a decision nothing tests. It had **nothing
 * at all for `vault/Knowledge/`** — and a knowledge note referencing a category
 * that no longer exists is the same defect class as a dead export.
 *
 * ── THE CHECK THAT MATTERS MOST ─────────────────────────────────────────────
 *
 * `semantic.js` states the rule: *"Write path: MD file → SQLite index.
 * Read/search path: SQLite only. NEVER walk the filesystem at query time."*
 *
 * So there are two stores and one is authoritative for writing while the other
 * is authoritative for reading. **If they diverge, retrieval returns something
 * the human interface cannot show, or shows something retrieval will never
 * return** — and nothing would say so. That is the "two copies of one decision"
 * defect this codebase has hit in the fleet table, the formatter globs, the
 * status sections and the four answers to "what version is this", with the
 * user's own knowledge as its subject.
 *
 * ── WHAT IT DELIBERATELY DOES NOT DO ────────────────────────────────────────
 *
 * It does not judge whether a note is TRUE, useful, or well written. No model is
 * involved and none should be: this is structure, and the moment it starts
 * grading content it becomes a thing whose verdicts have to be trusted.
 *
 * Exit 0 clean · 1 findings · 2 UNCHECKED (could not look).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UNCHECKED = 2;

const KNOWLEDGE_DIR = () =>
    process.env.CAIRN_KNOWLEDGE_DIR ||
    path.join(process.env.CAIRN_VAULT_DIR || path.join(ROOT, 'vault'), 'Knowledge');

function unchecked(why, ...detail) {
    console.error(`\n  UNCHECKED  ${why}\n`);
    for (const d of detail) console.error(`             ${d}`);
    console.error('');
    process.exit(UNCHECKED);
}

/** Front matter, parsed only as far as this check needs. No YAML dependency. */
export function parseFrontmatter(source) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
    if (!m) return { ok: false, reason: 'no YAML front matter delimited by ---', data: {} };

    const data = {};
    let currentList = null;
    for (const raw of m[1].split(/\r?\n/)) {
        const line = raw.replace(/\s+$/, '');
        if (!line.trim()) continue;
        const item = /^\s+-\s+(.*)$/.exec(line);
        if (item && currentList) {
            data[currentList].push(item[1].trim());
            continue;
        }
        const kv = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
        if (!kv) return { ok: false, reason: `cannot read the line '${line.slice(0, 40)}'`, data };
        const [, key, value] = kv;
        if (value === '') {
            currentList = key;
            data[key] = [];
        } else {
            currentList = null;
            data[key] = /^\[.*\]$/.test(value)
                ? value
                      .slice(1, -1)
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean)
                : value;
        }
    }
    return { ok: true, reason: null, data };
}

async function walk(dir, base = dir, out = []) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full, base, out);
        else if (e.name.toLowerCase().endsWith('.md')) out.push(path.relative(base, full));
    }
    return out;
}

/**
 * Lint a set of notes. Pure over its inputs so the rules are directly testable
 * without a vault on disk — the admission bar in `defectLedger` is separated for
 * the same reason.
 *
 * @param {Array<{file:string, source:string}>} notes
 * @param {string[]|null} indexedTitles titles the database holds, or null when
 *        the database could not be read. **`null` is not an empty list.**
 */
export function lintNotes(notes, indexedTitles = null) {
    const findings = [];
    const seen = new Map();

    for (const { file, source } of notes) {
        const dirCategory = path.dirname(file).split(/[\\/]/)[0];
        const fm = parseFrontmatter(source);

        if (!fm.ok) {
            findings.push({ file, rule: 'frontmatter', detail: fm.reason });
            continue;
        }
        for (const required of ['title', 'category']) {
            if (!String(fm.data[required] || '').trim()) {
                findings.push({ file, rule: 'required-key', detail: `front matter has no '${required}'` });
            }
        }

        // The directory IS the category on the write path. A note whose front
        // matter disagrees indexes under one name and is filed under another,
        // so an operator editing it in Obsidian and a search hitting the index
        // are looking at different organisations of the same vault.
        if (fm.data.category && dirCategory && dirCategory !== '.' && fm.data.category !== dirCategory) {
            findings.push({
                file,
                rule: 'category-mismatch',
                detail: `front matter says '${fm.data.category}', the file is filed under '${dirCategory}'`,
            });
        }

        const key = `${fm.data.category}/${fm.data.title}`;
        if (fm.data.title && seen.has(key)) {
            findings.push({
                file,
                rule: 'collision',
                detail: `same category and title as ${seen.get(key)} — one will overwrite the other on index`,
            });
        } else if (fm.data.title) {
            seen.set(key, file);
        }

        // Obsidian-compatible links, because `vaultSync.js` watches this
        // directory for external edits. A link to a note that does not exist is
        // the dangling reference the code checks already catch in source.
        for (const link of source.matchAll(/\[\[([^\]|#]+)/g)) {
            const target = link[1].trim();
            if (!target) continue;
            const exists = notes.some(({ file: f, source: s }) => {
                if (path.basename(f, '.md') === target) return true;
                const t = parseFrontmatter(s);
                return t.ok && t.data.title === target;
            });
            if (!exists) {
                findings.push({ file, rule: 'dangling-link', detail: `[[${target}]] matches no note` });
            }
        }
    }

    // ── THE TWO STORES MUST AGREE ───────────────────────────────────────────
    //
    // Nothing to diverge. No notes and no index is not an unreadable index: it
    // is a machine with no knowledge base, which is a valid state and a common
    // one — a fresh install, or CI. Reporting it as UNCHECKED would make the
    // check cry wolf everywhere it is most likely to run, and a check nobody
    // trusts is worse than no check.
    if (indexedTitles === null && notes.length === 0) {
        return findings;
    }

    if (indexedTitles === null) {
        findings.push({
            file: '(database)',
            rule: 'index-unchecked',
            detail:
                'the knowledge index could not be read, so file/index divergence was NOT established. ' +
                'This is an unknown, not a pass.',
        });
    } else {
        const fileTitles = new Set(
            notes.map(({ source }) => parseFrontmatter(source).data.title).filter(Boolean),
        );
        for (const t of indexedTitles) {
            if (!fileTitles.has(t)) {
                findings.push({
                    file: '(database)',
                    rule: 'indexed-without-file',
                    detail: `'${t}' is retrievable and has no markdown file — nobody can read or edit it`,
                });
            }
        }
        for (const t of fileTitles) {
            if (!indexedTitles.includes(t)) {
                findings.push({
                    file: '(files)',
                    rule: 'file-without-index',
                    detail: `'${t}' exists as a note and is not in the index — search will never return it`,
                });
            }
        }
    }

    return findings;
}

/** Titles the database holds, or `null` when it could not be read. */
async function indexedTitles() {
    try {
        const { getDb } = await import('../../src/memory/db.js');
        const rows = getDb().prepare('SELECT title FROM knowledge_notes').all();
        return rows.map((r) => r.title);
    } catch {
        return null;
    }
}

async function main() {
    const dir = KNOWLEDGE_DIR();
    const files = await walk(dir);

    const notes = [];
    for (const f of files) {
        try {
            notes.push({ file: f, source: await fs.readFile(path.join(dir, f), 'utf8') });
        } catch (e) {
            unchecked(
                `Could not read ${f} (${e.message}).`,
                'Refusing to report a pass over a file that was not read.',
            );
        }
    }

    const titles = await indexedTitles();
    const findings = lintNotes(notes, titles);

    console.log(`\n  Knowledge lint — ${notes.length} note(s) in ${dir}`);
    if (notes.length === 0) {
        // Reported rather than celebrated. An empty knowledge base is a valid
        // state and it is NOT the same as a healthy one, and "PASSED" over zero
        // files is the vacuous green this project names most often.
        console.log('  The knowledge base is empty. Nothing was examined.');
    }
    console.log('  --------------------------------------------------------------');

    if (findings.length === 0) {
        console.log(`\n  PASSED  ${notes.length} note(s) are structurally sound.\n`);
        return;
    }

    console.error(`\n  FAILED  ${findings.length} structural problem(s):\n`);
    for (const f of findings) {
        console.error(`    [${f.rule}]  ${f.file}`);
        console.error(`      ${f.detail}`);
    }
    console.error('');
    process.exitCode = 1;
}

// Run only when invoked, so the rules above can be imported and tested without
// walking a vault.
if (process.argv[1] && path.basename(process.argv[1]) === 'knowledge-lint.mjs') {
    main().catch((e) => {
        console.error(`knowledge-lint failed: ${e.message}`);
        process.exitCode = 1;
    });
}
