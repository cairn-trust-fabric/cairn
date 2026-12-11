/**
 * lens.js
 * -------
 * CAIRN Memory Lens — intent-based layer selection.
 *
 * Rather than blindly concatenating all memory layers into every prompt,
 * the Lens classifies the incoming message intent and selects only the
 * layers that are relevant for that type of reasoning.
 *
 * This prevents context dilution and reduces token usage significantly.
 *
 * Intent profiles:
 * code_task      → Working + recent Episodes + Graph (project relationships)
 * architecture   → Episodic + Semantic Knowledge + Graph
 * user_pref      → Core Identity + relevant Episodes
 * recall         → Episodic (deep) + Graph traversal + optional Vectors
 * general        → Core Identity + Working + Episodes + Knowledge
 *
 * Classification strategy:
 *   1. Lightweight keyword/regex heuristics (instant, no model call)
 *   2. Falls back to 'general' if ambiguous (conservative, never wrong)
 *
 * The lens profile is a set of boolean flags consumed by HybridMemory.
 */

// ── Lens Profile Definitions ──────────────────────────────────────────────────

/** @typedef {{ identity: boolean, working: boolean, episodes: boolean, knowledge: boolean, graph: boolean, vectors: boolean }} LensProfile */

/** @type {Record<string, LensProfile>} */
export const LENS_PROFILES = {
    code_task: {
        identity: false,
        working: true,
        episodes: true,
        knowledge: false,
        graph: true,
        vectors: false,
    },
    architecture: {
        identity: false,
        working: false,
        episodes: true,
        knowledge: true,
        graph: true,
        vectors: false,
    },
    user_pref: {
        identity: true,
        working: false,
        episodes: true,
        knowledge: false,
        graph: false,
        vectors: false,
    },
    recall: {
        identity: false,
        working: false,
        episodes: true,
        // true since 2.10.15. "What did we decide" is the question a compiled
        // note answers, and this lens never read notes, so the memory compiler's
        // output reached every lens except the one it was for. Notes arrive
        // after the episodes, labelled as summaries (semantic.js), and do not
        // count toward the vector fallback below (HybridMemory.getContext).
        knowledge: true,
        graph: true,
        vectors: true,
    },
    general: {
        identity: true,
        working: true,
        episodes: true,
        knowledge: true,
        graph: false,
        vectors: false,
    },
};

// ── Heuristic Classifiers ─────────────────────────────────────────────────────

const CODE_PATTERNS = [
    /\b(write|create|fix|debug|implement|refactor|run|execute|script|function|class|module|code|bug|error|exception|test)\b/i,
    /\b(javascript|python|powershell|typescript|sql|bash|node|npm)\b/i,
    /```|\bdef \b|\bfunction \b|\bconst \b|\bimport \b/,
];

const ARCHITECTURE_PATTERNS = [
    /\b(architecture|design|system|structure|plan|approach|strategy|pattern|schema|database|model|layer|component|interface|api)\b/i,
    /\b(how (does|should|would)|what (is|are) the best|should we|would you recommend)\b/i,
];

const USER_PREF_PATTERNS = [
    /\b(prefer|like|dislike|want|need|feel|opinion|favourite|always|never|usually|my )\b/i,
    /\b(remember (that )?I|I (am|use|prefer|work|live)|my (name|setup|machine|workflow))\b/i,
];

const RECALL_PATTERNS = [
    /\b(what (did|have) (we|I)|when did|do you remember|last time|previously|before|history|recall|remember when|what happened)\b/i,
    /\b(yesterday|last week|earlier|before|ago)\b/i,
];

/**
 * Classifies the intent of a message using heuristics.
 * Returns one of: 'code_task' | 'architecture' | 'user_pref' | 'recall' | 'general'
 *
 * @param {string} message
 * @returns {string} intent key
 */
export function classifyIntent(message) {
    if (!message || !message.trim()) return 'general';

    const text = message.trim();

    // Ordered by specificity — first match wins
    if (RECALL_PATTERNS.some((p) => p.test(text))) return 'recall';
    if (USER_PREF_PATTERNS.some((p) => p.test(text))) return 'user_pref';
    if (CODE_PATTERNS.some((p) => p.test(text))) return 'code_task';
    if (ARCHITECTURE_PATTERNS.some((p) => p.test(text))) return 'architecture';

    return 'general';
}

/**
 * Returns the lens profile for a given intent key.
 * @param {string} intent
 * @returns {LensProfile}
 */
export function getLensProfile(intent) {
    return LENS_PROFILES[intent] ?? LENS_PROFILES.general;
}

/**
 * Convenience: classify a message and return its profile in one call.
 * @param {string} lastUserMessage
 * @returns {{ intent: string, profile: LensProfile }}
 */
export function resolveLens(lastUserMessage) {
    const intent = classifyIntent(lastUserMessage);
    const profile = getLensProfile(intent);
    return { intent, profile };
}
