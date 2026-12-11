// src/orchestrator/requestIntent.js
//
// What is the operator actually asking for? One definition.
//
// WHY THIS FILE EXISTS
// The same question — "does this request imply creating a script?" — was being
// answered by FIVE separate regexes: two routing self-corrections in
// orchestrator/index.js, a third in the same file, and `deriveExpectedOutcomes` in
// outcomeAssertion.js. They had already drifted: one omitted `automate`, so
// "automate my backups" implied a script to the outcome assertion and did not imply
// one to the router that had to act on it.
//
// That is the shape this codebase keeps paying for. `detectLanguage` existed twice
// and the wrong copy was on the operator's path. `populateRoleControls` existed
// twice and only one appended the cloud optgroup. A decision made in two places is a
// decision that will eventually be made two ways, and the disagreement is invisible
// because each copy looks correct on its own.
//
// So: routing and the outcome assertion now agree BY CONSTRUCTION. If the assertion
// will judge a turn on whether a script exists, the router is deciding from the
// same reading of the request that the judgement will use.
//
// PURE, and no I/O, so both callers can use it before anything happens and it can be
// tested on its own.

/** Verbs that ask for something to be brought into existence. */
const CREATE_VERB = /\b(create|build|write|make|generate|set ?up|develop|automate)\b/;

/** Nouns for the thing being created. */
const SCRIPT_NOUN = /\b(script|automation|tool|program|utility|job)\b/;

/**
 * Phrases that mean "and keep doing it".
 *
 * This is the signal routing rule 8 turns on: a sampler started as a daemon runs
 * exactly once and monitors nothing, while looking like setup succeeded.
 */
// `every` takes a UNIT as well as a number. The inherited pattern was `every \d+`,
// which does not match "every hour" at all — the observed request only registered as
// recurring because it also contained "monitor". "Run the backup every hour" would
// have been read as a one-off, which is the mistake routing rule 8 exists to prevent,
// arriving through the detector rather than the router.
const RECURRING_INTENT =
    /\b(monitor|watch|alert me|notify me|continuous|continuously|ongoing|every\s+(\d+|hour|day|minute|week|month|morning|evening|night)|each\s+(hour|day|minute|week|month|morning)|hourly|daily|weekly|nightly|periodically|schedule|recurring|keep an eye|in the background)\b/;

/** The operator asked for execution or verification specifically. */
const SANDBOX_INTENT =
    /\b(verify|verified|sandbox|sandbox.execut|in docker|via docker|docker.execut|run it|execute it)\b/;

/**
 * Is this a question about CAIRN'S OWN configuration and state?
 *
 * ── THE TURN THIS WAS WRITTEN FOR ───────────────────────────────────────────
 * "Which model is currently assigned to the BEACON pillar?" answered correctly at
 * 13:19 on 2026-08-30 and, at 14:02 — same build, same question — answered
 * "I don't have any record of which model is assigned to the BEACON pillar."
 * The second time it routed to `search_memory` rather than `cairn_status`.
 *
 * Routing rule SELF-ADMINISTRATION already says these MUST route to `cairn_status`
 * and NEVER be answered from model knowledge. The rule is correct and the router
 * followed it once out of twice, which is the same lesson §75.4 records for the
 * withheld action enum: **a rule the model may weigh is not a control.** When it
 * misses, CAIRN hands back exactly the answer the bare model gives — "I don't have
 * that information" — which is the entire failure this work exists to remove.
 *
 * ── DELIBERATELY NARROW ─────────────────────────────────────────────────────
 * Only unambiguous CAIRN vocabulary counts. `forge`, `path` and `compass` are
 * ordinary English words and pillar names both; "forge a plan" must not become a
 * status query. `pillar` is the word that actually disambiguates them, and it is
 * present in every real phrasing of the question — "the BEACON pillar", "which
 * pillars have a model".
 *
 * The cost of missing one is that the turn behaves as it does today. The cost of a
 * false positive is answering a general question with a status report, so the
 * asymmetry points the same way it does for the read/write axis.
 */
const SELF_ADMIN_SUBJECT =
    /\b(cairn|pillars?|entitlements?|licen[cs]es?|edition|the fleet|fleet assessment|decision ledger|governance gate)\b/;

// ── THE READ/WRITE AXIS ─────────────────────────────────────────────────────
//
// WHY THIS IS HERE AND NOT A BLOCKLIST AT THE GATE
// On 2026-08-29 "Which model is currently assigned to the BEACON pillar?" routed to
// `get_skill`, found no skill called BEACON, and then routed to `save_skill` and
// CREATED one. The file is in the packaged vault. The governance gate cleared it
// because `save_skill` is low-risk, which it is — nothing anywhere between the
// router and the vault asked whether a QUESTION should be able to WRITE.
//
// The tempting fix is a bigger blocklist, and it is the wrong one: it is per-tool,
// unbounded, and whoever adds tool sixty-eight has no reason to know. The missing
// idea is one bit about the TURN — did the operator ask to be told something, or to
// have something changed — checked against what the tool declares it does. That bit
// belongs here, beside the other four, for the same reason they are here: a decision
// made in two places is a decision that will eventually be made two ways.

/**
 * Conversational lead-in that carries no intent of its own.
 *
 * Stripped before the opener is tested, because "hey CAIRN, what edition am I
 * running" is the same request as "what edition am I running" and an anchored
 * pattern would otherwise see only the greeting.
 */
const LEADING_FILLER =
    /^(?:\s*(?:hey|hi|hello|ok|okay|so|now|also|and|but|please|cairn|quick question|question)[\s,:—-]*)+/;

/**
 * The operator is asking to be TOLD something — ANCHORED AT THE START.
 *
 * ── WHY ANCHORED, WHICH IS THE WHOLE DESIGN ─────────────────────────────────
 * The first draft of this matched the auxiliaries anywhere in the message, and
 * "My name is John and I love basketball" came back as a question — because of the
 * `is` in "name is John". That is the memory-write example straight out of the
 * router prompt, and reading it as a read-only turn would have made this guard
 * REFUSE the write the operator explicitly asked for. A guard that blocks correct
 * behaviour is worse than the defect it was written for, and this one would have
 * shipped looking right: every observed failure still classified correctly.
 *
 * English marks a question by INVERSION, at the front. `is` leading a sentence is
 * interrogative; `is` in the middle is a copula. So auxiliaries count only in first
 * position, and a question mark anywhere is accepted as the other honest signal.
 *
 * `check` and `open` are deliberately ABSENT. "Check this licence file" is a read to
 * a human and reaches `activate_licence`, which writes unless `validateOnly` is set —
 * so admitting it here would turn a legitimate request into a refusal. Leaving it out
 * costs nothing: the guard simply does not fire and the turn behaves as it does today.
 *
 * A bare `remind me` was here and was narrowed. "Remind me what my codename is" is a
 * read; "remind me to call the dentist" is a todo write. The opener admits only the
 * interrogative form, and `remind me to` is in MUTATION_VERB as well — belt and
 * braces, because this pair is one word apart and gets the two answers backwards.
 */
const REPORT_OPENER =
    /^(?:what|which|who|whom|whose|when|where|why|how|is|are|was|were|do|does|did|can|could|should|would|will|am|have|has|any|tell me|tell us|show me|show us|list|report|describe|explain|display|summaris|summariz|give me|read|view|remind me (?:what|when|who|which|where|why|how))\b/;

/**
 * Verbs that ask for the world to be different afterwards.
 *
 * ONE of these anywhere in the operator's message is enough to disarm the read-only
 * reading entirely. That asymmetry is deliberate and is the conservative direction:
 * a missed write-intent costs nothing (the guard simply does not fire and the turn
 * proceeds exactly as it does today), while a FALSE read-only reading would refuse a
 * write the operator actually asked for. "Show me my todos and add one for the
 * dentist" is a write, and it must read as one.
 *
 * `run`, `execute` and `start` are here because they ask for something to HAPPEN.
 * A turn that asks CAIRN to run something is not a turn that only reads state, even
 * when the operator phrased it as a question.
 */
const MUTATION_VERB =
    /\b(remember|memoris|memoriz|save|store|persist|record|write|creat|make|build|generat|add|append|insert|put|jot|note down|log it|track|set|change|updat|modify|edit|rename|delete|remov|drop|clear|reset|move|copy|install|uninstall|schedul|automat|book|order|buy|cancel|subscrib|sign up|send|email|post|publish|share|upload|download|draft|compose|reply|remind me to|run|execut|start|stop|kill|launch|restart|enabl|disabl|configur|activat|apply|fix|clean|organis|organiz|sort out|back ?up)\b/;

/**
 * Read the request once, from BOTH the operator's words and the routing plan's
 * instruction.
 *
 * Both, deliberately. The instruction is a model's paraphrase and can drop the part
 * that matters — that is why #ensureRequestedArtifact regenerates from the
 * operator's own words. But the instruction sometimes carries detail the raw message
 * only implied, so neither alone is sufficient and the union is what each caller
 * was already computing by hand.
 *
 * @param {string} userMessage   the operator's own words
 * @param {string} instruction   the routing plan's instruction, if any
 */
export function deriveRequestIntent(userMessage, instruction = '') {
    const msg = String(userMessage || '').toLowerCase();
    const instr = String(instruction || '').toLowerCase();
    const combined = `${msg} ${instr}`;

    return {
        createIntent: CREATE_VERB.test(combined),
        scriptNoun: SCRIPT_NOUN.test(combined),
        recurringIntent: RECURRING_INTENT.test(combined),
        sandboxIntent: SANDBOX_INTENT.test(combined),

        // ── READ FROM `msg` ALONE, NOT FROM `combined` ───────────────────────
        // Every field above reads the union of the operator's words and the routing
        // plan's instruction, because the instruction sometimes carries detail the
        // raw message only implied. This one must NOT, and the asymmetry is the
        // whole point of the field.
        //
        // The instruction is the ROUTER'S PARAPHRASE, and the router is the thing
        // being checked. On the turn this was written for, "Which model is currently
        // assigned to the BEACON pillar?" arrived at the vault as an instruction to
        // save a skill. Reading the instruction here would let the router's own
        // mistake supply the mutation verb that dissolves the check — a guard whose
        // input is the output of the thing it guards is not a guard.
        // ── SELF-ADMINISTRATION, FROM THE OPERATOR'S WORDS ONLY ──────────────
        // Same reasoning as readOnlyIntent below: this decides whether the router's
        // choice is overridden, so reading the router's own paraphrase here would
        // let its mistake dissolve the check.
        selfAdminIntent: SELF_ADMIN_SUBJECT.test(msg),

        readOnlyIntent:
            (REPORT_OPENER.test(msg.replace(LEADING_FILLER, '')) || msg.includes('?')) &&
            !MUTATION_VERB.test(msg),

        /** The request asks for a script to be brought into existence. */
        get impliesNewScript() {
            return this.createIntent && this.scriptNoun;
        },
    };
}
