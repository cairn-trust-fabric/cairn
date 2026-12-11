/**
 * tests/grader_v3.test.js
 * ------------------------
 * Grader v2 produced no ordering, and role assignment ranked on it for four days.
 *
 * THE SYMPTOM, READ STRAIGHT OUT OF THE OPERATOR'S OWN vault/fleet_config.json
 * Every model benchmarked under GRADER_VERSION 2 scored between 0 and 4 of 16 —
 * qwen3.5:122b scoring 1, gemma2:2b scoring 2, llama3.2:1b scoring 0. A column in
 * which a frontier model and a 2B are indistinguishable cannot order anything,
 * and `getBestModelForCapability` was ordering by it.
 *
 * TWO CAUSES, BOTH MEASURED BEFORE BEING FIXED — 2026-08-29
 *
 * 1. THE DENOMINATOR MOVED PER MODEL. `resultIsGradable` exists to refuse an
 *    assertion the harness's own mock text satisfies. It was applied to the whole
 *    mock output, including the generic branch's echo of the model's OWN
 *    arguments. Observed on live runs, one model at a time:
 *
 *        llama3.2:1b        temporal_memory  UNGRADABLE  (/red|Red/)
 *        qwen2.5-coder:14b  general_capital  UNGRADABLE  (/Tokyo|tokyo/)
 *
 *    Neither string is anywhere in MOCK_RETURNS. Both models had put the answer
 *    in a tool argument. So different models lost different tasks, and two
 *    recorded scores were never two results on one benchmark.
 *
 * 2. MODEL PROSE WAS BEING COUNTED AS TOOL CALLS. `runAgent` drives a planning
 *    loop, and a model that plans in prose has its step descriptions arrive at
 *    `mockExecuteTool` as tool names. From a real llama3.2:1b run:
 *
 *        called: specialist coder, scripting, generate fibonacci numbers
 *        called: an integer value
 *        called: 1, 2, 3, 4, 5, 6, 7/8, 8, ...
 *
 *    So `expectedTool` was matched against narration, that narration could make a
 *    task ungradable through the tool NAME, and the mock told a model narrating
 *    into the void that every step had succeeded.
 *
 * A benchmark cannot be debugged from a single number, which is why the third
 * change here is per-task failure reporting.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { resultIsGradable } from '../src/fleet/harness.js';
import { GRADER_VERSION, benchmarkIsCurrent } from '../src/fleet/benchmarkPlausibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const harness = fs.readFileSync(path.join(ROOT, 'src/fleet/harness.js'), 'utf8');

describe('gradability is a property of the task, not of the model that ran it', () => {
    test('the model own echoed arguments are excluded from the contamination check', () => {
        expect(harness).toMatch(/let lastHarnessAuthoredOutput = \[\];/);
        expect(harness).toMatch(/resultIsGradable\(task\.expectedResultRegex, lastHarnessAuthoredOutput\)/);
        // The full output is still recorded — it is the evidence a failure needs.
        expect(harness).toMatch(/lastToolOutput\.push\(returned\);/);
    });

    test('an assertion the HARNESS satisfies is still refused', () => {
        // The original guard, unchanged in intent: this is the case it exists for.
        const verdict = resultIsGradable('no output is available', [
            'The benchmark harness does not execute code. No output is available.',
        ]);
        expect(verdict.gradable).toBe(false);
        expect(verdict.reason).toMatch(/satisfied by the harness's own mock output/);
    });

    test('an assertion only the MODEL satisfied is graded, not excluded', () => {
        // `Tokyo` reached the old check through JSON.stringify(args). The
        // harness-authored half never contains it, so the task is graded — and
        // the model is neither rewarded for naming the answer in an argument nor
        // punished for it.
        expect(
            resultIsGradable('Tokyo|tokyo', [
                '[Harness mock] search_web called with — not actually executed.',
            ]).gradable,
        ).toBe(true);
        expect(
            resultIsGradable('red|Red', ['Accepted by the benchmark harness. Nothing was persisted.'])
                .gradable,
        ).toBe(true);
    });

    test('a task with no result assertion is always gradable', () => {
        expect(resultIsGradable(null, ['anything at all']).gradable).toBe(true);
        expect(resultIsGradable('', []).gradable).toBe(true);
    });
});

describe('a tool call to something that is not a tool is not a tool call', () => {
    test('names are checked against what this product actually has', () => {
        expect(harness).toMatch(
            /const KNOWN_TOOL_NAMES = new Set\(toolDefinitions\.map\(\(t\) => t\.name\)\)/,
        );
        // Tools the suite itself names — MCP ones included — are real for the run.
        expect(harness).toMatch(/suiteDeclaredTools = new Set\(/);
    });

    test('grading considers only real calls', () => {
        expect(harness).toMatch(/const realCalls = lastToolCalls\.filter\(\(c\) => c\.real\)/);
        expect(harness).toMatch(/realCalls\.find\(\(c\) => c\.name === task\.expectedTool\)/);
    });

    test('an unknown name cannot make a task ungradable', () => {
        // This is cause 2 feeding cause 1: a model numbering its plan steps made
        // `reasoning_logic` — whose assertion is the bare digit 2 — ungradable.
        expect(harness).toMatch(/if \(real\) \{\s*\n\s*lastHarnessAuthoredOutput\.push/);
    });

    test('unknown names are still recorded, because they explain the zero', () => {
        expect(harness).toMatch(/lastToolCalls\.push\(\{ name, args, returned, real \}\)/);
        expect(harness).toMatch(/non-tool step\(s\) the model named but this product does not have/);
    });
});

describe('a score reports what it measured', () => {
    test('every failure names the predicate that failed', () => {
        expect(harness).toMatch(/results\.failures\.push/);
        expect(harness).toMatch(/was never called \(real tools called:/);
        expect(harness).toMatch(/its arguments did not match/);
        expect(harness).toMatch(/answer did not match/);
    });

    test('an exception is recorded as an exception, not as a wrong answer', () => {
        // Otherwise a broken tool or an unreachable host is written into
        // fleet_config.json as a model's competence score.
        expect(harness).toMatch(/reason: `threw: \$\{e\.message\}`/);
    });

    test('failures are printed under the score they produced', () => {
        expect(harness).toMatch(/FAIL \$\{f\.id\} \(\$\{f\.domain\}\)/);
    });
});

describe('the grader version was bumped, so v2 results are absent rather than low', () => {
    test('the version moved', () => {
        expect(GRADER_VERSION).toBe(3);
    });

    test('a v2 result no longer counts as current', () => {
        // Its own rule: bump whenever a change moves scores without the models
        // changing. Every number in the operator fleet_config.json was produced
        // by the grader this fixes.
        expect(benchmarkIsCurrent({ passed: 1, total: 16, graderVersion: 2 })).toBe(false);
        expect(benchmarkIsCurrent({ passed: 1, total: 16, graderVersion: 3 })).toBe(true);
    });
});
