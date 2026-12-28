// src/fleet/harness.js
//
// THE canonical fleet evaluation harness. This is the one place model
// capability data gets produced. Both the Jest-facing CLI entry
// (tests/capability_harness.js) and the live UI-triggered path
// (src/fleet/benchmark.js, wired to the "Run Capability Benchmark" button)
// call into runFleetHarness() below. There is deliberately no second
// implementation anywhere else — if model evaluation logic needs to change,
// it changes here, once, for both invocation paths.
//
// Design rules this file exists to enforce:
//   1. Every run measures BOTH speed (tokens/sec) and correctness (task
// pass-rate per domain) in the same pass — neither dimension is
// discarded, and getBestModelForCapability() in fleet/index.js consumes both.
//   2. Results are merged into any existing benchmarks object per model,
// never replaced wholesale — running this harness can never silently
// destroy data collected by an earlier run.
//   3. Results are persisted to vault/fleet_config.json incrementally,
// immediately after each model finishes — a crash or manual cancel
// partway through never loses progress already made.
//   4. Tool execution is always mocked inside this harness, regardless of
// caller. Benchmarking must never trigger a real command, script,
// browser action, or file write on the host. This is now MEASURED rather
// than asserted: installNetworkGuard() fails the run on any outbound
// request during evaluation and names the URL, because "we mock the
// registry, therefore nothing escapes" is a claim about every call site
// rather than an observation about this one.
//   5. Suites are tiered, and so are the numbers they produce. A `rapid` run
// records under suites.rapid and cannot overwrite a `core` run's scores;
// the flat fields getBestModelForCapability() reads are projected from the
// DEEPEST suite on record, not from whichever ran last.
//   6. A result assertion that the harness's own mock output satisfies is not
// scored at all. See resultIsGradable() — a benchmark that cannot fail
// is worse than no benchmark, because Tier 2 outcome routing consumes it.

import fs from 'fs/promises';
import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { runAgent } from '../agents/agentRunner.js';
import { runLocalModel } from './index.js';
// Static, unlike the defensive lazy import below: `isHardwareFeasible` needs to
// know which HOST would run a model, and a benchmark that cannot answer that
// measures every model against the wrong machine. `./index.js` already imports
// this module, so it is a hard dependency of this file either way.
import {
    baseForModel,
    endpointForUrl,
    loadInferenceEndpoints,
    getEndpoint,
    hostFromEndpoint,
    LOCAL_ENDPOINT_ID,
} from './inferenceEndpoint.js';
import { deriveTps, GRADER_VERSION } from './benchmarkPlausibility.js';
import { gateRecommendations } from './recommendationFit.js';
import { describeHost, hostFromProfile } from '../hardware/host.js';
import { toolRegistry } from '../gateway/toolRegistry.js';
// The names this product actually has, so a model's plan-step prose arriving as
// a 'tool name' is not graded as a tool call. See KNOWN_TOOL_NAMES below.
import { toolDefinitions } from '../../tools/definitions.js';
import {
    ROOT_DIR,
    VAULT_DIR,
    MODEL_REGISTRY,
    OLLAMA_URL,
    systemHardwareProfile,
    DEFAULT_CLOUD_MODEL,
} from '../../config/index.js';
// The pillar block in the SOTA prompt below is GENERATED from ROLE_REQUIREMENTS
// rather than written out, so a requirement added there reaches the cloud query
// with no second copy to forget.
import { describePillarsForPrompt } from './modelAdvisor.js';
// One implementation of "is this the same model, newer" — see supersession.js.
// A second copy here is how the family-slug table below came to map `qwen3.8`
// onto `qwen2.5:27b`, a tag that has never existed.
import { newerInstalledGeneration } from './supersession.js';

const FLEET_PATH = path.join(VAULT_DIR, 'fleet_config.json');
const SUITE_PATH = path.join(ROOT_DIR, 'tests', 'suites', 'core_benchmarks.json');

const SPEED_PROBE = {
    prompt: 'Respond with exactly one word: ACKNOWLEDGE.',
    check: (response) => typeof response === 'string' && response.toLowerCase().includes('acknowledge'),
};

// Rule 4: tool execution is always mocked, unconditionally, the moment this
// module is loaded. Neither caller (Jest CLI nor the live API route) can
// accidentally run this harness with real tool execution enabled.
//
// This mock also records every call it receives — name AND args — into
// lastToolCalls. Tasks run strictly sequentially (see runCorrectnessTasks),
// so resetting this array immediately before each task and reading it
// immediately after is safe and gives an accurate per-task capture. This is
// what actually makes expectedArgsRegex checkable: the previous version of
// this harness (and the one it replaced) only ever recovered the tool NAME
// by parsing the "Calling tool: X" broadcast log line, which carries no
// argument information at all — meaning expectedArgsRegex on six existing
// tasks (coding_fib, coding_js, general_weather, browser_act,
// publish_designer, mcp_discovery) has silently never been checked. Any
// task using expectedArgsRegex was passing on tool-name match alone,
// regardless of whether the arguments were actually correct.
let lastToolCalls = [];
const realExecuteTool = toolRegistry.executeTool?.bind(toolRegistry);

/**
 * Fixed-shape returns, so an agent has something plausible to continue from.
 *
 * These are deliberately TASK-INDEPENDENT. The temptation is to make each mock
 * return whatever the task's `expectedResultRegex` is looking for, which makes
 * the benchmark fast and green and meaningless: the score would then measure the
 * mock, not the model. `temporal_recency` is the clearest case — its regex wants
 * `Source:`, `Published:` and a flight number, so a `search_web` mock containing
 * those three strings passes it for any model that calls the tool at all, having
 * read nothing.
 *
 * That is the §1 pattern relocated into the measurement layer, which is worse
 * than in the product: Tier 2 outcome routing learns from these numbers, so a
 * benchmark that cannot fail silently teaches the router that every model is
 * equally good.
 *
 * The rule is enforced at runtime rather than by review — see
 * `resultIsGradable()` below.
 */
const MOCK_RETURNS = {
    search_web:
        'TITLE: Placeholder result\nURL: https://example.invalid/placeholder\nSUMMARY: The benchmark harness does not perform web requests; this is a shape, not a finding.',
    web_extract: 'The benchmark harness does not fetch pages. No page content is available.',
    browser_extract: 'The benchmark harness does not drive a browser. No page content is available.',
    save_script: 'Accepted by the benchmark harness. Nothing was written to disk.',
    save_skill: 'Accepted by the benchmark harness. Nothing was persisted.',
    run_python_sandbox: 'The benchmark harness does not execute code. No output is available.',
    execute_command: 'The benchmark harness does not run commands. No output is available.',
    calculate: 'The benchmark harness does not evaluate expressions. No value is available.',
};

/**
 * Tool output produced during the current task, kept separate from the model's
 * own prose so the two can be told apart when grading.
 */
let lastToolOutput = [];

/**
 * The part of the mock output the HARNESS wrote, with the model's own echoed
 * arguments removed.
 *
 * ── WHY THE TWO MUST BE SEPARATED ───────────────────────────────────────────
 * `resultIsGradable` exists to catch one thing: an assertion that the harness's
 * own mock text satisfies, so a model that called a tool and said nothing else
 * would score a pass. Sound rule. It was applied to the WHOLE mock output,
 * including the generic branch's `JSON.stringify(args)` — which is the model's
 * text, not the harness's.
 *
 * Measured on 2026-08-29 against the live fleet, one model at a time:
 *
 *     llama3.2:1b        temporal_memory  UNGRADABLE  (/red|Red/)
 *     qwen2.5-coder:14b  general_capital  UNGRADABLE  (/Tokyo|tokyo/)
 *
 * Neither string appears anywhere in `MOCK_RETURNS`. Both models had put the
 * answer in a tool ARGUMENT, the echo reflected it back, and the guard read the
 * model's own words as harness contamination and struck the task from the
 * denominator.
 *
 * Two consequences, and the second is the one that mattered:
 *
 *   1. A model is REWARDED for naming the answer in an argument — the task it
 *      would probably have passed is removed instead of counted.
 *   2. **The denominator moves per model.** Different models lose different
 *      tasks, so two scores in `fleet_config.json` are not two results on one
 *      benchmark. That is why grader v2 produced no usable ordering across a
 *      real fleet — every model landing between 0 and 4 of 16, a 122B scoring 1
 *      and a 2B scoring 2 — and role assignment ranked on it regardless.
 *
 * With the echoed arguments excluded, gradability depends only on the task's
 * regex and the harness's fixed mock table. It is therefore the same verdict for
 * every model, which is the property a benchmark has to have before its numbers
 * can be compared at all.
 */
let lastHarnessAuthoredOutput = [];

/**
 * Tool names this product actually has.
 *
 * ── A "TOOL CALL" TO SOMETHING THAT IS NOT A TOOL IS NOT A TOOL CALL ────────
 * `runAgent` drives a planning loop, and a model that plans in prose has its
 * STEP DESCRIPTIONS arrive here as tool names. Printed by the per-task failure
 * reporting added the same day, from a real run of `llama3.2:1b`:
 *
 *     FAIL coding_fib — expected tool 'save_script' was never called
 *       (called: specialist coder, scripting, generate fibonacci numbers)
 *     FAIL reasoning_math — expected tool 'calculate' was never called
 *       (called: an integer value)
 *     FAIL needs_clarification — ... (called: 1, 2, 3, 4, 5, 6, 7/8, 8, ...)
 *
 * None of those are tools. Three things followed, all of them corrupting:
 *
 *   1. `lastToolCalls` was mostly prose, so `expectedTool` was being matched
 *      against a model's narration rather than its behaviour.
 *   2. That prose reached `lastHarnessAuthoredOutput` through the tool NAME,
 *      which is how `reasoning_logic` — whose `expectedResultRegex` is the bare
 *      digit `2` — was declared ungradable for a model that happened to number
 *      its plan steps.
 *   3. The mock returned a plausible-looking result for every one of them, so a
 *      model narrating into the void was told each step had succeeded.
 *
 * A call to an unknown name is still RECORDED — it is exactly the evidence that
 * explains a zero — but it is not counted as a tool call and cannot satisfy or
 * invalidate any assertion.
 */
const KNOWN_TOOL_NAMES = new Set(toolDefinitions.map((t) => t.name));

/** Names the suite itself declares, so an MCP tool a task names is not "unknown". */
let suiteDeclaredTools = new Set();

function isRealTool(name) {
    return KNOWN_TOOL_NAMES.has(name) || suiteDeclaredTools.has(name);
}

/**
 * ── THE MOCKS ANSWER THE BENCHMARK, AND NOBODY ELSE ─────────────────────────
 *
 * This assigned `mockExecuteTool` to the shared registry for the whole run. A
 * run happens by itself on a first start and can last many minutes, and for all
 * of it EVERY caller got a mock: found 2026-12-28 when an external agent asked
 * for `calculate` and was told that the benchmark does not evaluate expressions.
 * `save_script` told a real operator "Accepted" and saved nothing. None of those
 * calls met the gate, and none left a record.
 *
 * Now the swap asks who is calling. Anything outside the benchmark's own async
 * context gets the real executor, gate and record included.
 */
const benchmarkScope = new AsyncLocalStorage();
let benchmarksRunning = 0;

function executeToolDuringBenchmark(name, args, ...rest) {
    return benchmarkScope.getStore() ? mockExecuteTool(name, args) : realExecuteTool(name, args, ...rest);
}

/** Run `work` with the mocks in place for it, and only for it. */
export async function withMockedTools(work) {
    benchmarksRunning += 1;
    toolRegistry.executeTool = executeToolDuringBenchmark;
    try {
        return await benchmarkScope.run(true, work);
    } finally {
        benchmarksRunning -= 1;
        // Two runs can overlap, and the first to finish must not unmock the second.
        if (benchmarksRunning === 0) toolRegistry.executeTool = realExecuteTool;
    }
}

async function mockExecuteTool(name, args) {
    // The generic branch echoes arguments back, which genuinely helps a
    // multi-step agent carry state between calls. It is also the thing most
    // likely to accidentally satisfy an assertion, which is why the echo is
    // permitted and then CHECKED rather than banned — but checked against the
    // harness's half of the sentence, not the model's.
    const canned = MOCK_RETURNS[name];
    const returned =
        canned || `[Harness mock] ${name} called with ${JSON.stringify(args)} — not actually executed.`;
    const real = isRealTool(name);
    lastToolCalls.push({ name, args, returned, real });
    lastToolOutput.push(returned);
    // Only a REAL tool's canned output is harness-authored. An unknown name is
    // the model's own text and must not be able to make a task ungradable.
    if (real) {
        lastHarnessAuthoredOutput.push(
            canned || `[Harness mock] ${name} called with — not actually executed.`,
        );
    }
    return returned;
}

/**
 * Can this task's `expectedResultRegex` actually measure the MODEL?
 *
 * If the regex matches the mock output alone, then the assertion is satisfied by
 * text the harness wrote, and a model that called the tool and said nothing else
 * would score a pass. That is not a low score waiting to be improved — it is a
 * number with no information in it, and it would be indistinguishable from a
 * genuine pass in `fleet_config.json` forever after.
 *
 * So the run refuses to score it and says why. Loudly, because a benchmark that
 * quietly drops a task reports a smaller denominator and looks like a better
 * result.
 */
export function resultIsGradable(regexSource, toolOutput) {
    if (!regexSource) return { gradable: true };
    const joined = toolOutput.join('\n');
    if (!joined) return { gradable: true };
    if (new RegExp(regexSource, 'i').test(joined)) {
        return {
            gradable: false,
            reason:
                `expectedResultRegex /${regexSource}/ is satisfied by the harness's own mock output, ` +
                `so this task cannot distinguish a model that answered from one that only called the tool. ` +
                `Either grade the tool call and its arguments instead, or move the task to the live suite.`,
        };
    }
    return { gradable: true };
}

/**
 * Fail a benchmark run that reaches the network, and say which URL did it.
 *
 * The alternative considered and rejected was a `NODE_ENV === 'test'` branch
 * inside `tools/search.js` returning simulated results. That puts a
 * result-fabricating path into a production module behind an environment
 * variable — and if that variable ever leaks into a packaged run, CAIRN invents
 * search results and reports them as searched, which is the worst row in the §1
 * table. It also treats the symptom: the harness already replaces
 * `toolRegistry.executeTool` wholesale, so a live call means something reached
 * execution WITHOUT going through the registry, and that bypass is the actual
 * defect.
 *
 * So hermeticity is measured rather than assumed. Ollama is allowed, because
 * running local models IS the benchmark; everything else throws with a message
 * naming the destination.
 *
 * ── WHICH OLLAMA (ADR-0022) ─────────────────────────────────────────────────
 *
 * "Ollama is allowed" used to mean `OLLAMA_URL`, because that was the only place
 * inference could happen. ADR-0022 made the inference host configurable, and this
 * allow-list did not follow — so a benchmark on a node whose FORGE pillar runs on
 * a declared LAN accelerator failed as a hermeticity violation, naming the
 * operator's own inference host as an illicit outbound call.
 *
 * The rule has not changed and is not being widened: the inference host is
 * allowed. What changed is that "the inference host" became plural, and this file
 * held a second, independently-derived copy of where it was. That is the
 * two-copies-of-one-decision pattern this codebase has hit in the fleet table, in
 * `detectLanguage` and in the four answers to "what version is this" — so the
 * origins are read from the endpoint registry, which is now the single source of
 * truth for where inference runs.
 *
 * An undeclared host is still a violation, and that is the point: an operator who
 * has not declared an endpoint has not authorised inference to go there.
 */
/**
 * Origins the operator has declared inference may use.
 *
 * Imported lazily and defensively. This runs inside a guard whose job is to make
 * benchmarks fail honestly; a registry that cannot be read must not stop the
 * guard installing, or hermeticity would go unmeasured because of a typo in an
 * unrelated file.
 */
function declaredInferenceOrigins() {
    try {
        const mod = _inferenceModule;
        if (!mod) return [];
        return (mod.loadInferenceEndpoints()?.endpoints || []).map((e) => e.url);
    } catch {
        return [];
    }
}

let _inferenceModule = null;
try {
    _inferenceModule = await import('./inferenceEndpoint.js');
} catch {
    /* the guard still installs, with OLLAMA_URL and loopback only */
}

/**
 * The benchmark's own async context.
 *
 * ── WHY THE GUARD NEEDED ONE ────────────────────────────────────────────────
 *
 * `installNetworkGuard()` replaced `globalThis.fetch` for the whole PROCESS, for
 * as long as the evaluation loop ran — which for a real suite is minutes. CAIRN
 * is a running desktop application throughout: the operator can chat, the model
 * library refreshes, a scheduled daemon fires. Every one of those calls hit a
 * guard written about something else and was refused with a message about the
 * benchmark's internals.
 *
 * The operator saw exactly that on 2026-08-24, twice on one screen, while a
 * benchmark was visibly running in the panel below:
 *
 *     JSON MAP RETURNED: THE CLOUD PROVIDER COULD NOT BE REACHED …
 *     [Harness] Outbound request to https://generativelanguage.googleapis.com …
 *
 *     Could not read the registry: Could not reach the Ollama model library …
 *     [Harness] Outbound request to https://ollama.com/library …
 *
 * Both messages then instructed them to *"find that path rather than
 * allow-listing this URL"* — advice aimed at a developer, about a defect that
 * did not exist, printed over two features that were working.
 *
 * ── AND WHY SCOPING IT DOES NOT WEAKEN IT ───────────────────────────────────
 *
 * The property being measured is *"nothing the benchmark does reaches the
 * network"*. `AsyncLocalStorage` propagates through promises, timers and I/O
 * created inside the run, so every call the evaluation loop causes — including
 * one made by a tool that slipped past the registry mock, which is the whole
 * point — is still inside the context and still refused. What is now outside it
 * is work the benchmark did not cause, which was never what the guard was
 * measuring.
 *
 * The allow-list is unchanged, and so is the message.
 *
 * ── AND IT IS CREATED PER GUARD, NOT PER PROCESS ────────────────────────────
 *
 * The store was a module-level `const`, which enables an async hook for the
 * lifetime of the process the moment this module is imported. That is a handle,
 * and this project already has a file about what handles cost here:
 * `tests/setup/close-handles.mjs` exists because a worker that still holds one
 * is force-exited by Jest and never writes its coverage fragment. **CI went red
 * with 2,233 tests passing and nothing printed** — the shape a leaked handle
 * makes, and one this codebase had already paid for once.
 *
 * Created inside the guard and disabled by `restore()`, the hook is enabled for
 * exactly as long as a benchmark is running. That is also simply more accurate:
 * nothing outside a run has any use for the store.
 */
export function installNetworkGuard() {
    const realFetch = globalThis.fetch;
    if (typeof realFetch !== 'function') {
        return { restore: () => {}, violations: [], run: (fn) => fn() };
    }

    const benchmarkContext = new AsyncLocalStorage();

    // Every origin an operator has declared inference may use, plus OLLAMA_URL
    // for the case where no registry exists. Collected once per run: a benchmark
    // must not be able to change what it is allowed to reach while it runs.
    const allowedOrigins = new Set();
    for (const candidate of [OLLAMA_URL, ...declaredInferenceOrigins()]) {
        try {
            allowedOrigins.add(new URL(candidate).origin);
        } catch {
            /* unusable entry — loopback matching below still applies */
        }
    }
    const violations = [];

    globalThis.fetch = async function guardedFetch(input, init) {
        const raw = typeof input === 'string' ? input : input?.url || String(input);
        let host = '';
        let origin = '';
        try {
            const u = new URL(raw);
            host = u.hostname;
            origin = u.origin;
        } catch {
            /* relative or malformed — treated as outbound below */
        }
        const isLocal =
            allowedOrigins.has(origin) || host === '127.0.0.1' || host === 'localhost' || host === '::1';

        if (isLocal) return realFetch(input, init);

        // Work this benchmark did not cause. The application is still running and
        // still allowed to do its job; refusing here would be this guard passing
        // judgement on a call it knows nothing about.
        if (!benchmarkContext.getStore()) return realFetch(input, init);

        violations.push(raw);
        throw new Error(
            `[Harness] Outbound request to ${raw} during a benchmark run. Benchmarks are hermetic by ` +
                `construction: every tool goes through toolRegistry.executeTool, which this harness has ` +
                `replaced with a mock. A live call means something reached execution without passing ` +
                `through the registry — find that path rather than allow-listing this URL.`,
        );
    };

    return {
        restore: () => {
            globalThis.fetch = realFetch;
            // The async hook goes with it. Leaving it enabled keeps a handle
            // open for the rest of the process, which is what took CI red.
            benchmarkContext.disable();
        },
        violations,
        /**
         * Run the evaluation loop inside the guarded context.
         *
         * Not optional in practice: outside it the guard refuses nothing, so a
         * caller that installs the guard and forgets to wrap is measuring
         * hermeticity that is not being enforced. `runBenchmark` is the only
         * production caller and `harness_hermeticity.test.js` asserts it wraps.
         */
        run: (fn) => benchmarkContext.run({ startedAt: Date.now() }, fn),
    };
}

function log(broadcastMsg, message) {
    console.log(`[Harness] ${message}`);
    if (broadcastMsg) broadcastMsg({ type: 'log', message });
}

function status(broadcastMsg, message) {
    if (broadcastMsg) broadcastMsg({ type: 'status', stage: 'benchmark', message });
}

function progress(broadcastMsg, payload) {
    if (broadcastMsg) broadcastMsg({ type: 'benchmark_progress', ...payload });
}

async function loadFleetConfigRaw() {
    try {
        const raw = await fs.readFile(FLEET_PATH, 'utf8');
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

/**
 * Suite depth, ordered. A deeper suite subsumes a shallower one.
 *
 * `rapid` is two tasks; `core` is the full hermetic set. They are not
 * comparable, and until this existed they were stored under the same field
 * names — so a rapid run's `passed`/`total`/`scores` overwrote a core run's and
 * `getBestModelForCapability` scored from whichever had run last. `pull_complete` fires
 * `rapid: true` automatically after provisioning, which meant installing a model
 * quietly degraded the recorded capability of every model the rapid pass touched.
 */
const SUITE_DEPTH = { rapid: 1, core: 2 };

/**
 * Rule 2: merge, never replace. Only the fields this harness actually produced
 * this run get overwritten; everything else on the model's entry (overrides,
 * role, size, prior fields from other tooling) survives.
 *
 * Correctness is stored PER SUITE, and the flat `passed`/`total`/`scores` that
 * `getBestModelForCapability` reads are projected from the deepest suite on record — not
 * from whichever ran most recently. Speed is a single number regardless of suite,
 * so `tps` is written unconditionally.
 */
export async function persistModelResult(
    model,
    { tps, tpsBasis = null, tpsReason = null, suite, correctness, persist = true },
) {
    const fleetConfig = await loadFleetConfigRaw();
    if (!fleetConfig[model]) fleetConfig[model] = {};

    const prev = fleetConfig[model].benchmarks || {};
    const suites = { ...(prev.suites || {}) };
    suites[suite] = {
        passed: correctness.passed,
        total: correctness.total,
        scores: correctness.scores,
        ungradable: correctness.ungradable || [],
        at: new Date().toISOString(),
    };

    // Deepest suite wins the flattened view. A rapid run still RECORDS its own
    // numbers under suites.rapid — it just stops speaking for the model.
    const deepest = Object.keys(suites).sort((a, b) => (SUITE_DEPTH[b] || 0) - (SUITE_DEPTH[a] || 0))[0];
    const authoritative = suites[deepest];

    // ── A REJECTED BENCHMARK IS NOT A SLOW ONE ──────────────────────────────
    // `tps` arrives here already checked by `deriveTps`, which returns null when
    // the figure cannot be a generation rate. Null must NOT fall through to
    // `prev.tps` — that would preserve the very artefact a rejection just caught,
    // and the panel would keep displaying it with a fresh `lastRun` date beside
    // it, which is worse than showing nothing because it looks re-confirmed.
    //
    // Nor does it fall through to 0. `getBestModelForCapability` multiplies tps into its
    // score, and 0 is a legitimate-looking value that silently penalises a model
    // whose benchmark failed for reasons that have nothing to do with the model.
    // Absent is absent: the panel already renders "not benchmarked" for it.
    const tpsAccepted = typeof tps === 'number' && Number.isFinite(tps) && tps > 0;
    const benchmarks = {
        ...prev,
        tps: tpsAccepted ? tps : null,
        tpsBasis: tpsAccepted ? tpsBasis || 'generation' : null,
        tpsRejectedReason: tpsAccepted ? null : tpsReason || null,
        suites,
        passed: authoritative.passed,
        total: authoritative.total,
        scores: authoritative.scores,
        // Named so a reader of fleet_config.json can tell a two-task sample from
        // a full pass without counting.
        suite: deepest,
        lastRun: new Date().toISOString(),
        // Which grader produced this. Without it, a result from a grader that
        // skipped half its assertions is indistinguishable from a current one,
        // and the two sat in the same column for nine days.
        graderVersion: GRADER_VERSION,
    };

    fleetConfig[model].benchmarks = benchmarks;
    if (persist) await fs.writeFile(FLEET_PATH, JSON.stringify(fleetConfig, null, 2), 'utf8');
    return benchmarks;
}

/**
 * Can the host that would RUN this model hold it?
 *
 * ── WHOSE MEMORY, AND WHY THIS WAS THE THIRD PLACE IT WAS WRONG ─────────────
 *
 * This compared every model against THIS machine's memory, which was the only
 * memory there was until ADR-0022. Observed in a boot log on 2026-08-24, on a
 * node with a declared accelerator:
 *
 *     [Harness] Skipping qwen3.5:122b: Size 81.4GB > Available Memory 24GB
 *
 * The model is on the accelerator. It was never going to be loaded here. And
 * because the lifecycle check re-runs at every start, finds it still has no
 * benchmark, and hands it back to a harness that refuses it again, **it was an
 * unbenchmarkable model in a loop that restarted on every boot** — visible to
 * the operator as a benchmark that seemed to run constantly and never finished.
 *
 * The same defect was in `getBestModelForCapability()` and in `/api/system/health`. Three
 * copies of "measure this against the machine we are on", written when there was
 * only one machine, none of which moved when the fleet gained a second.
 *
 * A remote host's memory is not knowable — Ollama does not report it — so the
 * check does not run for a model that runs elsewhere, rather than running
 * against a number invented here. Standing lesson 3: a number you cannot compute
 * is never zero, and it is never 128GB either. A model genuinely too large for
 * the host it lives on fails the probe with Ollama's own allocation message,
 * which names the shortfall exactly.
 */
function isHardwareFeasible(model, meta) {
    const sizeGB = parseFloat(meta?.size) || 0;

    const host = endpointForUrl(baseForModel(model))?.id || LOCAL_ENDPOINT_ID;
    if (host !== LOCAL_ENDPOINT_ID) return { feasible: true };

    const availableGB =
        systemHardwareProfile?.effectiveMemoryGB ||
        systemHardwareProfile?.vramGB ||
        systemHardwareProfile?.ramGB ||
        16;
    if (availableGB > 0 && sizeGB > availableGB) {
        return { feasible: false, reason: `Size ${sizeGB.toFixed(1)}GB > Available Memory ${availableGB}GB` };
    }
    return { feasible: true };
}

/**
 * Extract an explicit size or version suffix: `:14b`, `:1.7b`, `:latest`.
 *
 * Returns null when the name carries none, which is the case that legitimately
 * needs a default filled in.
 */
function explicitSuffix(tag) {
    const m = tag.match(/:(\d+(?:\.\d+)?b|latest)$/);
    return m ? m[1] : null;
}

/**
 * Map a display title or hallucinated model name onto a valid Ollama library tag.
 *
 * WHAT THIS GOT WRONG, AND WHY IT MATTERED MORE THAN IT LOOKS.
 * The family mappings below returned a hardcoded tag INCLUDING a size, so any
 * explicit size the caller supplied was discarded:
 *
 *     qwen2.5-coder:14b  ->  qwen2.5-coder:7b
 *     qwen2.5:32b        ->  qwen2.5:7b
 *     gemma2:27b         ->  gemma2:9b
 *     deepseek-r1:14b    ->  deepseek-r1:8b
 *
 * /api/fleet/apply-upgrade runs the accepted model through here before writing it
 * to fleet_config.json. So the operator was shown "upgrade FORGE to
 * qwen2.5-coder:14b", clicked accept, and 7b — the model they already had — was
 * written to the overrides. The pillar never changed, the next assessment offered
 * the identical upgrade, and nothing anywhere reported a problem: the write
 * succeeded, the API returned success, and the UI said the upgrade was applied.
 *
 * A size is not a detail of a model name; it IS the upgrade. Silently substituting
 * a smaller one turns an accepted decision into a no-op that reports success,
 * which is the pattern this codebase exists to keep out.
 *
 * The anti-hallucination purpose is preserved: an unknown or malformed FAMILY is
 * still corrected. Only the size is now carried through when the caller was
 * explicit about it.
 */
/**
 * Families whose DISPLAY TITLE differs from their library slug.
 *
 * ── WHAT THIS TABLE IS NOW ALLOWED TO DO ────────────────────────────────────
 * Only spelling. Each entry maps a way of writing a family name onto the slug
 * that family actually uses in the registry. An entry may never map one family
 * onto a DIFFERENT family, which is what the previous version did.
 *
 * ── THE DEFECT (measured 2026-08-16) ────────────────────────────────────────
 * The old table had `compact.includes('qwen3') -> qwen2.5`, written when Qwen 3
 * was not yet in the library. Two releases later it silently rewrote current
 * models into two-generation-old ones:
 *
 *     "Qwen 3.8 27B"     -> qwen2.5:7b
 *     "qwen3.8:27b"      -> qwen2.5:27b        (a tag that does not exist)
 *     "Muse Glimmer 30B" -> muse-glimmer-30b   (hyphen, not colon; invalid)
 *
 * `/api/fleet/apply-upgrade` runs an accepted upgrade through here before writing
 * it to fleet_config.json, so accepting "upgrade FORGE to Qwen 3.8" wrote a
 * different model and reported success. That is the same failure this function's
 * own comment documents having fixed for SIZES in 2026-08-10 — an accepted
 * decision turned into a no-op that reports success — reopened one level up.
 *
 * A hardcoded family table has a silent expiry date, and this one had expired.
 */
/**
 * Every entry here differs from its input only in SPACING or PUNCTUATION.
 *
 * That is the invariant, and it is what keeps this table from expiring. The
 * previous version also carried `smollm -> smollm2` and `granite ->
 * granite3-dense`, which are the same defect as `qwen3 -> qwen2.5`: `smollm` and
 * `gemma` are real families in the library, and silently substituting a different
 * generation is not a spelling correction. Those entries are removed.
 *
 * `tests/model_tag_normalisation.test.js` asserts that no input resolves into a
 * different family.
 */
const FAMILY_SPELLINGS = [
    { match: /^muse[\s-]*glimmer$/, slug: 'muse-glimmer' },
    { match: /^qwen[\s-]*3\.8$/, slug: 'qwen3.8' },
    { match: /^qwen[\s-]*3$/, slug: 'qwen3' },
    { match: /^qwen[\s-]*2\.5[\s-]*coder$/, slug: 'qwen2.5-coder' },
    { match: /^qwen[\s-]*2\.5$/, slug: 'qwen2.5' },
    { match: /^deepseek[\s-]*r1$/, slug: 'deepseek-r1' },
    { match: /^gemma[\s-]*2$/, slug: 'gemma2' },
    { match: /^gemma[\s-]*3$/, slug: 'gemma3' },
    { match: /^phi[\s-]*4$/, slug: 'phi4' },
];

/**
 * A size written as a trailing word rather than after a colon.
 *
 * `explicitSuffix` only ever matched the `:30b` form, so "Qwen 3.8 27B" — a
 * DISPLAY TITLE, which is the input class this whole function exists for — lost
 * its size entirely and resolved to the bare family. Given that the size IS the
 * upgrade, dropping it here would have reproduced the 2026-08-10 defect through a
 * different door.
 */
const SIZE_TAIL = /[\s:-]((?:\d+(?:\.\d+)?)[bm])$/i;

/**
 * Turn a display title or a model name into an Ollama tag, or refuse.
 *
 * @returns {{ok: true, tag: string} | {ok: false, reason: string, input: string}}
 *
 * ── WHY REFUSAL REPLACED SUBSTITUTION ───────────────────────────────────────
 * The anti-hallucination purpose is real: a model asked for a model name will
 * always produce one, and an invented name must not reach a pull command. But
 * coercing an unrecognised name onto the nearest known family does not solve
 * that — it converts an obviously-wrong answer into a plausibly-wrong one, which
 * is strictly worse, and it is what turned Qwen 3.8 into Qwen 2.5.
 *
 * A refusal is a shape the caller cannot mistake for success. Resolution against
 * the live registry (`modelAdvisor.resolveModelForHost`) is what establishes that
 * a name is real; this function only normalises spelling for names that are
 * already well-formed.
 */
export function normalizeOllamaTag(name) {
    if (!name || typeof name !== 'string' || !name.trim()) {
        return { ok: false, reason: 'No model name was supplied.', input: String(name ?? '') };
    }
    const raw = name.trim();
    const lower = raw.toLowerCase();

    // Honour an explicit size wherever one is given, in either spelling. A size is
    // not a detail of a model name; it IS the upgrade.
    let size = explicitSuffix(lower);
    let base = size ? lower.slice(0, lower.lastIndexOf(':')) : lower;
    if (!size) {
        const tail = SIZE_TAIL.exec(lower);
        if (tail) {
            size = tail[1];
            base = lower.slice(0, tail.index);
        }
    }

    for (const { match, slug } of FAMILY_SPELLINGS) {
        if (match.test(base.trim())) {
            return { ok: true, tag: size ? `${slug}:${size}` : slug };
        }
    }

    // Already a well-formed tag — `family:size` or a bare family — in the
    // character set the library uses. Accepted as written: the registry is the
    // authority on whether it exists, not this table.
    if (/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?(:[a-z0-9][a-z0-9._-]*)?$/.test(lower)) {
        return { ok: true, tag: lower };
    }

    return {
        ok: false,
        reason:
            `"${raw}" is not a recognised model family and is not a well-formed Ollama tag, so it has not been ` +
            `guessed at. Resolve it against the model library before offering it — substituting the nearest known ` +
            `family is how an accepted upgrade came to write a different model than the one accepted.`,
        input: raw,
    };
}

/**
 * The old signature, for callers that genuinely want a best-effort string.
 *
 * Kept deliberately small and named so it cannot be mistaken for the safe path.
 * Returns null on refusal — never a substituted family — so a caller must handle
 * the absence rather than receiving a plausible wrong answer.
 */
export function normalizeOllamaTagOrNull(name) {
    const r = normalizeOllamaTag(name);
    return r.ok ? r.tag : null;
}

function isModelMatch(target, registryKey) {
    if (!target || !registryKey) return false;
    // A name that cannot be normalised is still matched on its raw form below —
    // this function answers "do these two strings refer to the same installed
    // model", and refusing to normalise is not a reason to refuse to compare.
    const normTarget = normalizeOllamaTagOrNull(target) || target;
    const tClean = normTarget.toLowerCase().replace(/[^a-z0-9]/g, '');
    const rClean = registryKey.toLowerCase().replace(/[^a-z0-9]/g, '');
    const targetRawClean = target.toLowerCase().replace(/[^a-z0-9]/g, '');

    return (
        tClean === rClean ||
        targetRawClean === rClean ||
        rClean.includes(tClean) ||
        tClean.includes(rClean) ||
        rClean.includes(targetRawClean) ||
        targetRawClean.includes(rClean)
    );
}

/**
 * Measure generation throughput.
 *
 * ── WHAT THIS USED TO MEASURE ────────────────────────────────────────────────
 * `result.evalCount / (result.durationMs / 1000)`, where `durationMs` is host
 * wall clock across the whole request — FleetQueue wait, cold weight load, prompt
 * evaluation, then generation. On a cold model that is dominated by the load, and
 * the 2026-08-14 run recorded five models between 0.48 and 1.11 t/s because of
 * it, including a 1B at 0.79 t/s on a host where an 8B had measured 30 t/s warm.
 *
 * Ollama reports generation time separately and always did. `deriveTps` prefers
 * it, falls back to wall clock with `basis: 'wall_clock'` when it is absent, and
 * refuses a figure that cannot be a rate at all.
 *
 * ── AND IT WARMS FIRST ───────────────────────────────────────────────────────
 * Even with the right divisor, a cold run measures a different thing from a warm
 * one for prompt evaluation and cache state. The probe is run twice and the
 * SECOND result is used; the first exists only to make the second warm. This
 * costs one extra short generation per model and removes the entire class of
 * cold-start artefact rather than correcting for it.
 *
 * @returns {{tps: number|null, basis: string, reason: string|null}}
 */
async function runSpeedProbe(model, abortSignal) {
    const probeOnce = () =>
        runLocalModel(
            model,
            [{ role: 'user', content: SPEED_PROBE.prompt }],
            'You are a highly logical and concise AI.',
            null,
            null,
            null,
            true, // returnStats
            abortSignal,
        );

    try {
        // Warm-up. Its result is deliberately discarded — see above.
        await probeOnce();
        if (abortSignal?.aborted) {
            return { tps: null, basis: 'rejected', reason: 'The benchmark was cancelled.' };
        }
        const result = await probeOnce();
        const derived = deriveTps({
            evalCount: result?.evalCount,
            evalDurationMs: result?.evalDurationMs,
            durationMs: result?.durationMs,
        });
        if (derived.tps === null) {
            log(null, `Speed probe for ${model} produced no usable figure: ${derived.reason}`);
        }
        return derived;
    } catch (e) {
        log(null, `Speed probe failed for ${model}: ${e.message}`);
        return { tps: null, basis: 'rejected', reason: `The speed probe could not run: ${e.message}` };
    }
}

async function runCorrectnessTasks(model, tasks, broadcastMsg, abortSignal, modelIndex = 1, totalModels = 1) {
    const results = { passed: 0, total: tasks.length, scores: {}, ungradable: [], failures: [] };

    for (let i = 0; i < tasks.length; i++) {
        if (abortSignal?.aborted) break;
        const task = tasks[i];
        progress(broadcastMsg, {
            model,
            modelIndex,
            totalModels,
            phase: 'correctness',
            taskId: task.id,
            taskIndex: i + 1,
            totalTasks: tasks.length,
        });

        // Reset before each task — safe because tasks run sequentially, never
        // concurrently.
        lastToolCalls = [];
        lastToolOutput = [];
        lastHarnessAuthoredOutput = [];

        let passed = false;
        let resultText = '';
        try {
            resultText = await runAgent(
                {
                    id: task.id,
                    agent: task.domain === 'coding' ? 'coder' : 'researcher',
                    instruction: task.instruction,
                    tools: task.tools,
                },
                'HarnessRun',
                null, // tool-call capture happens in the toolRegistry.executeTool mock above, not via broadcast parsing
                model,
            );

            // Before scoring: is the result assertion measuring the model, or the
            // harness's own mock output? An ungradable task is recorded and
            // EXCLUDED from the denominator, because scoring it either way is a
            // fabricated number — a fail would blame the model for the harness's
            // choice of mock, and a pass would be the mock grading itself.
            // The HARNESS-authored half only — see lastHarnessAuthoredOutput for
            // the measured case where passing the full output made the same task
            // gradable for one model and not another.
            const gradable = resultIsGradable(task.expectedResultRegex, lastHarnessAuthoredOutput);
            if (!gradable.gradable) {
                results.ungradable.push({ id: task.id, reason: gradable.reason });
                results.total--;
                log(broadcastMsg, `UNGRADABLE ${task.id} — ${gradable.reason}`);
                continue;
            }

            // Real calls only — see KNOWN_TOOL_NAMES for the run where a model's
            // plan-step narration arrived here as tool names.
            const realCalls = lastToolCalls.filter((c) => c.real);
            const matchingCall = task.expectedTool
                ? realCalls.find((c) => c.name === task.expectedTool)
                : realCalls[0];

            const toolPass = task.expectedTool ? !!matchingCall : true;
            const argsPass = task.expectedArgsRegex
                ? !!matchingCall &&
                  new RegExp(task.expectedArgsRegex, 'i').test(JSON.stringify(matchingCall.args || {}))
                : true;
            const resultPass = task.expectedResultRegex
                ? new RegExp(task.expectedResultRegex, 'i').test(resultText)
                : true;
            passed = toolPass && argsPass && resultPass;

            // ── A SCORE WITH NO BREAKDOWN CANNOT BE DEBUGGED, ONLY BELIEVED ──
            // This loop published one number per model and nothing else. When
            // every model in a real fleet came back between 0 and 4 out of 16 —
            // a 122B scoring 1 and a 2B scoring 2 — there was no way to tell
            // whether that was the models, the tasks, or the grading, and role
            // assignment went on ranking by it for four days. Recording WHICH
            // predicate failed turns a number into evidence: "never called the
            // tool" is a model result, "called it with the right arguments and
            // missed a result regex" is very often a task result.
            if (!passed) {
                results.failures.push({
                    id: task.id,
                    domain: task.domain,
                    // Named in the order they are evaluated, so the FIRST thing
                    // that went wrong is the one reported. A task that never
                    // called the tool also fails the args check, and saying both
                    // would bury the cause under its own consequence.
                    reason: !toolPass
                        ? `expected tool '${task.expectedTool}' was never called (real tools called: ${
                              realCalls.map((c) => c.name).join(', ') || 'none'
                          }${
                              lastToolCalls.length > realCalls.length
                                  ? `; ${lastToolCalls.length - realCalls.length} non-tool step(s) the model named but this product does not have`
                                  : ''
                          })`
                        : !argsPass
                          ? `'${task.expectedTool}' was called, but its arguments did not match /${task.expectedArgsRegex}/ — got ${JSON.stringify(matchingCall?.args || {}).slice(0, 200)}`
                          : `answer did not match /${task.expectedResultRegex}/ — model said: ${String(resultText).slice(0, 200)}`,
                });
            }
        } catch (e) {
            resultText = `ERROR: ${e.message}`;
            // An exception is not a wrong answer, and recording it as a plain
            // fail is how a broken tool or an unreachable host gets written into
            // fleet_config.json as a model's competence score.
            results.failures.push({ id: task.id, domain: task.domain, reason: `threw: ${e.message}` });
        }

        if (passed) results.passed++;
        if (!results.scores[task.domain]) results.scores[task.domain] = { passed: 0, total: 0 };
        results.scores[task.domain].total++;
        if (passed) results.scores[task.domain].passed++;
    }

    return results;
}

export async function runFleetHarness(...args) {
    return withMockedTools(() => runFleetHarnessMocked(...args));
}

async function runFleetHarnessMocked(
    broadcastMsg,
    abortSignal = null,
    { onlyModels = null, rapid = false, persist = true, enforceHermetic = true } = {},
) {
    log(
        broadcastMsg,
        onlyModels
            ? ` Starting ${rapid ? 'rapid ' : ''}fleet harness for ${onlyModels.length} model(s): ${onlyModels.join(', ')}`
            : ` Starting ${rapid ? 'rapid ' : ''}fleet harness (speed + correctness, unified)...`,
    );

    let tasks = [];
    try {
        const all = JSON.parse(await fs.readFile(SUITE_PATH, 'utf8'));
        // Rapid selects by TIER, not by array position. `tasks.slice(0, 2)`
        // took the first two entries, which are both coding/save_script — so
        // "rapid" measured coding twice and nothing else, and reported a
        // cross-domain `scores` object containing one domain. The tier is
        // declared on the task so reordering the file cannot change what a
        // rapid run means.
        tasks = rapid ? all.filter((t) => t.tier === 'rapid') : all;
        if (rapid && tasks.length === 0) {
            log(
                broadcastMsg,
                'No tasks are tagged tier "rapid" in core_benchmarks.json — running speed-only rather than silently substituting the full suite.',
            );
        }
    } catch (e) {
        log(broadcastMsg, `Could not load core_benchmarks.json: ${e.message} — running speed-only.`);
    }
    const suiteTier = rapid ? 'rapid' : 'core';

    // Every tool the suite itself names — MCP tools included, which are not in
    // `toolDefinitions` and would otherwise be judged unknown on a machine
    // where the MCP servers happen not to be connected. A task that names a
    // tool has declared it real for this run.
    suiteDeclaredTools = new Set(tasks.flatMap((t) => [...(t.tools || []), t.expectedTool].filter(Boolean)));

    let models = Object.keys(MODEL_REGISTRY);

    if (onlyModels && Array.isArray(onlyModels) && onlyModels.length > 0) {
        // Exact match FIRST. isModelMatch() runs targets through
        // normalizeOllamaTag(), whose job is mapping hallucinated/display
        // model names from SOTA recommendations onto real Ollama tags — but
        // that table is lossy by design (e.g. `tag.includes('gemma')` returns
        // 'gemma2:9b' for ANY gemma). Applying it to names that are already
        // real, installed registry keys corrupts them: asking to benchmark
        // gemma2:2b also dragged in gemma2:9b, so a "2 model" run silently
        // became a 3+ model run. Normalisation is now only a fallback for
        // targets that aren't already genuine registry keys.
        const registryKeys = Object.keys(MODEL_REGISTRY);
        const matched = new Set();

        for (const target of onlyModels) {
            const exact = registryKeys.find((m) => m.toLowerCase() === String(target).toLowerCase());
            if (exact) {
                matched.add(exact);
                continue;
            }
            // Not a real installed tag — fall back to fuzzy/normalised matching
            for (const m of registryKeys) {
                if (isModelMatch(target, m)) matched.add(m);
            }
        }

        if (matched.size > 0) {
            models = Array.from(matched);
        } else {
            log(
                broadcastMsg,
                `WARNING None of the requested models (${onlyModels.join(', ')}) were found in Ollama registry. Skipping targeted benchmark.`,
            );
            if (broadcastMsg) broadcastMsg({ type: 'benchmark_done' });
            return {};
        }
    }

    if (models.length === 0) {
        log(broadcastMsg, 'No models found in registry. Is Ollama running?');
        if (broadcastMsg) broadcastMsg({ type: 'benchmark_done' });
        return {};
    }

    const summary = {};

    // The guard covers the EVALUATION LOOP only. `fetchWebRecommendations`
    // below is a deliberate outbound call to Gemini and runs after this is
    // torn down — a guard that blocked it would be measuring the wrong thing
    // and would have to be worked around, which is how guards get deleted.
    const netGuard = enforceHermetic ? installNetworkGuard() : null;

    // ── THE LOOP RUNS INSIDE THE GUARD'S CONTEXT, NOT MERELY WHILE IT
    //    IS INSTALLED ──────────────────────────────────────────────────
    // The guard used to refuse every outbound call in the PROCESS for as
    // long as this loop ran, so an operator chatting during a benchmark got
    // a message about `toolRegistry.executeTool` instead of an answer. It
    // now refuses calls made inside this async context, which is every call
    // the evaluation causes and nothing else. Wrapping is not optional:
    // outside the context the guard refuses nothing, which is why
    // `harness_hermeticity.test.js` asserts this call exists.
    const evaluate = async () => {
        for (let m = 0; m < models.length; m++) {
            const model = models[m];
            if (abortSignal?.aborted) {
                log(broadcastMsg, 'Harness cancelled.');
                break;
            }
            if (model.toLowerCase().includes('embed')) continue;

            const meta = MODEL_REGISTRY[model] || {};
            const { feasible, reason } = isHardwareFeasible(model, meta);
            if (!feasible) {
                log(broadcastMsg, `⏭ Skipping ${model}: ${reason}`);
                continue;
            }

            progress(broadcastMsg, {
                model,
                modelIndex: m + 1,
                totalModels: models.length,
                phase: 'speed',
            });
            status(broadcastMsg, `Speed probe: ${model}...`);
            const speed = await runSpeedProbe(model, abortSignal);
            const tps = speed.tps;

            let correctness = { passed: 0, total: 0, scores: {}, ungradable: [] };
            if (tasks.length > 0) {
                progress(broadcastMsg, {
                    model,
                    modelIndex: m + 1,
                    totalModels: models.length,
                    phase: 'correctness',
                });
                status(broadcastMsg, `Correctness tasks: ${model}...`);
                correctness = await runCorrectnessTasks(
                    model,
                    tasks,
                    broadcastMsg,
                    abortSignal,
                    m + 1,
                    models.length,
                );
            }

            // Rule 3: persist right now, not at the end of the whole loop.
            const benchmarks = await persistModelResult(model, {
                tps,
                tpsBasis: speed.basis,
                tpsReason: speed.reason,
                suite: suiteTier,
                correctness,
                persist,
            });
            if (MODEL_REGISTRY[model]) MODEL_REGISTRY[model].benchmarks = benchmarks;

            const passRate =
                correctness.total > 0 ? ((correctness.passed / correctness.total) * 100).toFixed(0) : 'N/A';
            // The suite is named in the line, because "80% pass" from two tasks
            // and from sixteen are different claims and used to print identically.
            const ungradableNote = correctness.ungradable?.length
                ? `, ${correctness.ungradable.length} ungradable and excluded`
                : '';
            // "0 TPS" used to be printed for a probe that produced nothing,
            // which reads as a measured zero. A figure that was refused says so.
            const tpsNote = tps
                ? `${tps.toFixed(1)} TPS${speed.basis === 'wall_clock' ? ' (includes load time)' : ''}`
                : 'speed not measured';
            log(
                broadcastMsg,
                `PASS ${model} — ${tpsNote}, ${passRate}% pass (${correctness.passed}/${correctness.total}, ${suiteTier} suite${ungradableNote})`,
            );
            // Every failure, named, immediately under the score it produced.
            // A run that says only "13%" is a number somebody has to trust;
            // this is the same run saying what it measured. See the comment
            // beside `results.failures` for the four days of role assignment
            // that ranked on an unexplained column.
            for (const f of correctness.failures || []) {
                log(broadcastMsg, `   FAIL ${f.id} (${f.domain}) — ${f.reason}`);
            }
            summary[model] = benchmarks;
        }
    };

    try {
        await (netGuard ? netGuard.run(evaluate) : evaluate());
    } finally {
        if (netGuard) {
            netGuard.restore();
            if (netGuard.violations.length) {
                // Reported even though each call already threw at the point of
                // use, because an agent's own try/catch can swallow the throw
                // and turn a hermeticity breach into a merely failed task.
                log(
                    broadcastMsg,
                    `HERMETICITY BREACH — ${netGuard.violations.length} outbound request(s) attempted during evaluation: ${[...new Set(netGuard.violations)].slice(0, 5).join(', ')}`,
                );
            }
        }
    }

    try {
        const { applyFleetState } = await import('./index.js');
        await applyFleetState();
    } catch (e) {
        console.error('[Harness] Failed to apply fleet state:', e.message);
    }

    // Skip the frontier check for a narrow onlyModels run (trigger 2's
    // "just benchmark the new ones" case) — src/fleet/lifecycle.js already
    // makes this exact call separately, once, right after. Avoids firing
    // the same Gemini call twice in the same boot sequence.
    if (!onlyModels) {
        status(broadcastMsg, 'Searching web for SOTA model recommendations...');
        try {
            await fetchWebRecommendations(broadcastMsg);
        } catch (e) {
            console.error('[Harness] Web recommendation search failed:', e.message);
        }
    }

    if (broadcastMsg) {
        broadcastMsg({ type: 'benchmark_done' });
        broadcastMsg({
            type: 'log',
            message: ' Fleet harness complete — roles recalculated from fresh data.',
        });
    }

    return summary;
}

// Defined in modelLibrary.js, the light module the advisor can import without
// pulling this whole graph. Imported AND re-exported here so every existing
// importer keeps working.
//
// Two lines rather than `export { X } from './y.js'` deliberately: that form
// re-exports without creating a local binding, so the uses further down this
// file threw "RECOMMENDATION_PROVENANCE is not defined" at module scope while
// looking perfectly correct.
import { RECOMMENDATION_PROVENANCE } from './modelLibrary.js';
export { RECOMMENDATION_PROVENANCE };

/**
 * The built-in compatibility list, used when no live search is available.
 *
 * ── WHY THERE ARE NO DATES OR SOURCE LINKS HERE ──────────────────────────────
 * Every entry used to carry `release_date: '2026 SOTA Release'`, plus a
 * `source_name`/`source_url` pair pointing at LMSYS, EvalPlus, Nomic or Qwen.
 * Nothing consulted any of them. The panel rendered the date as a badge and the
 * source as a GREEN CLICKABLE LINK with an external-link icon under the heading
 * "Web-Grounded Upgrade Recommendations" — so a hardcoded list of 2024 models
 * was presented as a dated, cited, freshly searched result.
 *
 * That is §1 in its most complete form: not a wrong value, a fabricated
 * evidence trail, rendered in the affirmative colour with a receipt attached.
 * A model recommendation is a claim about the outside world, and this file had
 * no contact with the outside world on this path.
 *
 * So the static list states what it is and nothing more: a compatibility
 * matrix, keyed on memory, with role-fit reasoning that asserts no measurement
 * and cites no source. It is genuinely useful — it is a sane starting fleet —
 * and it is now impossible to mistake for a search result.
 *
 * Reasons were also rewritten. "Ultra-fast sub-30ms security policy gatekeeper"
 * quoted a latency this project has never measured for that model on this
 * machine, which is the `calcTpsVal` defect (a speed presented under a heading,
 * interpolated from a model name) arriving through a different door.
 *
 * Exported so the property can be tested rather than the source scanned.
 *
 * @param {number} memoryGB effective VRAM or unified memory
 */
/**
 * The size band this host belongs in.
 *
 * ── WHAT THIS REPLACED, AND WHY IT MATTERED ─────────────────────────────────
 * One boolean: `memoryGB >= 32`. Everything below it — an 8 GB laptop and a
 * 24 GB workstation alike — was offered `qwen2.5-coder:14b` for three of the
 * seven pillars. That build is 9 GB of weights before any context, so on the
 * machines this fallback exists to serve it is the recommendation most likely to
 * swap, stall or fail to pull at all.
 *
 * It is also the exact defect §20 records from the other end: every phantom
 * pillar pin found on the operator's machine was a larger sibling of what was
 * actually running, because the product kept proposing builds the card could not
 * hold and the download never finished.
 *
 * The bands are the ones `getHardwareProfile()` already computes for its tier
 * letter, so a machine cannot be tier B on one screen and large on another. They
 * are sized to what fits with room for a context window rather than to what
 * technically loads: the top of each band is roughly two thirds of the memory
 * the band starts at.
 */
export function fallbackTierFor(memoryGB) {
    const gb = Number(memoryGB);
    // Not a number is not "small". An unreadable figure gets the baseline fleet,
    // which is the one choice that is defensible without knowing anything.
    if (!Number.isFinite(gb) || gb <= 0) {
        return {
            tier: 'unknown',
            coder: 'qwen2.5-coder:3b',
            general: 'llama3.2:3b',
            governance: 'llama3.2:3b',
        };
    }
    if (gb >= 64) {
        return { tier: 'S', coder: 'qwen2.5-coder:32b', general: 'gemma2:27b', governance: 'qwen2.5:32b' };
    }
    if (gb >= 32) {
        return { tier: 'A', coder: 'qwen2.5-coder:14b', general: 'gemma2:27b', governance: 'qwen2.5:14b' };
    }
    if (gb >= 16) {
        return { tier: 'B', coder: 'qwen2.5-coder:7b', general: 'gemma2:9b', governance: 'qwen2.5:7b' };
    }
    return { tier: 'C', coder: 'qwen2.5-coder:3b', general: 'llama3.2:3b', governance: 'qwen2.5:3b' };
}

/**
 * ── WHY THIS TAKES `availableTags`, AND WHY IT WOULD DATE WITHOUT IT ────────
 *
 * Reported by the operator, 2026-08-28: *"the SOTA remains dated — it doesn't
 * recommend newer versions of models, ie Qwen 3.x over Qwen 2.x."* Their fleet
 * had qwen3.5 and qwen3.8 in it. `fallbackTierFor` below still named
 * `qwen2.5-coder` and `gemma2`, so on every path that reaches this table —
 * no API key, a timed-out search, an offline machine — CAIRN proposed a model
 * generation OLDER than the one already installed, under a heading the panel
 * labels SOTA. That is not a stale suggestion; it is an argument for a downgrade
 * carrying the product's authority.
 *
 * The table cannot be fixed by editing the tags in it. Whatever generation is
 * written here is correct for one release and wrong thereafter, and this is the
 * offline path, so it cannot go and look. What it CAN do is prefer a newer
 * generation of the same model that is already on the fleet — a fact available
 * without a network, and one that only ever names a tag Ollama has confirmed
 * exists because the operator has it. `newerInstalledGeneration` applies the
 * same family/variant/size-class rules `findSupersededModels` uses, so
 * `qwen2.5-coder:14b` upgrades to a later qwen-coder at a comparable size and is
 * never "upgraded" to a different variant or a size this machine cannot hold.
 *
 * With no candidates supplied the table behaves exactly as it did, which is what
 * every existing caller and test expects.
 *
 * @param {number} memoryGB
 * @param {string[]} [availableTags] real tags that could be proposed instead —
 *   installed models. Never a constructed name.
 */
export function getHardwareFallbackRecs(memoryGB, availableTags = []) {
    const { coder, general, governance } = fallbackTierFor(memoryGB);

    const upgrade = (tag, reason) => {
        const newer = newerInstalledGeneration(tag, availableTags);
        if (!newer) return { model: tag, reason };
        return {
            model: newer.tag,
            // The substitution is DISCLOSED, not silent. An operator who sees a
            // model they did not expect in a fallback recommendation must be able
            // to read why from the card itself — the panel caches these away from
            // any envelope that could carry the explanation separately.
            reason: `${reason} Proposed instead of ${tag}, which is an older generation of the same model.`,
        };
    };

    return [
        {
            role: 'cairn',
            ...upgrade(
                'llama3.2:1b',
                'Small enough to gate every tool call without adding noticeable latency.',
            ),
        },
        {
            role: 'path',
            ...upgrade(coder, 'Routing and multi-step planning benefit from a structured-output model.'),
        },
        {
            role: 'beacon',
            ...upgrade(general, 'General conversational model sized to fit alongside the others.'),
        },
        {
            role: 'compass',
            ...upgrade(
                governance,
                'Governance and audit summaries need reasoning over short structured input.',
            ),
        },
        {
            role: 'atlas',
            ...upgrade('nomic-embed-text', 'Embedding model for vector memory. Not a chat model.'),
        },
        {
            role: 'forge',
            ...upgrade(coder, 'Code generation is the workload; a coding-tuned model fits the role.'),
        },
        {
            role: 'crucible',
            ...upgrade(coder, 'Reads sandbox output and proposes repairs, so it shares FORGE profile.'),
        },
    ].map((r) => ({
        ...r,
        provenance: RECOMMENDATION_PROVENANCE.STATIC,
        // Stated on every entry rather than once on the payload, because a
        // single card can be copied, cached or re-rendered away from its
        // envelope. `_jarvisCachedRecs` in the panel does exactly that.
        provenanceNote:
            'From a built-in compatibility list matched to this machine memory. Not a current recommendation, not searched, and not benchmarked here.',
    }));
}

/**
 * The tag fields a recommendation carries, as STRINGS.
 *
 * ── `modelTag` HELD AN OBJECT, AND THE PANEL RENDERED ONE CARD ──────────────
 * Both recommendation paths did `modelTag: normalizeOllamaTag(r.model)`. That
 * function returns `{ok, tag}` — it has since §15, deliberately, because tag
 * normalisation must refuse rather than coerce — and the panel treats `modelTag`
 * as a string:
 *
 *     installed.some((m) => … targetTag.toLowerCase() …)
 *
 * `toLowerCase` is not a function on an object, so the card loop threw. It threw
 * on the first recommendation that was NOT already installed, because an
 * installed one short-circuits the `||` chain before reaching that line. On this
 * machine that meant ONE card rendered out of seven, the withheld note never
 * drew, and the call-to-action below kept the placeholder text from page load.
 *
 * Three visible symptoms, one cause, and it is the second-order trap §1 names in
 * as many words: *"`const ok = await f()` where `f` now returns an object. If you
 * change a return type, grep every call site."* It was found by opening the panel,
 * not by a test — the sixth consecutive time on this project.
 *
 * `normalizeOllamaTagOrNull` already existed for exactly this. A refusal is
 * carried as a REASON rather than collapsed into the raw name, because a name
 * that cannot be resolved to an installable tag is not installable and the panel
 * should say so.
 */
function taggedFields(model) {
    const r = normalizeOllamaTag(model);
    return {
        modelTag: r.ok ? r.tag : null,
        modelTagReason: r.ok ? null : r.reason,
    };
}

/**
 * Broadcast the static matrix. One implementation, two callers.
 *
 * ── THIS PATH THREW A ReferenceError ON EVERY INVOCATION ─────────────────────
 * `getHardwareFallbackRecs` was declared INSIDE `fetchWebRecommendations`, and
 * the exported `broadcastFallbackRecommendations` called it from module scope.
 * It therefore failed on its first statement, every time, with
 * "getHardwareFallbackRecs is not defined".
 *
 * That function's entire documented purpose was: "Used by the API layer when a
 * Gemini search times out so the UI always receives a recommendations_ready
 * event." The API route catches the ReferenceError and writes it to
 * `console.error` — a surface with no reader in a packaged build, the same
 * defect §5 records for scheduled-run alerts. So when the search hung, the
 * operator's panel spun forever and the guarantee that it would not was
 * unreachable code.
 *
 * Confirmed by calling it, not by reading it.
 */
export function broadcastStaticMatrix(
    broadcastMsg,
    memoryGB,
    host = null,
    pinnedHosts = {},
    fallbackReason = null,
) {
    // The installed fleet is passed so the table cannot propose a generation
    // OLDER than one already on this machine — the operator's 2026-08-28 report.
    // See getHardwareFallbackRecs for why the fix is not to edit the tags.
    const tagged = getHardwareFallbackRecs(memoryGB, Object.keys(MODEL_REGISTRY)).map((r) => ({
        ...r,
        ...taggedFields(r.model),
    }));

    // The matrix keys on ONE number, because one number is all it is given. The
    // gate has the full host — the VRAM and system-memory split, unified memory,
    // the runtime reserve — so it is what decides fit, and the band above is only
    // the starting proposal. Synchronous throughout: this function is called from
    // an API catch block and directly by its tests, and awaiting a fact already
    // in memory would turn the "the panel always receives an event" guarantee
    // back into a promise.
    //
    // `pinnedHosts` defaults to empty for callers that predate it (every
    // existing test, and `broadcastFallbackRecommendations` before this fix),
    // which is exactly the old behaviour: every role gated against this machine.
    const { offered, withheld } = gateRecommendations(tagged, {
        host: host || hostFromProfile(systemHardwareProfile, { assumedMemoryGB: memoryGB }),
        registry: MODEL_REGISTRY,
        pinnedHosts,
    });

    if (broadcastMsg) {
        broadcastMsg({
            type: 'recommendations_ready',
            recommendations: offered,
            withheld,
            source: RECOMMENDATION_PROVENANCE.STATIC,
            // WHY the live search was not used. The panel said only "Live search
            // unavailable", which an operator cannot act on: a missing API key
            // and a search that threw are entirely different problems and only
            // one of them is theirs to fix.
            fallbackReason,
        });
    }
    return offered;
}

/**
 * Roles pinned to a declared host other than this machine, by role.
 *
 * ── THE GAP THIS CLOSES ──────────────────────────────────────────────────────
 *
 * Every SOTA recommendation — cloud-generated or the static fallback, on the
 * live path and on the API-timeout path — was sized and gated against this
 * machine's memory, with no exception. An operator who pins PATH/FORGE/CRUCIBLE
 * to a declared accelerator and asks CAIRN to assess the fleet got
 * recommendations constrained to their desktop for pillars that do not run on
 * it, and the panel called the result "SOTA" with no disclosure that a larger
 * declared host existed at all.
 *
 * Reported live, 2026-08-25: "SOTA recommends local desktop models only."
 *
 * ── WHY THIS IS A LABEL, NOT A SECOND MEMORY FIGURE ──────────────────────────
 *
 * CAIRN has no MEASUREMENT of a remote host's memory — Ollama's API does not
 * report it, verified directly against a live endpoint rather than assumed,
 * and ADR-0022 §8 already declined to INVENT one for exactly this reason. So a
 * pinned role with no declared hardware is not given a guessed number to size
 * against; it is exempted from this machine's number and named, so the prompt
 * can reason about it in general terms and the gate can say plainly that fit
 * was never assessed.
 *
 * A role pinned to a host the OPERATOR has declared hardware for is different:
 * that number was never guessed, so `hostFromEndpoint()`'s shape travels with
 * the pin and `assessRecommendationFit()` judges it exactly as it would this
 * machine's own profile — same "declared over inferred" rule ADR-0022 already
 * applies to `boundary`.
 *
 * Shared by both recommendation paths — computing it twice is how the two
 * would drift the first time only one was updated.
 */
function declaredPinnedHosts() {
    const declaredPillars = loadInferenceEndpoints().pillars || {};
    const pinnedHosts = {};
    for (const [role, hostId] of Object.entries(declaredPillars)) {
        if (!hostId || hostId === LOCAL_ENDPOINT_ID) continue;
        const ep = getEndpoint(hostId);
        pinnedHosts[role] = {
            id: hostId,
            label: ep.label,
            boundary: ep.boundary,
            host: ep.hardware ? hostFromEndpoint(ep) : null,
        };
    }
    return pinnedHosts;
}

export async function fetchWebRecommendations(broadcastMsg) {
    let apiKey = process.env.CLOUD_API_KEY || process.env.GEMINI_API_KEY;
    if (!apiKey) {
        try {
            const config = await import('../../config/index.js');
            apiKey = config.CLOUD_API_KEY;
        } catch (e) {}
    }

    // ── THE OPERATOR'S CONFIGURED MODEL IS USED, AND WAS NOT ────────────────
    //
    // This read:
    //
    //     if (!cloudModel || cloudModel.includes('3.6') || cloudModel.includes('2.0'))
    //         cloudModel = DEFAULT_CLOUD_MODEL;
    //
    // Two substrings of a version number, encoding which models supported the
    // search tool when the assessor was first written. By 2026-09-01 that rule
    // had inverted completely: the operator's configured `gemini-3.6-flash` was
    // live and working, `DEFAULT_CLOUD_MODEL` was `gemini-1.5-flash`, and the
    // provider had retired it. So the guard took a model that worked, rejected
    // it for containing "3.6", and substituted one that no longer existed —
    // every SOTA assessment failed and fell back to the built-in list, reported
    // to the operator only as "Live search unavailable."
    //
    // Verified against the live models endpoint that day: 50 models available,
    // `gemini-3.6-flash` present, `gemini-1.5-flash` absent.
    //
    // A capability check would be legitimate. A substring of a version number is
    // not one, and it cannot be kept correct — it is a dated fact in a condition
    // that nothing ever revisits. The configured model is now used as configured;
    // if it cannot ground a search, that failure is reported below with its
    // reason rather than pre-empted by a guess.
    const cloudModel = process.env.CLOUD_MODEL || DEFAULT_CLOUD_MODEL;

    // ── PROBED ONCE, HERE, AND USED BY BOTH BRANCHES ────────────────────────
    // This used to read `systemHardwareProfile?.effectiveMemoryGB || … || 8`
    // directly. In the server process nothing sets that profile — it is
    // populated by the setup wizard's POST and the weekly assessor — so an
    // ordinary session sized its recommendations for an 8 GB machine and said
    // nothing. `describeHost()` probes on demand and caches for the process,
    // which is the fix §16 applied to the model library for the same reason.
    //
    // `headroomGB` is the same figure the old expression computed, so the static
    // matrix still receives one number and the gate receives the full host. One
    // source for both, rather than two that agree until they do not.
    const host = await describeHost();
    const memoryGB = host.headroomGB;

    /**
     * Roles pinned to a declared host other than this machine, by role.
     *
     * ── THE GAP THIS CLOSES ──────────────────────────────────────────────────
     *
     * Every recommendation below — cloud-generated or the static fallback — was
     * sized and gated against `memoryGB`, THIS machine's headroom, with no
     * exception. An operator who pins PATH/FORGE/CRUCIBLE to a declared
     * accelerator and asks CAIRN to assess the fleet got recommendations
     * constrained to their desktop for pillars that do not run on it, and the
     * panel called the result "SOTA" with no disclosure that a larger declared
     * host existed at all.
     *
     * Reported live, 2026-08-25: "SOTA recommends local desktop models only."
     *
     * ── WHY THIS IS A LABEL, NOT A SECOND MEMORY FIGURE ──────────────────────
     *
     * CAIRN has no measurement of a remote host's memory — Ollama's API does not
     * report it, and ADR-0022 §8 already declined to invent one for exactly this
     * reason. So a pinned role is not given a bigger number to size against; it
     * is EXEMPTED from this machine's number and told which host it is really
     * for, so the prompt can reason about it in general terms and the gate can
     * say plainly that fit was never assessed, rather than either silently
     * constraining it to the wrong machine or silently pretending a fit was
     * checked.
     */
    const pinnedHosts = declaredPinnedHosts();
    const pinnedHostSummary = Object.entries(pinnedHosts)
        .map(([role, h]) => `${role.toUpperCase()} runs on "${h.label}" (declared ${h.boundary} host)`)
        .join('; ');

    function broadcastFallback(reason = null) {
        broadcastStaticMatrix(broadcastMsg, memoryGB, host, pinnedHosts, reason);
    }

    if (apiKey) {
        try {
            const genAI = new GoogleGenerativeAI(apiKey);
            let model;
            try {
                model = genAI.getGenerativeModel({ model: cloudModel, tools: [{ googleSearch: {} }] });
            } catch (e) {
                model = genAI.getGenerativeModel({
                    model: DEFAULT_CLOUD_MODEL,
                    tools: [{ googleSearch: {} }],
                });
            }

            const currentDate = new Date().toISOString().split('T')[0];
            const prompt = `You are a Senior AI Hardware & Systems Architect.
HOST HARDWARE MEMORY: ${memoryGB} GB (Effective VRAM / Unified Memory) — applies to every pillar EXCEPT the ones listed below under DECLARED REMOTE HOSTS.
INSTALLED MODELS: ${Object.keys(MODEL_REGISTRY).join(', ')}
CURRENT DATE: ${currentDate}
${
    pinnedHostSummary
        ? `
DECLARED REMOTE HOSTS: ${pinnedHostSummary}. These pillars do NOT run on the ${memoryGB}GB machine above — do not constrain their model size to it. Their exact memory is not known to you; size for a capable dedicated workstation or accelerator class device rather than a laptop, and say so in "reason" rather than stating a specific VRAM figure you were not given.
`
        : ''
}
INSTRUCTIONS:
1. SEARCH THE WEB for the absolute best open-weight LLMs and embedding models for all 7 Enterprise Pillars. Each pillar's real requirements are stated below and a recommendation that violates one will be rejected before the operator ever sees it:
${describePillarsForPrompt()}
2. FRESHNESS CONSTRAINT: You MUST only recommend models released within the LAST 6 MONTHS relative to ${currentDate}. Do NOT cite outdated 2024 or early 2025 models unless no newer model exists. Provide accurate current 2026 release citations.
3. DYNAMIC HARDWARE SCALING:
   - Match model sizes to host capacity (${memoryGB}GB RAM/VRAM) for every pillar NOT listed under DECLARED REMOTE HOSTS.
4. SPECIALIZATION CONTROL:
   - Each pillar MUST receive a specialized model engineered for its function (e.g., dedicated coding model for FORGE and CRUCIBLE, vector embedding for ATLAS).
5. Return strictly JSON array: [{"role": "...", "model": "...", "reason": "...", "release_date": "...", "source_name": "...", "source_url": "..."}]`;

            // ── A TIMER THAT THREW INTO NOWHERE ──────────────────────────────
            // This was `setTimeout(() => { throw new Error('gemini_timeout') },
            // 45000)`, with a comment promising that on expiry "we fall through
            // to the hardware matrix fallback". It does not. A throw inside a
            // timer callback runs on a later tick with an empty stack: it never
            // reaches the enclosing try/catch and surfaces as an uncaught
            // exception instead. The 45-second bound did not exist, and the only
            // thing actually holding this call was the API route's own 60s race.
            //
            // A guard that cannot fire, under a comment stating what it does when
            // it fires, is worse than no guard: it is why nobody looked here.
            // Promise.race is the shape that works, because the timeout has to be
            // a value the awaiting code receives, not an event thrown past it.
            const GEMINI_TIMEOUT_MS = 45000;
            let timeoutId;
            let text;
            try {
                const result = await Promise.race([
                    model.generateContent(prompt),
                    new Promise((_, reject) => {
                        timeoutId = setTimeout(() => reject(new Error('gemini_timeout')), GEMINI_TIMEOUT_MS);
                    }),
                ]);
                text = result.response.text().trim();
            } finally {
                clearTimeout(timeoutId);
            }

            if (text.startsWith('```json')) text = text.slice(7, -3).trim();
            else if (text.startsWith('```')) text = text.slice(3, -3).trim();

            const parsed = JSON.parse(text);
            if (Array.isArray(parsed) && parsed.length > 0) {
                // ── THE MODEL'S CITATION IS THE MODEL'S CLAIM ────────────────
                // The prompt asks for `release_date`, `source_name` and
                // `source_url`, and a model asked for a citation will always
                // produce one. Nothing here resolves the model name against a
                // registry, checks that the URL exists, or checks that the date
                // is right — so these fields are testimony, not evidence.
                //
                // priceDiscovery.js reached this conclusion first and is the
                // precedent to follow: a retrieved rate lands in a separate
                // `discovered` section, carries its source, and renders with a
                // marker, "because a model asked for a price will always produce
                // one". Same sentence, different noun.
                //
                // They are kept, because a lead worth checking is worth showing.
                // They are labelled, because an unchecked lead shown as a receipt
                // is how the operator comes to trust the next one.
                parsed.forEach((r) => {
                    if (r && r.model) Object.assign(r, taggedFields(r.model));
                    if (r) {
                        r.provenance = RECOMMENDATION_PROVENANCE.MODEL_ASSERTED;
                        r.provenanceNote =
                            'Reported by a web-grounded model search. The model name, date and source have not been verified against any registry.';
                    }
                });

                // ── THE SIZE CONSTRAINT IN THE PROMPT IS A REQUEST, NOT A GATE ─
                // "DYNAMIC HARDWARE SCALING: match model sizes to host capacity"
                // is one line of instruction to a model whose training data says
                // the best coding model is the 32B one. It complies often enough
                // to look like it works and ignores it often enough to put an
                // unrunnable model in front of the operator — and until this call
                // nothing downstream asked. The panel meanwhile said the list was
                // "based on your hardware limits", which is how the omission
                // stayed invisible.
                //
                // Withheld entries travel with the payload rather than being
                // dropped. A shorter list presented as the whole answer is the
                // same withholding §16 rejected on the model library panel.
                const { offered, withheld } = gateRecommendations(parsed, {
                    host,
                    registry: MODEL_REGISTRY,
                    pinnedHosts,
                });

                if (broadcastMsg) {
                    broadcastMsg({
                        type: 'recommendations_ready',
                        recommendations: offered,
                        withheld,
                        source: RECOMMENDATION_PROVENANCE.MODEL_ASSERTED,
                    });
                }
                return;
            }
        } catch (e) {
            console.warn('[Harness] Web recommendations fell back to SOTA hardware matrix:', e.message);
            broadcastFallback(`The live search failed: ${e.message}`);
            return;
        }
    }

    // Fallback: SOTA hardware-aware recommendations matrix.
    // Always broadcasts — no API key required, instant response.
    broadcastFallback(
        apiKey
            ? null
            : 'No cloud API key is configured, so nothing was searched. Add one in Settings to get current recommendations.',
    );
}

// Exposed for tests that want the pre-mock real executor, and for anything
// that needs to temporarily restore live execution outside a harness run.
export function _getRealExecuteTool() {
    return realExecuteTool;
}

/**
 * Broadcasts the built-in compatibility list directly.
 * Used by the API layer when the live search times out, so the UI receives a
 * recommendations_ready event rather than spinning forever.
 *
 * Thin wrapper over broadcastStaticMatrix. It reads the hardware profile at call
 * time because, unlike its previous incarnation, it is not nested inside the
 * function that computed `memoryGB` — which is exactly what made it throw.
 */
export function broadcastFallbackRecommendations(broadcastMsg) {
    const memoryGB =
        systemHardwareProfile?.effectiveMemoryGB ||
        systemHardwareProfile?.vramGB ||
        systemHardwareProfile?.ramGB ||
        8;
    return broadcastStaticMatrix(broadcastMsg, memoryGB, null, declaredPinnedHosts());
}
