/**
 * tests/determinism_avf.test.js
 * ------------------------------
 * Acceptance suite for assessment finding C-5 — deterministic control plane and
 * the Autonomous Verification Framework contract lifecycle.
 *
 * The finding had two halves and this suite mirrors them.
 *
 * HALF ONE — the control plane silently degraded. Routing JSON was extracted with
 * a greedy `/\{[\s\S]*\}/`, parsed, and on ANY failure replaced with
 * `action: 'reply_to_user'`. A routing failure was therefore indistinguishable
 * from a correct decision to just reply: the user got a fluent answer and no
 * error, while the tool they asked for was never invoked.
 *
 * HALF TWO — nothing had a definition of done. "The model returned" was treated as
 * "the task completed". The tests below that carry this are the ones asserting a
 * failing criterion can NEVER reach ACCEPTED, and that an empty criteria set
 * cannot vacuously pass.
 *
 * Runs fully offline.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-c5-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

let D, LC;

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    D = await import('../src/contracts/decisionSchemas.js');
    LC = await import('../src/orchestrator/contractLifecycle.js');
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
});

describe('C-5 — JSON extraction is balanced, not greedy', () => {
    test('stops at the balanced close and ignores trailing prose', () => {
        expect(D.extractJsonObject('Here: {"a":1} and then } stray')).toBe('{"a":1}');
    });

    test('a brace inside a string value does not close the object early', () => {
        expect(D.extractJsonObject('{"msg":"use } carefully","b":2}')).toBe(
            '{"msg":"use } carefully","b":2}',
        );
    });

    test('unbalanced input returns null rather than a partial guess', () => {
        expect(D.extractJsonObject('{"a":1')).toBeNull();
    });

    test('reasoning-model <think> blocks are stripped', () => {
        expect(D.extractJsonObject('<think>musing {x}</think>{"a":1}')).toBe('{"a":1}');
    });
});

describe('C-5 — schema validation rejects what bare JSON.parse accepted', () => {
    const valid = '{"capability":"reasoning","instruction":"x","action":"search_web"}';

    test('a well-formed decision is accepted', () => {
        expect(D.parseDecision(valid, D.ROUTING_DECISION_SCHEMA).ok).toBe(true);
    });

    test('valid JSON missing required fields is rejected', () => {
        // {"foo":"bar"} parsed fine before and became a live routing decision.
        expect(D.parseDecision('{"foo":"bar"}', D.ROUTING_DECISION_SCHEMA).ok).toBe(false);
    });

    test('errors are specific enough to feed back to the model', () => {
        const r = D.parseDecision('{"foo":"bar"}', D.ROUTING_DECISION_SCHEMA);
        expect(r.errors.some((e) => /missing required field 'action'/.test(e))).toBe(true);
    });

    test('an out-of-enum capability is rejected', () => {
        const r = D.parseDecision(
            '{"capability":"telepathy","instruction":"x","action":"a"}',
            D.ROUTING_DECISION_SCHEMA,
        );
        expect(r.ok).toBe(false);
    });

    test('a hallucinated tool name is rejected against the live registry', () => {
        // The most common routing failure, and invisible to pure schema checks.
        const r = D.parseDecision(
            '{"capability":"reasoning","instruction":"x","action":"not_a_real_tool"}',
            D.ROUTING_DECISION_SCHEMA,
            { allowedActions: ['search_web', 'reply_to_user'] },
        );
        expect(r.ok).toBe(false);
    });
});

describe('C-5 — plan integrity is checked before any agent starts', () => {
    test('rejects circular dependencies', () => {
        expect(
            D.validatePlanIntegrity({
                tasks: [
                    { id: 't1', dependsOn: ['t2'] },
                    { id: 't2', dependsOn: ['t1'] },
                ],
            }).valid,
        ).toBe(false);
    });

    test('rejects dependencies on non-existent tasks', () => {
        expect(D.validatePlanIntegrity({ tasks: [{ id: 't1', dependsOn: ['ghost'] }] }).valid).toBe(false);
    });

    test('accepts a valid DAG', () => {
        expect(
            D.validatePlanIntegrity({
                tasks: [
                    { id: 't1', dependsOn: [] },
                    { id: 't2', dependsOn: ['t1'] },
                ],
            }).valid,
        ).toBe(true);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// The AVF tests that carry the fix
// ─────────────────────────────────────────────────────────────────────────────

describe('C-5 — a contract cannot complete without meeting its criteria', () => {
    const { STATE, criteria } = { STATE: null, criteria: null }; // rebound in tests via LC

    async function contractAtEvidence(goal = 'test') {
        const c = new LC.Contract({ goal });
        await c.transitionTo(LC.STATE.PLANNED);
        await c.transitionTo(LC.STATE.EXECUTING);
        await c.transitionTo(LC.STATE.EVIDENCE);
        return c;
    }

    test('a failing criterion sends the contract to REPAIRING, never ACCEPTED', async () => {
        const c = await contractAtEvidence();
        c.addCriterion(
            LC.criteria.custom('fails', 'deliberately failing', async () => ({
                met: false,
                detail: 'injected',
            })),
        );

        const s = await c.settle();
        expect(s.accepted).toBe(false);
        expect(c.isComplete()).toBe(false);
        expect(c.state).toBe(LC.STATE.REPAIRING);
    });

    test('every criterion is evaluated, not just up to the first failure', async () => {
        const c = await contractAtEvidence();
        c.addCriterion(LC.criteria.custom('a', 'fails', async () => ({ met: false, detail: 'no' })));
        c.addCriterion(LC.criteria.custom('b', 'passes', async () => ({ met: true, detail: 'yes' })));

        await c.settle();
        expect(c.results).toHaveLength(2);
    });

    test('a criterion that throws counts as NOT met', async () => {
        const c = await contractAtEvidence();
        c.addCriterion(
            LC.criteria.custom('boom', 'throws', async () => {
                throw new Error('kaboom');
            }),
        );

        const s = await c.settle();
        expect(s.accepted).toBe(false);
        expect(c.results[0].met).toBe(false);
    });

    test('exhausting repair attempts ends in FAILED, never ACCEPTED', async () => {
        const c = await contractAtEvidence();
        c.addCriterion(
            LC.criteria.custom('always_fails', 'never passes', async () => ({ met: false, detail: 'no' })),
        );

        for (let i = 0; i < 6 && c.state !== LC.STATE.FAILED; i++) {
            if (c.state === LC.STATE.REPAIRING) {
                await c.transitionTo(LC.STATE.EXECUTING);
                await c.transitionTo(LC.STATE.EVIDENCE);
            }
            await c.settle();
        }
        expect(c.state).toBe(LC.STATE.FAILED);
        expect(c.isComplete()).toBe(false);
        expect(c.renderStatus()).toMatch(/always_fails/);
    });

    test('an empty definition of done cannot vacuously pass', async () => {
        // Otherwise "no criteria" would silently mean "all criteria met", which is
        // the "it returned, so it worked" behaviour this finding is about.
        const c = await contractAtEvidence('no criteria');
        const s = await c.settle();
        expect(s.accepted).toBe(false);
        expect(c.state).toBe(LC.STATE.FAILED);
    });

    test('all criteria met reaches ACCEPTED', async () => {
        const c = await contractAtEvidence();
        c.addCriterion(LC.criteria.custom('ok', 'passes', async () => ({ met: true, detail: 'verified' })));

        expect((await c.settle()).accepted).toBe(true);
        expect(c.isComplete()).toBe(true);
    });
});

describe('C-5 — contracts are interruptible and resumable', () => {
    test('state survives a restart via checkpoint', async () => {
        const c = new LC.Contract({ goal: 'resume me' });
        await c.transitionTo(LC.STATE.PLANNED);

        const resumed = await LC.Contract.resume(c.id);
        expect(resumed.id).toBe(c.id);
        expect(resumed.state).toBe(LC.STATE.PLANNED);
        expect(resumed.history.length).toBeGreaterThan(0);
    });

    test('illegal transitions are refused', async () => {
        const c = new LC.Contract({ goal: 'x' });
        // Jumping straight to ACCEPTED would skip verification entirely.
        await expect(c.transitionTo(LC.STATE.ACCEPTED)).rejects.toThrow(/Illegal contract transition/);
    });
});
