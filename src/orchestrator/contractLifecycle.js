/**
 * src/orchestrator/contractLifecycle.js
 * --------------------------------------
 * Autonomous Verification Framework (AVF) — explicit contract state machine.
 * Second half of the fix for assessment finding C-5.
 *
 * WHAT WAS WRONG
 * CAIRN treated "the model returned an answer" as "the task is done". The nearest
 * thing to a verification loop was FORGE's generate → syntax → pattern → sandbox →
 * repair(≤3), which is real but covers only code generation, and even there the
 * result was reported as success without acceptance criteria. There was no
 * contract state at all, so:
 *   - nothing could be interrupted and resumed (a crash lost in-flight work),
 *   - there was no checkpoint to restart from,
 *   - and no contract could ever be shown to have MET a definition of done,
 * because none was ever written down.
 *
 * WHAT THIS PROVIDES
 * The lifecycle from the brief, as an actual state machine with persisted state:
 *
 * INTENT → PLANNED → EXECUTING → EVIDENCE → VERIFYING
 *                                      ↓            ↓
 * REPAIRING ← (fail)
 *                                      ↓
 * ACCEPTED / FAILED
 *
 * THE LOAD-BEARING RULE
 * A contract reaches ACCEPTED only when every acceptance criterion has been
 * evaluated and passed. Criteria are functions returning evidence, not booleans
 * supplied by the model — the model asserting success is precisely what this
 * exists to stop trusting. If any criterion fails, the contract goes to REPAIRING
 * and, if repair is exhausted, to FAILED. There is no path from a failing
 * criterion to ACCEPTED, and `isComplete()` is true only in ACCEPTED.
 *
 * State is written to vault/contracts/{id}.json after every transition, which is
 * what makes interruption, resume and checkpointing possible at all.
 */

import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { VAULT_DIR } from '../../config/index.js';
import { GRADE } from '../forge/assuranceGrades.js';

export const STATE = {
    INTENT: 'INTENT',
    PLANNED: 'PLANNED',
    EXECUTING: 'EXECUTING',
    EVIDENCE: 'EVIDENCE',
    VERIFYING: 'VERIFYING',
    REPAIRING: 'REPAIRING',
    ACCEPTED: 'ACCEPTED',
    FAILED: 'FAILED',
};

/** Only these transitions are legal. Anything else throws — an illegal jump is a
 * bug in the caller, and silently permitting it would let a contract skip
 * verification, which is the entire failure mode being fixed. */
const LEGAL = {
    [STATE.INTENT]: [STATE.PLANNED, STATE.FAILED],
    [STATE.PLANNED]: [STATE.EXECUTING, STATE.FAILED],
    [STATE.EXECUTING]: [STATE.EVIDENCE, STATE.FAILED],
    [STATE.EVIDENCE]: [STATE.VERIFYING, STATE.FAILED],
    [STATE.VERIFYING]: [STATE.ACCEPTED, STATE.REPAIRING, STATE.FAILED],
    [STATE.REPAIRING]: [STATE.EXECUTING, STATE.FAILED],
    [STATE.ACCEPTED]: [],
    [STATE.FAILED]: [],
};

const CONTRACTS_DIR = () => path.join(VAULT_DIR, 'contracts');

export class Contract {
    constructor({
        id,
        goal,
        maxRepairAttempts = 3,
        startedAtMs = null,
        persist = true,
        outcomeSource = null,
    } = {}) {
        this.id = id || `ctr-${randomUUID().slice(0, 12)}`;
        this.goal = goal || '';
        this.state = STATE.INTENT;
        this.createdAt = new Date().toISOString();
        this.updatedAt = this.createdAt;
        this.maxRepairAttempts = maxRepairAttempts;
        this.repairAttempts = 0;
        this.history = [];
        this.evidence = [];
        this.criteria = []; // { id, describe, check }
        this.results = []; // { id, met, detail, at }
        this.plan = null;
        this.failureReason = null;
        // Set by whoever produced the result, and read by skill induction on
        // acceptance. Without them a contract can be ACCEPTED but has nothing
        // reusable to promote — which is a valid outcome, not an error.
        this.artefact = null;
        this.language = null;
        this.assuranceGrade = null;
        this.induction = null;
        // Which model produced the work, and for which capability. Needed so the
        // verdict at settle() can be attributed back to the model that earned it —
        // routing that cannot attribute outcomes cannot learn from them.
        this.model = null;
        this.capability = null;
        // Supplied by callers that construct the contract AFTER the work it
        // describes. A turn-level contract is built in the finaliser, so a
        // constructor-time default would report a duration of ~0ms — and that
        // figure is not discarded, it is fed to the latency term in
        // outcomeRouting's score. A fabricated zero would make every model look
        // instantaneous, which is the "measurement that was never measured"
        // failure this codebase keeps finding. Pass the real turn start.
        this.startedAtMs = startedAtMs || Date.now();
        // Checkpointing exists so an interrupted contract can be RESUMED. A
        // contract that reaches a terminal state inside the same turn that
        // created it can never be resumed — its criteria are closures that did
        // not survive, and its verdict is already final — so writing six
        // checkpoints of it is cost with no reader, plus unbounded growth in
        // vault/contracts. Long-running contracts keep the default.
        this.persist = persist !== false;
        // Which body of evidence this contract's verdict belongs to. A contract
        // verdict is an OUTCOME — the operator got what they asked for — and must
        // not be averaged with process observations recorded elsewhere under the
        // same capability. See SOURCE in src/learning/outcomeRouting.js.
        this.outcomeSource = outcomeSource || 'turn_outcome';
    }

    /**
     * Define what "done" means for this contract. Criteria must be checkable
     * against reality — the filesystem, a process, a test run — not against the
     * model's own report.
     */
    addCriterion({ id, describe, check }) {
        if (typeof check !== 'function') {
            throw new Error(
                `Acceptance criterion '${id}' must supply a check() function. A criterion that cannot be evaluated is not a criterion.`,
            );
        }
        this.criteria.push({ id, describe: describe || id, check });
        return this;
    }

    canTransitionTo(next) {
        return (LEGAL[this.state] || []).includes(next);
    }

    async transitionTo(next, note = '') {
        if (!this.canTransitionTo(next)) {
            throw new Error(`Illegal contract transition ${this.state} → ${next} for ${this.id}.`);
        }
        this.history.push({ from: this.state, to: next, at: new Date().toISOString(), note });
        this.state = next;
        this.updatedAt = new Date().toISOString();
        await this.checkpoint();
        return this;
    }

    /** Attach a verified-execution result so acceptance can induct it as a skill. */
    recordArtefact({ artefact, language = null, verification = null, model = null, capability = null } = {}) {
        this.artefact = artefact ?? this.artefact;
        this.language = language ?? this.language;
        this.model = model ?? this.model;
        this.capability = capability ?? this.capability;
        if (verification?.grade) this.assuranceGrade = verification.grade;
        return this;
    }

    recordEvidence(kind, detail) {
        this.evidence.push({ kind, detail, at: new Date().toISOString() });
        return this;
    }

    /**
     * Evaluate EVERY criterion and record the result of each.
     *
     * All criteria are evaluated even after one fails: an operator needs the full
     * picture of what did and did not hold, not just the first stumble. A criterion
     * that throws counts as NOT met — an unevaluable criterion cannot be evidence
     * of success.
     */
    async verify() {
        await this.transitionTo(STATE.VERIFYING, `evaluating ${this.criteria.length} acceptance criteria`);
        this.results = [];

        for (const c of this.criteria) {
            let outcome;
            try {
                const r = await c.check();
                outcome = {
                    id: c.id,
                    // Carried through so the result is self-describing wherever it
                    // travels — the operator's status view, the evidence bundle, and
                    // the criteria stored alongside an induced skill. Without it a
                    // reused skill arrives with criterion IDs and no statement of
                    // what they actually require, which is not something a planner
                    // or a human can act on.
                    describe: c.describe || c.id,
                    met: Boolean(r?.met),
                    detail: r?.detail || '',
                    at: new Date().toISOString(),
                };
            } catch (e) {
                outcome = {
                    id: c.id,
                    describe: c.describe || c.id,
                    met: false,
                    detail: `criterion threw: ${e.message}`,
                    at: new Date().toISOString(),
                };
            }
            this.results.push(outcome);
        }

        const unmet = this.results.filter((r) => !r.met);
        await this.checkpoint();
        return {
            allMet: unmet.length === 0 && this.criteria.length > 0,
            met: this.results.filter((r) => r.met),
            unmet,
        };
    }

    /**
     * Verify, then move to ACCEPTED or REPAIRING/FAILED accordingly.
     *
     * A contract with NO criteria cannot be accepted. That is deliberate: an empty
     * definition of done would otherwise vacuously pass, which is precisely the
     * "it returned, so it worked" behaviour being removed.
     */
    /**
     * Attribute the verdict back to the model that produced the work.
     *
     * Recorded on FAILURE as well as success, deliberately. A dataset containing
     * only wins makes every model look perfect and teaches routing nothing — the
     * failures are where the discriminating signal lives. Not recorded on REPAIRING,
     * because the contract has not reached a verdict yet.
     *
     * Non-fatal: routing is an optimisation, and a bookkeeping error must never
     * change the outcome of a contract.
     */
    async _recordRoutingOutcome() {
        if (!this.model || !this.capability) return; // nothing to attribute
        try {
            const { recordModelOutcome } = await import('../fleet/index.js');
            await recordModelOutcome({
                model: this.model,
                capability: this.capability,
                grade: this.assuranceGrade,
                criteriaMet: this.results.filter((r) => r.met).length,
                criteriaTotal: this.results.length,
                durationMs: Date.now() - (this.startedAtMs || Date.now()),
                source: this.outcomeSource,
            });
        } catch (e) {
            console.warn(`[ROUTING] Outcome not recorded for ${this.id}: ${e.message}`);
        }
    }

    async settle() {
        const verdict = await this.verify();

        if (this.criteria.length === 0) {
            this.failureReason = 'No acceptance criteria were defined, so completion cannot be demonstrated.';
            await this.transitionTo(STATE.FAILED, this.failureReason);
            return { accepted: false, verdict, reason: this.failureReason };
        }

        if (verdict.allMet) {
            await this.transitionTo(STATE.ACCEPTED, 'all acceptance criteria met');
            await this._recordRoutingOutcome();

            // ── LEARNING HOOK ────────────────────────────────────────────────
            // Acceptance is the ONLY point at which CAIRN knows something worked
            // and can say why. Inducting here — rather than on a timer or from a
            // log sweep — means the skill library can only ever contain work that
            // passed its own acceptance gate.
            //
            // Deliberately non-fatal: a failure to learn must never turn a
            // successful contract into a failed one. Learning is a bonus on top of
            // the result, not a condition of it.
            let induction = null;
            try {
                const { induceSkill } = await import('../learning/skillInduction.js');
                induction = await induceSkill({
                    goal: this.goal,
                    artefact: this.artefact,
                    language: this.language,
                    verification: {
                        grade: this.assuranceGrade,
                        checks: this.results,
                    },
                });
                this.induction = induction;
                await this.checkpoint();
            } catch (e) {
                console.warn(`[LEARNING] Skill induction skipped for ${this.id}: ${e.message}`);
            }

            return { accepted: true, verdict, reason: null, induction };
        }

        if (this.repairAttempts >= this.maxRepairAttempts) {
            this.failureReason =
                `Acceptance failed after ${this.repairAttempts} repair attempt(s): ` +
                verdict.unmet.map((u) => `${u.id} (${u.detail})`).join('; ');
            await this.transitionTo(STATE.FAILED, this.failureReason);
            await this._recordRoutingOutcome();
            return { accepted: false, verdict, reason: this.failureReason };
        }

        this.repairAttempts++;
        await this.transitionTo(
            STATE.REPAIRING,
            `unmet: ${verdict.unmet.map((u) => u.id).join(', ')} (attempt ${this.repairAttempts}/${this.maxRepairAttempts})`,
        );
        return { accepted: false, verdict, reason: 'repair required' };
    }

    /** True ONLY in ACCEPTED. The single question the rest of the system should ask. */
    isComplete() {
        return this.state === STATE.ACCEPTED;
    }

    /**
     * User-facing status. An unaccepted contract says so plainly and names the
     * criteria that did not hold — the disclosure ADR-0006 requires.
     */
    renderStatus() {
        if (this.state === STATE.ACCEPTED) {
            return `Contract ${this.id}: COMPLETE — all ${this.results.length} acceptance criteria verified.`;
        }
        if (this.state === STATE.FAILED) {
            const unmet = this.results.filter((r) => !r.met);
            return (
                `Contract ${this.id}: NOT COMPLETE (${this.state}). ${this.failureReason || ''}` +
                (unmet.length
                    ? `\nUnmet criteria:\n${unmet.map((u) => `  - ${u.id}: ${u.detail}`).join('\n')}`
                    : '')
            );
        }
        return `Contract ${this.id}: IN PROGRESS (${this.state}).`;
    }

    // ── Persistence: what makes interrupt/resume possible ────────────────────

    toJSON() {
        return {
            id: this.id,
            goal: this.goal,
            state: this.state,
            createdAt: this.createdAt,
            updatedAt: this.updatedAt,
            maxRepairAttempts: this.maxRepairAttempts,
            repairAttempts: this.repairAttempts,
            history: this.history,
            evidence: this.evidence,
            results: this.results,
            plan: this.plan,
            failureReason: this.failureReason,
            artefact: this.artefact,
            language: this.language,
            assuranceGrade: this.assuranceGrade,
            induction: this.induction,
            model: this.model,
            capability: this.capability,
            outcomeSource: this.outcomeSource,
            startedAtMs: this.startedAtMs,
            criteriaIds: this.criteria.map((c) => c.id),
        };
    }

    async checkpoint() {
        // Not a silent no-op by accident: `persist: false` is an explicit
        // statement by the caller that this contract is not resumable, so there
        // is nothing for a checkpoint to make possible. Every other caller keeps
        // persistence, and toJSON() still describes the contract in full for
        // anyone who wants to write it somewhere else.
        if (!this.persist) return this;
        await fs.mkdir(CONTRACTS_DIR(), { recursive: true });
        await fs.writeFile(
            path.join(CONTRACTS_DIR(), `${this.id}.json`),
            JSON.stringify(this.toJSON(), null, 2),
            'utf8',
        );
        return this;
    }

    /**
     * Resume a contract from its last checkpoint.
     *
     * Criteria are functions and cannot be serialised, so the caller must
     * re-register them. That is enforced rather than glossed over: a resumed
     * contract with no criteria will refuse to accept (see settle()), so a crash
     * can never be the reason something gets marked complete without verification.
     */
    static async resume(id) {
        const raw = await fs.readFile(path.join(CONTRACTS_DIR(), `${id}.json`), 'utf8');
        const data = JSON.parse(raw);
        const c = new Contract({ id: data.id, goal: data.goal, maxRepairAttempts: data.maxRepairAttempts });
        c.state = data.state;
        c.createdAt = data.createdAt;
        c.updatedAt = data.updatedAt;
        c.repairAttempts = data.repairAttempts || 0;
        c.history = data.history || [];
        c.evidence = data.evidence || [];
        c.results = data.results || [];
        c.plan = data.plan || null;
        c.failureReason = data.failureReason || null;
        c.artefact = data.artefact ?? null;
        c.language = data.language ?? null;
        c.assuranceGrade = data.assuranceGrade ?? null;
        c.induction = data.induction ?? null;
        c.model = data.model ?? null;
        c.capability = data.capability ?? null;
        c.outcomeSource = data.outcomeSource ?? 'turn_outcome';
        // Keep the ORIGINAL start time. Resetting it on resume would credit the
        // model with a duration that excludes however long the contract was
        // interrupted for — a latency figure that flatters, not one that measures.
        c.startedAtMs = data.startedAtMs ?? Date.now();
        return c;
    }

    static async list() {
        try {
            const files = await fs.readdir(CONTRACTS_DIR());
            return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
        } catch {
            return [];
        }
    }
}

// ── Reusable acceptance criteria ─────────────────────────────────────────────
// Each checks REALITY, never a model claim. These are the concrete answer to the
// brief's "if CAIRN writes code, it should compile it, run tests, lint it… and
// only then mark the contract fulfilled".

export const criteria = {
    /** A file exists (and optionally is non-empty) on disk. */
    fileExists(filePath, { nonEmpty = true } = {}) {
        return {
            id: `file_exists:${path.basename(filePath)}`,
            describe: `${filePath} should exist${nonEmpty ? ' and be non-empty' : ''}`,
            check: async () => {
                try {
                    const st = await fs.stat(filePath);
                    if (!st.isFile()) return { met: false, detail: `${filePath} exists but is not a file` };
                    if (nonEmpty && st.size === 0) return { met: false, detail: `${filePath} is empty` };
                    return { met: true, detail: `${filePath} present (${st.size} bytes)` };
                } catch {
                    return { met: false, detail: `${filePath} does not exist` };
                }
            },
        };
    },

    /** Code was actually executed in a sandbox and succeeded — not merely parsed. */
    sandboxVerified(getCrucibleResult) {
        return {
            id: 'sandbox_executed',
            describe: 'code should have executed successfully inside an isolated sandbox',
            check: async () => {
                const r = await getCrucibleResult();
                if (!r) return { met: false, detail: 'no CRUCIBLE result was produced' };
                if (r.assuranceTier !== GRADE.SANDBOX_EXECUTED) {
                    return {
                        met: false,
                        detail: `assurance tier is '${r.assuranceTier || 'unknown'}' — static checks only, nothing was executed (${r.reason || 'no reason given'})`,
                    };
                }
                if (r.ranSuccessfully !== true) {
                    return { met: false, detail: `sandbox execution failed: ${r.reason || 'see output'}` };
                }
                return { met: true, detail: 'executed successfully in an isolated sandbox' };
            },
        };
    },

    /** A named daemon is registered AND currently running. */
    daemonRunning(daemonName, listDaemons) {
        return {
            id: `daemon_running:${daemonName}`,
            describe: `daemon '${daemonName}' should be registered and running`,
            check: async () => {
                const running = (await listDaemons()) || [];
                const found = running.find((d) => d.name === daemonName);
                return found
                    ? { met: true, detail: `'${daemonName}' running as PID ${found.pid}` }
                    : { met: false, detail: `'${daemonName}' is not in the active daemon registry` };
            },
        };
    },

    /** An arbitrary predicate over observed reality. */
    custom(id, describe, fn) {
        return { id, describe, check: fn };
    },
};
