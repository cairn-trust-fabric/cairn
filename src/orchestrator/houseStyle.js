// src/orchestrator/houseStyle.js
//
// House style, enforced deterministically at the single exit point.
//
// WHY THIS IS CODE AND NOT A PROMPT INSTRUCTION
// Bold markers were removed from CAIRN's own rendered blocks, and they kept
// appearing anyway — "**Code Efficiency**", "**Error Handling**" — because those
// come from the SYNTHESISED report, which a model writes. Adding "do not use
// bold" to the prompt makes it a request. The model complies most of the time,
// which is the worst of both worlds: the operator has to keep reporting the same
// thing, and each report costs a round trip to establish that nothing is broken.
//
// The same reasoning as scriptedCommands and the verification block: if the
// product promises something about its own output, inference is not an
// acceptable way to keep the promise. So the prompt asks, and this strips.
//
// WHAT IT DELIBERATELY DOES NOT TOUCH
// Anything inside a fenced code block. Captured sandbox output is evidence and
// is rendered verbatim — if a script printed asterisks, they stay. Stripping
// them would make the "verbatim" claim false, which is a far worse defect than
// the one being fixed.

/**
 * Remove **bold** markers from operator-facing prose, leaving fenced blocks and
 * inline `code` spans untouched.
 *
 * `**text**` becomes `text`. Stray unpaired `**` is also removed — a lone marker
 * is a rendering artefact either way.
 */
export function stripBoldMarkers(text) {
    const src = String(text ?? '');
    if (!src.includes('**')) return src;

    // Split on fenced blocks, keeping the fences, and only transform the parts
    // outside them. A regex with a lookbehind for ``` would be shorter and would
    // get nested/unclosed fences wrong.
    const parts = src.split(/(```[\s\S]*?```)/g);

    return parts
        .map((part) => {
            if (part.startsWith('```')) return part; // evidence: untouched
            return (
                part
                    // Paired markers around content on one line.
                    .replace(/\*\*(?!\s)([^\n*]+?)(?<!\s)\*\*/g, '$1')
                    // Anything left is unpaired.
                    .replace(/\*\*/g, '')
            );
        })
        .join('');
}

/**
 * The instruction given to models that compose operator-facing prose.
 *
 * Paired with the strip above rather than relied upon: the prompt keeps the
 * model's output close to the house style so the strip has little to do, and the
 * strip guarantees the result regardless of what the model chose.
 */
export const HOUSE_STYLE_RULE = `
STYLE: do not use bold markers. Write "Code Efficiency", never "**Code Efficiency**". Headings and bullet points are fine; asterisk emphasis is not. This is enforced after you write, so bold you add will simply be removed — but writing it makes the output worse in the meantime.`;
