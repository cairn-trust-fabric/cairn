/**
 * scripts/enforcement/claims-evidence.mjs
 * ---------------------------------------
 * The claims register is held to its own rule.
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
 *
 * `docs/CLAIMS.md` opens with a rule about every other document in the project:
 *
 *   "a claim may not appear in the README, the website, a pitch deck or a sales
 *    conversation unless it has a row here with both a code column and a test
 *    column filled in"
 *
 * and defines its own strongest status the same way — **Works** — "implemented,
 * and an automated test demonstrates it."
 *
 * Five surfaces are gated against the register (`check-site-claims.js`). NOTHING
 * was gated against the register's own rule. Measured on 2026-09-17: **18 of 93
 * Works rows named no test at all.** Seven had a test that existed and was simply
 * never cited — checked by reading each test against its claim, not by symbol
 * grep — and are now cited. One, *Audit records are never silently discarded*,
 * cited "`tests/` H-2 regression" for a test that `git log -S` says has never
 * existed on any branch; it was written (`tests/audit_rotation_zero_loss.test.js`)
 * rather than the row being downgraded. Ten remain, recorded below. Separately,
 * the row *A benchmark score explains itself* names `runCorrectnessSuite()`, a
 * function that is not in the tree — it was renamed `runCorrectnessTasks` and the
 * register was never told. Symbols are not checked here; that one is a finding
 * this script cannot yet catch, and saying so is better than implying it can.
 *
 * That is the project's characteristic defect — stated but not enforced — sitting
 * inside the document that exists to catch it. `docs/MOAT-2026-09-17.md` §5.3
 * names the rule this script is: *every capability the register calls Works has a
 * test that fails when it regresses.* The moat is a reputation for the register
 * being true, so an unchecked register is the moat's own single point of failure.
 *
 * ── WHAT IT CHECKS, AND WHAT A PASS IS WORTH ────────────────────────────────
 *
 *   1. Every **Works** row cites at least one test file.       (ratcheted)
 *   2. Every cited test file exists.                           (hard)
 *   3. Every cited repository path exists.                     (hard)
 *
 * A citation is a file name, so rule 1 proves a test was NAMED, not that the test
 * demonstrates the claim. Nothing mechanical can prove that, and stating it here
 * is better than letting a green run imply it. What it does buy is that the row
 * points a reader — an auditor, a buyer, the next session — at something real,
 * and that the pointer does not rot, which is exactly how rule 3's two findings
 * arose.
 *
 * Rules 2 and 3 are hard failures because the tree is clean on both today, and a
 * ratchet for a set of size zero is just a file nobody reads.
 *
 * ── A RATCHET, FOR THE REASON E1b IS ONE ────────────────────────────────────
 *
 * Rule 1's remainder is recorded and the set may ONLY SHRINK. A new uncited
 * **Works** row fails. So does a recorded one that has since been cited — a
 * suppression outliving its cause is the pattern all of Track E exists to catch.
 * There is deliberately no way to widen the baseline except `--write-baseline`,
 * which shows up in a diff.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/**
 * The register to read. `--register <path>` overrides it.
 *
 * ── WHY AN OVERRIDE EXISTS, AND WHY IT IS NARROW ────────────────────────────
 *
 * `tests/claims_evidence_rule.test.js` plants violations and requires a refusal,
 * which is the only way to know this checker works. Until 2026-09-18 it did that
 * by editing `docs/CLAIMS.md` in place and restoring it — and that is a RACE in a
 * parallel test runner: any other suite reading the register during those few
 * milliseconds sees a planted canary. It failed exactly once in a full run,
 * intermittently, in `site_claims_rules.test.js`'s pin check. This repository
 * already carries two undiagnosed flakes and did not need a third.
 *
 * Only the DOCUMENT moves. `ROOT` is untouched, so cited tests and paths still
 * resolve against the real tree — a planted row referencing a real test file must
 * still be checked against the real `tests/` directory, or the test would be
 * proving something else.
 *
 * The escape hatch is itself gated: the same test asserts that neither
 * `package.json` nor `ci.yml` passes `--register`, so CI cannot be aimed at a
 * fixture. That is the property the flag would otherwise weaken.
 */
const REGISTER_FLAG = process.argv.indexOf('--register');
const REGISTER =
    REGISTER_FLAG >= 0 && process.argv[REGISTER_FLAG + 1]
        ? path.resolve(process.argv[REGISTER_FLAG + 1])
        : path.join(ROOT, 'docs/CLAIMS.md');
const BASELINE_PATH = path.join(ROOT, 'scripts/enforcement/claims-evidence.baseline.json');

/** Statuses whose definition in the register requires an automated test. */
const REQUIRES_TEST = new Set(['Works']);

/** A test file, cited anywhere in a row: `foo.test.js`, `tests/foo.test.mjs`. */
const TEST_CITATION = /[A-Za-z0-9_./-]*[A-Za-z0-9_-]+\.test\.(?:js|mjs|cjs)/g;

/**
 * A repository path in backticks. Confined to directories that exist, so an
 * inline npm-script name or a prose fragment is not mistaken for a file.
 *
 * An optional `REPO:` prefix names one of the OTHER two repositories. CAIRN's
 * claims live in three checkouts and some evidence genuinely sits in the website
 * or the distribution repo — `scripts/check-receipt.mjs` is in CAIRNETP. That was
 * written as a bare path with the repository stated only in the surrounding prose,
 * which reads to a follower as a file in THIS tree that has been deleted. The
 * prefix is declared rather than inferred from prose, for the reason the ADR
 * invariant registry is declared rather than scraped.
 *
 * `private:` (2026-12-11, open core) names the maintainers' private repository.
 * The public source is a curated export of it (scripts/export-public-source.mjs),
 * and the export prefixes any cited file it does not publish, so a reader of the
 * public register is told the evidence exists but is not in their tree.
 */
const PATH_CITATION =
    /`(?:(CAIRNETP|cairn-dist|private):)?((?:src|scripts|config|tools|public|tests|docs|examples|build|enterprise|bin)\/[A-Za-z0-9_./-]+)`/g;

/**
 * Rows of the register, as {claim, status, text} — `text` being every column
 * after the status, which is where both the code and the evidence live.
 *
 * Deliberately line-based. Each row is one physical line in this file (some of
 * them thousands of characters long), and a markdown parser would be a dependency
 * and a second thing to keep correct.
 */
function parseRows(markdown) {
    const rows = [];
    let section = '';
    for (const line of markdown.split(/\r?\n/)) {
        if (line.startsWith('## ')) section = line.slice(3).trim();
        if (!line.startsWith('|')) continue;
        const cells = line
            .split('|')
            .slice(1, -1)
            .map((c) => c.trim());
        if (cells.length < 4) continue;
        if (cells[1] === 'Status') continue; // header
        if (/^[-:\s]+$/.test(cells[0])) continue; // separator
        rows.push({
            section,
            claim: cells[0].replace(/\s+/g, ' ').trim(),
            status: cells[1].replace(/\*\*/g, '').trim(),
            text: cells.slice(2).join(' '),
        });
    }
    return rows;
}

/** Does a row name a test anywhere in its code or evidence columns? */
function citesATest(text) {
    TEST_CITATION.lastIndex = 0;
    return TEST_CITATION.test(text);
}

/**
 * Does this cited path exist?
 *
 * An ADR is cited by number — `docs/adr/ADR-0022` — because the slug after the
 * number is long and changes. That is a legitimate citation and resolves by
 * prefix; nothing else does.
 */
async function pathResolves(cited) {
    try {
        await fs.access(path.join(ROOT, cited));
        return true;
    } catch {}
    const dir = path.dirname(cited);
    const base = path.basename(cited);
    if (!/^ADR-\d{4}$/.test(base)) return false;
    try {
        const entries = await fs.readdir(path.join(ROOT, dir));
        return entries.some((e) => e.startsWith(base + '-'));
    } catch {
        return false;
    }
}

async function main() {
    const markdown = await fs.readFile(REGISTER, 'utf8');
    const rows = parseRows(markdown);

    if (rows.length < 100) {
        console.error(
            `\n  Read only ${rows.length} rows from docs/CLAIMS.md. The register has had more than\n` +
                `  that since 2026-08-29, so the parser is broken rather than the register being\n` +
                `  short. Refusing to report on a register this did not read.\n`,
        );
        process.exit(2);
    }

    // ── Rule 1: a Works row names a test ────────────────────────────────────
    const needTest = rows.filter((r) => REQUIRES_TEST.has(r.status));
    const uncited = needTest
        .filter((r) => !citesATest(r.text))
        .map((r) => r.claim)
        .sort();

    // ── Rule 2: every cited test exists ─────────────────────────────────────
    const testFiles = new Set(await fs.readdir(path.join(ROOT, 'tests')));
    const danglingTests = [];
    for (const row of rows) {
        for (const cited of row.text.match(TEST_CITATION) || []) {
            if (!testFiles.has(path.basename(cited))) {
                danglingTests.push({ claim: row.claim, cited });
            }
        }
    }

    // ── Rule 3: every cited repository path exists ──────────────────────────
    const danglingPaths = [];
    const seenPaths = new Set();
    let externalPaths = 0;
    for (const row of rows) {
        for (const m of row.text.matchAll(PATH_CITATION)) {
            const [, repo, cited] = m;
            const key = (repo || '') + cited;
            if (seenPaths.has(key)) continue;
            seenPaths.add(key);
            // Another repository is not checked out here. What the prefix buys is
            // that a reader knows WHERE to look, which a bare path did not tell them.
            if (repo) {
                externalPaths++;
                continue;
            }
            if (!(await pathResolves(cited))) danglingPaths.push({ claim: row.claim, cited });
        }
    }

    if (process.argv.includes('--write-baseline')) {
        await fs.writeFile(
            BASELINE_PATH,
            JSON.stringify({ uncitedWorksRows: uncited }, null, 2) + '\n',
            'utf8',
        );
        console.log(
            `\n  Baseline written. ${needTest.length} Works row(s), ${uncited.length} citing no test.\n`,
        );
        return;
    }

    let baseline = { uncitedWorksRows: [] };
    try {
        baseline = JSON.parse(await fs.readFile(BASELINE_PATH, 'utf8'));
    } catch {
        console.log('\n  No baseline. Run with --write-baseline to record the current state.\n');
    }

    const newlyUncited = uncited.filter((c) => !baseline.uncitedWorksRows.includes(c));
    const nowCited = baseline.uncitedWorksRows.filter((c) => !uncited.includes(c));

    let bad = false;

    console.log(
        `\n  Claims register evidence — ${rows.length} row(s), ${needTest.length} at Works\n` +
            `  --------------------------------------------------------------`,
    );

    if (newlyUncited.length) {
        bad = true;
        console.log('\n  WORKS WITHOUT A TEST — the register defines Works as "implemented, and an');
        console.log('  automated test demonstrates it". These rows name no test:\n');
        for (const c of newlyUncited) console.log(`    ${c}`);
        console.log(
            `\n  Cite the test in the row, or state the claim at the status the evidence\n` +
                `  actually supports. Partial with a stated limit is a pass; Works without a\n` +
                `  test is the claim this register exists to prevent.\n`,
        );
    }

    if (nowCited.length) {
        bad = true;
        console.log('\n  STALE BASELINE ENTRIES — these rows now cite a test; re-record:\n');
        for (const c of nowCited) console.log(`    ${c}`);
        console.log('\n  Run with --write-baseline.\n');
    }

    if (danglingTests.length) {
        bad = true;
        console.log('\n  CITED TEST DOES NOT EXIST — a row points at a file that is not in tests/:\n');
        for (const d of danglingTests) console.log(`    ${d.cited}\n      cited by: ${d.claim}`);
        console.log('');
    }

    if (danglingPaths.length) {
        bad = true;
        console.log('\n  CITED PATH DOES NOT EXIST — a row points at a file that is not in the tree:\n');
        for (const d of danglingPaths) console.log(`    ${d.cited}\n      cited by: ${d.claim}`);
        console.log(
            `\n  A pointer that has rotted is worse than none: it reads as evidence and cannot\n` +
                `  be followed. If the file lives in another repository, name that repository.\n`,
        );
    }

    if (bad) process.exit(1);

    console.log(
        `\n  PASSED  every Works row names a test, and every citation resolves.\n` +
            `          ${uncited.length} recorded exception(s), ${seenPaths.size - externalPaths} path citation(s)\n` +
            `          checked here, ${externalPaths} declared in another repository.\n`,
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(2);
});
