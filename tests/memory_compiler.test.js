/**
 * tests/memory_compiler.test.js
 * ------------------------------
 * The memory compiler runs, through the governed model path, and never takes a
 * memory out of recall.
 *
 * ── WHAT WAS WRONG (HANDOVER §146.6, §155) ─────────────────────────────────
 *
 * Nothing called startSleepCycle(), so runMemoryCompiler() had never run in any
 * release. Giving it a caller exposed what it would have done:
 *
 *   - collected episodes with searchEpisodesFTS('*'), which finds nothing
 *     because buildFtsQuery('*') is null;
 *   - called the model with a bare fetch, outside runLocalModel: no placement,
 *     no queue, no egress gate, model chosen by name substring;
 *   - archived every source episode, and the recall lens does not read the
 *     knowledge notes that replaced them;
 *   - decayed recency with exp(-age/45) under a constant documented as a
 *     45-day HALF-life (0.37 at 45 days, not 0.5).
 *
 * The model is a stand-in here: these tests are about what the compiler does
 * with an answer, not about any model's summary. The real model was run
 * separately, against a temporary vault on the operator's desktop (§155).
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `memory-compiler-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { recordEpisode, searchEpisodes } = await import('../src/memory/episodic.js');
const db = await import('../src/memory/db.js');
const { runMemoryCompiler, parseRelationships } = await import('../src/memory/compiler.js');
const { computeRecency, RECENCY_HALF_LIFE_DAYS } = await import('../src/memory/scorer.js');

const ROOT = new URL('../', import.meta.url);
const read = (rel) => fs.readFile(new URL(rel, ROOT), 'utf8');
/** Comments describe code; they are not code. */
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const SUMMARY = 'The Apollo project stores memory in SQLite and ships the gate as one module.';

/** A stand-in for the fleet: answers by prompt kind and records every prompt. */
function fakeRunner({ summary = SUMMARY } = {}) {
    const prompts = [];
    return {
        model: 'stand-in-model',
        prompts,
        run: async (prompt) => {
            prompts.push(prompt);
            if (prompt.startsWith("You are CAIRN's memory compiler")) return summary;
            if (prompt.startsWith('Extract all named entities'))
                return '[{"name":"Apollo","type":"project"},{"name":"SQLite","type":"tool"}]';
            if (prompt.startsWith('Given these entities'))
                return '[{"from":"Apollo","relation":"uses","to":"SQLite"}]';
            return '';
        },
    };
}

const compiledIds = () =>
    db
        .getDb()
        .prepare('SELECT episode_id FROM episode_compilations')
        .all()
        .map((r) => r.episode_id);

const APOLLO = [
    'We chose SQLite for Apollo memory because it is embedded.',
    'Apollo gate refactor landed as a single module.',
    'Apollo decided to keep the ledger hash-chained.',
];
const apolloIds = [];

beforeAll(async () => {
    for (const s of APOLLO) apolloIds.push(await recordEpisode({ summary: s, project: 'Apollo' }));
    // Two episodes in another project: below the three a note needs.
    await recordEpisode({ summary: 'Zeta prototype started.', project: 'Zeta' });
    await recordEpisode({ summary: 'Zeta uses a message queue.', project: 'Zeta' });
});

describe('a compile writes one note per project, saying what it is', () => {
    let result;
    let runner;
    beforeAll(async () => {
        runner = fakeRunner();
        result = await runMemoryCompiler({ runner });
    });

    test('the Apollo cluster becomes one knowledge note; Zeta, with two episodes, does not', () => {
        expect(result.notes).toHaveLength(1);
        expect(result.notes[0]).toMatchObject({ category: 'Apollo', episodes: 3 });
        expect(result.episodesCompiled).toBe(3);
        const note = db.getKnowledgeNote('Apollo', result.notes[0].title);
        expect(note.content).toContain(SUMMARY);
    });

    test('the note names its model, its date and every source episode, and says it is a summary', () => {
        const note = db.getKnowledgeNote('Apollo', result.notes[0].title);
        expect(note.content).toContain('stand-in-model');
        for (const id of apolloIds) expect(note.content).toContain(id);
        expect(note.content).toMatch(/model-written summary/);
        expect(note.content).toMatch(/remain in memory and are the record/);
    });

    test('which episodes went into it is recorded', () => {
        expect(compiledIds().sort()).toEqual([...apolloIds].sort());
    });

    test('NOTHING IS ARCHIVED, and recall still finds the episode (the operator decision, 2026-09-30)', async () => {
        const archived = db.getDb().prepare('SELECT COUNT(*) AS n FROM episodes WHERE archived = 1').get().n;
        expect(archived).toBe(0);
        const hits = await searchEpisodes('why did we choose SQLite for Apollo?', {
            minScore: 0,
            reinforce: false,
        });
        expect(hits.map((h) => h.id)).toContain(apolloIds[0]);
    });

    test('entities and the relationship are extracted from the note, and the relationship is STORED', () => {
        // Asserted entities only until 2026-09-30, while every live run stored 0
        // relationships: the test was shaped around what worked.
        expect(db.getEntityByName('Apollo')).toBeTruthy();
        expect(db.getEntityByName('SQLite')).toBeTruthy();
        expect(result.relationships).toBe(1);
        const rows = db.traverseGraph('Apollo', 1);
        expect(rows.map((r) => `${r.from_name} ${r.relation} ${r.to_name}`)).toContain('Apollo uses SQLite');
    });

    test('POSITIVE CONTROL: the model was asked, with the episodes in the prompt', () => {
        const summarise = runner.prompts.find((p) => p.startsWith("You are CAIRN's memory compiler"));
        for (const s of APOLLO) expect(summarise).toContain(s);
    });

    test('the egress gate recognises EVERY prompt it sends as memory, not conversation', async () => {
        // Live on the Spark (2026-09-30) all three calls were recorded as
        // DATA_EGRESS tags ["conversation"]: the prompts carried episodes but
        // not the memory mark, so a cloud placement would have been governed
        // as ordinary conversation rather than by the policy's memory rule.
        const { classify } = await import('../src/trust/egressGate.js');
        expect(runner.prompts.length).toBe(3); // summary, entities, relationships
        for (const p of runner.prompts) expect(classify(p).tags).toContain('memory');
    });
});

describe('a second compile does not summarise the same episodes again', () => {
    test('nothing new, so nothing written', async () => {
        const runner = fakeRunner();
        const again = await runMemoryCompiler({ runner });
        expect(again.notes).toHaveLength(0);
        expect(runner.prompts).toHaveLength(0);
        expect(again.skipped).toMatch(/uncompiled/);
    });

    test('three new Apollo episodes the same day make a SECOND note, not a replacement of the first', async () => {
        for (const s of ['Apollo added recall.', 'Apollo tuned decay.', 'Apollo shipped 2.10.15.'])
            await recordEpisode({ summary: s, project: 'Apollo' });
        const r = await runMemoryCompiler({ runner: fakeRunner({ summary: 'Second Apollo note.' }) });
        expect(r.notes).toHaveLength(1);
        const notes = db.listKnowledgeByCategory('Apollo');
        expect(notes).toHaveLength(2);
        // listKnowledgeByCategory returns titles; read each note's content.
        const contents = notes.map((n) => db.getKnowledgeNote('Apollo', n.title).content).join('\n');
        expect(contents).toContain(SUMMARY);
        expect(contents).toContain('Second Apollo note.');
    });
});

describe('when the model gives nothing, nothing is written or recorded', () => {
    beforeAll(async () => {
        for (const s of ['Hermes one.', 'Hermes two.', 'Hermes three.'])
            await recordEpisode({ summary: s, project: 'Hermes' });
    });

    test('an empty answer', async () => {
        const before = compiledIds().length;
        const r = await runMemoryCompiler({ runner: fakeRunner({ summary: '' }) });
        expect(r.notes).toHaveLength(0);
        expect(compiledIds()).toHaveLength(before);
        expect(db.listKnowledgeByCategory('Hermes')).toHaveLength(0);
    });

    test("the fleet's own exhaustion marker is not a summary", async () => {
        const r = await runMemoryCompiler({
            runner: fakeRunner({ summary: '[CAIRN: the model spent its budget thinking]' }),
        });
        expect(r.notes).toHaveLength(0);
        expect(db.listKnowledgeByCategory('Hermes')).toHaveLength(0);
    });

    test('a runner that throws', async () => {
        const r = await runMemoryCompiler({
            runner: {
                model: 'm',
                run: async () => {
                    throw new Error('host unreachable');
                },
            },
        });
        expect(r.notes).toHaveLength(0);
        expect(db.listKnowledgeByCategory('Hermes')).toHaveLength(0);
    });
});

describe('recency decays with a true 45-day half-life', () => {
    test('an episode 45 days old decays to 0.5, one from today stays near 1', () => {
        const old = db.insertEpisode({
            summary: 'An old decision about backups.',
            date: new Date(Date.now() - 45 * 86400000).toISOString(),
        });
        const fresh = db.insertEpisode({ summary: 'A decision made today.', date: new Date().toISOString() });
        const n = db.decayRecencyScores();
        expect(n).toBeGreaterThanOrEqual(2);
        const score = (id) =>
            db.getDb().prepare('SELECT recency_score AS s FROM episodes WHERE id = ?').get(id).s;
        expect(score(old)).toBeCloseTo(0.5, 2);
        expect(score(fresh)).toBeGreaterThan(0.99);
    });

    test('computeRecency agrees with the stored decay', () => {
        expect(RECENCY_HALF_LIFE_DAYS).toBe(45);
        expect(computeRecency(new Date(Date.now() - 45 * 86400000).toISOString())).toBeCloseTo(0.5, 2);
        expect(computeRecency(new Date(Date.now() - 900 * 86400000).toISOString())).toBe(0.1);
    });
});

describe('it goes through the governed model path, and something in production starts it', () => {
    test('no bare fetch; the model comes from runLocalModel with the reasoning role', async () => {
        const src = code(await read('src/memory/compiler.js'));
        expect(src).not.toMatch(/\bfetch\(/);
        expect(src).toMatch(/getBestModelForCapability\('reasoning'\)/);
        expect(src).toMatch(/runLocalModel\(/);
        // Named as COMPASS for placement and the egress record, and given room
        // to reason: the live run on the Spark logged "beacon", and 2,048 tokens
        // of reasoning with no note.
        expect(src).toMatch(/pillar: 'compass'/);
        expect(src).toMatch(/numPredict: COMPILER_NUM_PREDICT/);
        expect(src).toMatch(/const COMPILER_NUM_PREDICT = (\d{4,})/);
        expect(Number(src.match(/const COMPILER_NUM_PREDICT = (\d+)/)[1])).toBeGreaterThan(3072);
        expect(src).not.toMatch(/archiveEpisode/);
        expect(src).not.toMatch(/searchEpisodesFTS\('\*'/);
    });

    test('src/api/server.js calls startSleepCycle() at startup', async () => {
        const src = code(await read('src/api/server.js'));
        expect(src).toMatch(/import \{[^}]*\bstartSleepCycle\b[^}]*\} from '\.\.\/memory\/index\.js'/);
        const listen = src.slice(src.indexOf('app.listen(PORT'));
        expect(listen).toMatch(/\bstartSleepCycle\(\);/);
    });

    test('startSleepCycle is the route to the compiler, and starts once', async () => {
        const src = code(await read('src/memory/index.js'));
        expect(src).toMatch(/await runMemoryCompiler\(\)/);
        const { startSleepCycle } = await import('../src/memory/index.js');
        startSleepCycle();
        expect(startSleepCycle()).toBe(false);
    });
});

// ── RELATIONSHIPS: the real replies, captured 2026-09-30 on the operator's desktop ──
//
// Every live compile recorded 0 relationships and logged nothing. Captured
// again, each model returned usable relationships once it had a budget, so the
// zero was run-to-run variation the stage made invisible: an empty array, items
// without the fields, and no array at all were each silent. And qwen2.5:7b
// related five made-up things that upsertRelationship would have created.
describe('relationships are parsed from what models actually send', () => {
    const ORION = [
        'Orion',
        'TimescaleDB',
        'InfluxDB',
        'Postgres',
        'Alert thresholds',
        'CPU usage',
        'on-call engineer',
        'Grafana',
    ].map((name) => ({ name, type: name === 'Orion' ? 'project' : 'tool' }));

    test('qwen2.5:7b (live): 4 kept, 5 refused for naming things that were not extracted', () => {
        const reply = [
            '```json',
            '[',
            '    {"from": "Orion", "relation": "uses", "to": "TimescaleDB"},',
            '    {"from": "Orion", "relation": "depends_on", "to": "Postgres"},',
            '    {"from": "Alert thresholds", "relation": "defines", "to": "CPU usage"},',
            '    {"from": "on-call engineer", "relation": "notifies_when", "to": "alert_thresholds_exceeded"},',
            '    {"from": "TimescaleDB", "relation": "stores", "to": "telemetry_data"},',
            '    {"from": "InfluxDB", "relation": "replaced_by", "to": "TimescaleDB"},',
            '    {"from": "Postgres", "relation": "exists_in", "to": "infrastructure"},',
            '    {"from": "Grafana", "relation": "used_for", "to": "dashboard"},',
            '    {"from": "Dashboard", "relation": "implements", "to": "version_11"}',
            ']',
            '```',
        ].join('\n');
        const r = parseRelationships(reply, ORION);
        expect(r.accepted.map((x) => `${x.from} ${x.relation} ${x.to}`)).toEqual([
            'Orion uses TimescaleDB',
            'Orion depends_on Postgres',
            'Alert thresholds defines CPU usage',
            'InfluxDB replaced_by TimescaleDB',
        ]);
        expect(r.refused).toHaveLength(5);
        expect(r.refused.map((x) => x.why).join(' ')).toMatch(/"telemetry_data" is not an extracted entity/);
    });

    test('qwen3.5:122b on the Spark (live, pretty-printed and fenced): all 4 kept', () => {
        const entities = ['Orion', 'TimescaleDB', 'InfluxDB', 'PostgreSQL', 'Grafana 11', 'cert-manager'].map(
            (name) => ({ name }),
        );
        const reply =
            '```json\n[\n  {\n    "from": "Orion",\n    "relation": "uses",\n    "to": "TimescaleDB"\n  },\n  {\n    "from": "TimescaleDB",\n    "relation": "depends_on",\n    "to": "PostgreSQL"\n  },\n  {\n    "from": "TimescaleDB",\n    "relation": "replaces",\n    "to": "InfluxDB"\n  },\n  {\n    "from": "Grafana 11",\n    "relation": "uses",\n    "to": "TimescaleDB"\n  }\n]\n```';
        const r = parseRelationships(reply, entities);
        expect(r.accepted).toHaveLength(4);
        expect(r.refused).toHaveLength(0);
        expect(r.accepted[0].fromType).toBe('concept'); // no type given: the stored default
    });

    test('an entity is matched case-insensitively and stored under its extracted spelling', () => {
        const r = parseRelationships('[{"from":"orion","relation":"Depends On","to":"POSTGRES"}]', ORION);
        expect(r.accepted).toEqual([
            { from: 'Orion', relation: 'depends_on', to: 'Postgres', fromType: 'project', toType: 'tool' },
        ]);
    });

    test('a bracket before the JSON does not hide it', () => {
        const r = parseRelationships(
            'Using the entities [above]:\n[{"from":"Orion","relation":"uses","to":"Grafana"}]',
            ORION,
        );
        expect(r.accepted).toHaveLength(1);
    });

    test('every empty outcome says why', () => {
        expect(parseRelationships('[]', ORION).reason).toBe('the model returned an empty array');
        expect(parseRelationships('No relationships are obvious.', ORION).reason).toBe(
            'the reply contained no JSON array',
        );
        expect(
            parseRelationships('[CAIRN: qwen3.5:122b used its entire 2048-token budget reasoning]', ORION)
                .reason,
        ).toMatch(/^the fleet reported/);
        const r = parseRelationships(
            '[{"source":"Orion","type":"uses","target":"Grafana"},{"from":"Orion","relation":"is","to":"Orion"}]',
            ORION,
        );
        expect(r.reason).toBe('every relationship was refused');
        expect(r.refused.map((x) => x.why)).toEqual([
            'missing from, relation or to',
            '"Orion" related to itself',
        ]);
    });

    test('a repeated relationship is kept once', () => {
        const one = '{"from":"Orion","relation":"uses","to":"Grafana"}';
        expect(parseRelationships(`[${one},${one}]`, ORION).accepted).toHaveLength(1);
    });
});
