/**
 * tests/knowledge_delete.test.js
 * -------------------------------
 * A knowledge note can be removed, from both stores.
 *
 * ── WHY THIS DID NOT EXIST ──────────────────────────────────────────────────
 *
 * `semantic.js` could add knowledge and never remove it — upsert, search, get,
 * list, format, and no delete at either layer. So when `knowledge-lint` found a
 * note in the index with no markdown file behind it (§124.3), **the product had
 * no way to repair what the check had found.** A linter that reports a state
 * nothing can fix is half a tool.
 *
 * ── AND THE ORPHAN'S MECHANISM, WHICH IS THE REAL FIX ───────────────────────
 *
 * `upsertKnowledgeNote` writes the markdown asynchronously and updates SQLite
 * **synchronously**, so a failed file write leaves a note that search returns
 * and the human interface cannot show. That is how the orphan in the dev vault
 * was made.
 *
 * The writer already logged the failure; what it did not say is what the failure
 * MEANS, and the outer handler was a bare `.catch(() => {})` that would swallow
 * anything the inner try missed. It now names the consequence.
 *
 * ── AND THE FILENAME IS A SLUG ──────────────────────────────────────────────
 *
 * The write path names the file `slugify(title).md`. The first delete written
 * here used the raw title, and would have silently left the file behind for any
 * title needing slugification — the same divergence pointing the other way.
 * **Every title in the first draft of these tests slugified to itself**, so they
 * all passed. Found by reading the writer.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `knowledge-delete-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { upsertKnowledgeNote, deleteKnowledgeNote, getNote } = await import('../src/memory/semantic.js');

const KNOWLEDGE = path.join(SUITE_VAULT, 'Knowledge');
const settle = () => new Promise((r) => setTimeout(r, 250));

describe('a note can be removed from both stores', () => {
    test('THE PROPERTY: the index row and the markdown file both go', async () => {
        const title = `Note-${randomUUID().slice(0, 8)}`;
        await upsertKnowledgeNote('AI', title, 'some content');
        await settle();

        expect(await getNote('AI', title)).toBeTruthy();
        // ── THE DIRECTORY IS READ, THE FILENAME IS NOT GUESSED ──────────────
        //
        // The first version asserted `${title}.md`. The write path names the
        // file `slugify(title).md`, which lowercases — so this passed on Windows,
        // where the filesystem is case-insensitive, and **failed in CI on Linux**,
        // where it is not. Second time in two days that case-insensitivity hid a
        // defect here; the first was `--dir ../cairn` resolving to `../CAIRN`.
        //
        // Restating the slug rule in the test would be a second copy of a
        // decision. Counting what is in the directory tests the property without
        // duplicating anything.
        const before = await fs.readdir(path.join(KNOWLEDGE, 'AI'));
        expect(before.length).toBeGreaterThan(0);

        const r = await deleteKnowledgeNote('AI', title);
        expect(r).toEqual({ removedIndex: true, removedFile: true });

        expect(await getNote('AI', title)).toBeFalsy();
        const after = await fs.readdir(path.join(KNOWLEDGE, 'AI')).catch(() => []);
        expect(after.length).toBe(before.length - 1);
    });

    test('THE ORPHAN CASE: an index row whose file is already gone', async () => {
        // The reason this function exists. `knowledge-lint` reports it; without
        // a delete there was nothing to do about it but write raw SQL.
        const title = `Orphan-${randomUUID().slice(0, 8)}`;
        await upsertKnowledgeNote('AI', title, 'x');
        await settle();
        // Remove whatever the write path actually created, rather than the name
        // this test would have guessed. `fs.rm` with the raw title silently
        // removes nothing on a case-sensitive filesystem, so the file survived,
        // `deleteKnowledgeNote` found it, and the orphan case was never
        // exercised — it reported `removedFile: true` in CI and `false` here.
        //
        // The same defect as the assertion above, in the same file, left behind
        // because only the occurrence that had failed was fixed. Fix the class.
        const dir = path.join(KNOWLEDGE, 'AI');
        for (const f of await fs.readdir(dir)) {
            if (f.toLowerCase().includes(title.split('-')[1].toLowerCase())) {
                await fs.rm(path.join(dir, f), { force: true });
            }
        }

        // ── THE PRECONDITION, ASSERTED ──────────────────────────────────────
        //
        // If the removal above missed, this test silently stops being the orphan
        // case and becomes a duplicate of the one before it. That is exactly what
        // happened on Windows: `fs.rm` with the raw title removed the file by
        // case-insensitive match, the test passed, and the same code failed in CI
        // where it removed nothing.
        //
        // A test that cannot tell whether it set up its own scenario is not
        // testing the scenario.
        const stillThere = (await fs.readdir(path.join(KNOWLEDGE, 'AI'))).filter((f) =>
            f.toLowerCase().includes(title.split('-')[1].toLowerCase()),
        );
        expect(stillThere).toEqual([]);

        const r = await deleteKnowledgeNote('AI', title);
        // The file was already absent, and that is reported rather than treated
        // as a failure — repairing an orphan is the commonest reason to call it.
        expect(r).toEqual({ removedIndex: true, removedFile: false });
        expect(await getNote('AI', title)).toBeFalsy();
    });

    test('deleting what is not there is a no-op, not a throw', async () => {
        // The hook that repairs a vault runs over notes it did not choose, so a
        // second call must be safe — the same reason `closeDb()` returns false
        // rather than throwing.
        expect(await deleteKnowledgeNote('AI', 'never-existed')).toEqual({
            removedIndex: false,
            removedFile: false,
        });
    });

    test('THE FENCE: a title that needs slugifying still loses its file', async () => {
        // The bug the first draft had: deleting by the raw title leaves the file
        // behind, because the write path names it by a slug. Every title used
        // above happens to slugify to itself, so none of them would catch it.
        const title = `Memory Architecture ${randomUUID().slice(0, 6)}`;
        await upsertKnowledgeNote('AI', title, 'x');
        await settle();

        const r = await deleteKnowledgeNote('AI', title);
        expect(r).toEqual({ removedIndex: true, removedFile: true });

        // Lowercased on purpose: the slug is lowercase and this assertion must
        // not itself depend on a case-insensitive filesystem.
        const remaining = await fs.readdir(path.join(KNOWLEDGE, 'AI')).catch(() => []);
        expect(remaining.filter((f) => f.toLowerCase().startsWith('memory_architecture'))).toEqual([]);
    });

    test('and it refuses a call it cannot act on', async () => {
        await expect(deleteKnowledgeNote('', 'x')).rejects.toThrow(/required/);
        await expect(deleteKnowledgeNote('AI', '')).rejects.toThrow(/required/);
    });
});

describe('a markdown write that fails is disclosed, not swallowed', () => {
    test('THE FENCE: the failure path warns and names the consequence', async () => {
        // Asserted against the source, because forcing a real write failure means
        // breaking the filesystem underneath a running suite. What matters is
        // that the handler is not empty — a bare `.catch(() => {})` here is what
        // manufactured the orphan in the first place.
        const src = await fs.readFile('src/memory/semantic.js', 'utf8');
        // The CALL SITE, not the definition. `writeKnowledgeMarkdown`'s signature
        // is character-for-character identical to its invocation, so `indexOf`
        // finds the function it is looking past — the first version of this
        // asserted over the wrong twenty lines and reported a defect that was not
        // there. The call is the last occurrence.
        const call = src.lastIndexOf('writeKnowledgeMarkdown(category, title, content, frontmatter)');
        expect(call).toBeGreaterThan(-1);
        const handler = src.slice(call, src.indexOf('dbUpsertNote(', call));

        expect(handler).not.toMatch(/\.catch\(\(\)\s*=>\s*\{\s*\}\)/);
        expect(handler).toMatch(/console\.warn/);
        // It must say what the consequence IS, not merely that something failed.
        expect(handler).toMatch(/searchable/i);
    });
});
