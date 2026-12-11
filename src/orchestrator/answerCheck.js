// src/orchestrator/answerCheck.js
//
// Is this answer an answer?
//
// THE OBSERVED FAILURE, 2026-08-11
// "Research what the latest stable Python release is, then write me a short summary
// of what changed in it". A web search ran and returned results — the citation is
// in the transcript. The synthesiser was handed the operator's request and those
// results, and produced, in full:
//
//     > Source: https://docs.python.org/3/whatsnew/index.html
//     > Published: Unknown
//
//     Please provide me with the user's original request.
//
// Nothing caught it. `needsBrowserFallback()` looks for "no results",
// "doesn't provide", "couldn't find" and the [REQUIRE_BROWSER_FALLBACK] control
// token — all of which mean "the results do not answer the question". None of them
// mean "the composer failed". So a turn that searched successfully shipped a
// request for the operator to repeat something they had already said.
//
// WHY THIS IS NOT A PROMPT PROBLEM
// The prompt was correct: `buildSynthesizerPrompt` receives `userMessage` on every
// path, and that was verified rather than assumed. The model simply did not use it.
// Which is the same conclusion this codebase has reached about house style, about
// scripted commands, and about the anti-hallucination protocol: a prompt
// instruction is a request the model honours most of the time, and the remedy is a
// check at the exit rather than a firmer request.
//
// PRECISION OVER RECALL, for a different reason than the recency guard
// A false positive here does not cost money, it costs the operator a correct answer
// replaced by a complaint. So this fires only on shapes that CANNOT be a legitimate
// reply to a request that has already been made and already had a tool run for it:
// asking to be given the request, or echoing the prompt's own scaffolding back.
//
// "I need more information" is deliberately NOT here. After a tool has run it is
// usually a failure, but it is also exactly how a genuine clarification reads, and
// suppressing real clarifications would be a worse product than the bug.

/** The synthesiser asking to be given the thing it was already given. */
const ASKS_FOR_THE_REQUEST = [
    /\bplease (?:provide|share|give|send|supply)\b[^.?!]{0,40}\b(?:the |your |user'?s )*(?:original )?(?:request|question|query|prompt|message|input)\b/i,
    /\b(?:provide|share|state) (?:me )?(?:with )?(?:the|your) (?:original )?(?:request|question|query|prompt)\b[^.?!]{0,20}$/i,
    /\bwhat (?:was|is) (?:the|your) (?:original )?(?:request|question|query)\b/i,
    /\bI (?:do not|don't) (?:see|have) (?:a|any|the) (?:request|question|query|prompt)\b/i,
];

/**
 * The prompt's own scaffolding, reflected back instead of used. These strings come
 * from buildSynthesizerPrompt; a model repeating them is transcribing its
 * instructions rather than following them.
 */
const ECHOES_THE_PROMPT = [
    /^\s*Original user request:/im,
    /\bYou executed action ["'`]/i,
    /\bHere is the result:\s*$/im,
];

/**
 * @param {string} text  the synthesised answer, as it would be shown
 * @returns {{isAnswer: boolean, reason: string|null, evidence: string|null}}
 */
export function checkAnswer(text) {
    const raw = String(text || '');
    const trimmed = raw.trim();

    if (!trimmed) {
        return { isAnswer: false, reason: 'the model returned nothing at all', evidence: null };
    }

    // Fenced blocks are excluded from the phrase checks. A snippet or captured
    // output can legitimately contain almost any sentence, and a code sample is
    // never the shape this detector is looking for.
    const prose = trimmed.replace(/```[\s\S]*?```/g, ' ');

    for (const re of ASKS_FOR_THE_REQUEST) {
        const m = re.exec(prose);
        if (m) {
            return {
                isAnswer: false,
                reason: 'the reply asks for the request it was already given',
                evidence: m[0].trim().slice(0, 200),
            };
        }
    }

    for (const re of ECHOES_THE_PROMPT) {
        const m = re.exec(prose);
        if (m) {
            return {
                isAnswer: false,
                reason: 'the reply repeats its own instructions instead of following them',
                evidence: m[0].trim().slice(0, 200),
            };
        }
    }

    return { isAnswer: true, reason: null, evidence: null };
}

/**
 * What to show when the composer failed but the retrieval did not.
 *
 * The retrieved material is shown VERBATIM rather than described. That is the same
 * rule the verification block follows: a summarised capture is a model-authored
 * artefact wearing a measurement's label, and the model is precisely the component
 * that has just failed. Truncated rather than summarised, for the same reason.
 *
 * It states plainly that the request was fine. A reply reading "please provide your
 * request" invites the operator to think they typed something wrong, and they did
 * not — this is the honest version of that turn.
 */
export function renderComposerFailure({ reason, evidence, toolOutput, action }) {
    const head =
        `The model that composes replies failed on this turn — ${reason}` +
        (evidence ? ` ("${evidence}")` : '') +
        `. Your request was fine and nothing needs rephrasing.`;

    const body = String(toolOutput || '').trim();
    if (!body) {
        return `${head}\n\nNothing was retrieved either, so there is nothing to show. Asking again will re-run it.`;
    }

    return (
        `${head}\n\n` +
        `The \`${action || 'tool'}\` result IS available, so it is shown below unaltered rather ` +
        `than summarised — the component that would summarise it is the one that just failed:\n\n` +
        '```\n' +
        body.slice(0, 4000) +
        (body.length > 4000 ? '\n... [truncated]' : '') +
        '\n```'
    );
}
