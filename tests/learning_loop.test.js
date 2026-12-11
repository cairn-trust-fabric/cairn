/**
 * tests/learning_loop.test.js
 * ----------------------------
 * Acceptance suite for the two learning tiers.
 *
 * TIER 1 — SKILL INDUCTION. Promote verified work into a reusable skill, and
 * consult that library before planning from scratch. The failure this guards
 * against is a library that fills with plausible-looking work: if anything less
 * than a proven result is admitted, every future reuse inherits the defect while
 * carrying the authority of "a known-good skill".
 *
 * TIER 2 — OUTCOME-BASED ROUTING. Choose models by measured verified success
 * rather than by whether "coder" appears in the model name. Two failure modes are
 * pinned down here because both are easy to get wrong and invisible once shipped:
 *
 *   - Recording only successes. A dataset of wins makes every model look perfect
 *     and teaches routing nothing. The failures carry the discriminating signal,
 *     so a FAILED contract must be recorded as diligently as an ACCEPTED one.
 *
 *   - Trusting a small sample. One lucky first run makes a model look flawless,
 *     it captures all subsequent traffic, and the system converges confidently on
 *     something it has barely tested.
 *
 * Runs fully offline against a temporary vault. No Ollama, no network, no cloud.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

let tmpVault;

beforeAll(async () => {
    tmpVault = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-learn-'));
    process.env.CAIRN_VAULT_DIR = tmpVault;
});

afterAll(async () => {
    try {
        await fs.rm(tmpVault, { recursive: true, force: true });
    } catch {}
});

const GOAL = 'write a script that reports disk usage per drive';
const ARTEFACT = 'Get-PSDrive | Select Name,Used,Free';

/** Build, run and settle a contract with a given grade and criterion outcome. */
async function settleContract({ grade, met = true, goal = GOAL, model = 'qwen2.5-coder:32b' }) {
    const { Contract, STATE } = await import('../src/orchestrator/contractLifecycle.js');
    // maxRepairAttempts 0 on the failing path so it reaches a terminal FAILED
    // verdict rather than parking in REPAIRING.
    const c = new Contract({ goal, maxRepairAttempts: met ? 1 : 0 });
    c.addCriterion({
        id: 'runs',
        describe: 'script executes and returns per-drive usage',
        check: async () => ({ met, detail: met ? 'ok' : 'produced no output' }),
    });
    c.recordArtefact({
        artefact: ARTEFACT,
        language: 'powershell',
        verification: { grade },
        model,
        capability: 'coding',
    });
    await c.transitionTo(STATE.PLANNED);
    await c.transitionTo(STATE.EXECUTING);
    await c.transitionTo(STATE.EVIDENCE);
    const result = await c.settle();
    return { contract: c, result };
}

describe('Tier 1 — skill induction admits only proven work', () => {
    test('a contract accepted at sandbox_executed is NOT inducted', async () => {
        const { listInducedSkills } = await import('../src/learning/skillInduction.js');
        const { result } = await settleContract({ grade: 'sandbox_executed' });

        // The contract genuinely succeeded — this is not a failed run.
        expect(result.accepted).toBe(true);
        // But code that ran without throwing was never checked against intent.
        expect(result.induction.induced).toBe(false);
        expect(result.induction.reason).toBe('grade_too_low');
        expect(await listInducedSkills()).toHaveLength(0);
    });

    test('a contract accepted at deterministic IS inducted, carrying its criteria', async () => {
        const { listInducedSkills } = await import('../src/learning/skillInduction.js');
        const { result } = await settleContract({ grade: 'deterministic' });

        expect(result.induction.induced).toBe(true);
        const skills = await listInducedSkills();
        expect(skills).toHaveLength(1);

        // The criteria must travel WITH the skill, described rather than just
        // identified — a reused skill that arrives as bare criterion IDs tells
        // neither the planner nor a human what it is required to satisfy.
        expect(skills[0].criteria[0]).toEqual({
            id: 'runs',
            describe: 'script executes and returns per-drive usage',
        });
    });

    test('a repeat raises confidence instead of duplicating, and keeps the best grade', async () => {
        const { listInducedSkills } = await import('../src/learning/skillInduction.js');
        const { result } = await settleContract({ grade: 'idempotent' });

        expect(result.induction.induced).toBe(false);
        expect(result.induction.reason).toBe('duplicate');

        const skills = await listInducedSkills();
        expect(skills).toHaveLength(1);
        expect(skills[0].timesProven).toBe(2);
        // Best grade ever achieved, not the most recent one.
        expect(skills[0].grade).toBe('idempotent');
    });

    test('a FAILED contract induces nothing', async () => {
        const { listInducedSkills } = await import('../src/learning/skillInduction.js');
        const before = (await listInducedSkills()).length;
        const { contract, result } = await settleContract({ grade: 'deterministic', met: false });

        expect(result.accepted).toBe(false);
        expect(contract.state).toBe('FAILED');
        expect(await listInducedSkills()).toHaveLength(before);
    });
});

describe('Tier 1 — the library is actually consulted during planning', () => {
    test('a proven skill is found from a reworded goal and counted as reused', async () => {
        const { planner } = await import('../src/agents/planner.js');
        const skill = await planner._consultSkillLibrary(GOAL);
        expect(skill).not.toBeNull();

        // Matching is on the intent, not on an exact string. Different casing,
        // punctuation and filler words describe the same task.
        const reworded = await planner._consultSkillLibrary(
            'Write a script THAT reports the disk usage per drive!',
        );
        expect(reworded.id).toBe(skill.id);

        const { listInducedSkills } = await import('../src/learning/skillInduction.js');
        expect((await listInducedSkills())[0].timesReused).toBe(2);
    });

    test('prior art instructs re-verification rather than assuming past success', async () => {
        const { planner } = await import('../src/agents/planner.js');
        const skill = await planner._consultSkillLibrary(GOAL);
        const priorArt = planner._renderPriorArt(skill);

        // This is the load-bearing sentence. Without it the planner is being told
        // "this worked", which invites treating a past result as a present proof.
        expect(priorArt).toMatch(/must still plan for the result to be re-verified/i);
        expect(priorArt).toMatch(/do not assume it still works/i);
        expect(priorArt).toContain('script executes and returns per-drive usage');
        expect(priorArt).toContain(ARTEFACT);
    });

    test('the offline fallback plan uses the skill too', async () => {
        const { planner } = await import('../src/agents/planner.js');
        const skill = await planner._consultSkillLibrary(GOAL);

        // The fallback runs when the cloud planner is unavailable, which is exactly
        // when local proven capability has to carry the work.
        const plan = planner._singleTaskFallback(GOAL, skill);
        expect(plan.tasks[0].instruction).toContain(ARTEFACT);
        expect(plan.priorSkill.criteria).toHaveLength(1);

        const plain = planner._singleTaskFallback('an entirely novel request');
        expect(plain.tasks[0].instruction).toBe('an entirely novel request');
        expect(plain.priorSkill).toBeUndefined();
    });
});

describe('Tier 2 — routing learns from measured outcomes', () => {
    test('an unproven model is not selected on a single lucky result', async () => {
        const { selectModel, recordOutcome, MIN_OBSERVATIONS } =
            await import('../src/learning/outcomeRouting.js');
        const heuristic = () => 'name-matched:1.5b';

        recordOutcome({ model: 'lucky:70b', capability: 'reasoning', grade: 'idempotent', durationMs: 100 });
        const choice = selectModel('reasoning', heuristic, []);

        expect(choice.model).toBe('name-matched:1.5b');
        expect(choice.basis).toBe('heuristic');
        expect(MIN_OBSERVATIONS).toBeGreaterThan(1);
    });

    test('with enough evidence the measured model wins, and the reason cites it', async () => {
        const { selectModel, recordOutcome } = await import('../src/learning/outcomeRouting.js');
        const heuristic = () => 'name-matched:1.5b';

        for (let i = 0; i < 8; i++) {
            recordOutcome({
                model: 'proven:70b',
                capability: 'reasoning',
                grade: 'deterministic',
                durationMs: 1000,
            });
            // The name-matched model is five times faster and always wrong.
            recordOutcome({
                model: 'name-matched:1.5b',
                capability: 'reasoning',
                grade: 'sandbox_executed',
                durationMs: 200,
            });
        }

        const choice = selectModel('reasoning', heuristic, []);
        expect(choice.model).toBe('proven:70b');
        expect(choice.basis).toBe('measured');
        // Correctness must dominate latency. A fast wrong answer is worse than a
        // slow right one, and a score that traded them off evenly would prefer it.
        //
        // Asserted as the SUBSTANCE the reason must carry — the rate, the number of
        // observations behind it, and what kind of evidence it is — rather than as
        // the exact sentence. The earlier version pinned the literal phrase
        // "verified success over N runs", and that phrase was deliberately removed:
        // it is a claim about answers being correct, which is true of turn outcomes
        // and false of agent-step process quality, so leaving it in place would have
        // relabelled process observations as correctness the moment a second
        // evidence source started recording. §9 lesson 11 — assert the property.
        expect(choice.reason).toMatch(/100%/);
        expect(choice.reason).toMatch(/over 8 runs/);
        expect(choice.reason).toMatch(/across all recorded evidence types/);
    });

    test('failures are recorded against the model, not just successes', async () => {
        const { scoreModels } = await import('../src/learning/outcomeRouting.js');

        // Three accepted contracts from the tier-1 tests, plus one FAILED.
        const before = scoreModels('coding').find((m) => m.model === 'qwen2.5-coder:32b');
        expect(before.observations).toBe(4);
        expect(before.successRate).toBeCloseTo(3 / 4, 5);

        await settleContract({ grade: 'deterministic', met: false });
        await settleContract({ grade: 'deterministic', met: false });

        const after = scoreModels('coding').find((m) => m.model === 'qwen2.5-coder:32b');
        expect(after.observations).toBe(6);
        expect(after.successRate).toBeCloseTo(0.5, 5);
    });

    test('a contract still in REPAIRING records no outcome — there is no verdict yet', async () => {
        const { Contract, STATE } = await import('../src/orchestrator/contractLifecycle.js');
        const { scoreModels } = await import('../src/learning/outcomeRouting.js');

        const c = new Contract({ goal: 'a wholly unrelated goal', maxRepairAttempts: 3 });
        c.addCriterion({ id: 'x', describe: 'x holds', check: async () => ({ met: false, detail: 'no' }) });
        c.recordArtefact({
            artefact: 'code',
            language: 'js',
            verification: { grade: 'deterministic' },
            model: 'never-judged:1b',
            capability: 'coding',
        });
        await c.transitionTo(STATE.PLANNED);
        await c.transitionTo(STATE.EXECUTING);
        await c.transitionTo(STATE.EVIDENCE);
        await c.settle();

        expect(c.state).toBe('REPAIRING');
        expect(scoreModels('coding').find((m) => m.model === 'never-judged:1b')).toBeUndefined();
    });

    test('the operator report flags scores that are not yet trusted', async () => {
        const { routingReport, recordOutcome, MIN_OBSERVATIONS } =
            await import('../src/learning/outcomeRouting.js');
        recordOutcome({ model: 'brand-new:8b', capability: 'coding', grade: 'deterministic' });

        // Keyed by capability AND source. A single row per model would average
        // turn outcomes with agent-step process quality and print the one number
        // nobody should act on.
        const report = routingReport();
        const rows = Object.values(report).flat();

        const fresh = rows.find((r) => r.model === 'brand-new:8b');
        expect(fresh.trusted).toBe(false);
        expect(fresh.note).toContain(`${MIN_OBSERVATIONS - 1} more run`);

        const seasoned = rows.find((r) => r.model === 'qwen2.5-coder:32b' && r.observations === 6);
        expect(seasoned.trusted).toBe(true);
        expect(seasoned.verifiedSuccess).toBe('50%');
    });

    test('the report says what each success rate is a rate OF', async () => {
        const { routingReport, recordOutcome, SOURCE, MIN_OBSERVATIONS } =
            await import('../src/learning/outcomeRouting.js');

        // "83% verified success" reads as a claim about answers being correct. For
        // agent-step evidence it is a claim about the model driving its loop
        // cleanly, and the two are not interchangeable — a model with immaculate
        // JSON and broken PowerShell would score well on a blended figure with
        // nothing on screen to say which half it earned.
        for (let i = 0; i < MIN_OBSERVATIONS; i++) {
            recordOutcome({
                model: 'looper:7b',
                capability: 'reasoning',
                criteriaMet: 3,
                criteriaTotal: 3,
                source: SOURCE.AGENT_STEP,
            });
        }

        const report = routingReport();
        const agentKey = Object.keys(report).find((k) => k.includes(SOURCE.AGENT_STEP));
        expect(agentKey).toBeDefined();

        const row = report[agentKey].find((r) => r.model === 'looper:7b');
        expect(row.source).toBe(SOURCE.AGENT_STEP);
        expect(row.measures).toContain('not a claim about answer quality');
    });

    test('agent-step evidence never inflates a turn-outcome score', async () => {
        const { recordOutcome, scoreModels, SOURCE, MIN_OBSERVATIONS } =
            await import('../src/learning/outcomeRouting.js');

        // The failure this prevents: one model, two kinds of evidence, one score.
        // It fails every turn outcome and passes every agent step; a merged score
        // would report it as adequate and routing would keep choosing it.
        for (let i = 0; i < MIN_OBSERVATIONS; i++) {
            recordOutcome({
                model: 'janus:7b',
                capability: 'coding',
                criteriaMet: 0,
                criteriaTotal: 2,
                source: SOURCE.TURN_OUTCOME,
            });
            recordOutcome({
                model: 'janus:7b',
                capability: 'coding',
                criteriaMet: 3,
                criteriaTotal: 3,
                source: SOURCE.AGENT_STEP,
            });
        }

        const outcome = scoreModels('coding', { source: SOURCE.TURN_OUTCOME }).find(
            (m) => m.model === 'janus:7b',
        );
        const step = scoreModels('coding', { source: SOURCE.AGENT_STEP }).find((m) => m.model === 'janus:7b');
        const blended = scoreModels('coding').find((m) => m.model === 'janus:7b');

        expect(outcome.successRate).toBe(0);
        expect(step.successRate).toBe(1);
        // The blended figure exists and is exactly the misleading number: neither 0
        // nor 1. Asserted so nobody quietly makes it the default.
        expect(blended.successRate).toBeCloseTo(0.5, 5);
    });
});

describe('The turn contract — the wire that carries evidence into the loop', () => {
    // These four properties are what turned the two tiers above from machinery
    // into a system. Both were built, tested by this very file, documented as
    // working in docs/CLAIMS.md, and had never run: `recordOutcome` and
    // `induceSkill` are reachable only from settle(), and nothing outside tests
    // constructed a Contract. model_outcomes held 0 rows against 302 ledger
    // entries. Everything above passed throughout.
    //
    // So these tests are about the SHAPE a turn-level contract must have. Each one
    // pins a way of getting it wrong that leaves the loop looking functional while
    // it silently learns the wrong thing.

    test('a turn-shaped contract records the FAILURE, it does not park in REPAIRING', async () => {
        const { Contract, STATE } = await import('../src/orchestrator/contractLifecycle.js');
        const { scoreModels } = await import('../src/learning/outcomeRouting.js');

        // The trap: a turn is over by the time it settles, so any repair budget
        // sends every failing turn to REPAIRING — which records nothing, by
        // design, because there is no verdict yet. Left at the default of 3 the
        // loop would record every success and discard every failure, rebuilding
        // the dataset-of-wins this whole file exists to prevent. And it would look
        // like it was working.
        const c = new Contract({ goal: 'turn that failed', maxRepairAttempts: 0, persist: false });
        c.addCriterion({
            id: 'artifact_persisted',
            describe: 'a script should now exist in the Automation Vault',
            check: async () => ({ met: false, detail: 'no script was created during this turn' }),
        });
        c.recordArtefact({ model: 'turn-model:7b', capability: 'coding' });
        await c.transitionTo(STATE.PLANNED);
        await c.transitionTo(STATE.EXECUTING);
        await c.transitionTo(STATE.EVIDENCE);
        await c.settle();

        expect(c.state).toBe('FAILED');
        const scored = scoreModels('coding').find((m) => m.model === 'turn-model:7b');
        expect(scored).toBeDefined();
        expect(scored.successRate).toBe(0);
    });

    test('a contract settled in its own turn writes no checkpoint file', async () => {
        const { Contract, STATE } = await import('../src/orchestrator/contractLifecycle.js');

        const before = await countContractFiles();
        const c = new Contract({ goal: 'ephemeral', maxRepairAttempts: 0, persist: false });
        c.addCriterion({ id: 'k', describe: 'k holds', check: async () => ({ met: true }) });
        await c.transitionTo(STATE.PLANNED);
        await c.transitionTo(STATE.EXECUTING);
        await c.transitionTo(STATE.EVIDENCE);
        await c.settle();

        // A delta, not an absolute count. Asserting a property of the whole shared
        // directory blames whichever run finds another test's debris rather than
        // the run that made it.
        expect(await countContractFiles()).toBe(before);
        // And persistence is still the default, so nothing else loses resumability.
        expect(new Contract({ goal: 'x' }).persist).toBe(true);
    });

    test('a contract built after the work reports the real duration, not zero', async () => {
        const { Contract, STATE } = await import('../src/orchestrator/contractLifecycle.js');
        const { scoreModels } = await import('../src/learning/outcomeRouting.js');

        // The turn contract is constructed in the finaliser, so a
        // constructor-time clock would report ~0ms — and that figure is consumed
        // by the latency term in scoreModels, where a fabricated zero makes every
        // model look instantaneous. This is the "measurement that was never
        // measured" pattern arriving through a default argument.
        const c = new Contract({
            goal: 'slow turn',
            maxRepairAttempts: 0,
            persist: false,
            startedAtMs: Date.now() - 5000,
        });
        c.addCriterion({ id: 'k', describe: 'k holds', check: async () => ({ met: true }) });
        c.recordArtefact({ model: 'slow-model:7b', capability: 'reasoning' });
        await c.transitionTo(STATE.PLANNED);
        await c.transitionTo(STATE.EXECUTING);
        await c.transitionTo(STATE.EVIDENCE);
        await c.settle();

        const scored = scoreModels('reasoning').find((m) => m.model === 'slow-model:7b');
        expect(scored.avgMs).toBeGreaterThanOrEqual(5000);
    });

    test('an unattributable model is not recorded under its route label', async () => {
        const { Contract, STATE } = await import('../src/orchestrator/contractLifecycle.js');
        const { scoreModels } = await import('../src/learning/outcomeRouting.js');

        // `modelUsed` is 'deterministic' for a scripted command and
        // 'multi-agent-local' for the agent path. Those are ROUTES, not models.
        // Recording them puts rows in an operator-facing report for models that do
        // not exist, and they can never be selected, so the rows are pure noise
        // that reads as evidence.
        const c = new Contract({ goal: 'agent turn', maxRepairAttempts: 0, persist: false });
        c.addCriterion({ id: 'k', describe: 'k holds', check: async () => ({ met: true }) });
        c.recordArtefact({ model: null, capability: 'reasoning' });
        await c.transitionTo(STATE.PLANNED);
        await c.transitionTo(STATE.EXECUTING);
        await c.transitionTo(STATE.EVIDENCE);
        await c.settle();

        expect(c.state).toBe('ACCEPTED');
        expect(scoreModels('reasoning').find((m) => m.model === 'multi-agent-local')).toBeUndefined();
        expect(scoreModels('reasoning').find((m) => m.model === null)).toBeUndefined();
    });
});

describe('The agent path attributes its own steps', () => {
    // THE GAP THIS CLOSES
    // The turn-level contract cannot attribute anything on the agent route:
    // `modelUsed` is the route label 'multi-agent-local', and one turn may involve
    // several models because agentRunner picks one per step. So attribution lives
    // next to the choice, in the runner.
    //
    // WHAT IT MUST NOT DO
    // The only completion signal inside runAgent is the model emitting
    // `action: "finish"` — the model's own word about its own work. Scoring that as
    // success would put a self-graded number into the routing table. So the runner
    // scores PROCESS competence under its own source, and these tests pin the
    // separation as much as the recording.

    let realFetch;

    beforeAll(() => {
        realFetch = global.fetch;
    });

    afterAll(() => {
        global.fetch = realFetch;
    });

    test('a step that CRASHES still records an outcome', async () => {
        const cfg = await import('../config/index.js');
        const { runAgent } = await import('../src/agents/agentRunner.js');
        const { scoreModels, SOURCE } = await import('../src/learning/outcomeRouting.js');

        cfg.setModelRegistry({ 'crasher:7b': { numCtx: 4096, nativeToolCalling: false, size: '4GB' } });

        // Stubbed at the fetch boundary rather than by mocking a module: §9 lesson 2
        // — an ESM module mock replaces that module for the entire graph, and both
        // suites that tried it on this codebase failed at import for reasons
        // unrelated to what they were testing. No network is touched.
        global.fetch = async () => {
            throw new Error('stubbed: no model server in tests');
        };

        const before = scoreModels('reasoning', { source: SOURCE.AGENT_STEP }).length;

        // Expected to reject — the synthesis pass at the end of the loop has no
        // model to call. The recording happens in a `finally`, which is the whole
        // point: an agent that crashed is the most informative observation
        // available about a model, and a happy-path recorder is exactly what loses
        // it.
        await expect(
            runAgent(
                { id: 'crash-1', agent: 'researcher', instruction: 'anything', tools: [] },
                'CAIRN',
                null,
                null, // no override, so CAIRN chose the model and may score it
                async () => 'stub observation',
            ),
        ).rejects.toThrow();

        const after = scoreModels('reasoning', { source: SOURCE.AGENT_STEP });
        expect(after.length).toBeGreaterThan(before);

        const row = after.find((m) => m.model === 'crasher:7b');
        expect(row).toBeDefined();
        expect(row.successRate).toBe(0);
    });

    test('a pinned model is not scored, so benchmarks teach routing nothing', async () => {
        const cfg = await import('../config/index.js');
        const { runAgent } = await import('../src/agents/agentRunner.js');
        const { scoreModels, SOURCE } = await import('../src/learning/outcomeRouting.js');

        cfg.setModelRegistry({ 'pinned:7b': { numCtx: 4096, nativeToolCalling: false, size: '4GB' } });
        global.fetch = async () => {
            throw new Error('stubbed: no model server in tests');
        };

        // An override is the CALLER's instruction, not CAIRN's decision, and
        // measurement must not grade a choice it did not make. It is also what
        // keeps the fleet benchmark — which drives runAgent with every tool mocked
        // — out of the table that Tier 2 routing reads.
        await expect(
            runAgent(
                { id: 'pinned-1', agent: 'researcher', instruction: 'anything', tools: [] },
                'CAIRN',
                null,
                'pinned:7b',
                async () => 'stub observation',
            ),
        ).rejects.toThrow();

        const scored = scoreModels('reasoning', { source: SOURCE.AGENT_STEP });
        expect(scored.find((m) => m.model === 'pinned:7b')).toBeUndefined();
    });
});

async function countContractFiles() {
    try {
        return (await fs.readdir(path.join(tmpVault, 'contracts'))).length;
    } catch {
        return 0;
    }
}

describe('Tier 2 — attribution survives interruption', () => {
    test('resume restores the model, capability and the ORIGINAL start time', async () => {
        const { Contract, STATE } = await import('../src/orchestrator/contractLifecycle.js');

        const c = new Contract({ goal: 'something resumable' });
        c.addCriterion({ id: 'k', describe: 'k holds', check: async () => ({ met: true }) });
        c.recordArtefact({ artefact: 'x', language: 'js', model: 'resumed:7b', capability: 'coding' });
        await c.transitionTo(STATE.PLANNED);
        await c.checkpoint();

        const restored = await Contract.resume(c.id);
        expect(restored.model).toBe('resumed:7b');
        expect(restored.capability).toBe('coding');
        // Resetting the clock on resume would credit the model with a duration that
        // excludes however long the contract was interrupted for — a latency figure
        // that flatters rather than measures.
        expect(restored.startedAtMs).toBe(c.startedAtMs);
    });
});

// ── WHAT THE FAILURE RESTED ON (ATLAS assessment item 1, 2026-09-05) ────────
//
// `KIND` already withholds ENVIRONMENT failures from the planner, because Docker
// having been stopped last week says nothing about whether an approach was
// sound. That reasoning stopped one level too early: COMPETENCE conflated
// "reasoned badly with material it had" and "did not have the material", and
// handed both to the next planner as a lesson about the approach.
//
// Telling a planner to avoid an approach because a FILE was absent is the
// identical error the environment rule already refuses to make.

describe('a defect says what it rested on, and only some of them teach an approach', () => {
    const base = {
        goal: 'summarise the quarterly risk register',
        evidence: [{ detail: 'the register file was not present in the vault' }],
    };

    test('the three bases, and null, are all storable', async () => {
        const { isValidBasis, BASIS } = await import('../src/learning/defectLedger.js');
        for (const b of [BASIS.REASONED, BASIS.UNINFORMED, BASIS.AMBIGUOUS, null, undefined]) {
            expect(isValidBasis(b)).toBe(true);
        }
        expect(isValidBasis('probably')).toBe(false);
    });

    test('an unestablished basis is recorded as null rather than refused or guessed', async () => {
        const { assessForRecording, KIND } = await import('../src/learning/defectLedger.js');
        // The defect is still worth recording. What is not worth doing is
        // inventing why it happened.
        expect(assessForRecording({ ...base, kind: KIND.COMPETENCE }).record).toBe(true);
    });

    test('a basis that is not one of the three is refused, with the reason', async () => {
        const { assessForRecording, KIND, REFUSE } = await import('../src/learning/defectLedger.js');
        const v = assessForRecording({ ...base, kind: KIND.COMPETENCE, basis: 'probably' });
        expect(v.record).toBe(false);
        expect(v.reason).toBe(REFUSE.UNKNOWN_BASIS);
        expect(v.detail).toMatch(/leave it null/i);
    });

    test('THE PROPERTY: a knowledge gap is not a lesson about the approach', async () => {
        const { teachesApproach, KIND, BASIS } = await import('../src/learning/defectLedger.js');

        // Reasoned badly with what it had: that IS a lesson.
        expect(teachesApproach({ kind: KIND.COMPETENCE, basis: BASIS.REASONED })).toBe(true);
        // Did not have what it needed: that is a lesson about what is missing.
        expect(teachesApproach({ kind: KIND.COMPETENCE, basis: BASIS.UNINFORMED })).toBe(false);
        // No single right answer: this needed a person, not a retry.
        expect(teachesApproach({ kind: KIND.COMPETENCE, basis: BASIS.AMBIGUOUS })).toBe(false);
        // Unestablished behaves as it always did, so nothing is reclassified by
        // a rule it predates.
        expect(teachesApproach({ kind: KIND.COMPETENCE, basis: null })).toBe(true);
        // And the existing rule is untouched.
        expect(teachesApproach({ kind: KIND.ENVIRONMENT, basis: BASIS.REASONED })).toBe(false);
    });

    test('the planner is not handed a defect that rested on missing knowledge', async () => {
        const { recordDefect, findDefectsForGoal, KIND, BASIS } =
            await import('../src/learning/defectLedger.js');
        const goal = `read the ${Math.random().toString(36).slice(2)} policy file`;

        await recordDefect({ ...base, goal, kind: KIND.COMPETENCE, basis: BASIS.UNINFORMED });
        expect(await findDefectsForGoal(goal)).toEqual([]);

        // Recorded, though: an operator wants to know a goal keeps failing for
        // want of a file. Withheld from the planner, not from the record.
        const { listRecordedDefects } = await import('../src/learning/defectLedger.js');
        const all = await listRecordedDefects();
        expect(all.some((d) => d.goal === goal && d.basis === BASIS.UNINFORMED)).toBe(true);
    });

    test('a later sighting may establish a basis, and may not erase one', async () => {
        const { recordDefect, listRecordedDefects, KIND, BASIS } =
            await import('../src/learning/defectLedger.js');
        const goal = `render the ${Math.random().toString(36).slice(2)} report`;

        // First sighting could not tell why.
        await recordDefect({ ...base, goal, kind: KIND.COMPETENCE });
        // Second one could.
        await recordDefect({ ...base, goal, kind: KIND.COMPETENCE, basis: BASIS.UNINFORMED });
        let rec = (await listRecordedDefects()).find((d) => d.goal === goal);
        expect(rec.basis).toBe(BASIS.UNINFORMED);
        expect(rec.teachesApproach).toBe(false);

        // A third that does not know must not undo the second. Otherwise a
        // knowledge gap quietly becomes an approach lesson again.
        await recordDefect({ ...base, goal, kind: KIND.COMPETENCE });
        rec = (await listRecordedDefects()).find((d) => d.goal === goal);
        expect(rec.basis).toBe(BASIS.UNINFORMED);
        expect(rec.teachesApproach).toBe(false);
    });
});
