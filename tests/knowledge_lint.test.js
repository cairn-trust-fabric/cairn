/**
 * tests/knowledge_lint.test.js
 * -----------------------------
 * Structural validation of the knowledge base.
 *
 * ── WHY THIS CHECK EXISTS ───────────────────────────────────────────────────
 *
 * `docs/ATLAS-SECOND-BRAIN-ASSESSMENT.md` item 2. CAIRN has deterministic
 * structural checks for code — a function nothing calls, a guard on one route
 * and not its twin, a decision nothing tests — and had **nothing at all** for
 * `vault/Knowledge/`, where the user's own knowledge lives.
 *
 * ── AND IT FOUND SOMETHING ON ITS FIRST RUN ─────────────────────────────────
 *
 * The dev vault's index held a note titled *Memory Architecture* with no
 * markdown file behind it: **retrievable by search, and invisible and
 * uneditable in the human interface.** `semantic.js` states the rule the check
 * is built on — *"Write path: MD file → SQLite index. Read/search path: SQLite
 * only."* Two stores, one authoritative each way, and nothing had ever asked
 * whether they agreed.
 *
 * The rules are tested against fixtures rather than a vault on disk, so they can
 * be driven into every state including the ones a real vault is unlikely to
 * reach.
 */

import { lintNotes, parseFrontmatter } from '../scripts/enforcement/knowledge-lint.mjs';

const note = (title, category, extra = '') =>
    `---\ntitle: ${title}\ncategory: ${category}\ntags:\n  - one\n---\n\n${extra}`;

describe('front matter is read, and its absence is reported rather than assumed', () => {
    test('a well-formed note parses to its fields', () => {
        const fm = parseFrontmatter(note('Memory Architecture', 'AI'));
        expect(fm.ok).toBe(true);
        expect(fm.data.title).toBe('Memory Architecture');
        expect(fm.data.category).toBe('AI');
        expect(fm.data.tags).toEqual(['one']);
    });

    test('inline list syntax is read too, because a human writes both', () => {
        const fm = parseFrontmatter('---\ntitle: T\ncategory: C\ntags: [a, b]\n---\n');
        expect(fm.data.tags).toEqual(['a', 'b']);
    });

    test('a note with no front matter is a finding, not a skip', () => {
        const findings = lintNotes([{ file: 'AI/loose.md', source: '# just a heading' }], []);
        expect(findings.map((f) => f.rule)).toContain('frontmatter');
    });
});

describe('the structural rules', () => {
    test('a missing required key is named', () => {
        const findings = lintNotes([{ file: 'AI/x.md', source: '---\ncategory: AI\n---\n' }], []);
        expect(findings.find((f) => f.rule === 'required-key').detail).toMatch(/title/);
    });

    test('THE PROPERTY: a note filed somewhere its front matter disagrees with', () => {
        // Indexes under one name, is filed under another. An operator editing it
        // in Obsidian and a search hitting the index are then looking at two
        // different organisations of the same vault.
        const findings = lintNotes([{ file: 'Windows/x.md', source: note('X', 'AI') }], ['X']);
        expect(findings.map((f) => f.rule)).toContain('category-mismatch');
    });

    test('two notes that would index to the same key', () => {
        const findings = lintNotes(
            [
                { file: 'AI/a.md', source: note('Same', 'AI') },
                { file: 'AI/b.md', source: note('Same', 'AI') },
            ],
            ['Same'],
        );
        expect(findings.find((f) => f.rule === 'collision').detail).toMatch(/overwrite/);
    });

    test('a link to a note that does not exist', () => {
        const findings = lintNotes(
            [{ file: 'AI/a.md', source: note('A', 'AI', 'see [[Nowhere]] for more') }],
            ['A'],
        );
        expect(findings.find((f) => f.rule === 'dangling-link').detail).toMatch(/Nowhere/);
    });

    test('and a link that resolves by title or by filename does not fire', () => {
        const findings = lintNotes(
            [
                { file: 'AI/a.md', source: note('A', 'AI', 'see [[B]] and [[b]]') },
                { file: 'AI/b.md', source: note('B', 'AI') },
            ],
            ['A', 'B'],
        );
        expect(findings.filter((f) => f.rule === 'dangling-link')).toEqual([]);
    });
});

describe('the two stores must agree', () => {
    test('THE PROPERTY: a note in the index with no file is named', () => {
        // The real finding, on the first run against the dev vault.
        const findings = lintNotes([], ['Memory Architecture']);
        const f = findings.find((x) => x.rule === 'indexed-without-file');
        expect(f.detail).toMatch(/Memory Architecture/);
        expect(f.detail).toMatch(/nobody can read or edit it/);
    });

    test('and a file with no index entry, which search will never return', () => {
        const findings = lintNotes([{ file: 'AI/a.md', source: note('A', 'AI') }], []);
        expect(findings.find((f) => f.rule === 'file-without-index').detail).toMatch(/never return it/);
    });

    test('an unreadable index over EXISTING notes is an unknown, never a pass', () => {
        const findings = lintNotes([{ file: 'AI/a.md', source: note('A', 'AI') }], null);
        const f = findings.find((x) => x.rule === 'index-unchecked');
        expect(f).toBeTruthy();
        expect(f.detail).toMatch(/not a pass/i);
    });

    test('THE FENCE: no notes and no index is a machine without a knowledge base, not an unknown', () => {
        // The distinction that stops this crying wolf everywhere it is most
        // likely to run — a fresh install, or CI. Reporting UNCHECKED there
        // would make the check untrusted, and an untrusted check enforces
        // nothing.
        expect(lintNotes([], null)).toEqual([]);
    });
});
