/**
 * tests/agent_route_attribution.test.js
 *
 * The multi-agent route must contribute to Tier 2 when it honestly can, and must
 * refuse when it cannot.
 *
 * ── WHAT WAS HAPPENING ──────────────────────────────────────────────────────
 * The route returned `modelUsed: 'multi-agent-local'`, and `#attributeTurn`
 * refused it — correctly, because scoring a route label would put rows in the
 * routing table for something no one can select, and `routingReport()` is
 * operator-facing. The audit log carries three `LEARNING_OUTCOME_FAILED` entries
 * saying exactly that, on 2026-08-13 and 2026-08-14.
 *
 * So the refusal is not the defect. The defect is that `agentRunner` knew which
 * model ran and nothing carried it up, which meant the route the operator's
 * harder work takes taught Tier 2 nothing at all.
 */

import { resolveAgentRouteModel } from '../src/orchestrator/index.js';

describe('resolveAgentRouteModel', () => {
    test('a plan that ran entirely on one model attributes to that model', () => {
        const ctx = {
            agentModels: [
                { model: 'qwen2.5-coder:14b', capability: 'coding', agent: 'FORGE', overridden: false },
                { model: 'qwen2.5-coder:14b', capability: 'coding', agent: 'CRUCIBLE', overridden: false },
            ],
        };
        expect(resolveAgentRouteModel(ctx)).toBe('qwen2.5-coder:14b');
    });

    test('a plan spanning several models attributes to none of them', () => {
        // Crediting the first, the last or the most frequent would be an
        // invention. Per-step scoring already happened under SOURCE.AGENT_STEP.
        const ctx = {
            agentModels: [
                { model: 'qwen2.5-coder:14b', capability: 'coding', overridden: false },
                { model: 'qwen2.5:7b', capability: 'reasoning', overridden: false },
            ],
        };
        expect(resolveAgentRouteModel(ctx)).toBeNull();
    });

    test('an operator override is never scored', () => {
        // A pinned model is an instruction, not CAIRN's choice. Scoring it lets
        // measurement grade a decision it did not make — the rule
        // recordAgentStepOutcome already applies to each step.
        const ctx = {
            agentModels: [{ model: 'qwen2.5-coder:14b', capability: 'coding', overridden: true }],
        };
        expect(resolveAgentRouteModel(ctx)).toBeNull();
    });

    test('no attribution data means no attribution, not a guess', () => {
        expect(resolveAgentRouteModel(null)).toBeNull();
        expect(resolveAgentRouteModel({})).toBeNull();
        expect(resolveAgentRouteModel({ agentModels: [] })).toBeNull();
        expect(resolveAgentRouteModel({ agentModels: [{ model: null }] })).toBeNull();
    });
});

describe('the runner reports the model it resolved', () => {
    test('runAgent accepts an onModelResolved callback and calls it before running', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/agents/agentRunner.js'), 'utf8');

        expect(src).toMatch(/onModelResolved/);
        // Called where the model is FIRST known, not at the end. A callback that
        // fires only on success loses exactly the steps most worth attributing.
        const runnerBody = src.slice(src.indexOf('trace.model = model;'));
        expect(runnerBody.slice(0, 600)).toMatch(/onModelResolved\(/);
    });

    test('the supervisor publishes attributions into the sink', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/agents/supervisor.js'), 'utf8');
        expect(src).toMatch(/sink\.agentModels/);
    });

    test('every multi-agent return resolves attribution, not just the first', async () => {
        // There are three `multi-agent-local` returns in the orchestrator. Fixing
        // one and not its siblings is handover §1's third-order trap, and it has
        // caught this codebase repeatedly.
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');

        const bareReturns = src
            .split('\n')
            .filter((l) => {
                // Comments quoting the old shape are how the reason for the change
                // stays readable. The first version of this check matched its own
                // documentation and failed — the same trap as the privacy-claim
                // scan, one file over.
                const t = l.trim();
                if (t.startsWith('//') || t.startsWith('*')) return false;
                return /modelUsed:\s*'multi-agent-local'/.test(l);
            })
            .filter((l) => !/resolveAgentRouteModel/.test(l));
        expect(bareReturns).toEqual([]);
    });
});
