/**
 * tests/progress_budget_wiring.test.js
 *
 * `ProgressBudget` was written, documented at length, and had zero importers —
 * including no test. The agent loop meanwhile ran `while (turn < MAX_TURNS)`
 * against a tunable that an interrupted experiment had left at 3.
 *
 * That is the same shape as the learning loop before 2026-08-10: built, tested,
 * marked working, never called. A module with no call site is not a feature, so
 * these tests assert the WIRING as much as the behaviour.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { ProgressBudget, STOP } from '../src/agents/progressBudget.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the loop is governed by progress, not by a turn count', () => {
    test('agentRunner imports ProgressBudget', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src/agents/agentRunner.js'), 'utf8');
        expect(src).toMatch(/import\s*\{[^}]*ProgressBudget[^}]*\}\s*from\s*'\.\/progressBudget\.js'/);
        expect(src).toMatch(/new ProgressBudget\(/);
        expect(src).toMatch(/budget\.recordTurn\(/);
    });

    test('no file under src/ reads TUNABLES.MAX_TURNS', async () => {
        const offenders = [];
        async function walk(dir) {
            for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    await walk(full);
                    continue;
                }
                if (!entry.name.endsWith('.js')) continue;
                const text = await fs.readFile(full, 'utf8');
                text.split('\n').forEach((line, i) => {
                    const trimmed = line.trim();
                    // Comments recording why it was removed are the point.
                    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
                    if (/TUNABLES\.MAX_TURNS/.test(line)) {
                        offenders.push(`${path.relative(ROOT, full)}:${i + 1}`);
                    }
                });
            }
        }
        await walk(path.join(ROOT, 'src'));
        expect(offenders).toEqual([]);
    });

    test('the config no longer defines MAX_TURNS', async () => {
        const { TUNABLES } = await import('../config/index.js');
        expect(TUNABLES.MAX_TURNS).toBeUndefined();
    });

    test('the system prompt no longer promises the model a turn limit', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src/agents/agentRunner.js'), 'utf8');
        expect(src).not.toMatch(/Max \$\{MAX_TURNS\} turns/);
    });
});

describe('the ratchet cannot write to the live vault', () => {
    test('it writes tunables only into a scratch vault', async () => {
        const src = await fs.readFile(path.join(ROOT, 'tests/ratchet.js'), 'utf8');
        // The specific defect: writing VAULT_DIR/tunables.json.
        expect(src).not.toMatch(/writeFile\(\s*TUNABLES_PATH/);
        expect(src).toMatch(/mkdtemp/);
        expect(src).toMatch(/CAIRN_VAULT_DIR: sweepVaultDir/);
    });

    test('its cleanup is in a finally', async () => {
        const src = await fs.readFile(path.join(ROOT, 'tests/ratchet.js'), 'utf8');
        expect(src).toMatch(/\}\s*finally\s*\{/);
    });

    test('writeTunables refuses to run without a scratch vault', async () => {
        // A guard rather than a convention. If the scratch directory was never
        // created, the write must fail loudly instead of falling back to a
        // default path that might be the real one.
        const src = await fs.readFile(path.join(ROOT, 'tests/ratchet.js'), 'utf8');
        expect(src).toMatch(/refusing to write tunables/i);
    });
});

describe('ProgressBudget behaviour the loop depends on', () => {
    test('a productive agent runs well past the old cap of 3', () => {
        const b = new ProgressBudget();
        for (let i = 1; i <= 12; i++) {
            const v = b.recordTurn({
                action: `tool_${i}`,
                args: { i },
                observation: `distinct observation ${i}`,
            });
            expect(v.continue).toBe(true);
        }
        expect(b.summarise().turns).toBe(12);
    });

    test('a stalling agent stops before the hard ceiling, and says why', () => {
        const b = new ProgressBudget();
        let last = null;
        for (let i = 1; i <= 10; i++) {
            last = b.recordTurn({ action: 'search', args: { q: i }, observation: 'same thing' });
            if (!last.continue) break;
        }
        expect(last.continue).toBe(false);
        expect([STOP.STALLED, STOP.LOOPING]).toContain(last.reason);
        expect(b.summarise().turns).toBeLessThan(10);
        expect(last.detail).toMatch(/no new information|identical/i);
    });

    test('an identical repeated call is a loop, and the detail is actionable', () => {
        const b = new ProgressBudget();
        let last = null;
        for (let i = 0; i < 5; i++) {
            last = b.recordTurn({ action: 'fetch', args: { url: 'x' }, observation: '' });
            if (!last.continue) break;
        }
        expect(last.continue).toBe(false);
        // "Gave up after N turns" is not actionable. This must name the behaviour.
        expect(last.detail).toMatch(/identical arguments/i);
    });

    test('a repeated call that is still producing new information is not a loop', () => {
        // Polling an endpoint while a value changes is legitimate, and killing it
        // would remove the "keep trying until it succeeds" behaviour this exists
        // to enable.
        const b = new ProgressBudget();
        let last = null;
        for (let i = 0; i < 6; i++) {
            last = b.recordTurn({ action: 'poll', args: { id: 1 }, observation: `state ${i}` });
        }
        expect(last.continue).toBe(true);
    });

    test('the wall-clock ceiling can be set from the pillar time budget', async () => {
        const b = new ProgressBudget({ maxWallClockMs: 5 });
        // Sleep past the budget before recording. The first version recorded
        // immediately with a 1ms budget and passed or failed depending on whether
        // the constructor and the call landed in the same millisecond — a test
        // that is right most of the time is a test that will fail in CI for
        // reasons nobody can reproduce.
        await new Promise((r) => setTimeout(r, 25));
        const v = b.recordTurn({ action: 'a', args: {}, observation: 'new' });
        expect(v.continue).toBe(false);
        expect(v.reason).toBe(STOP.TIME_BUDGET);
    });
});
