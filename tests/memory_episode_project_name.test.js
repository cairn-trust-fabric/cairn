/**
 * tests/memory_episode_project_name.test.js
 * ------------------------------------------
 * An episode names its project, in the prompt and in its file, by name.
 *
 * ── WHAT WAS WRONG (HANDOVER §156, §159) ───────────────────────────────────
 *
 * formatEpisodesForPrompt printed `ep.project_id`, so recall handed the model
 * "[edbbfea1-d187-…]" on every episode while the compiled note beside them said
 * "[Orion]", and nothing said they were the same project. The episode's
 * Markdown file wrote the same UUID as `project:`, where knowledge notes write
 * the project's name.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `episode-project-name-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { recordEpisode, searchEpisodes, formatEpisodesForPrompt } = await import('../src/memory/episodic.js');
const { getProjectByName } = await import('../src/memory/db.js');
const { HybridMemory } = await import('../src/memory/providers/HybridMemory.js');

const SUMMARY = 'Decided to store Orion telemetry in TimescaleDB rather than InfluxDB.';
let projectId;

beforeAll(async () => {
    await recordEpisode({ summary: SUMMARY, project: 'Orion' });
    await recordEpisode({ summary: 'A note about backups with no project.' });
    projectId = getProjectByName('Orion').id;
});

describe('the prompt names the project', () => {
    test('a searched episode renders [Orion], never its id', async () => {
        const hits = await searchEpisodes('TimescaleDB Orion telemetry', { minScore: 0, reinforce: false });
        const out = formatEpisodesForPrompt(hits.filter((h) => h.summary === SUMMARY));
        expect(out).toContain('[Orion]');
        expect(out).not.toContain(projectId);
    });

    test('and so does the recall context a model is given', async () => {
        const ctx = await new HybridMemory().getContext([
            { role: 'user', content: 'what did we decide about Orion telemetry?' },
        ]);
        expect(ctx).toContain('[Orion]');
        expect(ctx).not.toContain(projectId);
    });

    test('an episode with no project has no bracket', async () => {
        const hits = await searchEpisodes('backups', { minScore: 0, reinforce: false });
        const out = formatEpisodesForPrompt(hits);
        expect(out).toMatch(/^\[\d{4}-\d{2}-\d{2}\] \(score/);
    });

    test('a project row that no longer exists falls back to its id, labelled', () => {
        const out = formatEpisodesForPrompt([{ date: '2026-09-30', project_id: 'gone-1234', summary: 'x' }]);
        expect(out).toContain('[project gone-1234]');
    });
});

describe("the episode's file names the project, and keeps the id", () => {
    test('project: Orion and project_id: <uuid>', async () => {
        const dir = path.join(SUITE_VAULT, 'episodes');
        let text = '';
        // The file is written asynchronously; wait for it rather than race it.
        for (let i = 0; i < 50 && !text.includes(SUMMARY); i++) {
            const files = await fs.readdir(dir, { recursive: true }).catch(() => []);
            for (const f of files.filter((x) => String(x).endsWith('.md'))) {
                const t = await fs.readFile(path.join(dir, String(f)), 'utf8');
                if (t.includes(SUMMARY)) text = t;
            }
            if (!text) await new Promise((r) => setTimeout(r, 50));
        }
        expect(text).toMatch(/^project: Orion$/m);
        expect(text).toMatch(new RegExp(`^project_id: ${projectId}$`, 'm'));
    });
});
