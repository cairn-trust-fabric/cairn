/**
 * tests/defect_ledger.test.js
 * ----------------------------
 * The half of learning that remembers what FAILED.
 *
 * WHAT THIS GUARDS
 * Skill induction only admits proven work, so the record of everything CAIRN got
 * wrong lived for exactly one turn: FORGE builds a defectHistory per verification
 * call, broadcasts it, returns it, and drops it. The operator's own audit log shows
 * 27 identical Strix blocks and the same "exited immediately, but was described as
 * continuous" failure twice in a single trace, with nothing carrying it forward.
 *
 * The two failure modes this ledger can have, and both are pinned below:
 *
 *   - Admitting failures whose cause was never observed. "It didn't work" is not a
 *     lesson, it is a rumour, and this codebase has already shipped the exact
 *     artefact — a defect report reading "Iteration 1: undefined".
 *
 *   - Blending environment with competence. A stopped Docker daemon says nothing
 *     about whether an approach was sound. Handed to a planner as a lesson it
 *     teaches CAIRN to avoid work it does perfectly well, and the ledger quietly
 *     becomes a blocklist that narrows what CAIRN will attempt every time anything
 *     goes wrong.
 *
 * Runs fully offline against a temporary vault. No Ollama, no network, no cloud.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

let tmpVault;

beforeAll(async () => {
    tmpVault = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-defects-'));
    // BEFORE the module under test is imported: VAULT_DIR is resolved at load.
    process.env.CAIRN_VAULT_DIR = tmpVault;
});

afterAll(async () => {
    try {
        await fs.rm(tmpVault, { recursive: true, force: true });
    } catch {}
});

const GOAL = 'create a script that monitors disk usage every hour';

describe('The admission bar refuses failures whose cause was not observed', () => {
    test('a failure with no evidence detail is refused', async () => {
        const { assessForRecording, KIND, REFUSE } = await import('../src/learning/defectLedger.js');

        // The shape that shipped once: a summary line whose evidence was treated as
        // an alternative to it rather than as a requirement, producing "Execution
        // failed inside the sandbox — see output" with no output anywhere.
        const verdict = assessForRecording({
            goal: GOAL,
            kind: KIND.COMPETENCE,
            summary: 'something went wrong',
            evidence: [{ source: 'crucible' }],
        });
        expect(verdict.record).toBe(false);
        expect(verdict.reason).toBe(REFUSE.NO_EVIDENCE);
    });

    test('an unclassified failure is refused', async () => {
        const { assessForRecording, REFUSE } = await import('../src/learning/defectLedger.js');
        const verdict = assessForRecording({
            goal: GOAL,
            kind: 'went_wrong',
            evidence: [{ detail: 'observed something' }],
        });
        expect(verdict.record).toBe(false);
        expect(verdict.reason).toBe(REFUSE.UNKNOWN_KIND);
    });

    test('a failure with no goal is refused, because nothing could ever match it', async () => {
        const { assessForRecording, KIND, REFUSE } = await import('../src/learning/defectLedger.js');
        const verdict = assessForRecording({
            kind: KIND.COMPETENCE,
            evidence: [{ detail: 'observed something' }],
        });
        expect(verdict.record).toBe(false);
        expect(verdict.reason).toBe(REFUSE.NO_GOAL);
    });

    test('a classified failure carrying observed evidence is admitted', async () => {
        const { assessForRecording, KIND } = await import('../src/learning/defectLedger.js');
        expect(
            assessForRecording({
                goal: GOAL,
                kind: KIND.COMPETENCE,
                evidence: [{ source: 'criterion:runs', detail: 'exited immediately' }],
            }).record,
        ).toBe(true);
    });
});

describe('Environment failures are recorded and withheld from planning', () => {
    test('a competence failure reaches the planner; an environment failure does not', async () => {
        const { recordDefect, findDefectsForGoal, listRecordedDefects, KIND } =
            await import('../src/learning/defectLedger.js');

        await recordDefect({
            goal: GOAL,
            kind: KIND.COMPETENCE,
            summary: 'the script exited immediately',
            evidence: [
                {
                    source: 'criterion:runs_continuously',
                    detail: 'exited immediately, but was described as continuous',
                },
            ],
        });
        await recordDefect({
            goal: GOAL,
            kind: KIND.ENVIRONMENT,
            summary: 'the Docker daemon was not running',
            evidence: [{ source: 'crucible:docker', detail: 'cannot connect to the Docker daemon' }],
        });

        // Both retained for the operator...
        const all = await listRecordedDefects();
        expect(all.map((d) => d.kind).sort()).toEqual(['competence', 'environment']);

        // ...but only the instructive one is offered as a lesson. This is the
        // assertion that stops the ledger becoming a blocklist: an approach must
        // never be discouraged because a daemon was down once.
        const forPlanner = await findDefectsForGoal(GOAL);
        expect(forPlanner).toHaveLength(1);
        expect(forPlanner[0].kind).toBe(KIND.COMPETENCE);
    });

    test('isInstructive is narrow and explicit about which kinds inform planning', async () => {
        const { isInstructive, KIND } = await import('../src/learning/defectLedger.js');
        expect(isInstructive(KIND.COMPETENCE)).toBe(true);
        expect(isInstructive(KIND.ROUTING)).toBe(true);
        expect(isInstructive(KIND.SECURITY)).toBe(true);
        expect(isInstructive(KIND.ENVIRONMENT)).toBe(false);
    });
});

describe('Recurrence is counted, not duplicated', () => {
    test('the same failure at the same goal increments timesSeen', async () => {
        const { recordDefect, findDefectsForGoal, KIND } = await import('../src/learning/defectLedger.js');

        const again = await recordDefect({
            goal: GOAL,
            kind: KIND.COMPETENCE,
            summary: 'the script exited immediately, again',
            evidence: [{ source: 'criterion:runs_continuously', detail: 'exited immediately (again)' }],
        });

        // Ten identical records read as ten problems. timesSeen reads as one
        // problem nobody has fixed, which is what it is — and it is how the 27
        // identical Strix blocks in the audit log would have surfaced as a finding
        // rather than as noise.
        expect(again.repeat).toBe(true);
        expect(again.defect.timesSeen).toBe(2);

        const forPlanner = await findDefectsForGoal(GOAL);
        expect(forPlanner).toHaveLength(1);
        expect(forPlanner[0].timesSeen).toBe(2);
        // Newest evidence first, so the record reflects the current machine and the
        // current model rather than the first thing ever seen.
        expect(forPlanner[0].evidence[0].detail).toContain('again');
    });

    test('a goal is matched on intent, using the SAME fingerprint as the skill library', async () => {
        const { findDefectsForGoal } = await import('../src/learning/defectLedger.js');
        const { skillFingerprint } = await import('../src/learning/skillInduction.js');

        // A second, subtly different normaliser here would mean the two halves of
        // learning disagreed about whether two requests are the same request — and
        // the disagreement would be invisible, because each half would look correct
        // on its own.
        const reworded = 'Create a script THAT monitors the disk usage every hour!';
        expect(skillFingerprint(reworded)).toBe(skillFingerprint(GOAL));
        expect(await findDefectsForGoal(reworded)).toHaveLength(1);
    });

    test('an unrelated goal matches nothing', async () => {
        const { findDefectsForGoal } = await import('../src/learning/defectLedger.js');
        expect(await findDefectsForGoal('send an email to the finance team')).toHaveLength(0);
    });
});

describe('A remembered failure is a warning, never a prohibition', () => {
    test('the rendered pitfalls tell the planner not to abandon the approach', async () => {
        const { planner } = await import('../src/agents/planner.js');
        const { findDefectsForGoal } = await import('../src/learning/defectLedger.js');

        const rendered = planner._renderKnownPitfalls(await findDefectsForGoal(GOAL));

        // The counterpart to prior art's "you MUST still plan for the result to be
        // re-verified". Without this sentence a planner told only "this failed"
        // avoids the approach entirely — the wrong lesson when the fix was one
        // line, and the mechanism by which a ledger of observations turns into a
        // slowly narrowing blocklist.
        expect(rendered).toMatch(/not prohibitions/i);
        expect(rendered).toMatch(/do NOT abandon the goal/);
        expect(rendered).toMatch(/verified again regardless/i);
        // And the measured evidence travels with it, or the planner has a verdict
        // with no way to act on it.
        expect(rendered).toContain('exited immediately');
    });

    test('nothing is rendered when there are no pitfalls', async () => {
        const { planner } = await import('../src/agents/planner.js');
        // Not an empty scaffold: a heading with nothing under it reads as "we
        // checked and found problems" to a model that cannot see the difference.
        expect(planner._renderKnownPitfalls([])).toBe('');
        expect(planner._renderKnownPitfalls(null)).toBe('');
    });

    test('the ledger is consulted during planning, not merely written', async () => {
        const { planner } = await import('../src/agents/planner.js');
        // The failure this catches is the one that made this whole exercise
        // necessary: a learning module that is complete, tested, and never called.
        const found = await planner._consultDefectLedger(GOAL);
        expect(found).toHaveLength(1);
        expect(found[0].kind).toBe('competence');

        // Surfacing is counted, so the ledger's value is measurable rather than
        // assumed.
        const { listRecordedDefects } = await import('../src/learning/defectLedger.js');
        const rec = (await listRecordedDefects()).find((d) => d.kind === 'competence');
        expect(rec.timesAvoided).toBeGreaterThan(0);
    });
});

describe('The record is legible to a human', () => {
    test('each defect is written as markdown stating whether it informs planning', async () => {
        const files = await fs.readdir(path.join(tmpVault, 'defects'));
        const competence = files.find((f) => f.endsWith('-competence.md'));
        const environment = files.find((f) => f.endsWith('-environment.md'));
        expect(competence).toBeDefined();
        expect(environment).toBeDefined();

        // A learning system whose output cannot be read is one you have to take on
        // faith — and a human who recognises a defect as already fixed should be
        // able to delete the file.
        const envBody = await fs.readFile(path.join(tmpVault, 'defects', environment), 'utf8');
        expect(envBody).toMatch(/instructive: false/);
        expect(envBody).toMatch(/deliberately NOT offered to the planner/);

        const compBody = await fs.readFile(path.join(tmpVault, 'defects', competence), 'utf8');
        expect(compBody).toMatch(/instructive: true/);
        expect(compBody).toContain('exited immediately');
    });
});

describe('A security block is remembered as a security block', () => {
    // THE BUG THIS PINS, WHICH WAS MINE
    // `#recordTurnDefect` classified a Strix refusal by reading
    // `measured?.blocked`. But `#generateVerifiedCode` returns
    // `{ok: false, failure: {text, modelUsed, blocked: true}}` on a block, the route
    // returns that as the turn result, and it carries no `verification` — so
    // `measured` is null exactly when a block happened. The second half of the
    // condition, `plan.__strixBlocked`, was written by nothing anywhere.
    //
    // KIND.SECURITY was therefore unreachable, and all 27 identical Strix blocks in
    // the operator's audit log would have been filed as ROUTING failures: telling a
    // future planner the request went to the wrong place, when the truth is the
    // approach trips a CRITICAL pattern and will trip it again. `egressScope` all
    // over — real code, well-formed, never on the path.

    test('the flag is read from the turn result, not from the verification object', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // The turn result is the only carrier that exists on a blocked turn.
        expect(code).toMatch(/blocked:\s*result\.blocked === true/);
        // And the two unreachable reads are gone. Comments stripped first, because
        // the comment explaining this quotes both of them.
        expect(code).not.toMatch(/measured\?\.blocked/);
        expect(code).not.toMatch(/__strixBlocked/);
    });

    test('security is an instructive kind, so it reaches the planner', async () => {
        const { isInstructive, KIND } = await import('../src/learning/defectLedger.js');
        // The most valuable kind to remember and the one that was being discarded.
        expect(isInstructive(KIND.SECURITY)).toBe(true);
    });

    test('a security defect is recorded and offered as a pitfall', async () => {
        const { recordDefect, findDefectsForGoal, KIND } = await import('../src/learning/defectLedger.js');
        const goal = 'delete every temporary file on the machine recursively';

        await recordDefect({
            goal,
            kind: KIND.SECURITY,
            summary: 'refused by the static pattern check',
            evidence: [
                {
                    source: 'strix:FS_RECURSIVE_DELETE_SHELL',
                    detail: 'CRITICAL: Code contains unconstrained recursive filesystem deletion pattern.',
                },
            ],
        });

        const pitfalls = await findDefectsForGoal(goal);
        expect(pitfalls).toHaveLength(1);
        expect(pitfalls[0].kind).toBe(KIND.SECURITY);
        expect(pitfalls[0].evidence[0].source).toContain('strix');
    });
});

describe('A missing artefact is never blamed on the machine', () => {
    // OBSERVED 2026-08-11, and this was my own defect.
    //
    // "Set up a script to monitor my CPU usage every hour" saved nothing, because
    // save_script was called with `script_name` and no `description`. But the turn
    // also carried a CRUCIBLE result of `sandboxed: false` (Windows Sandbox timed
    // out at 180s), the environmental test matched on that, and the defect was filed
    // as ENVIRONMENT — which is withheld from the planner.
    //
    // So the lesson was discarded: a goal that repeatedly fails to persist anything
    // looked like a machine problem. And it failed in the flattering direction — an
    // environment fault blames the host, when this was CAIRN's own argument handling.
    //
    // The sandbox says whether code RAN. It cannot speak to whether a file was
    // WRITTEN, so the missing artefact has to be decided first.

    // ── AND THE SAME FOR A MISSING SCHEDULE, FOUND 2026-09-06 ──────────────
    //
    // `recurring_established` fails when nothing was scheduled and no daemon was
    // started. It asks the process table and the schedule registry, neither of
    // which the sandbox can speak to — the identical case, with a schedule
    // instead of a file. It had no precedence rule.
    //
    // Found in the operator's own vault while walking the second-week scenario:
    // "create a script that monitors my download folder and notifies me" was
    // filed ENVIRONMENT three times over three weeks, withheld from the planner
    // every time, and **surfaced to it zero times**. The competence defect beside
    // it had been surfaced seven. A goal failing because CAIRN never scheduled
    // anything was blaming the machine.
    //
    // The rule was written for `artifact_persisted` and not for the class, which
    // is how the second one survived a month after the first was fixed.

    test('a missing schedule is classified before the environmental signal too', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // Both criteria decide the same branch, so neither can be lost while the
        // other is kept — which is what happened the first time.
        const predicate = /const nothingDone = unmet\.some\(([\s\S]{0,200}?)\);/.exec(code);
        expect(predicate).toBeTruthy();
        expect(predicate[1]).toMatch(/artifact_persisted/);
        expect(predicate[1]).toMatch(/recurring_established/);

        const kindPick = code.indexOf('const kind = blocked');
        const chain = code.slice(kindPick, kindPick + 400);
        expect(chain.indexOf('nothingDone')).toBeLessThan(chain.indexOf('environmental'));
    });

    test('artifact_persisted is classified before the environmental signal', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        const noArtefact = code.indexOf('nothingDone');
        const kindPick = code.indexOf('const kind = blocked');
        expect(noArtefact).toBeGreaterThan(-1);
        expect(kindPick).toBeGreaterThan(-1);

        // In the ternary chain, noArtefact must be tested before environmental.
        const chain = code.slice(kindPick, kindPick + 400);
        expect(chain.indexOf('nothingDone')).toBeGreaterThan(-1);
        expect(chain.indexOf('environmental')).toBeGreaterThan(-1);
        expect(chain.indexOf('nothingDone')).toBeLessThan(chain.indexOf('environmental'));
    });

    test('the narrowing `&& !measured` qualifier is gone', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // It meant "no artefact AND nothing was generated", but the observed failure
        // HAD a verification result — code was generated and graded — and still saved
        // nothing. Requiring the absence of a measurement sent it to environmental.
        expect(code).not.toMatch(/artifact_persisted'\)\s*&&\s*!measured/);
    });
});

describe("CAIRN's own repair does not inherit the router's malformed arguments", () => {
    test('the repair plan builds scriptName and description itself', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const src = await fs.readFile(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        const start = code.indexOf('const repairPlan = {');
        expect(start).toBeGreaterThan(-1);
        const block = code.slice(start, start + 500);

        // The spread was how `script_name` and the missing `description` reached the
        // save. The method already distrusts the plan's INSTRUCTION for exactly this
        // reason; its arguments deserved the same suspicion.
        expect(block).not.toMatch(/\.\.\.\(plan\.actionArgs/);
        // save_script declares scriptName, description and code. code comes from
        // buildToolArgs; these two must be supplied here or the call cannot satisfy
        // the contract the gate now enforces.
        expect(block).toMatch(/scriptName:/);
        expect(block).toMatch(/description:/);
    });
});
