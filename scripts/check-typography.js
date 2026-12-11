#!/usr/bin/env node
/**
 * scripts/check-typography.js
 * ----------------------------
 * Keep the interface on one type scale.
 *
 * WHY
 * On 2026-08-16 the main window carried **twenty-four distinct font sizes** in
 * its inline styles and twenty-one more in the stylesheet — 0.68, 0.7, 0.72,
 * 0.74, 0.75, 0.76, 0.78, 0.8, 0.82, 0.85, 0.88, 0.9, 0.92 and on. Nobody chose
 * that; it accumulated one hand-set value at a time, and the result read as
 * assembled rather than designed. Weights were split across `bold`, 700, 600,
 * 500 and 400 with no rule, and letter-spacing across 0.5px, 1px, 1.5px, 2px,
 * 3px and four different em values.
 *
 * A scale maintained by good intentions is how those twenty-four appeared. This
 * is the same argument as `verify-styles.js`, which exists because ten buttons
 * shipped carrying a class that resolved to no rule at all.
 *
 * ── THE THREE CHECKS ───────────────────────────────────────────────────────
 *
 *   1. Every `font-size` uses a `--text-*` token. `clamp()` is allowed: a
 *      genuinely responsive size is a deliberate choice, not a stray value.
 *   2. Every `font-weight` and `letter-spacing` uses a token.
 *   3. Every `var(--font-…)` and `var(--text-…)` reference RESOLVES. This is the
 *      one that found the real defect: `--font-display` was referenced ten times
 *      and defined nowhere, so those declarations were invalid and the elements
 *      silently inherited. Nothing errored, nothing logged, and the only symptom
 *      was that the product looked inconsistent.
 *
 * Run:  npm run check:typography
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSS = path.join(ROOT, 'public', 'styles', 'index.css');
const TARGETS = [
    path.join(ROOT, 'public', 'index.html'),
    path.join(ROOT, 'public', 'styles', 'index.css'),
    path.join(ROOT, 'public', 'components', 'index.js'),
];

const problems = [];

/** Custom properties actually declared in :root (or anywhere in the stylesheet). */
async function declaredVars() {
    const css = await fs.readFile(CSS, 'utf8');
    const names = new Set();
    for (const m of css.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gim)) names.add(m[1]);
    return names;
}

/**
 * Blank out comments while KEEPING the line count.
 *
 * The first version replaced each comment with a single space. For a multi-line
 * comment that removes newlines, so every reported line number after it was
 * wrong — and worse, it joined the line before a comment to the line after,
 * which fabricated a `font-family:` declaration that existed in neither. The
 * check reported a violation at a line containing `background: transparent`.
 *
 * A checker that reports the wrong location is worse than one that misses:
 * someone goes to the named line, finds nothing, and stops trusting the tool.
 */
function stripComments(text) {
    const blank = (m) => m.replace(/[^\n]/g, ' ');
    return text
        .replace(/<!--[\s\S]*?-->/g, blank)
        .replace(/\/\*[\s\S]*?\*\//g, blank)
        .replace(/^(\s*)\/\/.*$/gm, (m, indent) => indent);
}

async function main() {
    const declared = await declaredVars();

    for (const file of TARGETS) {
        let raw;
        try {
            raw = await fs.readFile(file, 'utf8');
        } catch {
            continue;
        }
        const rel = path.relative(ROOT, file);
        const text = stripComments(raw);

        text.split('\n').forEach((line, i) => {
            const at = `${rel}:${i + 1}`;

            // 1 — font-size must be a token or a clamp().
            for (const m of line.matchAll(/font-size:\s*([^;"'\n}]+)/g)) {
                const value = m[1].trim();
                if (value.startsWith('var(--text-') || value.startsWith('clamp(') || value === 'inherit')
                    continue;
                problems.push(`${at}  font-size: ${value}  — use a --text-* token (see :root in index.css)`);
            }

            // 2 — weight and tracking must be tokens.
            for (const m of line.matchAll(/font-weight:\s*([^;"'\n}]+)/g)) {
                const value = m[1].trim();
                if (value.startsWith('var(--weight-') || value === 'inherit') continue;
                problems.push(`${at}  font-weight: ${value}  — use a --weight-* token`);
            }
            for (const m of line.matchAll(/letter-spacing:\s*([^;"'\n}]+)/g)) {
                const value = m[1].trim();
                if (value.startsWith('var(--tracking-') || value === 'inherit' || value === 'normal')
                    continue;
                problems.push(`${at}  letter-spacing: ${value}  — use a --tracking-* token`);
            }

            // 3 — font-family must come from a token.
            //
            // A bare `monospace` is not the same face as `var(--font-mono)`: the
            // generic keyword resolves to the platform default, which on Windows
            // is Courier New, so two adjacent "monospace" elements rendered in
            // visibly different faces. Found by measuring the rendered page, not
            // by reading the CSS — the declaration looks correct.
            // A single quote is legitimate inside a font stack — `'Courier New'`
            // — so it must not terminate the captured value. Excluding it made
            // the report read `font-family:` with no value, which named the
            // right line and told the reader nothing about why.
            for (const m of line.matchAll(/font-family:\s*([^;"\n}]+)/g)) {
                const value = m[1].trim();
                if (value.startsWith('var(--font-') || value === 'inherit') continue;
                // The token definitions themselves name real families.
                if (/^--font-/.test(line.trim())) continue;
                problems.push(`${at}  font-family: ${value}  — use a --font-* token`);
            }

            // 4 — every typography variable referenced must exist.
            for (const m of line.matchAll(/var\((--(?:font|text|weight|tracking)-[a-z0-9-]+)/g)) {
                if (!declared.has(m[1])) {
                    problems.push(
                        `${at}  var(${m[1]}) is not defined in index.css  — an undefined custom property makes the whole declaration invalid, so this element silently inherits`,
                    );
                }
            }
        });
    }

    if (problems.length) {
        console.error(`[TYPOGRAPHY] ${problems.length} declaration(s) outside the type system:\n`);
        for (const p of problems.slice(0, 60)) console.error(`  ${p}`);
        if (problems.length > 60) console.error(`  … and ${problems.length - 60} more`);
        console.error('');
        process.exitCode = 1;
        return;
    }

    console.log(`[TYPOGRAPHY] One scale, one weight set, one tracking set. Every font variable resolves.`);
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
