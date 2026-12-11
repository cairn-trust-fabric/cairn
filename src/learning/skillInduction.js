/**
 * src/learning/skillInduction.js
 * -------------------------------
 * Learning tier 1: promote VERIFIED work into reusable skills.
 *
 * WHY THIS IS THE RIGHT FIRST STEP
 * CAIRN accumulates context today — episodes, knowledge notes, a decision ledger —
 * but none of it changes what CAIRN can DO next time. Ask for the same thing
 * twice and it solves it from scratch twice, with the same chance of failing.
 *
 * The usual answer is fine-tuning, which is expensive, slow, and needs a GPU.
 * But CAIRN has something almost nobody else does: **graded outcomes**. Every
 * contract carries an assurance grade, every acceptance criterion says whether it
 * was met, every decision is in a tamper-evident ledger. That is a labelled
 * dataset of what actually worked — the training signal everyone else lacks
 * because they never verified anything.
 *
 * So learn by REMEMBERING WHAT VERIFIABLY WORKED. No GPU, no training loop, and
 * the result is inspectable: a skill is a markdown file a human can read, correct,
 * or delete.
 *
 * THE ADMISSION BAR, AND WHY IT IS HIGH
 * Only contracts that reached DETERMINISTIC or IDEMPOTENT are inducted. Not
 * "sandbox_executed" — code that ran without throwing but was never checked
 * against intent is exactly what the verified-execution work exists to stop
 * trusting. Promoting it would poison the skill library with plausible-looking
 * solutions that do the wrong thing, and every future reuse would inherit the
 * defect while carrying the authority of "a known-good skill".
 *
 * A skill library that grows fast is worthless. One that only accepts proven work
 * grows slowly and is worth consulting.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { VAULT_DIR } from '../../config/index.js';
import { GRADE, gradeAtLeast } from '../forge/verifiedExecution.js';

const SKILLS_DIR = () => path.join(VAULT_DIR, 'skills');
const INDEX_PATH = () => path.join(SKILLS_DIR(), 'induced.json');

/** Grades that may be promoted. Anything below is unproven, whatever it looks like. */
export const MIN_INDUCTION_GRADE = GRADE.DETERMINISTIC;

export const REJECT = {
    GRADE_TOO_LOW: 'grade_too_low',
    NO_CRITERIA: 'no_acceptance_criteria',
    UNMET_CRITERIA: 'unmet_criteria',
    NO_ARTEFACT: 'no_artefact',
    DUPLICATE: 'duplicate',
};

/**
 * Decide whether a completed contract deserves to become a skill.
 * Pure and side-effect free, so the admission policy is directly testable —
 * which matters, because this is the gate that determines library quality.
 */
export function assessForInduction(contract) {
    const c = contract || {};

    if (!c.verification || !c.verification.grade) {
        return { admit: false, reason: REJECT.GRADE_TOO_LOW, detail: 'No verification result attached.' };
    }
    if (!gradeAtLeast(c.verification.grade, MIN_INDUCTION_GRADE)) {
        return {
            admit: false,
            reason: REJECT.GRADE_TOO_LOW,
            detail:
                `Grade '${c.verification.grade}' is below '${MIN_INDUCTION_GRADE}'. ` +
                `Code that ran without error but was never checked against intent is not proven work.`,
        };
    }

    const criteria = c.verification.checks || [];
    if (criteria.length === 0) {
        return {
            admit: false,
            reason: REJECT.NO_CRITERIA,
            detail: 'No acceptance criteria were evaluated, so there is nothing to certify the result against.',
        };
    }
    const unmet = criteria.filter((k) => !k.met);
    if (unmet.length) {
        return {
            admit: false,
            reason: REJECT.UNMET_CRITERIA,
            detail: `${unmet.length} acceptance criterion/criteria failed: ${unmet.map((u) => u.id).join(', ')}.`,
        };
    }
    if (!c.artefact || !String(c.artefact).trim()) {
        return { admit: false, reason: REJECT.NO_ARTEFACT, detail: 'Nothing was produced to reuse.' };
    }

    return {
        admit: true,
        reason: null,
        detail: `Verified at '${c.verification.grade}' with ${criteria.length} criteria met.`,
    };
}

/** Stable identity for a skill: the intent it satisfies, not the code it produced. */
export function skillFingerprint(goal) {
    const normalised = String(goal || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 2 && !STOPWORDS.has(w))
        .sort()
        .join(' ');
    return crypto.createHash('sha1').update(normalised).digest('hex').slice(0, 12);
}

const STOPWORDS = new Set([
    'the',
    'and',
    'for',
    'that',
    'this',
    'with',
    'from',
    'you',
    'your',
    'can',
    'please',
    'would',
    'like',
    'want',
    'need',
    'make',
    'get',
    'set',
    'use',
    'any',
    'all',
    'when',
]);

async function loadIndex() {
    try {
        return JSON.parse(await fs.readFile(INDEX_PATH(), 'utf8'));
    } catch {
        return { version: 1, skills: {} };
    }
}

async function saveIndex(idx) {
    await fs.mkdir(SKILLS_DIR(), { recursive: true });
    await fs.writeFile(INDEX_PATH(), JSON.stringify(idx, null, 2), 'utf8');
}

/**
 * Induct a verified contract as a reusable skill.
 *
 * The acceptance criteria travel WITH the skill. Reusing it later re-runs the
 * same checks rather than assuming a past success implies a future one — the
 * environment may have changed, and a skill that cannot be re-verified is just a
 * snippet with a good reputation.
 */
export async function induceSkill(contract, { author = 'cairn:induced' } = {}) {
    const verdict = assessForInduction(contract);
    if (!verdict.admit) return { induced: false, ...verdict };

    const fp = skillFingerprint(contract.goal);
    const idx = await loadIndex();
    const existing = idx.skills[fp];

    // A repeat of a known task strengthens confidence rather than duplicating.
    if (existing) {
        existing.timesProven = (existing.timesProven || 1) + 1;
        existing.lastProvenAt = new Date().toISOString();
        // Keep the best grade ever achieved, not the most recent.
        if (gradeAtLeast(contract.verification.grade, existing.grade)) {
            existing.grade = contract.verification.grade;
            existing.artefact = contract.artefact;
        }
        await saveIndex(idx);
        return {
            induced: false,
            reason: REJECT.DUPLICATE,
            detail: `Already known; confidence raised to ${existing.timesProven} proven runs.`,
            skill: existing,
        };
    }

    const name = slug(contract.goal) || `skill-${fp}`;
    const record = {
        id: fp,
        name,
        goal: contract.goal,
        grade: contract.verification.grade,
        criteria: (contract.verification.checks || []).map((k) => ({ id: k.id, describe: k.describe })),
        artefact: contract.artefact,
        language: contract.language || 'unknown',
        author,
        inducedAt: new Date().toISOString(),
        lastProvenAt: new Date().toISOString(),
        timesProven: 1,
        timesReused: 0,
    };

    idx.skills[fp] = record;
    await saveIndex(idx);
    await fs.writeFile(path.join(SKILLS_DIR(), `${name}.md`), renderSkillMarkdown(record), 'utf8');

    return { induced: true, skill: record, detail: verdict.detail };
}

function slug(goal) {
    return String(goal || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60);
}

/**
 * Markdown, not JSON, so the skill is legible in Obsidian alongside the rest of
 * the vault — and correctable by a human who spots a mistake. A learning system
 * whose output cannot be inspected is one you have to take on faith.
 */
function renderSkillMarkdown(s) {
    return `---
title: ${s.name}
category: skills
source: induced
grade: ${s.grade}
times_proven: ${s.timesProven}
induced: ${s.inducedAt.slice(0, 10)}
tags:
  - skill
  - verified
---

# ${s.goal}

Induced automatically because this task completed at assurance grade **${s.grade}** with every acceptance criterion met. It is reusable, and re-verified each time it is used rather than assumed.

## Acceptance criteria

${s.criteria.map((c) => `- \`${c.id}\` — ${c.describe}`).join('\n') || '- (none recorded)'}

## Artefact

\`\`\`${s.language}
${s.artefact}
\`\`\`

## Provenance

- First proven: ${s.inducedAt}
- Last proven: ${s.lastProvenAt}
- Times proven: ${s.timesProven}
- Times reused: ${s.timesReused}
`;
}

/** Find a previously proven skill for a new goal. */
export async function findSkillForGoal(goal) {
    const idx = await loadIndex();
    return idx.skills[skillFingerprint(goal)] || null;
}

export async function recordReuse(id) {
    const idx = await loadIndex();
    if (!idx.skills[id]) return false;
    idx.skills[id].timesReused = (idx.skills[id].timesReused || 0) + 1;
    await saveIndex(idx);
    return true;
}

export async function listInducedSkills() {
    const idx = await loadIndex();
    return Object.values(idx.skills).sort((a, b) => (b.timesProven || 0) - (a.timesProven || 0));
}
