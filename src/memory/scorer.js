/**
 * scorer.js
 * ---------
 * Pure memory scoring and decay functions.
 * No I/O, no side-effects — can be unit tested in isolation.
 *
 * Scoring model:
 * final_score = importance × recency_score × confidence × log(1 + frequency)
 *
 * - importance    : integer 1–10 (set by agent or user at recording time)
 * - recency_score : pre-computed in DB (decays exponentially via decayRecencyScores())
 * - confidence    : 0.0–1.0 (how certain the agent was when recording)
 * - frequency     : reinforcement counter (incremented on access)
 */

/** Half-life for recency decay in days. After this many days, score halves. */
export const RECENCY_HALF_LIFE_DAYS = 45;

/** Minimum recency floor — very old memories never score exactly zero. */
export const RECENCY_FLOOR = 0.1;

/**
 * Computes the recency component for a given episode date.
 * Used client-side when real-time scoring is needed without waiting for
 * the nightly decay job.
 *
 * @param {string} dateIso - ISO-8601 date string
 * @returns {number} 0.1 to 1.0
 */
export function computeRecency(dateIso) {
    const ageDays = (Date.now() - new Date(dateIso).getTime()) / (1000 * 60 * 60 * 24);
    // 2^(-age/halfLife): a half-life, as the constant says. This was
    // exp(-age/45), which is 0.37 at 45 days, not 0.5; nothing noticed because
    // the stored score it mirrors had never been decayed (the compiler that
    // decays it had no caller until 2.10.15). db.js decayRecencyScores agrees.
    return Math.max(RECENCY_FLOOR, Math.pow(2, -ageDays / RECENCY_HALF_LIFE_DAYS));
}

/**
 * Computes the final composite score for an episode row.
 * Expects the episode object as returned from db.js queries.
 *
 * @param {object} episode
 * @returns {number}
 */
export function computeScore(episode) {
    const importance = Math.max(1, Math.min(10, episode.importance ?? 5));
    const recency = episode.recency_score ?? computeRecency(episode.date);
    const confidence = Math.max(0, Math.min(1, episode.confidence ?? 1.0));
    const frequency = Math.max(1, episode.frequency ?? 1);
    return importance * recency * confidence * Math.log1p(frequency);
}

/**
 * Ranks an array of episode rows by computed score, descending.
 * Optionally blends an FTS rank (lower = better in SQLite FTS5) into the score.
 *
 * @param {object[]} episodes - rows from searchEpisodesFTS()
 * @param {object} options
 * @param {number} options.ftsWeight  - weight for FTS rank contribution (0–1), default 0.3
 * @returns {object[]} episodes with added `score` field, sorted descending
 */
export function rankEpisodes(episodes, { ftsWeight = 0.3 } = {}) {
    if (!episodes || episodes.length === 0) return [];

    // Normalise FTS ranks (rank is negative in FTS5 — more negative = better match)
    const ftsRanks = episodes.map((e) => e.fts_rank ?? 0);
    const minRank = Math.min(...ftsRanks);
    const maxRank = Math.max(...ftsRanks);
    const rankRange = maxRank - minRank || 1;

    return episodes
        .map((episode) => {
            const baseScore = computeScore(episode);
            // Normalise FTS rank to 0–1 (lower rank = higher relevance = higher normalised value)
            const normFts = (maxRank - (episode.fts_rank ?? 0)) / rankRange;
            const blended = baseScore * (1 - ftsWeight) + normFts * ftsWeight * 10;
            return { ...episode, score: blended };
        })
        .sort((a, b) => b.score - a.score);
}

/**
 * Ranks knowledge notes by FTS rank only (no temporal component for knowledge).
 *
 * @param {object[]} notes - rows from searchKnowledgeFTS()
 * @returns {object[]} sorted descending by relevance
 */
export function rankKnowledgeNotes(notes) {
    if (!notes || notes.length === 0) return [];
    return [...notes].sort((a, b) => (a.fts_rank ?? 0) - (b.fts_rank ?? 0));
}

/**
 * Filters episodes below a minimum score threshold.
 * Useful for dropping low-signal results before prompt injection.
 *
 * @param {object[]} scoredEpisodes - already ranked by rankEpisodes()
 * @param {number} minScore       - default 0.5
 * @returns {object[]}
 */
export function filterByScore(scoredEpisodes, minScore = 0.5) {
    return scoredEpisodes.filter((e) => e.score >= minScore);
}
