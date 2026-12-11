/**
 * src/learning/defectLedger.js
 * -----------------------------
 * The other half of learning: remember what FAILED, and why.
 *
 * WHY THIS EXISTS
 * `skillInduction.js` only admits work that passed its own acceptance criteria, so
 * the library can only ever hold wins. That is the right bar for a library of
 * things to reuse, and it means the entire record of everything CAIRN got wrong
 * lived for exactly one turn: FORGE builds a `defectHistory` per verification
 * call, broadcasts it to the UI, returns it, and drops it. Three iterations of
 * hard-won diagnosis, discarded — and the audit log shows the same defects
 * recurring for weeks (27 identical Strix blocks, the same "exited immediately,
 * but was described as continuous" behaviour failure twice in one trace).
 *
 * A system that cannot remember its mistakes repeats them at full confidence.
 *
 * THE ADMISSION BAR, POINTED THE OTHER WAY
 * Induction refuses work whose success was not proven. This refuses failures whose
 * CAUSE was not measured. The two are the same discipline: a defect asserting
 * "it didn't work" with no evidence is not a lesson, it is a rumour — and this
 * codebase has already shipped that exact thing, a defect report reading
 * "Iteration 1: undefined" for a defect it could not name.
 *
 * So every record must carry:
 *   - a KIND from the fixed set below, and
 *   - EVIDENCE: something observed. A captured stderr, a failed acceptance
 *     criterion with its detail, a Strix rule id, a classified environment fault.
 *
 * THE CLASSIFICATION IS THE LOAD-BEARING PART
 * `environment` and `competence` must never blend. Docker being stopped says
 * nothing about whether an approach was sound, and handing "this failed before" to
 * a planner for an environment fault would teach it to avoid a perfectly good
 * approach because a daemon was down once. `isInstructive()` is what the read side
 * filters on, and it is deliberately narrow.
 *
 * WHAT THIS IS NOT
 * Not a bug tracker, and not a blocklist. Nothing here prevents an approach from
 * being tried again. It is context handed to a planner that would otherwise start
 * every attempt with no memory of the last one.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { skillFingerprint } from './skillInduction.js';

const DEFECTS_DIR = () => path.join(VAULT_DIR, 'defects');
const INDEX_PATH = () => path.join(DEFECTS_DIR(), 'recorded.json');

/**
 * The kinds of failure, and which of them say anything about the approach taken.
 *
 * COMPETENCE — the model produced something wrong: code that threw, a script that
 *   exited when it was asked to keep running, an action naming a tool that does not
 *   exist. Instructive: a planner should know.
 * ROUTING — the request was sent somewhere that could not satisfy it. The turn
 *   produced no artefact because it was routed to `run_saved_script` for a request
 *   to CREATE a script. Instructive.
 * SECURITY — refused by the gate or by Strix. Instructive, and the most valuable
 *   kind to remember: an approach that trips a CRITICAL pattern will trip it again.
 * ENVIRONMENT — Docker stopped, no parser on this machine, a Windows Sandbox that
 *   never reported completion. NOT instructive. The approach may have been perfect.
 */
export const KIND = {
    COMPETENCE: 'competence',
    ROUTING: 'routing',
    SECURITY: 'security',
    ENVIRONMENT: 'environment',
};

/** Kinds that may be handed to a planner as a lesson about the approach. */
const INSTRUCTIVE = new Set([KIND.COMPETENCE, KIND.ROUTING, KIND.SECURITY]);

/**
 * WHAT THE FAILURE RESTED ON.
 *
 * ── WHY KIND WAS NOT ENOUGH ─────────────────────────────────────────────────
 *
 * `KIND` already makes the sharpest version of this distinction: an ENVIRONMENT
 * failure is recorded for the operator and **withheld from the planner**,
 * because Docker having been stopped last week says nothing about whether an
 * approach was sound. That reasoning is right, and it stops one level too early.
 *
 * COMPETENCE conflates two different failures. The planner **reasoned badly with
 * material it had**, and the planner **did not have the material**. Both were
 * handed to the next planner as a lesson about the approach, and only the first
 * is one — telling a planner to avoid an approach because a file was absent is
 * the identical error the ENVIRONMENT rule already refuses to make.
 *
 * Added 2026-09-05 after reading Meta's "organizational second brain", whose
 * improvement loop asks the same question before fixing anything: did the
 * materials contain the answer and the agent err, or did the materials lack it,
 * or do the experts disagree? See `docs/ATLAS-SECOND-BRAIN-ASSESSMENT.md`.
 *
 * `null` is a real value here and is never inferred. A recorder that does not
 * know what the failure rested on says so, and the defect is still recorded —
 * this codebase's standing rule that a figure you cannot establish is `null` and
 * not a guess, applied to its own learning.
 */
export const BASIS = {
    /** The material needed was present and the conclusion was wrong. A lesson about the approach. */
    REASONED: 'reasoned',
    /** The material needed was absent. A lesson about what is MISSING, not about the approach. */
    UNINFORMED: 'uninformed',
    /** No single right answer was available. This one needed a person, not a retry. */
    AMBIGUOUS: 'ambiguous',
};

/** True for a value that may be stored. `null` is valid and means undetermined. */
export function isValidBasis(basis) {
    return basis === null || basis === undefined || Object.values(BASIS).includes(basis);
}

/**
 * May this defect be handed to a planner as a lesson about the APPROACH?
 *
 * Three things are withheld, and each for the same reason: they are true about
 * the world rather than about the plan.
 *
 *   an ENVIRONMENT failure   — the tool was not there
 *   an UNINFORMED failure    — the knowledge was not there
 *   an AMBIGUOUS failure     — there was no single right answer to reach
 *
 * All three are still RECORDED. An operator wants to know that a goal keeps
 * failing for want of a file; a planner told the same thing will plan around a
 * sound approach.
 */
export function teachesApproach(defect) {
    const d = defect || {};
    if (!INSTRUCTIVE.has(d.kind)) return false;
    return d.basis !== BASIS.UNINFORMED && d.basis !== BASIS.AMBIGUOUS;
}

export const REFUSE = {
    NO_GOAL: 'no_goal',
    UNKNOWN_KIND: 'unknown_kind',
    UNKNOWN_BASIS: 'unknown_basis',
    NO_EVIDENCE: 'no_evidence',
};

/** True when this kind of failure says something about the approach that was taken. */
export function isInstructive(kind) {
    return INSTRUCTIVE.has(kind);
}

/**
 * Decide whether a failure is worth remembering. Pure and side-effect free, so the
 * admission policy is directly testable — which matters, because this gate is the
 * only thing standing between a useful record and a pile of "something went wrong".
 */
export function assessForRecording(defect) {
    const d = defect || {};

    if (!String(d.goal || '').trim()) {
        return {
            record: false,
            reason: REFUSE.NO_GOAL,
            detail: 'No goal, so there is nothing a future attempt could be matched against.',
        };
    }
    if (!Object.values(KIND).includes(d.kind)) {
        return {
            record: false,
            reason: REFUSE.UNKNOWN_KIND,
            detail:
                `Kind '${d.kind}' is not one of ${Object.values(KIND).join(', ')}. ` +
                `An unclassified failure cannot be filtered, and the environment/competence ` +
                `distinction is the only thing stopping a stopped daemon from being remembered ` +
                `as a bad approach.`,
        };
    }

    if (!isValidBasis(d.basis)) {
        return {
            record: false,
            reason: REFUSE.UNKNOWN_BASIS,
            detail:
                `Basis '${d.basis}' is not one of ${Object.values(BASIS).join(', ')} or null. ` +
                `Leave it null when it was not established: an unknown that is guessed at is worse ` +
                `than one that is stated, because a planner is told to avoid an approach that was ` +
                `never the problem.`,
        };
    }

    // Evidence, not a summary of evidence. "Execution failed inside the sandbox —
    // see output" with no output anywhere is the shape this refuses; it shipped
    // once, because a summary line and its evidence were treated as alternatives.
    const evidence = (d.evidence || []).filter((e) => e && String(e.detail || '').trim());
    if (evidence.length === 0) {
        return {
            record: false,
            reason: REFUSE.NO_EVIDENCE,
            detail:
                'No evidence carried a detail. A failure whose cause was not observed is a rumour, ' +
                'and recording it would produce the "Iteration 1: undefined" report again.',
        };
    }

    return {
        record: true,
        reason: null,
        detail: `${d.kind} failure with ${evidence.length} piece(s) of observed evidence.`,
    };
}

async function loadIndex() {
    try {
        return JSON.parse(await fs.readFile(INDEX_PATH(), 'utf8'));
    } catch {
        return { version: 1, defects: {} };
    }
}

async function saveIndex(idx) {
    await fs.mkdir(DEFECTS_DIR(), { recursive: true });
    await fs.writeFile(INDEX_PATH(), JSON.stringify(idx, null, 2), 'utf8');
}

/**
 * Record a measured failure against the goal that provoked it.
 *
 * Fingerprinted with `skillFingerprint` — the SAME function the skill library uses
 * — so a goal that has both a proven solution and a known pitfall matches both. A
 * second, subtly different normaliser here would mean the two halves of learning
 * disagreed about whether two requests were the same request, and the disagreement
 * would be invisible.
 *
 * A recurrence increments a counter rather than appending a duplicate. Ten
 * identical records read as ten problems; `timesSeen: 10` reads as one problem
 * that nobody has fixed, which is what it is.
 */
export async function recordDefect(defect, { author = 'cairn:observed' } = {}) {
    const verdict = assessForRecording(defect);
    if (!verdict.record) return { recorded: false, ...verdict };

    const fp = skillFingerprint(defect.goal);
    const key = `${fp}:${defect.kind}`;
    const idx = await loadIndex();
    const existing = idx.defects[key];
    const evidence = (defect.evidence || []).filter((e) => e && String(e.detail || '').trim());
    const now = new Date().toISOString();

    if (existing) {
        existing.timesSeen = (existing.timesSeen || 1) + 1;
        existing.lastSeenAt = now;
        // Keep the most recent evidence, capped. Unbounded growth would make the
        // record unreadable, and the newest observation is the one that reflects
        // the current state of the machine and the current model.
        existing.evidence = [...evidence, ...(existing.evidence || [])].slice(0, 5);
        existing.summary = defect.summary || existing.summary;
        // A later sighting may establish what the first could not. It may fill an
        // unknown in; it may NOT overwrite an established basis with a null,
        // which would quietly turn a knowledge gap back into an approach lesson.
        if (existing.basis == null && defect.basis != null) {
            existing.basis = defect.basis;
            existing.teachesApproach = teachesApproach(existing);
        }
        await saveIndex(idx);
        await writeDefectMarkdown(existing);
        return {
            recorded: true,
            repeat: true,
            detail: `Already known; seen ${existing.timesSeen} times.`,
            defect: existing,
        };
    }

    const record = {
        id: key,
        fingerprint: fp,
        goal: defect.goal,
        kind: defect.kind,
        instructive: isInstructive(defect.kind),
        // `null` when the recorder could not establish it, never guessed.
        basis: defect.basis ?? null,
        // Stored rather than derived at read time, so a record written today
        // still says what it meant if the rule changes underneath it — the same
        // reason `instructive` is a field and not a function call on read.
        teachesApproach: teachesApproach({ kind: defect.kind, basis: defect.basis ?? null }),
        summary: defect.summary || `${defect.kind} failure`,
        evidence: evidence.slice(0, 5),
        language: defect.language || null,
        model: defect.model || null,
        author,
        firstSeenAt: now,
        lastSeenAt: now,
        timesSeen: 1,
        timesAvoided: 0,
    };

    idx.defects[key] = record;
    await saveIndex(idx);
    await writeDefectMarkdown(record);

    return { recorded: true, repeat: false, defect: record, detail: verdict.detail };
}

function slug(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60);
}

/**
 * Markdown alongside the index, for the same reason induced skills are markdown:
 * a learning system whose output cannot be read is one you have to take on faith,
 * and a human who recognises a defect as already-fixed should be able to delete it.
 */
async function writeDefectMarkdown(d) {
    const name = `${slug(d.goal) || d.fingerprint}-${d.kind}`;
    const body = `---
title: ${name}
category: defects
source: observed
kind: ${d.kind}
instructive: ${d.instructive}
times_seen: ${d.timesSeen}
first_seen: ${d.firstSeenAt.slice(0, 10)}
tags:
  - defect
  - ${d.kind}
---

# ${d.goal}

${d.summary}

${
    d.instructive
        ? 'This is a failure of the approach, the routing or the security policy, so it is offered to the planner as a known pitfall on future attempts at this goal.'
        : 'This was an ENVIRONMENT failure. It is recorded for the operator but deliberately NOT offered to the planner: the approach may have been sound, and treating a stopped daemon or a missing parser as a bad idea would teach CAIRN to avoid work it can do perfectly well.'
}

## Observed evidence

${d.evidence.map((e) => `- **${e.source || 'observation'}** — ${e.detail}`).join('\n') || '- (none)'}

## History

- First seen: ${d.firstSeenAt}
- Last seen: ${d.lastSeenAt}
- Times seen: ${d.timesSeen}
${d.model ? `- Model: ${d.model}\n` : ''}${d.language ? `- Language: ${d.language}\n` : ''}`;

    await fs.mkdir(DEFECTS_DIR(), { recursive: true });
    await fs.writeFile(path.join(DEFECTS_DIR(), `${name}.md`), body, 'utf8');
}

/**
 * Known pitfalls for a goal, most-repeated first.
 *
 * Returns ONLY instructive kinds. An environment failure is retrievable through
 * `listRecordedDefects` for an operator who wants the full picture, but it must
 * not reach a planner: "Docker was stopped last Tuesday" is not a reason to plan
 * differently, and a planner given it as a lesson will plan around a problem that
 * does not exist.
 */
export async function findDefectsForGoal(goal) {
    const fp = skillFingerprint(goal);
    const idx = await loadIndex();
    return (
        Object.values(idx.defects)
            // Reads the STORED verdict, falling back to computing it for records
            // written before this field existed. A pre-2026-09-05 record has no
            // basis, so it computes to true and behaves exactly as it did — old
            // records are not silently reclassified by a rule they predate.
            .filter((d) => d.fingerprint === fp && d.instructive && (d.teachesApproach ?? teachesApproach(d)))
            .sort((a, b) => (b.timesSeen || 0) - (a.timesSeen || 0))
    );
}

/** Count that a known pitfall was surfaced to a planner, so its value is measurable. */
export async function recordAvoidance(id) {
    const idx = await loadIndex();
    if (!idx.defects[id]) return false;
    idx.defects[id].timesAvoided = (idx.defects[id].timesAvoided || 0) + 1;
    await saveIndex(idx);
    return true;
}

export async function listRecordedDefects({ kind = null } = {}) {
    const idx = await loadIndex();
    return Object.values(idx.defects)
        .filter((d) => !kind || d.kind === kind)
        .sort((a, b) => (b.timesSeen || 0) - (a.timesSeen || 0));
}
