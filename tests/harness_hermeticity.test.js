/**
 * tests/harness_hermeticity.test.js
 * ----------------------------------
 * Acceptance suite for the fleet benchmark harness's own honesty.
 *
 * A benchmark is a measuring instrument, and this codebase's recurring defect —
 * a failure that returns something indistinguishable from success — is worse in
 * an instrument than in a feature. A wrong answer from a pillar gets noticed by
 * the operator. A wrong number in `fleet_config.json` gets consumed by
 * `getBestModelForCapability()` and by Tier 2 outcome routing, where nobody looks at it
 * again and it quietly decides which model runs which pillar.
 *
 * Three properties are asserted here, each of which was violated before:
 *
 *   1. HERMETIC. The harness swaps `toolRegistry.executeTool` for a mock, but
 *      "we mocked the registry, therefore nothing escapes" is a claim about
 *      every call site rather than an observation about this run. It is now
 *      measured: any outbound request during evaluation throws and is recorded.
 *
 *   2. GRADABLE. A task whose `expectedResultRegex` is satisfied by the mock's
 *      own output measures the mock. The proposal that prompted this suite was
 *      to enrich the mocks "so model regex assertions pass instantly" — which
 *      would have made `temporal_recency` pass for any model that called
 *      `search_web` at all, having read nothing.
 *
 *   3. TIERED. `rapid` and `core` are different questions and their answers used
 *      to be stored under the same field names, so a two-task run overwrote a
 *      sixteen-task run. `pull_complete` fires a rapid pass automatically after
 *      provisioning, so installing a model degraded the recorded capability of
 *      every model the pass touched.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Temp vault BEFORE importing the harness — FLEET_PATH is resolved at module
// load from VAULT_DIR, so setting this afterwards writes to the real vault.
const TEST_VAULT = path.join(os.tmpdir(), `cairn-harness-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

beforeAll(async () => {
    await fs.mkdir(TEST_VAULT, { recursive: true });
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('A result assertion the mock satisfies is not scored', () => {
    test('mock output that matches the regex makes the task ungradable', async () => {
        const { resultIsGradable } = await import('../src/fleet/harness.js');
        // The shape the enrichment proposal would have produced. Single line,
        // because `.` does not cross a newline without the `s` flag — which is a
        // finding in its own right about temporal_recency's regex, recorded in
        // tests/suites/live_benchmarks.json: it requires all three tokens on ONE
        // line, and `formatResults` in tools/search.js emits them on three, so
        // that task could not have passed against real search output either.
        const enrichedMock = 'Source: example.com | Published: 2026-01-01 | Flight 13 flew.';
        const verdict = resultIsGradable('(?=.*Source:)(?=.*Published:)(?=.*(Flight.?12|Flight.?13))', [
            enrichedMock,
        ]);
        expect(verdict.gradable).toBe(false);
        // The reason has to be actionable, not just a refusal.
        expect(verdict.reason).toMatch(/satisfied by the harness's own mock output/i);
        expect(verdict.reason).toMatch(/live suite/i);
    });

    test('a regex the mock does not satisfy still grades normally', async () => {
        const { resultIsGradable } = await import('../src/fleet/harness.js');
        expect(resultIsGradable('Tokyo', ['Accepted by the benchmark harness.']).gradable).toBe(true);
        // No assertion and no tool output are both fine.
        expect(resultIsGradable(null, ['anything']).gradable).toBe(true);
        expect(resultIsGradable('Tokyo', []).gradable).toBe(true);
    });

    test('every shipped mock return fails to satisfy every shipped result regex', async () => {
        // The property, checked against the real suite and the real mocks rather
        // than against an example. If someone adds a task whose expected result
        // happens to appear in a mock, this fails at review time instead of
        // producing a benchmark that cannot fail.
        const { resultIsGradable } = await import('../src/fleet/harness.js');
        const src = await fs.readFile(path.join(ROOT, 'src/fleet/harness.js'), 'utf8');
        const block = src.slice(src.indexOf('const MOCK_RETURNS = {'));
        const mockText = block.slice(0, block.indexOf('\n};'));

        const suite = JSON.parse(
            await fs.readFile(path.join(ROOT, 'tests/suites/core_benchmarks.json'), 'utf8'),
        );
        for (const task of suite) {
            if (!task.expectedResultRegex) continue;
            const verdict = resultIsGradable(task.expectedResultRegex, [mockText]);
            expect({ id: task.id, gradable: verdict.gradable }).toEqual({ id: task.id, gradable: true });
        }
    });
});

describe('The hermetic suite contains only hermetically gradable tasks', () => {
    let suite;
    beforeAll(async () => {
        suite = JSON.parse(await fs.readFile(path.join(ROOT, 'tests/suites/core_benchmarks.json'), 'utf8'));
    });

    test('no task grades the output of a tool the harness mocks', () => {
        // `reasoning_math` asked the model to use `calculate` and then graded
        // whether the answer contained 3500 — with `calculate` mocked, the only
        // way to score was for the model to do the arithmetic itself, so the task
        // simultaneously required and forbade using the tool. `python_sandbox`
        // had the identical shape. Both now grade the call and its arguments.
        const graded = suite.filter((t) => t.expectedResultRegex).map((t) => t.id);
        expect(graded).not.toContain('reasoning_math');
        expect(graded).not.toContain('python_sandbox');
    });

    test('temporal_recency lives in the live suite, not this one', async () => {
        expect(suite.find((t) => t.id === 'temporal_recency')).toBeUndefined();
        const live = JSON.parse(
            await fs.readFile(path.join(ROOT, 'tests/suites/live_benchmarks.json'), 'utf8'),
        );
        const moved = live.find((t) => t.id === 'temporal_recency');
        expect(moved).toBeDefined();
        // Moving a task out of the default run without recording why is how a
        // suite quietly shrinks. The reason travels with it.
        expect(moved.whyNotHermetic).toBeTruthy();
        expect(moved.whyNotHermetic.length).toBeGreaterThan(40);
    });

    test('every task declares a tier, and rapid spans more than one domain', () => {
        for (const t of suite) {
            expect({ id: t.id, tier: t.tier }).toEqual({
                id: t.id,
                tier: expect.stringMatching(/^(rapid|core)$/),
            });
        }
        const rapid = suite.filter((t) => t.tier === 'rapid');
        expect(rapid.length).toBeGreaterThan(0);
        // `tasks.slice(0, 2)` took the first two entries, both coding/save_script,
        // so "rapid" measured coding twice and reported a cross-domain scores
        // object containing one domain.
        expect(new Set(rapid.map((t) => t.domain)).size).toBeGreaterThan(1);
    });

    test('rapid is selected by tier, not by array position', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src/fleet/harness.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/tasks\.slice\(0,\s*2\)/);
        expect(code).toMatch(/t\.tier === 'rapid'/);
    });
});

describe('Suite results are tiered, so a rapid run cannot speak for a core run', () => {
    const CORE = {
        passed: 12,
        total: 16,
        scores: { coding: { passed: 4, total: 5 } },
        ungradable: [],
    };
    const RAPID = { passed: 1, total: 2, scores: { coding: { passed: 1, total: 1 } }, ungradable: [] };

    test('a rapid run after a core run leaves the core numbers authoritative', async () => {
        const { persistModelResult } = await import('../src/fleet/harness.js');
        await persistModelResult('m1', { tps: 20, suite: 'core', correctness: CORE });
        const after = await persistModelResult('m1', { tps: 21, suite: 'rapid', correctness: RAPID });

        // The flat fields are what getBestModelForCapability() reads.
        expect(after.passed).toBe(12);
        expect(after.total).toBe(16);
        expect(after.suite).toBe('core');
        // The rapid numbers are RECORDED, just not authoritative. Discarding them
        // would trade one silent overwrite for another.
        expect(after.suites.rapid.total).toBe(2);
        expect(after.suites.core.total).toBe(16);
        // Speed is a single measurement regardless of suite, so it does update.
        expect(after.tps).toBe(21);
    });

    test('a core run after a rapid run takes over', async () => {
        const { persistModelResult } = await import('../src/fleet/harness.js');
        await persistModelResult('m2', { tps: 10, suite: 'rapid', correctness: RAPID });
        const after = await persistModelResult('m2', { tps: 11, suite: 'core', correctness: CORE });
        expect(after.suite).toBe('core');
        expect(after.total).toBe(16);
    });

    test('persist:false records nothing on disk but still returns the numbers', async () => {
        const { persistModelResult } = await import('../src/fleet/harness.js');
        const fleetPath = path.join(TEST_VAULT, 'fleet_config.json');
        const before = await fs.readFile(fleetPath, 'utf8').catch(() => '');
        const result = await persistModelResult('m3-not-written', {
            tps: 5,
            suite: 'core',
            correctness: CORE,
            persist: false,
        });
        expect(result.total).toBe(16);
        const after = await fs.readFile(fleetPath, 'utf8').catch(() => '');
        expect(after).toBe(before);
    });

    test('unrelated fields on a model entry survive a run', async () => {
        // Rule 2: merge, never replace. The CLI harness used to assign
        // `fleetConfig[model].benchmarks = stats` wholesale.
        const { persistModelResult } = await import('../src/fleet/harness.js');
        const fleetPath = path.join(TEST_VAULT, 'fleet_config.json');
        const cfg = JSON.parse(await fs.readFile(fleetPath, 'utf8'));
        cfg.m4 = { role: 'forge', benchmarks: { somethingElse: 'keep-me' } };
        await fs.writeFile(fleetPath, JSON.stringify(cfg, null, 2), 'utf8');

        const after = await persistModelResult('m4', { tps: 1, suite: 'core', correctness: CORE });
        expect(after.somethingElse).toBe('keep-me');
        const reread = JSON.parse(await fs.readFile(fleetPath, 'utf8'));
        expect(reread.m4.role).toBe('forge');
    });
});

describe('Hermeticity is measured, not assumed', () => {
    test('an outbound request throws and names the destination', async () => {
        const { installNetworkGuard } = await import('../src/fleet/harness.js');
        const guard = installNetworkGuard();
        try {
            await guard.run(async () => {
                await expect(globalThis.fetch('https://duckduckgo.com/?q=x')).rejects.toThrow(
                    /Outbound request to https:\/\/duckduckgo\.com/,
                );
            });
            expect(guard.violations).toHaveLength(1);
        } finally {
            guard.restore();
        }
    });

    test('the message points at the bypass rather than at an allow-list', async () => {
        // The rejected alternative was a NODE_ENV==='test' branch in
        // tools/search.js returning simulated results — a result-fabricating path
        // in a production module behind an environment variable. A live call
        // during a benchmark means something reached execution without going
        // through the registry, and that is the thing to find.
        const { installNetworkGuard } = await import('../src/fleet/harness.js');
        const guard = installNetworkGuard();
        try {
            await guard.run(async () => {
                await globalThis.fetch('https://example.com');
                throw new Error('expected the guard to throw');
            });
        } catch (e) {
            expect(e.message).toMatch(/without passing through the registry/i);
        } finally {
            guard.restore();
        }
    });

    test('the refusal propagates through promises and timers inside the run', async () => {
        // The property that makes scoping safe: a call the evaluation causes is
        // still inside the context however many async hops later it happens. If
        // AsyncLocalStorage did not propagate, a tool that reached the network
        // from a timer would escape the guard and the breach would go unrecorded.
        const { installNetworkGuard } = await import('../src/fleet/harness.js');
        const guard = installNetworkGuard();
        try {
            await guard.run(async () => {
                await new Promise((r) => setTimeout(r, 1));
                await expect(globalThis.fetch('https://example.net')).rejects.toThrow(/Outbound request/);
            });
            expect(guard.violations).toHaveLength(1);
        } finally {
            guard.restore();
        }
    });

    test('a call the benchmark did not cause is NOT refused', async () => {
        /*
         * ── THE DEFECT THIS CLOSES ──────────────────────────────────────────
         *
         * The guard replaced `globalThis.fetch` for the whole PROCESS while a
         * benchmark ran — minutes, in a desktop application the operator is
         * still using. Reported live on 2026-08-24: two error blocks on one
         * screen, a cloud chat turn and the Ollama model-library refresh, both
         * refused with a message about `toolRegistry.executeTool` and both
         * ending "find that path rather than allow-listing this URL". Nothing
         * was wrong with either feature.
         *
         * Without a control case this whole describe block passes against a
         * guard that refuses everything, which is exactly what it did.
         */
        const { installNetworkGuard } = await import('../src/fleet/harness.js');
        const real = globalThis.fetch;
        let reached = null;
        globalThis.fetch = async (u) => {
            reached = String(u);
            return { ok: true };
        };
        const guard = installNetworkGuard();
        try {
            // Installed, and this call is not part of the run.
            const res = await globalThis.fetch('https://ollama.com/library');
            expect(res.ok).toBe(true);
            expect(reached).toBe('https://ollama.com/library');
            expect(guard.violations).toHaveLength(0);
        } finally {
            guard.restore();
            globalThis.fetch = real;
        }
    });

    test('the benchmark loop is actually wrapped in the guarded context', async () => {
        // Installing the guard and forgetting to wrap would measure hermeticity
        // that is not being enforced — a guard proving an arrangement exists and
        // nothing about whether anything reaches it (standing lesson 4). The
        // wrapping cannot be observed without running a full benchmark, so it is
        // asserted structurally, at the one production call site.
        const src = await fs.readFile(new URL('../src/fleet/harness.js', import.meta.url), 'utf8');
        expect(src).toMatch(/netGuard\.run\(evaluate\)/);
    });

    test('Ollama is allowed, because running local models IS the benchmark', async () => {
        const { installNetworkGuard } = await import('../src/fleet/harness.js');
        const real = globalThis.fetch;
        let sawLocal = null;
        globalThis.fetch = async (u) => {
            sawLocal = String(u);
            return { ok: true };
        };
        const guard = installNetworkGuard();
        try {
            await globalThis.fetch('http://127.0.0.1:11434/api/generate');
            expect(sawLocal).toBe('http://127.0.0.1:11434/api/generate');
            expect(guard.violations).toHaveLength(0);
        } finally {
            guard.restore();
            globalThis.fetch = real;
        }
    });

    test('restore puts the original fetch back', async () => {
        const { installNetworkGuard } = await import('../src/fleet/harness.js');
        const before = globalThis.fetch;
        const guard = installNetworkGuard();
        expect(globalThis.fetch).not.toBe(before);
        guard.restore();
        expect(globalThis.fetch).toBe(before);
    });
});

describe('A benchmark run teaches routing nothing', () => {
    // THE HAZARD
    // agentRunner records an agent-step outcome into `model_outcomes` on every
    // exit, and Tier 2 routing consumes that table. The harness drives runAgent
    // with `toolRegistry.executeTool` mocked, so a benchmark that recorded outcomes
    // would teach the router from runs where no tool actually did anything — the
    // same class of defect as a result assertion the mock satisfies, arriving
    // through the learning loop instead of through the score.
    //
    // The guard is that agentRunner does not score a model it did not choose: an
    // override is the caller's instruction, not CAIRN's decision. A benchmark
    // always pins its model — a benchmark that did not would not be measuring
    // anything — so benchmark runs are excluded by construction.
    //
    // Asserted as the PROPERTY, not the mechanism. If someone later stops pinning
    // the model, or removes the override guard, this goes red and says why.

    test('the harness pins the model it is measuring', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src/fleet/harness.js'), 'utf8');
        // Comments stripped BEFORE matching, not after: there is a trailing `//`
        // comment sitting between two arguments of this very call, and the first
        // draft of this assertion failed on it. Same rule as every other source
        // assertion in this repo, and it bites in the positive direction too.
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        const start = code.indexOf('await runAgent(');
        expect(start).toBeGreaterThan(-1);
        const call = code.slice(start, start + 400);
        // The 4th positional argument to runAgent is overrideModel.
        expect(call).toMatch(/runAgent\(\s*\{[\s\S]*?\},\s*'HarnessRun',\s*null,\s*model,/);
    });

    test('agentRunner does not score a model it did not choose', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src/agents/agentRunner.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        // Comments stripped first: four of the nine test failures in the 2026-08-08
        // session matched a comment explaining the very bug being guarded.
        expect(code).toMatch(/overridden/);
        expect(code).toMatch(/trace\.overridden\)\s*return;/);
    });

    test('the recorder is reached from one place, so no exit can skip or double it', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src/agents/agentRunner.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        // runAgentInner returns from four places and a `break` falls into a fifth.
        // Recording per exit is the per-route guard pattern that missed a route
        // twice in the orchestrator.
        expect((code.match(/recordAgentStepOutcome\(/g) || []).length).toBe(2); // definition + one call
        expect(code).toMatch(/finally\s*\{/);
    });
});

describe('tools/search.js stays free of test-mode awareness', () => {
    test('no NODE_ENV branch fabricates search results', async () => {
        // If that variable ever leaked into a packaged run, CAIRN would invent
        // search results and report them as searched — the worst row in the
        // handover's §1 table, in the module whose whole job is to fetch.
        const src = await fs.readFile(path.join(ROOT, 'tools/search.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/NODE_ENV/);
        expect(code).not.toMatch(/process\.env\.\w*TEST/i);
    });
});

describe('The CLI harness is a front end, not a second implementation', () => {
    let cli;
    beforeAll(async () => {
        cli = await fs.readFile(path.join(ROOT, 'tests/capability_harness.js'), 'utf8');
    });

    test('it delegates to runFleetHarness', () => {
        expect(cli).toMatch(/import \{ runFleetHarness \} from '\.\.\/src\/fleet\/harness\.js'/);
        expect(cli).toMatch(/await runFleetHarness\(/);
    });

    test('it no longer carries its own scoring loop or tool mock', () => {
        const code = cli.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/toolRegistry\.executeTool\s*=/);
        expect(code).not.toMatch(/expectedResultRegex/);
        expect(code).not.toMatch(/Calling tool:/);
    });

    test('it does not build the vault path by hand', () => {
        // ADR-0012. `process.cwd() + '/vault'` is correct in a dev checkout and
        // silently wrong in the packaged app.
        const code = cli.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/'vault'/);
        expect(code).not.toMatch(/fleet_config\.json/);
    });

    test('writing is opt-in, so a benchmark does not mutate what it measures', () => {
        expect(cli).toMatch(/persist:\s*opts\.persist/);
        expect(cli).toMatch(/persist:\s*false/);
    });
});
