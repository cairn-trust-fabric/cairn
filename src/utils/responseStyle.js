/**
 * src/utils/responseStyle.js
 * ---------------------------
 * Strips the visual tics that make a response read as machine-generated.
 *
 * WHY THIS IS ENFORCEMENT, NOT A PROMPT
 * The system prompts already say "no emojis" and CAIRN emitted them anyway. Style
 * instructions are advisory to a model: they compete with everything else in the
 * context and lose regularly, especially on smaller local models that have seen
 * enormous quantities of heavily-formatted assistant text. A rule that holds most
 * of the time is not a rule.
 *
 * So the prompt still asks, and this enforces. The prompt improves the first
 * draft; this guarantees the output.
 *
 * WHAT GETS REMOVED, AND WHY
 *   **bold**        — reflexive emphasis on every other noun. It reads as
 *                     decoration rather than emphasis, because nothing that
 *                     frequent can be emphatic.
 *   --  /  ---      — em-dash surrogates and horizontal rules dropped between
 *                     every paragraph.
 *   emoji           — belt and braces alongside the source-level removal.
 *   "Certainly!"    — opening filler that delays the answer.
 *   trailing offers — "Let me know if you have other questions!"
 *
 * WHAT IS DELIBERATELY KEPT
 *   Headings, lists, tables and code fences. Those carry structure a reader
 *   actually uses. The complaint is about ornament, not formatting — stripping
 *   genuine structure would make long technical output harder to read, which is
 *   a different and worse problem.
 *
 * Code blocks are protected throughout: `**` inside a code sample is syntax, and
 * `--` is a SQL comment or a CLI flag.
 */

import { getLocale } from './locale.js';

const OPENERS = [
    /^\s*(certainly|sure|of course|absolutely|great question|excellent question|happy to help)[!,.:]*\s*/i,
    /^\s*(I'd be happy to|I would be happy to|Let me help you with that)[!,.:]*\s*/i,
    /^\s*(here'?s?|here is) (a |the )?(quick |brief |short |detailed )?(summary|overview|breakdown|rundown)[!,.:]*\s*/i,
];

const CLOSERS = [
    /\n*\s*(let me know if( you)?( have)?( any)?( other)?( further)?( questions| I can help| you need anything else)[^\n]*)[.!]?\s*$/i,
    /\n*\s*(feel free to (ask|reach out|let me know)[^\n]*)[.!]?\s*$/i,
    /\n*\s*(I hope (this|that) helps[^\n]*)[.!]?\s*$/i,
    /\n*\s*(is there anything else[^\n]*)[?!]?\s*$/i,
];

const EMOJI =
    /[\u{1F300}-\u{1FAFF}\u{2700}-\u{27BF}\u{2600}-\u{26FF}\u{2B00}-\u{2BFF}\u{FE0F}\u{2705}\u{274C}\u{26A0}]/gu;

/** Split into code and prose segments so code is never rewritten. */
function segment(text) {
    const parts = [];
    const re = /(```[\s\S]*?```|`[^`\n]+`)/g;
    let last = 0,
        m;
    while ((m = re.exec(text)) !== null) {
        if (m.index > last) parts.push({ code: false, s: text.slice(last, m.index) });
        parts.push({ code: true, s: m[0] });
        last = m.index + m[0].length;
    }
    if (last < text.length) parts.push({ code: false, s: text.slice(last) });
    return parts;
}

function cleanProse(s) {
    let out = s;

    out = out.replace(EMOJI, '');

    // Bold/italic emphasis. Headings keep their weight from being headings.
    out = out.replace(/\*\*\*(.+?)\*\*\*/gs, '$1');
    out = out.replace(/\*\*(.+?)\*\*/gs, '$1');
    out = out.replace(/(^|[\s(])\*(?!\s)([^*\n]+?)(?<!\s)\*(?=[\s).,;:!?]|$)/g, '$1$2');
    out = out.replace(/(^|[\s(])__(?!\s)([^_\n]+?)(?<!\s)__/g, '$1$2');

    // Horizontal rules used as decoration between paragraphs.
    out = out.replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, '');

    // "--" used as an em-dash surrogate. A hyphenated-compound or a CLI flag has
    // no spaces around it, so requiring them avoids mangling --force or well-known.
    out = out.replace(/(\s)--(\s)/g, '$1—$2');

    return out;
}

/**
 * Normalise a user-facing response.
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {boolean} [opts.stripEmphasis=true]
 * @param {boolean} [opts.stripFiller=true]
 */
export function normaliseResponse(text, { stripEmphasis = true, stripFiller = true } = {}) {
    if (typeof text !== 'string' || !text.trim()) return text;

    let out = segment(text)
        .map((p) => (p.code ? p.s : stripEmphasis ? cleanProse(p.s) : p.s.replace(EMOJI, '')))
        .join('');

    if (stripFiller) {
        for (const re of OPENERS) out = out.replace(re, '');
        for (const re of CLOSERS) out = out.replace(re, '');
    }

    out = stripUnfilledPlaceholders(out);

    // Collapse the blank-line runs left behind by removals.
    out = out.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');

    return out.trim();
}

/**
 * Bracketed placeholders that were never filled in.
 *
 * A model handed a template it has no value for will emit the template. CAIRN has
 * now done this twice in user-facing output: a monitoring report containing
 * `[CPU usage value]` under a heading claiming to be results, and a script-save
 * confirmation carrying `[Publish Date: [Insert Publish Date Here]]`.
 *
 * The prompt asks the model not to. This catches it when the model does it anyway,
 * because a rule enforced only by asking is a rule that holds until the model is
 * uncertain — which is exactly when placeholders appear.
 *
 * Only unmistakable fill-me-in shapes are removed: an "insert/your/enter … here"
 * phrasing, or a bracketed span of the specific
 * `[Label: [Something Here]]` form. Ordinary bracketed prose is left alone,
 * because over-eager stripping would mangle legitimate text and get this switched
 * off.
 */
const PLACEHOLDER_PATTERNS = [
    /\[[^\]\n]{0,60}\[(?:insert|enter|your|add)\b[^\]\n]{0,60}here\]\]?/gi,
    /\[(?:insert|enter|your|add|todo|tbd)\b[^\]\n]{0,60}\]/gi,
    /\[[^\]\n]{0,40}\bgoes here\b[^\]\n]{0,20}\]/gi,
];

export function stripUnfilledPlaceholders(text) {
    if (typeof text !== 'string' || !text) return text;
    return segment(text)
        .map((p) => {
            if (p.code) return p.s; // never touch code the user asked for
            let s = p.s;
            for (const re of PLACEHOLDER_PATTERNS) s = s.replace(re, '');
            // Tidy the punctuation stranded by a removal, e.g. "Verdict:  []" or
            // a trailing " ()" left where the placeholder had been.
            return s
                .replace(/\(\s*\)/g, '')
                .replace(/\[\s*\]/g, '')
                .replace(/[ \t]{2,}/g, ' ');
        })
        .join('');
}

/**
 * The spelling clause, derived from the operator's actual locale.
 *
 * ── WHY THIS IS NOT A HARDCODED "USE BRITISH ENGLISH" ──────────────────────
 * The same mistake `get_datetime` made before src/utils/locale.js existed: it
 * hardcoded `en-GB` and was therefore wrong for every operator who was not
 * British, while looking like it had thought about the question. Locale is
 * already resolved once, from the OS, by `getLocale()`. This reads that.
 *
 * Static strings in the product are British because the product is written in
 * British English and `scripts/check-en-gb.js` enforces it. GENERATED text is a
 * different question — it should follow the person reading it.
 *
 * Only the variants worth naming are named. A model asked to write in `de-DE`
 * does not need a spelling rule, it needs the language, which is what the last
 * branch says.
 */
function spellingClause() {
    let locale = 'en-GB';
    try {
        locale = getLocale() || 'en-GB';
    } catch {
        /* locale.js reports its own fallback; a style directive must not throw */
    }

    const lower = String(locale).toLowerCase();
    if (
        lower.startsWith('en-gb') ||
        lower.startsWith('en-au') ||
        lower.startsWith('en-nz') ||
        lower.startsWith('en-ie') ||
        lower.startsWith('en-za') ||
        lower.startsWith('en-in')
    ) {
        return `- Use British English spelling throughout (organisation, analyse, initialise, behaviour, licence as a noun). The reader's system locale is ${locale}.`;
    }
    if (lower.startsWith('en-us') || lower.startsWith('en-ca')) {
        return `- Use American English spelling throughout. The reader's system locale is ${locale}.`;
    }
    if (lower.startsWith('en')) {
        return `- Use British English spelling throughout. The reader's system locale is ${locale}.`;
    }
    return `- Write in the language of the reader's system locale, ${locale}, unless they have written to you in another language — in which case match theirs.`;
}

/**
 * Appended to system prompts so the model is asked as well as corrected.
 *
 * A function rather than a constant: the spelling clause depends on the resolved
 * locale, and computing it at module load would freeze whatever was known at
 * import time — which on the server is before Electron has published
 * CAIRN_LOCALE.
 *
 * That means the two call sites changed from `${STYLE_DIRECTIVE}` to
 * `${styleDirective()}`. The old name is deliberately NOT kept as an alias: a
 * const alias would be evaluated at import and would silently serve the frozen
 * value this change exists to avoid, which is worse than a rename that fails
 * loudly.
 */
export const STYLE_DIRECTIVE_BASE = `
WRITING STYLE — this is not optional:
- Write in plain professional prose. No emoji, ever.
- Do NOT use ** for emphasis. If something matters, say why it matters.
- Do NOT open with "Certainly", "Great question", or similar filler. Answer first.
- Do NOT close by offering further help. The user knows they can ask.
- Headings, lists and tables are fine where they genuinely aid reading.
- State uncertainty plainly rather than hedging with decoration.`;

let _directiveCache = null;
export function styleDirective() {
    if (_directiveCache === null) _directiveCache = `${STYLE_DIRECTIVE_BASE}\n${spellingClause()}`;
    return _directiveCache;
}

/** Test seam: clears the memoised directive so a changed locale is picked up. */
export function __resetStyleDirective() {
    _directiveCache = null;
}
