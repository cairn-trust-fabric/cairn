/**
 * tests/memory_recall_reads_compiled_notes.test.js
 * -------------------------------------------------
 * "What did we decide" reaches the memory compiler's notes, and a compiled note
 * always arrives saying it is a summary.
 *
 * ── WHAT WAS WRONG (HANDOVER §155, §156) ───────────────────────────────────
 *
 * The recall lens had `knowledge: false`, so the notes the memory compiler
 * writes reached every lens except the one they answer. Making it read them
 * found a second defect: formatKnowledgeForPrompt cuts each note to 600
 * characters of content that begins with YAML front matter, and a compiled
 * note's provenance is its footer, so every lens was handed compiled summaries
 * with the label that says so cut off.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `recall-compiled-notes-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { recordEpisode } = await import('../src/memory/episodic.js');
const { upsertKnowledgeNote, searchKnowledge, formatKnowledgeForPrompt } =
    await import('../src/memory/semantic.js');
const { runMemoryCompiler } = await import('../src/memory/compiler.js');
const { classifyIntent, LENS_PROFILES } = await import('../src/memory/lens.js');
const { HybridMemory } = await import('../src/memory/providers/HybridMemory.js');

// Longer than the 600-character cut, so a label placed after it would be lost.
const SUMMARY =
    'Apollo stores its memory in SQLite, chosen because it is embedded and needs no separate server. ' +
    'The ledger is hash-chained so a change to any record is detectable. '.repeat(8);

const QUESTION = 'what did we decide about SQLite for Apollo?';
let compiledTitle;

beforeAll(async () => {
    for (const s of [
        'We chose SQLite for Apollo memory because it is embedded.',
        'Apollo keeps the ledger hash-chained.',
        'Apollo gate refactor landed as one module.',
    ])
        await recordEpisode({ summary: s, project: 'Apollo' });

    const runner = {
        model: 'stand-in-model',
        run: async (p) => (p.startsWith("You are CAIRN's memory compiler") ? SUMMARY : '[]'),
    };
    const r = await runMemoryCompiler({ runner });
    compiledTitle = r.notes[0].title;

    // A note written some other way, for contrast: it must render as before.
    await upsertKnowledgeNote(
        'Apollo',
        'Hand-written: SQLite choice',
        'The operator wrote this about SQLite for Apollo.',
    );
});

describe('the recall lens reads knowledge notes', () => {
    test('the question is a recall question, and the recall lens now includes knowledge', () => {
        expect(classifyIntent(QUESTION)).toBe('recall');
        expect(LENS_PROFILES.recall.knowledge).toBe(true);
    });

    test('THE PROPERTY: recall context carries the episodes AND the compiled note, episodes first', async () => {
        const ctx = await new HybridMemory().getContext([{ role: 'user', content: QUESTION }]);
        expect(ctx).toContain('<RELEVANT_EPISODES>');
        expect(ctx).toContain('<KNOWLEDGE_VAULT>');
        expect(ctx).toContain(compiledTitle);
        expect(ctx.indexOf('<RELEVANT_EPISODES>')).toBeLessThan(ctx.indexOf('<KNOWLEDGE_VAULT>'));
    });
});

describe('a compiled note arrives labelled, whatever its length', () => {
    let rendered;
    beforeAll(async () => {
        const notes = (await searchKnowledge(QUESTION, { limit: 5 })).filter(
            (n) => n.title === compiledTitle,
        );
        expect(notes).toHaveLength(1);
        rendered = formatKnowledgeForPrompt(notes);
    });

    test('the label leads, naming the model and the episode count, and says the episodes win', () => {
        const [, second] = rendered.split('\n');
        expect(second).toMatch(
            /^\(A model-written summary of 3 recorded episode\(s\), by stand-in-model on \d{4}-\d{2}-\d{2}\./,
        );
        expect(second).toMatch(/The episodes are the record: where they differ, they are right\./);
    });

    test('front matter and the footer are gone, so the cut is spent on the summary', () => {
        expect(rendered).not.toMatch(/^title:/m);
        expect(rendered).not.toContain("Compiled by CAIRN's memory compiler");
        expect(rendered).toContain('Apollo stores its memory in SQLite');
        expect(rendered.endsWith('…')).toBe(true);
    });

    test('POSITIVE CONTROL: a note written any other way renders exactly as before, unlabelled', async () => {
        const [manual] = (await searchKnowledge('Hand-written SQLite', { limit: 5 })).filter((n) =>
            n.title.startsWith('Hand-written'),
        );
        const out = formatKnowledgeForPrompt([manual]);
        expect(out).not.toMatch(/model-written summary/);
        expect(out).toBe(
            `[${manual.category}] ${manual.title}\n${manual.content.slice(0, 600)}${manual.content.length > 600 ? '…' : ''}`,
        );
    });
});

describe('a note does not switch off vector recall of the raw text', () => {
    test('the vector fallback counts every layer except knowledge', async () => {
        const src = (
            await fs.readFile(new URL('../src/memory/providers/HybridMemory.js', import.meta.url), 'utf8')
        )
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
        expect(src).toMatch(/profile\.vectors && lastMessage && parts\.length - knowledgeLayers < 2/);
        expect(src).toMatch(/knowledgeLayers = 1;/);
    });
});
