/**
 * src/learning/outcomeRouting.js
 * -------------------------------
 * Learning tier 2: choose models by MEASURED outcome, not by name.
 *
 * WHAT IT REPLACES
 * `getBestModelForCapability('coding')` picks by substring — a model with "coder" in its
 * name is assumed to be good at coding. That is a guess dressed as a decision. It
 * cannot tell a 1.5B "coder" from a 32B one, cannot notice that a model is failing
 * in practice, and never improves however much evidence accumulates.
 *
 * THE SIGNAL CAIRN ALREADY HAS
 * Every contract records an assurance grade. Every verification says which
 * acceptance criteria were met. Every span records latency. Nobody had to build a
 * dataset — the verification work produced one as a by-product, and it is a
 * genuinely rare one: outcomes labelled by whether the result was actually correct,
 * not by whether a human clicked thumbs-up.
 *
 * That is what makes this the honest version of "mixture of experts": routing
 * learned from measured competence, rather than an architecture claim.
 *
 * THE RULE THAT KEEPS IT SAFE
 * A model must have a MINIMUM number of observations before its score is trusted.
 * Without that, one lucky first run makes a model look perfect and it captures all
 * subsequent traffic — the classic exploration failure, where a system converges
 * confidently on something it has barely tested. Below the threshold, the existing
 * heuristic is used and clearly labelled as such.
 */

import { getDb, initDb } from '../memory/db.js';

/** Below this many observations a model's score is not evidence. */
export const MIN_OBSERVATIONS = 5;

/**
 * Where an observation came from. Defined in its own DB-free module so a hot path
 * can name a source without importing a database — see outcomeSource.js for the
 * full reasoning and for why the two kinds must never be averaged.
 *
 * Re-exported here because this is where callers expect to find it. `null` means
 * "all sources" and stays available deliberately, but a caller asking about a
 * specific competence should name it.
 */
export { SOURCE } from './outcomeSource.js';
import { SOURCE } from './outcomeSource.js';

/** Grades worth counting as success. Mirrors the induction bar deliberately. */
const SUCCESS_GRADES = new Set(['behaviour_checked', 'deterministic', 'idempotent']);

let _init = false;

export function initRouting() {
    if (_init) return;
    initDb();
    const db = getDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS model_outcomes (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        model         TEXT NOT NULL,
        capability    TEXT NOT NULL,
        grade         TEXT,
        succeeded     INTEGER NOT NULL,
        criteria_met  INTEGER NOT NULL DEFAULT 0,
        criteria_total INTEGER NOT NULL DEFAULT 0,
        duration_ms   INTEGER,
        recorded_at   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outcomes_model ON model_outcomes(model, capability);
    `);

    // Added after the table shipped, so it is an ALTER rather than part of the
    // CREATE — the same shape as ledgerStore's migration. Existing rows predate
    // the distinction and cannot be retro-classified: they are labelled
    // 'unclassified' rather than defaulted into a real source, because assigning
    // them to turn_outcome or agent_step would be a guess about how they were
    // produced, presented afterwards as a fact about their provenance.
    const cols = new Set(
        db
            .prepare('PRAGMA table_info(model_outcomes)')
            .all()
            .map((c) => c.name),
    );
    if (!cols.has('source')) {
        db.exec(`ALTER TABLE model_outcomes ADD COLUMN source TEXT NOT NULL DEFAULT 'unclassified';`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_outcomes_source ON model_outcomes(capability, source);`);

    _init = true;
}

/**
 * Record how a model actually performed. Called after verification, so
 * `succeeded` reflects whether the work was CORRECT — not whether the call
 * returned without an exception.
 */
export function recordOutcome({
    model,
    capability,
    grade = null,
    criteriaMet = 0,
    criteriaTotal = 0,
    durationMs = null,
    source = 'unclassified',
} = {}) {
    if (!model || !capability) return false;
    initRouting();

    // Acceptance criteria are the most direct evidence available: they were written
    // for this specific goal and checked against reality. The assurance grade is a
    // coarser, general-purpose signal, so it is used only when no criteria were
    // evaluated. Preferring the grade would let a contract that met every criterion
    // be logged as a failure merely because it was never sandboxed.
    const succeeded =
        criteriaTotal > 0
            ? criteriaMet === criteriaTotal
                ? 1
                : 0
            : grade && SUCCESS_GRADES.has(grade)
              ? 1
              : 0;

    getDb()
        .prepare(
            `INSERT INTO model_outcomes (model, capability, grade, succeeded, criteria_met, criteria_total, duration_ms, recorded_at, source)
             VALUES (?,?,?,?,?,?,?,?,?)`,
        )
        .run(
            model,
            capability,
            grade,
            succeeded,
            criteriaMet,
            criteriaTotal,
            durationMs,
            new Date().toISOString(),
            source || 'unclassified',
        );
    return true;
}

/**
 * Score = success rate, penalised for slowness only as a tie-breaker.
 *
 * Correctness dominates deliberately. A fast model that produces wrong answers is
 * worse than a slow one that produces right answers, and a score that traded the
 * two off evenly would quietly prefer the former.
 */
export function scoreModels(capability, { source = null } = {}) {
    initRouting();
    const rows = source
        ? getDb()
              .prepare(
                  `SELECT model,
                    COUNT(*)                    AS observations,
                    AVG(succeeded)              AS success_rate,
                    AVG(COALESCE(duration_ms,0)) AS avg_ms
             FROM model_outcomes
             WHERE capability = ? AND source = ?
             GROUP BY model`,
              )
              .all(capability, source)
        : getDb()
              .prepare(
                  `SELECT model,
                    COUNT(*)                    AS observations,
                    AVG(succeeded)              AS success_rate,
                    AVG(COALESCE(duration_ms,0)) AS avg_ms
             FROM model_outcomes
             WHERE capability = ?
             GROUP BY model`,
              )
              .all(capability);

    const maxMs = Math.max(1, ...rows.map((r) => r.avg_ms || 0));

    return rows
        .map((r) => ({
            model: r.model,
            observations: r.observations,
            successRate: Number(r.success_rate) || 0,
            avgMs: Math.round(r.avg_ms || 0),
            trusted: r.observations >= MIN_OBSERVATIONS,
            // 90/10 split: latency breaks ties between models of similar accuracy
            // and nothing more.
            score: 0.9 * (Number(r.success_rate) || 0) + 0.1 * (1 - (r.avg_ms || 0) / maxMs),
        }))
        .sort((a, b) => b.score - a.score);
}

/**
 * Pick a model for a capability.
 *
 * Returns the heuristic choice with `basis: 'heuristic'` whenever the evidence is
 * insufficient — the caller can then say honestly WHY a model was chosen, which is
 * the same disclosure discipline applied everywhere else in this codebase.
 *
 * The reason names WHAT was measured, not just how much of it. "83% verified
 * success" reads as a statement about answers being right; when the evidence is
 * agent-step process quality it is a statement about the model driving a loop
 * competently, and those are not interchangeable. A reason that omits the
 * distinction is accurate about the arithmetic and misleading about the claim.
 *
 * @param {string} capability
 * @param {function} heuristicFn  existing getBestModelForCapability, used as the fallback
 * @param {string[]} available    models currently installed
 * @param {{source?: string|null}} opts  which body of evidence to score on
 */
export function selectModel(capability, heuristicFn, available = [], { source = null } = {}) {
    const fallback = () => ({
        model: heuristicFn(capability),
        basis: 'heuristic',
        reason: 'Not enough verified outcomes yet to choose on measured performance; using name/role heuristics.',
    });

    let scored;
    try {
        scored = scoreModels(capability, { source });
    } catch {
        return fallback();
    }

    const usable = scored.filter((s) => s.trusted && (available.length === 0 || available.includes(s.model)));
    if (usable.length === 0) return fallback();

    const best = usable[0];
    const measures = describeSource(source);

    // If the evidence says the heuristic choice is as good, keep it — churning
    // models for a statistically meaningless difference is not an improvement.
    const heuristicChoice = heuristicFn(capability);
    const heuristicScore = usable.find((s) => s.model === heuristicChoice);
    if (heuristicScore && best.score - heuristicScore.score < 0.05) {
        return {
            model: heuristicChoice,
            basis: 'measured',
            reason: `Kept ${heuristicChoice}: ${Math.round(heuristicScore.successRate * 100)}% ${measures} over ${heuristicScore.observations} runs, statistically indistinguishable from the alternatives.`,
        };
    }

    return {
        model: best.model,
        basis: 'measured',
        reason: `Chose ${best.model} for ${capability}: ${Math.round(best.successRate * 100)}% ${measures} over ${best.observations} runs (${best.avgMs}ms average).`,
    };
}

/**
 * Name what a success rate is a rate OF.
 *
 * Kept as a table rather than interpolating the raw source key, because
 * "83% agent_step" tells an operator nothing and "83% verified success" — the
 * original wording, now used only where it is true — actively misdescribes
 * process observations as correctness.
 */
function describeSource(source) {
    if (source === SOURCE.TURN_OUTCOME) return 'of turns produced the outcome that was asked for';
    if (source === SOURCE.AGENT_STEP)
        return 'of agent steps ran the loop cleanly (not a claim about answer quality)';
    if (!source) return 'success across all recorded evidence types';
    return `success recorded under '${source}'`;
}

/**
 * Operator view: what the evidence actually says, including what is untrusted.
 *
 * Reported per capability AND per source. A single merged row per model would
 * average turn outcomes with agent-step process quality and print one percentage
 * — which is the number nobody should act on, presented as the only number
 * available. `measures` states what each rate is a rate of, in the same sentence
 * as the rate, because a legend somewhere else is a legend nobody reads.
 */
export function routingReport() {
    initRouting();
    const pairs = getDb()
        .prepare('SELECT DISTINCT capability, source FROM model_outcomes ORDER BY capability, source')
        .all();

    const out = {};
    for (const { capability: c, source } of pairs) {
        const key = `${c} (${source})`;
        out[key] = scoreModels(c, { source }).map((s) => ({
            model: s.model,
            capability: c,
            source,
            measures: describeSource(source),
            verifiedSuccess: `${Math.round(s.successRate * 100)}%`,
            observations: s.observations,
            avgMs: s.avgMs,
            trusted: s.trusted,
            note: s.trusted
                ? null
                : `Needs ${MIN_OBSERVATIONS - s.observations} more run(s) before this score is used.`,
        }));
    }
    return out;
}
