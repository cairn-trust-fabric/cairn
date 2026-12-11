/**
 * src/learning/outcomeSource.js
 * ------------------------------
 * What KIND of evidence an outcome observation is. Constants only — no imports,
 * deliberately.
 *
 * WHY THIS IS ITS OWN FILE
 * These belong semantically in outcomeRouting.js, and the first version put them
 * there. That module imports src/memory/db.js, which THROWS AT IMPORT TIME when
 * node:sqlite is unreachable — its own error text names a test runner's module
 * sandbox as a likely cause, and src/fleet/index.js lazy-loads outcomeRouting
 * inside a try/catch precisely so routing can degrade to heuristics instead of
 * taking the process down.
 *
 * A plain `import { SOURCE } from './outcomeRouting.js'` in the agent runner
 * would have undone that: an environment that merely cannot score models would
 * have been unable to load the agent path at all. A constant needed on a hot path
 * must not carry a database with it.
 *
 * outcomeRouting.js re-exports SOURCE, so existing importers are unaffected.
 *
 * ── WHY THE DISTINCTION EXISTS AT ALL ────────────────────────────────────────
 * Two different things about a model can honestly be called "success":
 *
 *   TURN_OUTCOME — the operator asked for a script and a verified script now
 *     exists. An OUTCOME, checked against the filesystem after the fact.
 *   AGENT_STEP   — the model drove a ReAct loop competently: parseable output,
 *     real tool names, terminated on purpose rather than being cut off. A PROCESS
 *     observation, and explicitly not a claim that the answer was correct.
 *
 * Averaged into one score they produce a number that measures neither. A model
 * emitting immaculate JSON while writing broken PowerShell would rank well, and
 * nothing on screen would say which half it earned.
 */

export const SOURCE = {
    TURN_OUTCOME: 'turn_outcome',
    AGENT_STEP: 'agent_step',
    /** Rows written before the distinction existed. Never assigned to new rows. */
    UNCLASSIFIED: 'unclassified',
};
