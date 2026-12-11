// src/orchestrator/filenameReconciliation.js
//
// WHICH FILE IS THIS ANSWER ABOUT?
//
// The handover has recorded for some time that "the agent's prose still misnames
// files occasionally", with the mitigation being that the verification block
// prints `- Script: <name>` from save_script's own final filename. That makes the
// right answer available. It does not stop the wrong one being asserted, and on
// 2026-08-13 the operator got a turn where the prose was internally consistent,
// confident, and about a file that has never existed:
//
//     "The script to monitor the Downloads folder has been synthesized and saved
//      as monitor_downloads.ps1."
//     "The script file does not appear in the vault as checked by the command:
//      Get-ChildItem -Path vault | Where-Object { $_.Name -eq 'monitor_downloads.ps1' }"
//
// Both sentences are about `monitor_downloads.ps1`. The file actually written
// that turn was `will_monitor_download_folder.ps1`, named by
// #ensureRequestedArtifact from the operator's own words. So the model invented a
// filename, reported the save under it, then ran a genuinely correct check
// against the invented name and reported the absence — and the operator read that
// as CAIRN failing to save their script, which it had not.
//
// WHY THIS IS A RECONCILIATION AND NOT A REWRITE
// The obvious fix is to substitute the real name into the prose, the way
// houseStyle.js strips bold markers at this same exit. It is wrong here. The
// second sentence above is TRUE of the name it uses; rewriting the token would
// turn a true statement about a non-existent file into a false statement about a
// real one, which is a worse defect than the one being fixed. The prose is not
// salvageable by substitution because the error is in what the model believed,
// not in how it spelled it.
//
// So this states the discrepancy as a measured fact, in the same register as the
// verification block, and names which of the two is authoritative. Same principle
// as withholding a grade when the result contradicts itself: when two sources
// disagree, say so rather than picking the one that looks more official.
//
// WHAT IT DELIBERATELY DOES NOT DO
//   - It never fires on a name that is really in the vault. An answer that
//     mentions `fs_monitor.ps1` while saving something else is discussing a real
//     script, which is ordinary and correct.
//   - It never reads inside fenced blocks. Captured output and the script's own
//     source legitimately contain filenames, and evidence is not prose.
//   - It says nothing when the turn wrote nothing. That case is already covered
//     by #ensureRequestedArtifact and the outcome assertion, and a second
//     component reporting the same shortfall in different words is how one
//     message comes to contradict itself.

import { knownScriptExtensions } from '../forge/detectLanguage.js';

// Bounded so a pathological answer cannot produce a wall of corrections. Three is
// enough to show the pattern; beyond that the answer has a bigger problem than
// its filenames.
const MAX_REPORTED = 3;

/**
 * Strip fenced code blocks. Evidence is not prose — see the module note.
 *
 * Handles unterminated fences by dropping everything after the opening one: a
 * model that opens a fence and never closes it is emitting code from there on,
 * and treating the tail as prose would scan a script for filenames.
 */
function proseOnly(text) {
    const withoutClosed = String(text || '').replace(/```[\s\S]*?```/g, ' ');
    const stray = withoutClosed.indexOf('```');
    return stray === -1 ? withoutClosed : withoutClosed.slice(0, stray);
}

/**
 * Script-like filenames named in an answer's prose.
 *
 * Matched on the extension set the vault actually accepts, so a registered
 * runtime is covered without this file knowing about it. Backticks, quotes and
 * surrounding punctuation are stripped by the character class rather than by a
 * cleanup pass, because a trailing full stop is far more common in prose than in
 * a filename and stripping it afterwards would eat `.ps1` from a name written
 * without one.
 */
export function extractMentionedScriptNames(text) {
    const exts = knownScriptExtensions().map((e) => e.replace(/^\./, ''));
    // A filename character run, then one of the known extensions, then a
    // boundary. `[\w.-]` deliberately excludes path separators: a full path in
    // prose is a different claim and this component does not adjudicate it.
    const pattern = new RegExp(`\\b([\\w.-]+\\.(?:${exts.join('|')}))\\b`, 'gi');
    const found = new Map();
    for (const m of proseOnly(text).matchAll(pattern)) {
        const name = m[1];
        // Case-insensitive dedupe, first spelling wins — Windows filenames are
        // case-insensitive and reporting `Monitor.ps1` and `monitor.ps1` as two
        // problems would be noise.
        if (!found.has(name.toLowerCase())) found.set(name.toLowerCase(), name);
    }
    return [...found.values()];
}

/**
 * Reconcile the filenames an answer asserts against the ones that exist.
 *
 * @param {object} input
 * @param {string} input.text            the model's prose
 * @param {string[]} input.writtenThisTurn  filenames save_script actually wrote
 * @param {string[]} input.vaultContents    every filename currently in the vault
 * @returns {{note: string, invented: string[], authoritative: string[]}}
 *
 * `note` is '' when there is nothing to reconcile, so the caller appends
 * unconditionally and silence is the normal case.
 */
export function reconcileFilenames({ text, writtenThisTurn = [], vaultContents = [] }) {
    const written = writtenThisTurn.filter(Boolean);
    const empty = { note: '', invented: [], authoritative: written };

    // Nothing was written, so there is no authoritative name to reconcile
    // against. Staying silent is deliberate — see the module note.
    if (written.length === 0) return empty;

    const known = new Set([...written, ...vaultContents].filter(Boolean).map((n) => n.toLowerCase()));
    const invented = extractMentionedScriptNames(text)
        .filter((n) => !known.has(n.toLowerCase()))
        .slice(0, MAX_REPORTED);

    if (invented.length === 0) return empty;

    const named = invented.map((n) => `\`${n}\``).join(', ');
    const real = written.map((n) => `\`${n}\``).join(', ');
    const plural = invented.length > 1;

    return {
        invented,
        authoritative: written,
        note:
            `\n\n---\n\nFilenames — reconciled against the vault by the system, not written by the model.\n\n` +
            `The answer above refers to ${named}. ${plural ? 'Those files do' : 'That file does'} not exist: ` +
            `${plural ? 'they were' : 'it was'} not written this turn and ${plural ? 'are' : 'is'} not in the ` +
            `Automation Vault. What was actually written is ${real}.\n\n` +
            `Anything said above about ${named} — that ${plural ? 'they were' : 'it was'} saved, run, scheduled, ` +
            `or found missing — is about a name that was never a file, so it is not evidence about your request ` +
            `either way. ${real} is the file to go by.`,
    };
}
