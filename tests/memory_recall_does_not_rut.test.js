/**
 * tests/memory_recall_does_not_rut.test.js
 * -----------------------------------------
 * Working recall must stay working after a month of ordinary conversation.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * `tests/memory_recall_natural_language.test.js` proves the recall fix: a
 * question now recalls an episode it does not quote. It proves it on a vault
 * that has seen no traffic. Reviewing that fix on 2026-09-28 against a COPY of
 * the operator's real vault found what traffic does to it.
 *
 * Every episode `searchEpisodes` returns has its frequency incremented, and
 * frequency feeds the score through `log1p`. While recall matched nothing that
 * loop was dormant. The fix woke it: 30 ordinary turns containing the word
 * "check" took one security-policy episode from frequency 1 to 33, after which
 * "check the database failover RTO" did not recall the failover episode at all.
 * The 45-day decay meant to balance frequency lives in the memory compiler, which
 * has never run (HANDOVER §146.6).
 *
 * The same copy held seven identical copies of that policy episode — the
 * compiler's deduplication, never run either — so "can you check the build"
 * spent all five recall slots on one sentence.
 *
 * The vault below reproduces both shapes: one directly relevant episode, and
 * seven duplicates of a weakly relevant one that shares a common word with
 * ordinary requests.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `recall-no-rut-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { recordEpisode, searchEpisodes } = await import('../src/memory/episodic.js');
const { searchEpisodesFTS } = await import('../src/memory/db.js');
const { HybridMemory } = await import('../src/memory/providers/HybridMemory.js');

const SLA = 'ENTERPRISE SLA PROTOCOL: Database failover RTO is 15 minutes, RPO is 1 minute.';
const POLICY =
    'CAIRN System Security Policy: All custom scripts in scratch/ must be validated via syntax check before execution.';

const EPISODES_ONLY = {
    identity: false,
    working: false,
    episodes: true,
    knowledge: false,
    graph: false,
    vectors: false,
};

/** What automatic recall puts in front of the model for one operator turn. */
async function recalledFor(message) {
    return new HybridMemory().getContext([{ role: 'user', content: message }], EPISODES_ONLY);
}

function occurrences(haystack, needle) {
    return haystack.split(needle).length - 1;
}

// Five DISTINCT episodes that also contain "check". Without them the property
// test below could not fail for the right reason: with de-duplication collapsing
// the seven policy copies into one slot, two distinct candidates always fit in
// five slots, however badly frequency distorted the ranking. Measured: with only
// the policy copies, re-enabling reinforcement left THE PROPERTY green and was
// caught solely by the frequency assertion. With these, it evicts the SLA.
const HEALTH_CHECKS = [1, 2, 3, 4, 5].map(
    (n) => `Health check on build agent ${n} passed; disk, memory and network within limits.`,
);

beforeAll(async () => {
    await recordEpisode({ summary: SLA, tags: ['sla'] });
    for (let i = 0; i < 7; i++) await recordEpisode({ summary: POLICY, tags: ['policy'] });
    for (const h of HEALTH_CHECKS) await recordEpisode({ summary: h, tags: ['health'] });
});

describe('automatic recall does not dig itself a rut', () => {
    test('THE PROPERTY: after 30 ordinary turns, the relevant episode is still recalled', async () => {
        for (let i = 0; i < 30; i++) await recalledFor('can you check the build for me');
        const context = await recalledFor('check the database failover RTO');
        expect(context).toContain('Database failover RTO is 15 minutes');
    });

    test('automatic recall leaves frequency where it was', async () => {
        // Runs after the 30 turns above. Had getContext reinforced, the policy
        // episodes would stand at 31 or more.
        const rows = searchEpisodesFTS('syntax check', { limit: 30 });
        expect(rows.length).toBeGreaterThan(0);
        for (const r of rows) expect(r.frequency).toBe(1);
    });

    test('a deliberate search still reinforces, as it always did', async () => {
        // Read through searchEpisodesFTS, which has no side effect. The first
        // version read `before` from a searchEpisodes call -- which is itself a
        // deliberate search, incremented, and made the arithmetic off by one.
        const [top] = searchEpisodesFTS('failover RTO', { limit: 1 });
        const before = top.frequency;
        await searchEpisodes('failover RTO', { topK: 1 });
        const [after] = searchEpisodesFTS('failover RTO', { limit: 1 });
        expect(after.frequency).toBe(before + 1);
    });
});

describe('one fact, one slot', () => {
    test('seven identical episodes are recalled once, not five times', async () => {
        // A question the policy episode answers best ("syntax" is in it and in
        // nothing else), so all seven copies are candidates for the five slots.
        const context = await recalledFor('what does the policy say about a syntax check?');
        expect(occurrences(context, 'All custom scripts in scratch/')).toBe(1);
    });

    test('and the slots that frees go to different episodes', async () => {
        const hits = await searchEpisodes('check the database failover RTO', {
            topK: 5,
            reinforce: false,
        });
        const summaries = hits.map((h) => h.summary);
        expect(summaries.length).toBe(5);
        expect(new Set(summaries).size).toBe(5);
        expect(summaries).toContain(SLA);
    });
});
