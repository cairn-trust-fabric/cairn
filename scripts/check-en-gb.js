#!/usr/bin/env node
/**
 * scripts/check-en-gb.js
 * -----------------------
 * Keep user-facing text in British English.
 *
 * WHY A SCRIPT AND NOT A STYLE NOTE
 * The operator's machine is set to en-GB and the product wrote
 * "initialization" at them on the splash screen. A convention that lives only in
 * a document holds until the next person types the word they habitually type,
 * and spelling is exactly the class of thing nobody reviews.
 *
 * ── WHAT IT CHECKS, AND WHAT IT REFUSES TO CHECK ───────────────────────────
 *
 * PROSE ONLY. Identifiers, CSS and wire formats are excluded by construction,
 * because "fixing" them breaks the product:
 *
 *   color, center          CSS properties and values
 *   Authorization          an HTTP header, spelled by the RFC
 *   normalize, initialize  function names throughout this codebase
 *   capitalize             `text-transform: capitalize`
 *   serialize, tokenize    technical vocabulary with no British form in use
 *   license                `licenseManager`, and the noun/verb split is real —
 *                          docs use "licence" for the noun deliberately
 *
 * So the word list below is deliberately short and contains only words that are
 * unambiguous when they appear in a sentence. A checker that cries wolf gets
 * switched off, and then it protects nothing.
 *
 * A string qualifies as prose if it contains at least three space-separated
 * words. `'text-transform: capitalize'` does not; "Initializing the local
 * fleet" does.
 *
 * Run:  npm run check:en-gb
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_DIRS = ['src', 'public', 'tools', 'config'];
const SKIP_DIRS = new Set(['node_modules', 'assets', '.git', 'dist']);

/**
 * US -> GB, for words that are safe to flag inside a sentence.
 *
 * Ordered longest-first at match time so "initialization" is not reported as
 * "initialize" plus leftovers.
 */
const REPLACEMENTS = {
    initialization: 'initialisation',
    initializations: 'initialisations',
    initialize: 'initialise',
    initializes: 'initialises',
    initialized: 'initialised',
    initializing: 'initialising',
    organization: 'organisation',
    organizations: 'organisations',
    synthesize: 'synthesise',
    synthesizes: 'synthesises',
    synthesized: 'synthesised',
    synthesizing: 'synthesising',
    summarize: 'summarise',
    summarizes: 'summarises',
    summarized: 'summarised',
    summarizing: 'summarising',
    analyze: 'analyse',
    analyzes: 'analyses',
    analyzed: 'analysed',
    analyzing: 'analysing',
    recognize: 'recognise',
    recognized: 'recognised',
    recognizes: 'recognises',
    specialized: 'specialised',
    specialize: 'specialise',
    standardized: 'standardised',
    minimized: 'minimised',
    maximized: 'maximised',
    prioritize: 'prioritise',
    prioritized: 'prioritised',
    utilization: 'utilisation',
    virtualization: 'virtualisation',
    optimization: 'optimisation',
    optimizations: 'optimisations',
    optimize: 'optimise',
    optimized: 'optimised',
    optimizing: 'optimising',
    behavior: 'behaviour',
    behaviors: 'behaviours',
    behavioral: 'behavioural',
    catalog: 'catalogue',
    catalogs: 'catalogues',
    defense: 'defence',
    defenses: 'defences',
    fulfill: 'fulfil',
    fulfills: 'fulfils',
    fulfillment: 'fulfilment',
    canceled: 'cancelled',
    canceling: 'cancelling',
    modeling: 'modelling',
    traveled: 'travelled',
    labeled: 'labelled',
    labeling: 'labelling',
};

const WORDS = Object.keys(REPLACEMENTS).sort((a, b) => b.length - a.length);
const PATTERN = new RegExp(`\\b(${WORDS.join('|')})\\b`, 'gi');

/** Three or more words: enough to be a sentence rather than a CSS declaration. */
function isProse(s) {
    return s.trim().split(/\s+/).filter(Boolean).length >= 3;
}

/**
 * Pull the strings a user could actually read out of a file.
 *
 * Deliberately crude — it over-collects rather than parsing, because a missed
 * string is a missed defect while a spurious one is a line of output. Comments
 * are excluded: they are for the next developer, and rewriting them would churn
 * the reasoning this codebase keeps in them.
 */
function extractProse(text, ext) {
    const out = [];
    const withoutComments = text
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^\s*\/\/.*$/gm, ' ');

    const lines = withoutComments.split('\n');
    lines.forEach((line, i) => {
        if (ext === '.html') {
            // Text between tags.
            for (const m of line.matchAll(/>([^<>{}]{6,})</g)) out.push({ line: i + 1, text: m[1] });
            // Attributes a user reads.
            for (const m of line.matchAll(/\b(?:title|placeholder|alt|aria-label|label)\s*=\s*"([^"]+)"/gi)) {
                out.push({ line: i + 1, text: m[1] });
            }
        }
        // String literals in any file type, including inline script in HTML.
        for (const m of line.matchAll(/'([^'\\\n]{6,})'|"([^"\\\n]{6,})"|`([^`\\\n]{6,})`/g)) {
            out.push({ line: i + 1, text: m[1] || m[2] || m[3] });
        }
    });
    return out
        .map((r) => ({
            ...r,
            // A `${...}` inside a template literal is CODE, not prose. Without
            // this, `Verified for '${verification.organization}'` reported the
            // field name as a spelling mistake — and renaming that field to suit
            // a spelling checker would break the wire format it came from.
            text: r.text.replace(/\$\{[^}]*\}/g, ' '),
        }))
        .filter((r) => isProse(r.text));
}

async function walk(dir, files = []) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            await walk(full, files);
            continue;
        }
        if (/\.(js|html|cjs|mjs)$/.test(entry.name)) files.push(full);
    }
    return files;
}

async function main() {
    const findings = [];
    for (const dir of SCAN_DIRS) {
        let files;
        try {
            files = await walk(path.join(ROOT, dir));
        } catch {
            continue;
        }
        for (const file of files) {
            const text = await fs.readFile(file, 'utf8');
            const ext = path.extname(file);
            for (const row of extractProse(text, ext)) {
                for (const m of row.text.matchAll(PATTERN)) {
                    const found = m[0];
                    const gb = REPLACEMENTS[found.toLowerCase()];
                    findings.push({
                        file: path.relative(ROOT, file),
                        line: row.line,
                        found,
                        suggest: found[0] === found[0].toUpperCase() ? gb[0].toUpperCase() + gb.slice(1) : gb,
                        context: row.text.trim().slice(0, 88),
                    });
                }
            }
        }
    }

    if (findings.length === 0) {
        console.log('[EN-GB] No US spellings found in user-facing text.');
        return;
    }

    console.error(`[EN-GB] ${findings.length} US spelling(s) in text a user can read:\n`);
    for (const f of findings) {
        console.error(`  ${f.file}:${f.line}`);
        console.error(`    "${f.found}" -> "${f.suggest}"   in: ${f.context}`);
    }
    console.error(
        `\nThese are user-facing strings. Identifiers, CSS and wire formats are excluded by\n` +
            `construction — if one of these is actually a field name or an API value, it does not\n` +
            `belong in prose either, so fix the string rather than the check.\n`,
    );
    process.exitCode = 1;
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
