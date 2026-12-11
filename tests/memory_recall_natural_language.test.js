/**
 * tests/memory_recall_natural_language.test.js
 * ---------------------------------------------
 * A question recalls an episode it does not quote.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 *
 * `escapeFtsQuery` wrapped the whole query in double quotes. FTS5 reads a
 * quoted string as ONE phrase, so a MATCH succeeded only when a row contained
 * every word of the query, adjacent and in order. `HybridMemory.getContext`
 * passes the operator's entire last message as that query, so an episode was
 * recalled only if it contained the operator's message verbatim. The dev
 * vault's MAX(episodes.frequency) was 1: no search had ever returned an
 * episode, because `searchEpisodes` increments frequency on every hit.
 *
 * The recall tests below fail against the old escaping (mutation-tested by
 * restoring it). The controls pass under both, which is the point: they show
 * the fix did not buy recall by matching everything.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `recall-natural-language-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { recordEpisode, searchEpisodes } = await import('../src/memory/episodic.js');
const { upsertKnowledgeNote, searchKnowledge } = await import('../src/memory/semantic.js');
const { buildFtsQuery, searchEpisodesFTS } = await import('../src/memory/db.js');
const { HybridMemory } = await import('../src/memory/providers/HybridMemory.js');

const SQLITE_EPISODE =
    'We chose SQLite for the memory layer because it is embedded and needs no separate server.';
const GATE_EPISODE = 'Refactored the gate evaluator so a denied tool call records its reason.';

beforeAll(async () => {
    await recordEpisode({ summary: SQLITE_EPISODE, tags: ['decision'] });
    await recordEpisode({ summary: GATE_EPISODE, tags: ['refactor'] });
    await upsertKnowledgeNote(
        'Architecture',
        'Storage engine',
        'The memory fabric persists to SQLite through node:sqlite, with FTS5 for search.',
    );
});

describe('a natural-language question recalls what it does not quote', () => {
    test('THE PROPERTY: "what did we decide about SQLite?" recalls the SQLite decision', async () => {
        const hits = await searchEpisodes('what did we decide about SQLite?', { minScore: 0.3 });
        expect(hits.map((e) => e.summary)).toContain(SQLITE_EPISODE);
    });

    test('and only that one — the gate episode shares no content word with the question', async () => {
        const hits = await searchEpisodes('what did we decide about SQLite?', { minScore: 0.3 });
        expect(hits.map((e) => e.summary)).not.toContain(GATE_EPISODE);
    });

    test('a knowledge note is recalled the same way', async () => {
        const notes = await searchKnowledge('which storage engine does memory use?');
        expect(notes.map((n) => n.title)).toContain('Storage engine');
    });

    test('end to end: getContext puts the episode in the prompt for that question', async () => {
        const memory = new HybridMemory();
        const context = await memory.getContext(
            [{ role: 'user', content: 'what did we decide about SQLite?' }],
            {
                identity: false,
                working: false,
                episodes: true,
                knowledge: true,
                graph: false,
                vectors: false,
            },
        );
        expect(context).toContain('<RELEVANT_EPISODES>');
        expect(context).toContain('We chose SQLite for the memory layer');
    });
});

describe('controls — recall is not bought by matching everything', () => {
    test('CONTROL: an unrelated question recalls nothing', async () => {
        const hits = await searchEpisodes('how warm is Lisbon in October?', { minScore: 0 });
        expect(hits).toEqual([]);
        expect(await searchKnowledge('how warm is Lisbon in October?')).toEqual([]);
    });

    test('CONTROL: a question made only of stop words searches for nothing', () => {
        expect(buildFtsQuery('what did we do about it?')).toBeNull();
        expect(searchEpisodesFTS('what did we do about it?')).toEqual([]);
    });
});

describe('buildFtsQuery() — still injection-safe', () => {
    test('each surviving term is quoted and joined with OR', () => {
        expect(buildFtsQuery('what did we decide about SQLite?')).toBe('"decide" OR "SQLite"');
    });

    test('FTS5 syntax in the input is quoted as literal text, never parsed', () => {
        const q = buildFtsQuery('summary:SQLite NEAR(memory layer) sqlite* ^gate say"hi -x');
        expect(q).toBe(
            '"summary:SQLite" OR "NEAR(memory" OR "layer" OR "sqlite" OR "gate" OR "say""hi" OR "x"',
        );
    });

    test('hostile input runs as a query rather than throwing an FTS5 syntax error', () => {
        for (const hostile of ['") OR * --', '"', 'AND OR NOT', '*', 'a:b:c', '(((', 'NEAR/3 x']) {
            expect(() => searchEpisodesFTS(hostile)).not.toThrow();
        }
    });

    test('a double-quoted segment stays one exact phrase, stop words and all', () => {
        expect(buildFtsQuery('"the memory layer" SQLite "unclosed')).toBe(
            '"the memory layer" OR "SQLite" OR "unclosed"',
        );
        expect(searchEpisodesFTS('"memory layer"').map((e) => e.summary)).toEqual([SQLITE_EPISODE]);
        expect(searchEpisodesFTS('"layer memory"')).toEqual([]);
    });

    test('a hyphenated or dotted chunk stays one phrase', () => {
        expect(buildFtsQuery('src/memory/db.js searchable-marker-token')).toBe(
            '"src/memory/db.js" OR "searchable-marker-token"',
        );
    });
});
