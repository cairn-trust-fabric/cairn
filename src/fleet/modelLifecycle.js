// src/fleet/modelLifecycle.js
//
// A model the operator chose has been retired by its provider.
//
// ── THE TURN THIS WAS WRITTEN FOR ───────────────────────────────────────────
// 2026-08-31, the first live test of a frontier-backed BEACON:
//
//     [GoogleGenerativeAI Error]: ... [404 Not Found] This model
//     models/gemini-2.5-flash is no longer available to new users. Please update
//     your code to use models/gemini-3.6-flash for the latest features...
//
// CAIRN did the right thing with it — audited the failure and answered locally —
// and then did nothing else. The operator's fleet config still named a model that
// no longer exists, every subsequent turn would pay the same round trip to be told
// the same thing, and the settings panel went on displaying the assignment as
// though it were live. A pillar silently degraded to local, permanently, and the
// only trace was one line in an audit log.
//
// Frontier providers retire models on a schedule measured in months. Any product
// that lets an operator pin one has signed up to handle this, and handling it is
// not optional once the pin is a paid dependency.
//
// ── WHY THE SUCCESSOR IS READ FROM THE PROVIDER, NOT FROM A TABLE ───────────
// The obvious design is a map of retired models to their replacements. It would be
// wrong within a quarter, and wrong silently: a stale table names a successor that
// has itself been retired, and CAIRN would be confidently redirecting an operator
// to a second dead model.
//
// The provider states the successor IN THE ERROR — that is the whole point of a
// deprecation message — so that is what is read. When they do not name one, CAIRN
// says the model is retired and does not guess at what to use instead. An absent
// recommendation is reported as absent, which is the same rule the assurance ladder
// and the cost disclosure both follow.
//
// ── AND IT NEVER SWAPS ON ITS OWN ───────────────────────────────────────────
// Changing which model answers is precisely the decision this product exists to
// keep visible and with the operator. A silent auto-upgrade would move a pillar to
// a different model, at a different price, with different behaviour, and the
// operator would learn about it from an invoice — which is the failure the cost
// disclosure was built to prevent, arriving through the fleet.
//
// So: detect, record, surface, and offer. The swap is one click and it is theirs.

/**
 * Does this provider error mean the model is gone, rather than that the call
 * failed?
 *
 * Deliberately narrow. A 429, a timeout, a safety block and a bad API key are all
 * ordinary failures that must NOT mark a model retired — doing so would tell an
 * operator to abandon a perfectly good assignment because their network blipped.
 */
const RETIREMENT_SIGNS =
    /no longer available|is deprecated|has been deprecated|has been retired|is retired|no longer supported|has been discontinued|model not found|is not found/i;

/**
 * The successor, when the provider names one.
 *
 * Gemini says "Please update your code to use models/gemini-3.6-flash"; OpenAI and
 * Anthropic phrase it differently but all of them put the replacement after some
 * form of "use". The `models/` prefix is stripped because that is an API path
 * segment, not a model name an operator would type into the settings panel.
 */
const SUCCESSOR =
    /\buse\s+(?:the\s+)?(?:model\s+)?["'`]?(?:models\/)?([A-Za-z0-9][A-Za-z0-9._:-]{2,})["'`]?/i;

/**
 * Does the captured token actually look like a model identifier?
 *
 * Found by this module's own test: "Please use the newer endpoint instead" yielded
 * `newer` as the recommended successor. A stopword list is not enough — the next
 * deprecation notice will use a different adjective — so the rule is positive:
 * a provider's model id carries a VERSION. `gemini-3.6-flash`, `gpt-4o`,
 * `claude-3-5-sonnet-20241022` all contain a digit or a separator; ordinary English
 * words in a sentence do not.
 *
 * Rejecting is the safe direction. "No replacement named" is a true statement that
 * costs the operator one lookup; a confidently suggested `newer` is a wrong one
 * they might act on.
 */
const LOOKS_LIKE_MODEL_ID = (t) => /\d/.test(t) || /[-.:]/.test(t);

/**
 * Read a provider error for a lifecycle verdict.
 *
 * @returns {{retired: boolean, successor: string|null, detail: string}}
 */
export function readLifecycleSignal(errorMessage) {
    const msg = String(errorMessage || '');
    if (!RETIREMENT_SIGNS.test(msg)) return { retired: false, successor: null, detail: '' };

    let successor = null;
    const m = msg.match(SUCCESSOR);
    if (m && m[1]) {
        const candidate = m[1].replace(/[.,;:]+$/, '');
        if (LOOKS_LIKE_MODEL_ID(candidate)) successor = candidate;
    }

    // The provider's own sentence, trimmed to the part that carries the verdict.
    // Reproduced rather than paraphrased: an operator deciding whether to change a
    // paid assignment should read what the provider actually said, and a summary
    // written here would be one more thing that can drift from the truth.
    const detail = msg.replace(/^\s*\[[^\]]+\]:?\s*/, '').slice(0, 400);

    return { retired: true, successor, detail };
}

/**
 * What the operator is told, and what they are offered.
 *
 * Returns null when the model is fine, so a caller can append the result
 * unconditionally without deciding anything.
 */
export function describeRetirement({ provider, model, pillar, signal }) {
    if (!signal?.retired) return null;

    const where = pillar ? `${String(pillar).toUpperCase()} is assigned to ` : '';
    const head = `${where}${provider}:${model}, and ${provider} reports that this model has been retired.`;

    const next = signal.successor
        ? `${provider} names ${signal.successor} as its replacement. CAIRN has NOT switched to it — ` +
          `which model answers is your decision, and it changes both behaviour and price.`
        : `${provider} did not name a replacement, so CAIRN is not suggesting one. ` +
          `Choose a current model in Settings.`;

    return {
        headline: head,
        recommendation: next,
        successor: signal.successor,
        // What the provider said, verbatim, so the operator is not deciding from
        // CAIRN's paraphrase of someone else's deprecation notice.
        providerSaid: signal.detail,
    };
}
