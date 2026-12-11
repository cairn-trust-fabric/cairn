/**
 * scripts/enforcement/adr-invariants.mjs
 * --------------------------------------
 * E1a — an ADR clause that nothing tests.
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
 *
 * The rules that went unenforced were not in the code. They were in the ADRs and
 * in module headers, written down carefully, and then not implemented:
 *
 *   ADR-0010 §1  "ALL VERIFICATION ... is not configurable to cloud"
 *                — the pinned set had one key; CRUCIBLE was cloud-backable
 *   pillarContracts  "BLOCKING — execution stops rather than proceeding"
 *                — the function implementing it has no caller (E2)
 *   pillarContracts  "Advisory now means SURFACED, not silent"
 *                — surfaced on one pillar of four (E3)
 *   ADR-0019     stale Status header, read as truth twice (§79, §83.1)
 *
 * `docs/CLAIMS.md` already applies this discipline to *capabilities*: a claim may
 * not be made without a code column and a test column. **Nothing applied it to the
 * decisions the code is supposed to implement**, which is where these rules lived.
 *
 * ── WHY MARKED CLAUSES AND NOT AUTOMATIC EXTRACTION ─────────────────────────
 *
 * The obvious design is to find every MUST / "is not" / "unconditionally" in every
 * Decision section and demand a test. Across 22 ADRs that produces hundreds of
 * findings, most of them prose rather than testable propositions, and a checker
 * with hundreds of findings is a checker nobody reads. E1b's first version failed
 * on 94 and would have been switched off within a day.
 *
 * So an invariant is **declared deliberately**, by putting a marker in the ADR:
 *
 *     <!-- INVARIANT: ADR-0019-2-single-chokepoint -->
 *
 * HTML comments are invisible in rendered markdown, so the ADR still reads as
 * prose. A test claims it with the same token in a comment or a test name:
 *
 *     // INVARIANT: ADR-0019-2-single-chokepoint
 *
 * The registry then grows by decision rather than by scrape, and every entry is
 * one someone thought was worth holding.
 *
 * ── WHAT IT ENFORCES, IN BOTH DIRECTIONS ────────────────────────────────────
 *
 *   uncovered   an ADR declares an invariant and no test cites it
 *   dangling    a test cites an id no ADR declares — a rule renamed or deleted
 *               out from under its test, which leaves the test asserting
 *               something no decision claims any more
 *
 * `dangling` matters as much as `uncovered`. A test citing a deleted invariant is
 * how a suite comes to enforce a rule the project has abandoned, and nobody
 * notices because it is green.
 *
 * ── THE BASELINE IS THE POINT, NOT A CONCESSION ─────────────────────────────
 *
 * Uncovered invariants are recorded and may only shrink. That turns "stated but
 * not enforced" from an invisible property of the codebase into a numbered list
 * that gets shorter — which is the whole objective of track E. An invariant that
 * gains a test and is not removed from the baseline also fails.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ADR_DIR = path.join(ROOT, 'docs/adr');
const TEST_DIR = path.join(ROOT, 'tests');
const BASELINE_PATH = path.join(ROOT, 'scripts/enforcement/adr-invariants.baseline.json');

const DECLARE = /<!--\s*INVARIANT:\s*([A-Za-z0-9-]+)\s*-->/g;
const CITE = /INVARIANT:\s*([A-Za-z0-9-]+)/g;

async function walk(dir, filter, out = []) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full, filter, out);
        else if (filter(e.name)) out.push(full);
    }
    return out;
}

/** The prose immediately before a marker, for a report that reads like the ADR. */
function clauseFor(text, markerIndex) {
    const before = text.slice(0, markerIndex).trimEnd();
    const lines = before.split('\n').filter((l) => l.trim());
    const tail = lines.slice(-3).join(' ');
    return tail
        .replace(/[*_`>#]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(-190);
}

async function main() {
    const adrFiles = await walk(ADR_DIR, (n) => n.endsWith('.md'));
    const testFiles = await walk(TEST_DIR, (n) => /\.(m?js)$/.test(n));

    /** id -> { adr, clause } */
    const declared = new Map();
    for (const f of adrFiles) {
        const text = await fs.readFile(f, 'utf8');
        for (const m of text.matchAll(DECLARE)) {
            declared.set(m[1], {
                adr: path.basename(f),
                clause: clauseFor(text, m.index),
            });
        }
    }

    /** id -> [test files] */
    const cited = new Map();
    for (const f of testFiles) {
        const text = await fs.readFile(f, 'utf8');
        for (const m of text.matchAll(CITE)) {
            const id = m[1];
            if (!cited.has(id)) cited.set(id, []);
            const rel = path.relative(ROOT, f).replace(/\\/g, '/');
            if (!cited.get(id).includes(rel)) cited.get(id).push(rel);
        }
    }

    const uncovered = [...declared.keys()].filter((id) => !cited.has(id)).sort();
    const dangling = [...cited.keys()].filter((id) => !declared.has(id)).sort();

    if (process.argv.includes('--write-baseline')) {
        await fs.writeFile(BASELINE_PATH, JSON.stringify({ uncovered }, null, 2) + '\n', 'utf8');
        console.log(`\nBaseline written. ${declared.size} declared · ${uncovered.length} uncovered.\n`);
        return;
    }

    let baseline = { uncovered: [] };
    try {
        baseline = JSON.parse(await fs.readFile(BASELINE_PATH, 'utf8'));
    } catch {
        console.log('\nNo baseline. Run with --write-baseline to record the current state.\n');
    }

    const newlyUncovered = uncovered.filter((id) => !baseline.uncovered.includes(id));
    const nowCovered = baseline.uncovered.filter((id) => !uncovered.includes(id));

    let bad = false;

    if (dangling.length) {
        bad = true;
        console.log(`\nDANGLING CITATIONS (${dangling.length}) — a test cites an invariant no ADR declares:`);
        for (const id of dangling) console.log(`  ${id}  cited by ${cited.get(id).join(', ')}`);
        console.log(
            '\nThe rule was renamed or deleted out from under its test, which leaves the\n' +
                'test enforcing something no decision claims any more — green, and wrong.\n',
        );
    }

    if (newlyUncovered.length) {
        bad = true;
        console.log(
            `\nNEWLY UNCOVERED INVARIANTS (${newlyUncovered.length}) — declared in an ADR, tested nowhere:`,
        );
        for (const id of newlyUncovered) {
            const d = declared.get(id);
            console.log(`  ${id}  (${d.adr})\n      "${d.clause}"`);
        }
        console.log('\nWrite a test citing it, or stop declaring it an invariant.\n');
    }

    if (nowCovered.length) {
        bad = true;
        console.log(`\nSTALE BASELINE ENTRIES (${nowCovered.length}) — now covered; remove them:`);
        for (const id of nowCovered) console.log(`  ${id}  now cited by ${cited.get(id).join(', ')}`);
        console.log('\nRe-record with --write-baseline.\n');
    }

    if (bad) process.exit(1);

    const covered = declared.size - uncovered.length;
    console.log(
        `\nADR invariants: ${covered}/${declared.size} covered by a citing test · ` +
            `${uncovered.length} known uncovered (baseline).\n`,
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(2);
});
