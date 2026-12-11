/**
 * scripts/check-handover.js
 * --------------------------
 * How stale is docs/HANDOVER.md against the code it describes?
 *
 * WHY THIS EXISTS
 * The handover is the only place the REASONING behind decisions survives, and it went
 * from 2026-08-08 to 2026-08-11 while roughly 250 files changed. The cost was not
 * hypothetical: a session spent its first hour re-deriving from source that both
 * learning tiers had never executed, which one paragraph here would have replaced.
 *
 * WARNS, NEVER BLOCKS — and that is a deliberate design decision rather than
 * timidity. A check that fails a build over documentation is a check that gets
 * switched off, and the rule is then worse off than if it had only been written down.
 * The same reasoning keeps verify-styles advisory on non-interactive elements and
 * keeps the 13 undefined CSS classes a note rather than an error.
 *
 * It counts COMMITS rather than days, because days punish a week off and say nothing
 * about a week of heavy work.
 */

import { execFile } from 'child_process';
import util from 'util';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const run = util.promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HANDOVER = path.join(ROOT, 'docs', 'HANDOVER.md');

/** Above this many code commits since the last handover revision, say so loudly. */
const NOISY_THRESHOLD = 15;

async function git(...args) {
    // execFile, not exec: argv rather than a shell string, per the sandbox lesson.
    const { stdout } = await run('git', args, { cwd: ROOT, maxBuffer: 10 * 1024 * 1024 });
    return stdout.trim();
}

async function main() {
    try {
        await fs.access(HANDOVER);
    } catch {
        console.log('[HANDOVER] docs/HANDOVER.md is missing. Nothing to check.');
        return;
    }

    let lastHandoverCommit;
    try {
        lastHandoverCommit = await git('log', '-1', '--format=%H|%cs', '--', 'docs/HANDOVER.md');
    } catch {
        // Not a git checkout, or git unavailable. Reporting a stale handover would be
        // a guess, and this file exists to reduce guesses.
        console.log('[HANDOVER] Not a git repository (or git unavailable) — staleness not checked.');
        return;
    }

    if (!lastHandoverCommit) {
        console.log('[HANDOVER] docs/HANDOVER.md has never been committed.');
        return;
    }

    const [sha, revisedOn] = lastHandoverCommit.split('|');

    // Commits touching behaviour since then. Docs and tests are excluded: a test-only
    // commit rarely changes the reasoning this file records, and counting them would
    // make the number noise.
    const since = await git('log', `${sha}..HEAD`, '--format=%h', '--', 'src', 'tools', 'config', 'public');
    const codeCommits = since ? since.split('\n').filter(Boolean).length : 0;

    // The date the file CLAIMS, versus the date it was last actually committed. A
    // revision date is a claim that the file reflects the tree; a false one is worse
    // than an obviously stale file, because a stale file gets read sceptically and a
    // falsely fresh one gets trusted.
    const text = await fs.readFile(HANDOVER, 'utf8');
    const claimed = /\*\*Revised:\*\*\s*(\d{4}-\d{2}-\d{2})/.exec(text)?.[1] || null;

    if (codeCommits === 0) {
        console.log(`[HANDOVER] Up to date — no code commits since it was last revised (${revisedOn}).`);
    } else {
        const loud = codeCommits >= NOISY_THRESHOLD;
        console.log(
            `[HANDOVER] ${loud ? 'STALE' : 'Note'}: ${codeCommits} commit(s) have touched ` +
                `src/tools/config/public since docs/HANDOVER.md was last revised (${revisedOn}).`,
        );
        console.log('        Updating it is a mandatory step, not a courtesy — see §13. At minimum: the');
        console.log('        header counts, §1 if a new failure-shaped-as-success turned up, and §10.');
        if (loud) {
            console.log('        This is advisory and does not block. It went 250 file changes without an');
            console.log(
                '        update once, and a session lost an hour re-deriving what it should have said.',
            );
        }
    }

    if (claimed && claimed !== revisedOn && codeCommits === 0) {
        // Only worth mentioning when nothing else is stale: otherwise the message
        // above already covers it.
        console.log(
            `[HANDOVER] Note: the header claims Revised: ${claimed} but the file was last committed ${revisedOn}.`,
        );
    }
}

main().catch((e) => {
    // Never the reason a build stops.
    console.log(`[HANDOVER] Staleness check could not run: ${e.message}`);
});
