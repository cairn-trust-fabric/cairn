// src/orchestrator/outcomeAssertion.js
//
// Generalised outcome assertion for the PATH pillar.
//
// THE PROBLEM THIS EXISTS FOR
// CAIRN's trust chain is gated on the routing action token:
// CODE_GENERATION_ACTIONS = new Set(['save_script', 'execute_command'])
// Pick anything outside that set and FORGE, CRUCIBLE and vault persistence
// all silently do nothing. There is no error and no warning — the user gets
// a fluent chat reply that looks like an answer while no artifact was created
// and nothing was verified.
//
// The specific instance we caught: instruction "Create a script to monitor
// system performance", action "run_saved_script". Nothing was generated,
// nothing verified, nothing saved, and the response read as a success.
//
// Patching that one contradiction case-by-case does not close the class. The
// general failure is that **a routing mistake is currently indistinguishable
// from a correct route that legitimately had nothing to do.**
//
// THE FIX
// Derive, from the user's own request, what should be TRUE after the turn
// completes — then check reality and report honestly when it isn't. This is
// ADR-0006 applied to routing rather than to verification: we do not claim
// the request was satisfied unless the expected artifact or side effect
// actually exists.
//
// DESIGN CONSTRAINTS (deliberate)
//   - Assertions describe OUTCOMES, not actions. "A script should now exist
// in the vault" is checkable; "save_script should have been called" just
// re-encodes the routing decision we are trying to audit.
//   - Every assertion is verified against the real filesystem / registry, not
// against the model's self-report. The model claiming success is exactly
// what we are trying to stop trusting.
//   - Unmet expectations do NOT throw or block. They are surfaced to the user
// and recorded in COMPASS. A false positive that silently blocks a good
// answer would be a worse failure than the one being fixed.

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { deriveRequestIntent } from './requestIntent.js';
import { gradeAtLeast, GRADE } from '../forge/assuranceGrades.js';

// VAULT_DIR, not ROOT_DIR/vault. `save_script` writes to VAULT_DIR, which on a
// packaged build resolves to %APPDATA%\cairn-trust-fabric\vault — a different
// directory entirely from the repo's ./vault. This checker was therefore reading
// a folder nothing writes to, and reported "the Automation Vault script directory
// could not be read" for a save that had in fact succeeded.
//
// The result was a response that both confirmed the script was saved AND warned
// that it had not been. Two contradictory statements about the same event, in one
// message. This is the §1 pattern inverted — a false alarm rather than a false
// success — and it is just as corrosive, because a verifier that cries wolf is one
// the operator learns to skip.
const SCRIPTS_DIR = () => path.join(VAULT_DIR, 'scripts');

/**
 * Snapshot the vault script directory as name -> mtimeMs.
 *
 * A NAME-ONLY snapshot was the previous implementation, and it was wrong in a
 * way that only appears on the second run: saving a script that already exists
 * OVERWRITES it and adds no directory entry, so `added` was empty and the turn
 * was reported as "not fully completed" for a save that had in fact succeeded.
 *
 * Re-running a test is the normal case, not the exotic one — the A1 sandbox
 * probe is meant to be run repeatedly — so the first run passed and every run
 * after it cried wolf. Recording mtime makes "was this file written during this
 * turn" answerable, which is the question actually being asked.
 */
async function snapshotScripts() {
    const dir = SCRIPTS_DIR();
    const snapshot = {};
    let names;
    try {
        names = await fs.readdir(dir);
    } catch {
        return null; // directory unreadable — distinct from "empty"
    }
    for (const name of names) {
        try {
            const st = await fs.stat(path.join(dir, name));
            if (st.isFile()) snapshot[name] = st.mtimeMs;
        } catch {
            /* vanished between readdir and stat — ignore */
        }
    }
    return snapshot;
}

/**
 * Derive the set of outcomes the user's request implies.
 * Each returns { id, describe(), check() -> Promise<{met, detail}> }.
 */
/**
 * Why did this run fall short of a sandbox grade? Answered from the CRUCIBLE
 * result, never inferred.
 *
 * Lives here rather than in the orchestrator because the assertion is what
 * consumes it, and the pairing is the point: whoever stashes the grade must
 * stash the reason for it in the same breath, or the assertion is left
 * substituting the most common cause for the actual one. It did exactly that
 * for months — "Docker is most likely not running" — including on runs where
 * Docker was never involved.
 *
 * Returns null when there is nothing measured to report, so a caller cannot
 * mistake an absent diagnosis for a benign one.
 */
export function describeSandboxShortfall(crucibleResult) {
    if (!crucibleResult) return null;
    const { reason, method, phase, elapsedSeconds, bootSeconds } = crucibleResult;
    if (!reason) return null;
    return {
        reason,
        // Carried alongside so an auditor can tell a Windows Sandbox timeout from
        // a Docker refusal without parsing the sentence — the same habit the
        // syntax checkers and the sandbox phases were fixed to stop.
        method: method || null,
        phase: phase || null,
        elapsedSeconds: elapsedSeconds ?? null,
        bootSeconds: bootSeconds ?? null,
    };
}

/**
 * Every daemon this process has started, or null if the manager cannot be asked.
 *
 * Imported dynamically so that reading an assertion never drags `child_process`
 * into a caller's module graph — several suites import this file and none of
 * them want a process table.
 *
 * Returns null rather than [] when the import fails, because an empty list is a
 * measurement ("nothing has been started") and an unavailable manager is not.
 */
/**
 * Script names registered to restart with CAIRN, or null if unreadable.
 *
 * null, not [], for the same reason everywhere else in this file: "we could not
 * read the registry" and "nothing is registered" are different facts, and only
 * one of them supports telling the operator their monitoring will stop.
 */
async function readPersistentRegistry() {
    try {
        const raw = await fs.readFile(path.join(VAULT_DIR, 'daemons.json'), 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map((d) => d?.scriptName).filter(Boolean) : [];
    } catch (e) {
        // An absent file genuinely means nothing is registered — it is written on
        // first persist. Only a read or parse fault is "unknown".
        return e.code === 'ENOENT' ? [] : null;
    }
}

async function readDaemonRuns() {
    try {
        const { listDaemonRuns } = await import('../daemon/manager.js');
        return listDaemonRuns();
    } catch {
        return null;
    }
}

/**
 * Did this turn start a background process, and is it still there?
 *
 * Three answers, and keeping them apart is the whole point. "One is running",
 * "one was started and died immediately" and "none was started" were previously
 * all reported as the last of the three, which is the one that reads as CAIRN
 * having done nothing at all.
 *
 * Returns null when there is nothing to say, so the caller falls through to the
 * schedule check rather than treating silence as a verdict.
 */
async function checkLiveDaemons(routingPlan) {
    const runs = await readDaemonRuns();
    if (runs === null) return null;

    const before = routingPlan.__daemonRunsBefore;
    // No snapshot means we cannot tell this turn's daemons from ones that were
    // already running, and claiming either way would be a guess. Say nothing.
    if (!Array.isArray(before)) return null;

    const seen = new Set(before);
    const started = runs.filter((r) => !seen.has(r.id));
    if (started.length === 0) return null;

    const running = started.filter((r) => r.running);
    if (running.length > 0) {
        // ── RUNNING NOW AND SURVIVING A RESTART ARE TWO FACTS ────────────────
        // Reported separately because they fail separately, and the second one
        // fails silently: a daemon started without persistence is indistinguish-
        // able from a persistent one until CAIRN is next closed, at which point
        // the monitoring the operator believes is in place simply is not. That is
        // §1 with a delay fuse.
        const registered = await readPersistentRegistry();
        const names = running.map((r) => r.name);
        const unregistered = registered === null ? [] : names.filter((n) => !registered.includes(n));

        let detail = `${running.map((r) => `${r.name} (PID ${r.pid})`).join(', ')} ${
            running.length === 1 ? 'is' : 'are'
        } running as a background process`;

        if (registered === null) {
            detail += ', though whether it is registered to survive a restart could not be read';
        } else if (unregistered.length > 0) {
            detail +=
                `, but ${unregistered.join(', ')} ${unregistered.length === 1 ? 'is' : 'are'} NOT registered ` +
                `to restart when CAIRN does, so the monitoring stops the next time it is closed`;
        } else {
            detail += ', and registered to restart when CAIRN does';
        }

        return { met: true, detail };
    }

    // Started and gone. NOT met — nothing is monitoring anything — but the
    // operator is told what happened rather than that nothing did. This is the
    // sampler-as-daemon case §5 of the handover describes, reported at the point
    // where the operator actually reads the result of their request.
    const dead = started.map((r) => {
        if (r.spawnError) return `${r.name} could not be started (${r.spawnError})`;
        return `${r.name} exited immediately with code ${r.exitCode}`;
    });
    return {
        met: false,
        detail:
            `${dead.join('; ')} — so it started and is no longer running, and nothing is being monitored. ` +
            `A script that samples something, prints and exits is not a daemon; making it recurring needs a schedule`,
    };
}

export function deriveExpectedOutcomes(userMessage, routingPlan) {
    // `combined` is gone with the regexes that used it. Leaving a dead local behind
    // is how the next reader concludes there is still a second reading of the request
    // in here somewhere.
    const outcomes = [];

    // ── ONE READING OF THE REQUEST, SHARED WITH THE ROUTER ───────────────────
    // These were three regexes here and four more in orchestrator/index.js, and they
    // had drifted: the copy driving a routing self-correction omitted `automate`, and
    // the recurring pattern was `every \d+` — which does not match "every hour" at
    // all, so an hourly request only registered because it also said "monitor".
    //
    // The router deciding a turn and the assertion judging it must read the request
    // the same way, or the assertion reports a shortfall the router had no way to
    // avoid. Same reasoning that gave detectLanguage one implementation after the
    // wrong copy turned out to be the one on the operator's path.
    // ── THE ASSERTION READS THE OPERATOR, NOT THE ROUTER ─────────────────────
    // This passed `routingPlan.instruction` as well, taking the UNION of the
    // operator's words and the router's paraphrase. requestIntent.js explains
    // why the union exists, and the reasoning is sound for the case it was
    // written for: a router that correctly ELABORATES carries detail the raw
    // message only implied.
    //
    // It fails when the router INVENTS, and that is the case this component
    // exists for. Measured on a real turn: an operator pasted a 3,347-character
    // document ending in four comprehension questions. From their own words
    // `impliesNewScript` is FALSE — correct. The router chose `run_saved_script`
    // anyway, and once its instruction was folded in, `impliesNewScript` became
    // TRUE and the operator was told they had asked for a script, for sandbox
    // execution, and for a recurring schedule. They had asked for none of it.
    //
    // So the guard against routing mistakes was disabled by a routing mistake:
    // it treated the router's own output as evidence of what the operator wanted,
    // and then judged the router against it. It cannot catch the error it is for
    // while it agrees with the error by construction.
    //
    // `#ensureRequestedArtifact` already reached this conclusion and is the
    // precedent — it regenerates from the operator's own words, "not the routing
    // plan's paraphrase, which came from a model that already mishandled the
    // request". Routing may keep using the union. The check on routing may not.
    const intent = deriveRequestIntent(userMessage, '');
    const createVerb = intent.createIntent;
    const scriptNoun = intent.scriptNoun;
    const recurringIntent = intent.recurringIntent;

    // OUTCOME 1: a persisted artifact should exist in the Automation Vault.
    if (createVerb && scriptNoun) {
        outcomes.push({
            id: 'artifact_persisted',
            describe: () => 'a script should now exist in the Automation Vault',
            check: async () => {
                const before = routingPlan.__vaultSnapshotBefore;
                const after = await snapshotScripts();
                if (after === null) {
                    return { met: false, detail: 'the Automation Vault script directory could not be read' };
                }
                const afterNames = Object.keys(after).filter((n) => n !== 'meta.json');

                if (before && typeof before === 'object') {
                    const created = afterNames.filter((f) => !(f in before));
                    // An overwrite is a save. Only mtime distinguishes "this turn
                    // rewrote the file" from "this file was already sitting there",
                    // which is why the name set alone could not answer this.
                    const updated = afterNames.filter((f) => f in before && after[f] > before[f]);

                    if (created.length > 0) return { met: true, detail: `created: ${created.join(', ')}` };
                    if (updated.length > 0)
                        return { met: true, detail: `updated in place: ${updated.join(', ')}` };
                    return {
                        met: false,
                        detail: 'no script in vault/scripts was created or modified during this turn',
                    };
                }

                // No snapshot available — fall back to "is the vault non-empty",
                // which is weaker but never produces a false alarm on a
                // pre-existing script.
                return afterNames.length > 0
                    ? {
                          met: true,
                          detail: `vault contains ${afterNames.length} script(s) (no per-turn snapshot available, so creation could not be confirmed for this turn specifically)`,
                      }
                    : { met: false, detail: 'the Automation Vault contains no scripts' };
            },
        });
    }

    // OUTCOME 2: sandbox grade achieved — checked when the user explicitly asked
    // for sandbox execution or verification. Distinct from artifact_persisted so
    // both can be seen independently: a script can be saved (artifact_persisted met)
    // while Docker was down (sandbox_grade_achieved unmet), or vice versa.
    //
    // Trigger: createVerb + scriptNoun + any sandbox/verify keyword. Deliberately
    // narrow — not every save_script request requires a specific grade, only the
    // ones where the user stated an expectation about execution/verification.
    // From the same derivation as the rest, so no copy of this is left behind to
    // drift the way the other three did.
    const sandboxIntent = intent.sandboxIntent;

    if (createVerb && scriptNoun && sandboxIntent) {
        outcomes.push({
            id: 'sandbox_grade_achieved',
            describe: () => 'sandbox execution (grade >= sandbox_executed) should have been achieved',
            check: async () => {
                const grade = routingPlan.__sandboxGrade;

                if (!grade) {
                    // Grade not stashed — FORGE did not run (routing never reached
                    // save_script), which means the self-correction also did not fire.
                    // artifact_persisted will have caught this; surface a distinct message.
                    return {
                        met: false,
                        detail: 'no verification grade was recorded — the script was not generated via FORGE, so sandbox execution could not have occurred',
                    };
                }

                if (gradeAtLeast(grade, GRADE.SANDBOX_EXECUTED)) {
                    return { met: true, detail: `grade achieved: ${grade}` };
                }

                // ── REPORT THE MEASURED CAUSE, DO NOT GUESS ONE ──────────────
                // This said "Docker is most likely not running. Start Docker
                // Desktop and retry." for EVERY shortfall. An operator ran a
                // Windows-only PowerShell script, which escalated to a Windows
                // Sandbox VM, booted in 14s, started, and timed out — and was
                // then told to start Docker, which had no part in the run at any
                // point. Confident, specific, actionable and wrong.
                //
                // The remedy was a guess dressed as a diagnosis, in the component
                // whose entire job is telling the operator what actually
                // happened. CRUCIBLE already knows the reason and, since
                // 2026-08-12, the sandbox phase; both now travel with the grade.
                const diagnosis = routingPlan.__sandboxDiagnosis;
                if (diagnosis?.reason) {
                    return {
                        met: false,
                        detail: `grade was '${grade}' (below sandbox_executed) — ${diagnosis.reason}`,
                    };
                }
                // No diagnosis carried. Say that, rather than substituting the
                // most common cause for the actual one.
                return {
                    met: false,
                    detail:
                        `grade was '${grade}' (below sandbox_executed), and no reason was recorded with it. ` +
                        `The verification block above states what ran; this assertion cannot add to it.`,
                };
            },
        });
    }

    // OUTCOME 3: something recurring should now be scheduled or running.
    // Creating a monitoring script satisfies only half of "monitor my system
    // and alert me" — the recurring half needs a schedule or a daemon.
    if (recurringIntent && (createVerb || scriptNoun)) {
        outcomes.push({
            id: 'recurring_established',
            describe: () => 'a recurring schedule or background daemon should now be active',
            check: async () => {
                // ── ASK THE PROCESS TABLE BEFORE ASKING A FILE ───────────────
                // This check used to read vault/daemons.json alone, and that file
                // is a RESTART registry, not a record of what is running. Two
                // failures came out of it, pointing opposite ways:
                //
                //   - `run_daemon_script` defaults to persist:false, so a daemon
                //     started during the turn writes nothing to that file. The
                //     operator was told "no scheduled task or background daemon
                //     was created" for a turn that had started one. That is the
                //     report they brought back: the flow "did complete but not
                //     correctly, yet says that it didn't".
                //   - An entry can outlive the thing it describes.
                //     `monitor_downloads.ps1` sat in that file for 13 days after
                //     its script was deleted; with no per-turn snapshot to diff
                //     against, its presence alone satisfied this assertion.
                //
                // Live daemon runs are measured state. The file is evidence about
                // the NEXT launch and is consulted second, for the persist:true
                // case where a registration really was added this turn.
                const daemonRun = await checkLiveDaemons(routingPlan);
                if (daemonRun) return daemonRun;

                const checkFile = async (filePath, snapshotBefore) => {
                    try {
                        const raw = await fs.readFile(filePath, 'utf8');
                        const parsed = JSON.parse(raw);
                        const items = Array.isArray(parsed) ? parsed : Object.values(parsed || {});
                        if (Array.isArray(snapshotBefore)) {
                            const beforeStr = JSON.stringify(snapshotBefore);
                            const added = items.filter((item) => !beforeStr.includes(JSON.stringify(item)));
                            if (added.length > 0)
                                return { met: true, detail: `new entry added to ${path.basename(filePath)}` };
                        } else if (items.length > 0) {
                            return {
                                met: true,
                                detail: `${path.basename(filePath)} has ${items.length} active entr${items.length === 1 ? 'y' : 'ies'}`,
                            };
                        }
                    } catch {
                        /* absent or unparseable — treat as not established */
                    }
                    return null;
                };

                const schedRes = await checkFile(
                    path.join(VAULT_DIR, 'schedules.json'),
                    routingPlan.__schedulesSnapshotBefore,
                );
                if (schedRes) return schedRes;

                return {
                    met: false,
                    detail: 'nothing was scheduled and no background process was started, so the recurring part of this request is not yet satisfied',
                };
            },
        });
    }

    return outcomes;
}

/**
 * Which scripts did this turn write, and what is in the vault now?
 *
 * The `artifact_persisted` check already computes the first of these, inside a
 * closure, to answer a yes/no question. The filename reconciliation at the single
 * exit needs the same two facts as DATA, and recomputing them from a second
 * snapshot would be two components measuring the same directory and eventually
 * disagreeing about it — which is the failure this file's own header warns
 * against. One walk, both readers.
 *
 * Returns `{written: [], contents: []}` with `readable: false` when the directory
 * could not be read, so a caller cannot mistake "we could not look" for "nothing
 * is there".
 */
export async function scriptsWrittenDuringTurn(routingPlan) {
    const after = await snapshotScripts();
    if (after === null) return { readable: false, written: [], contents: [] };

    const contents = Object.keys(after).filter((n) => n !== 'meta.json');
    const before = routingPlan?.__vaultSnapshotBefore;
    if (!before || typeof before !== 'object') return { readable: true, written: [], contents };

    const written = contents.filter((f) => !(f in before) || after[f] > before[f]);
    return { readable: true, written, contents };
}

/**
 * Snapshot mutable state BEFORE the turn runs, so "did this turn create
 * something" is answerable rather than merely "does something exist".
 */
export async function snapshotVaultState(routingPlan) {
    if (!routingPlan) return;
    // {} rather than null when unreadable: an absent directory legitimately means
    // "nothing was there before", so a save that creates it should still count.
    routingPlan.__vaultSnapshotBefore = (await snapshotScripts()) || {};

    try {
        const raw = await fs.readFile(path.join(VAULT_DIR, 'daemons.json'), 'utf8');
        routingPlan.__daemonsSnapshotBefore = JSON.parse(raw);
    } catch {
        routingPlan.__daemonsSnapshotBefore = [];
    }

    // The ids of daemons already started before this turn. Ids, not names: the
    // same script started twice is two runs, and the second one is this turn's.
    const runs = await readDaemonRuns();
    // undefined, not [], when the manager could not be asked — checkLiveDaemons
    // requires an array and will decline to answer rather than report every
    // running daemon as new.
    routingPlan.__daemonRunsBefore = runs === null ? undefined : runs.map((r) => r.id);

    try {
        const raw = await fs.readFile(path.join(VAULT_DIR, 'schedules.json'), 'utf8');
        routingPlan.__schedulesSnapshotBefore = JSON.parse(raw);
    } catch {
        routingPlan.__schedulesSnapshotBefore = [];
    }
}

/**
 * Run every derived assertion and return a plain-language disclosure for any
 * that were not met. Returns null when everything checks out (or when the
 * request implied no checkable outcome at all).
 */
export async function assertOutcomes(userMessage, routingPlan) {
    const outcomes = deriveExpectedOutcomes(userMessage, routingPlan);
    if (outcomes.length === 0) return null;

    const unmet = [];
    const met = [];

    for (const outcome of outcomes) {
        let result;
        try {
            result = await outcome.check();
        } catch (e) {
            result = { met: false, detail: `outcome could not be verified (${e.message})` };
        }
        (result.met ? met : unmet).push({
            id: outcome.id,
            describe: outcome.describe(),
            detail: result.detail,
        });
    }

    return { met, unmet, allMet: unmet.length === 0 };
}

/**
 * Render unmet outcomes as a user-facing disclosure block. Deliberately
 * phrased as "this part of your request was not completed" rather than an
 * error — the answer above it may still be useful, and overclaiming failure
 * is its own kind of dishonesty.
 */
export function renderOutcomeDisclosure(assertion) {
    if (!assertion || assertion.allMet) return '';
    const lines = assertion.unmet.map((u) => `- ${u.describe} — but ${u.detail}.`);
    return `\n\nRequest not fully completed. Based on what you asked for, the following was expected but did not happen:\n${lines.join('\n')}\n\nThe response above may still be useful, but it did not produce the outcome you asked for. This is reported rather than hidden so you can see exactly what was and was not done.`;
}
