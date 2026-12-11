// src/orchestrator/recencyGuard.js
//
// Did this answer state a fact that changes over time, without looking it up?
//
// THE OBSERVED FAILURE, 2026-08-11
// Asked "Research what the latest stable Python release is, then write me a short
// summary of what changed in it", CAIRN replied:
//
//     "As of my last update, the latest stable version of Python is 3.10.6."
//
// It searched nothing. Its own system prompt carries an ANTI-HALLUCINATION
// PROTOCOL forbidding exactly this — "you MUST NOT answer from your internal
// knowledge... you must state that you cannot provide a definitive answer without
// searching the web". The model even narrated the failure first ("there was an
// oversight, as I did not provide information about the latest stable Python
// release") and then did the forbidden thing anyway.
//
// WHY A PROMPT WAS NEVER GOING TO BE ENOUGH
// A prompt instruction is a request the model honours most of the time, which is
// the worst outcome available: the operator keeps having to notice, and each time
// costs a round trip to establish that nothing is actually broken. This codebase
// has already drawn that conclusion twice — `stripBoldMarkers` enforces house
// style at the exit rather than asking for it, and `scriptedCommands` answers the
// phrases CAIRN prints rather than hoping a model routes them. Same reasoning: if
// the product promises something about its own output, inference is not an
// acceptable way to keep the promise.
//
// WHAT THIS MODULE IS AND IS NOT
// It is a DETECTOR only — pure, no I/O — so the policy it triggers lives at the
// orchestrator's single exit point and the detection can be tested on its own.
//
// It does not judge whether a claim is TRUE. It cannot: that is what the search is
// for. It answers a narrower and entirely checkable question — did the answer
// assert something time-sensitive while nothing looked anything up?
//
// PRECISION OVER RECALL, DELIBERATELY
// A false positive costs a search, a model call and real cloud spend on a turn
// that was fine. So the bar is two independent shapes, and a bare version number
// is not one of them: "install pandas 2.1.0" is a perfectly good unsourced
// sentence. Code blocks are excluded entirely — a snippet pinning a version is
// evidence, not a claim about the world.

/** Fenced code is evidence, not assertion. Pinned versions inside it are fine. */
function stripFences(text) {
    return String(text || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`\n]*`/g, ' ');
}

/**
 * The model announcing it is answering from memory. The highest-precision signal
 * available, because it is not an inference about the content — it is the model
 * saying so in words.
 */
const CUTOFF_PHRASES = [
    /\bas of my (?:last |latest |most recent )?(?:update|training|knowledge)\b/i,
    /\bas of my (?:knowledge )?cut[- ]?off\b/i,
    /\bmy (?:training data|knowledge base) (?:only )?(?:goes|extends|includes|covers)\b/i,
    /\bat the time of my (?:last )?(?:update|training)\b/i,
    /\bI (?:do not|don't) have (?:access to )?(?:real[- ]time|up[- ]to[- ]date|current) (?:data|information)\b/i,
];

/**
 * Sentence boundary: a .!? followed by whitespace, so "3.10.6" stays whole.
 *
 * One definition, used by both the same-sentence check and the evidence quoter. Two
 * copies drifted apart within minutes of being written — the quoter split on the
 * nearest '.' and produced "the latest stable version of Python is 3.", cut
 * mid-version. The evidence string justifies an extra paid round trip to the
 * operator, so a mangled quote undermines the explanation it exists to give.
 */
const SENTENCE_SPLIT = /(?<=[.!?])\s+|\n+/;

/** Words that claim currency — the assertion is that this is the state NOW. */
const RECENCY_CLAIM = /\b(?:latest|newest|current|most recent|as of today|right now|at present)\b/i;

/** A specific value the claim resolves to: a version, a year, or a month-year. */
const SPECIFIC_VALUE =
    /\b\d+\.\d+(?:\.\d+)?\b|\b(?:19|20)\d{2}\b|\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+(?:19|20)?\d{2}\b/i;

/**
 * @param {string} text            the answer as it would be shown
 * @param {string[]} retrievals    retrieval tools that actually ran this turn
 * @returns {{grounded: boolean, needsGrounding: boolean, basis: string|null, evidence: string|null}}
 */
export function assessRecency(text, retrievals = []) {
    // A live retrieval ran, so whatever the answer says, it is not unsourced. This
    // check is about missing grounding, not about correctness — an answer that
    // searched and still got it wrong is a different problem and not this one's.
    if (Array.isArray(retrievals) && retrievals.length > 0) {
        return {
            grounded: true,
            needsGrounding: false,
            basis: `retrieval ran this turn (${retrievals.join(', ')})`,
            evidence: null,
        };
    }

    const prose = stripFences(text);
    if (!prose.trim()) {
        return { grounded: false, needsGrounding: false, basis: null, evidence: null };
    }

    for (const re of CUTOFF_PHRASES) {
        const m = re.exec(prose);
        if (m) {
            return {
                grounded: false,
                needsGrounding: true,
                basis: "the answer states it came from the model's training data rather than a lookup",
                evidence: sentenceAround(prose, m.index),
            };
        }
    }

    // Both shapes must occur in the SAME sentence. Across a whole answer they
    // co-occur constantly by chance — "the latest results" three paragraphs from
    // "port 8080" is not a recency claim, and treating it as one would fire a
    // paid search on a large share of ordinary turns.
    for (const sentence of prose.split(SENTENCE_SPLIT)) {
        if (RECENCY_CLAIM.test(sentence) && SPECIFIC_VALUE.test(sentence)) {
            return {
                grounded: false,
                needsGrounding: true,
                basis: 'the answer asserts a current version or date without looking it up',
                evidence: sentence.trim().slice(0, 240),
            };
        }
    }

    return { grounded: false, needsGrounding: false, basis: null, evidence: null };
}

/**
 * The sentence containing `index`.
 *
 * Split on a boundary rather than on the nearest '.', because the first version
 * quoted "As of my last update, the latest stable version of Python is 3." — cut
 * mid-version, since a version number is full of dots. The evidence string is
 * shown to the operator to justify an extra paid round trip, so a quote that looks
 * mangled undermines exactly the explanation it exists to give.
 */
function sentenceAround(text, index) {
    let offset = 0;
    for (const sentence of text.split(SENTENCE_SPLIT)) {
        const start = text.indexOf(sentence, offset);
        const end = start + sentence.length;
        if (start <= index && index < end) return sentence.trim().slice(0, 240);
        offset = end;
    }
    return text.slice(index, index + 240).trim();
}

/**
 * The note shown when a claim was re-grounded, or when it could not be.
 *
 * The rationale is surfaced rather than hidden: the operator paid for an extra
 * search and a second model call, and a round trip they cannot account for is
 * worse than one they can. It also states which sentence triggered it, so a false
 * positive is visible as a false positive rather than as unexplained slowness.
 */
export function renderGroundingNote({ basis, evidence, searched, replaced, reason = null }) {
    const why =
        `\n\n---\n` +
        `Answer re-checked against a live search — ${basis}.\n` +
        (evidence ? `Triggered by: "${evidence}"\n` : '');

    if (replaced) {
        return (
            why +
            `A web search was run and the answer above was rewritten from those results. ` +
            `This cost one extra search and one extra model call for this turn.`
        );
    }
    if (searched) {
        return (
            why +
            `A web search was run but did not return a usable answer${reason ? ` (${reason})` : ''}, ` +
            `so the original response is shown unchanged and is NOT sourced. Treat any version ` +
            `number or date in it as unverified.`
        );
    }
    return (
        why +
        `The search could not be run${reason ? ` (${reason})` : ''}, so nothing was verified. ` +
        `Treat any version number or date above as unverified.`
    );
}
