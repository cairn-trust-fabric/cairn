/**
 * scripts/enforcement/route-parity.mjs
 * ------------------------------------
 * E1c — the two turn routes must not drift apart silently.
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
 *
 * `#processIntentInner` and `#processIntentLocalFirstInner` disagreed FOUR times
 * in three days:
 *
 *   §75.2  the composer was constructed wrongly on both, differently
 *   §76.3  the self-administration guard sat on the wrong side of an early return
 *   §78.4  the action allow-list existed on one route only
 *   §82    the answering dispatch had to be wired at four separate sites
 *
 * `server.js` sends message #1 of a conversation to `processIntent` and every
 * message after it to `processIntentLocalFirst`. So a guard present on one route
 * and absent from the other is not a stylistic difference — it means the control
 * applies to the first thing a user says and to nothing else they say.
 *
 * The handover states the rule and could not enforce it: *"anything added to one
 * must be assumed missing from the other until checked."* Assumed, by a person,
 * every time. This is that check.
 *
 * ── WHY IT COMPARES CALLS AND NOT BEHAVIOUR ─────────────────────────────────
 *
 * The routes are legitimately different — one runs a cheap local routing model
 * first — so demanding identical bodies would be nonsense and would be switched
 * off. What must not differ is which *guards* run.
 *
 * A guard, operationally, is a function the route calls. Comparing the set of
 * called names catches "added here, not there" precisely, which is what all four
 * recorded drifts were. It cannot catch a guard called on both routes with
 * different arguments — stated so nobody reads a pass as more than it is.
 *
 * ── A RATCHET, FOR THE REASON E1b IS ONE ────────────────────────────────────
 *
 * The routes differ today in ways that are correct. Those differences are
 * recorded; the set may only shrink. A NEW asymmetry fails, and so does a
 * recorded one that has since been resolved — a suppression outliving its cause
 * is the pattern this whole track exists to catch.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TARGET = path.join(ROOT, 'src/orchestrator/index.js');
const BASELINE_PATH = path.join(ROOT, 'scripts/enforcement/route-parity.baseline.json');

const ROUTE_A = '#processIntentInner';
const ROUTE_B = '#processIntentLocalFirstInner';

/**
 * A class member body, from its declaration to the line before the next member.
 *
 * Deliberately line-based rather than brace-matched. Brace matching has to
 * understand strings, template literals, regex literals and comments to be
 * correct, and this file is 4,400 lines of all four. Members in this class are
 * declared at exactly four spaces of indent, which is a property the formatter
 * enforces, so the next such line is the end of the current member.
 */
function memberBody(lines, declRegex) {
    const start = lines.findIndex((l) => declRegex.test(l));
    if (start === -1) return null;
    const nextMember = /^ {4}(?:async\s+)?(?:static\s+)?[#a-zA-Z_$][\w$]*\s*\(/;
    for (let i = start + 1; i < lines.length; i++) {
        if (nextMember.test(lines[i])) return { start, end: i, text: lines.slice(start, i).join('\n') };
    }
    return { start, end: lines.length, text: lines.slice(start).join('\n') };
}

/**
 * Strip comments so a name mentioned in prose is not read as a call.
 *
 * ── WHY THE STRING STRIPPERS ARE LINE-BOUNDED, AND TEMPLATES ARE LEFT ALONE ──
 *
 * The first version used `/'(?:\\.|[^'\\])*'/g`. `[^'\\]` matches newlines, so a
 * single apostrophe in prose — "doesn't" — paired with the next quote hundreds of
 * lines away and deleted everything between them. It silently removed four real
 * guard calls from one route and reported them as missing.
 *
 * **The checker was wrong and the code was right**, which is the most damaging
 * way for an enforcement tool to fail: it manufactures work and, once its output
 * is known to be untrustworthy, it gets ignored — including on the day it is
 * finally correct. Hence `[^'\\\n]`: a string literal that reaches a newline is
 * malformed anyway, so refusing to span one loses nothing.
 *
 * Template literals are deliberately NOT stripped. `${resolveThing()}` inside one
 * is a real call, and removing it would hide exactly the drift this looks for.
 */
function stripNoise(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1 ');
}

/**
 * Every function this body calls, by name.
 *
 * Keywords are excluded — `if (`, `catch (` and friends are not calls, and a
 * checker that reported `if` missing from one route would be ignored on sight.
 */
const NOT_CALLS = new Set([
    'if',
    'for',
    'while',
    'switch',
    'catch',
    'return',
    'typeof',
    'await',
    'function',
    'super',
    'constructor',
    'Number',
    'String',
    'Boolean',
    'Array',
    'Object',
    'JSON',
    'Promise',
    'Error',
    'Set',
    'Map',
    'Date',
    'Math',
    'require',
    'import',
]);

function calledNames(body) {
    const clean = stripNoise(body);
    const names = new Set();
    // this.#guard(  ·  this.guard(  ·  obj.method(  ·  bareFunction(
    for (const m of clean.matchAll(/(?:this\.)?(#?[A-Za-z_$][\w$]*)\s*\(/g)) {
        const n = m[1];
        if (NOT_CALLS.has(n)) continue;
        names.add(n);
    }
    return names;
}

function fmt(set) {
    return [...set].sort();
}

async function main() {
    const src = await fs.readFile(TARGET, 'utf8');
    const lines = src.split('\n');

    const a = memberBody(lines, new RegExp(`^\\s{4}async\\s+${ROUTE_A}\\s*\\(`));
    const b = memberBody(lines, new RegExp(`^\\s{4}async\\s+${ROUTE_B}\\s*\\(`));

    if (!a || !b) {
        console.error(
            `\nCould not locate both routes in ${path.relative(ROOT, TARGET)}.\n` +
                `Found ${ROUTE_A}: ${!!a}, ${ROUTE_B}: ${!!b}.\n` +
                `If a route was renamed, update this checker in the SAME commit —\n` +
                `a parity check that silently stops finding its subject enforces nothing.\n`,
        );
        process.exit(2);
    }

    const callsA = calledNames(a.text);
    const callsB = calledNames(b.text);

    const onlyA = fmt(new Set([...callsA].filter((n) => !callsB.has(n))));
    const onlyB = fmt(new Set([...callsB].filter((n) => !callsA.has(n))));

    const current = { onlyA, onlyB };

    if (process.argv.includes('--write-baseline')) {
        await fs.writeFile(BASELINE_PATH, JSON.stringify(current, null, 2) + '\n', 'utf8');
        console.log(
            `\nBaseline written. ${ROUTE_A} lines ${a.start + 1}-${a.end}, ` +
                `${ROUTE_B} lines ${b.start + 1}-${b.end}.\n` +
                `  only in ${ROUTE_A}: ${onlyA.length}\n  only in ${ROUTE_B}: ${onlyB.length}\n`,
        );
        return;
    }

    let baseline = { onlyA: [], onlyB: [] };
    try {
        baseline = JSON.parse(await fs.readFile(BASELINE_PATH, 'utf8'));
    } catch {
        console.log('\nNo baseline. Run with --write-baseline to record the current state.\n');
    }

    const newA = onlyA.filter((n) => !baseline.onlyA.includes(n));
    const newB = onlyB.filter((n) => !baseline.onlyB.includes(n));
    const goneA = baseline.onlyA.filter((n) => !onlyA.includes(n));
    const goneB = baseline.onlyB.filter((n) => !onlyB.includes(n));

    let bad = false;

    if (newA.length || newB.length) {
        bad = true;
        console.log('\nNEW ROUTE ASYMMETRY — a call exists on one turn route and not the other:');
        for (const n of newA) console.log(`  ${n}  —  in ${ROUTE_A}, NOT in ${ROUTE_B}`);
        for (const n of newB) console.log(`  ${n}  —  in ${ROUTE_B}, NOT in ${ROUTE_A}`);
        console.log(
            `\nserver.js sends message #1 of a conversation to processIntent and every\n` +
                `message after it to processIntentLocalFirst. A guard on one route only\n` +
                `applies to the first thing a user says and to nothing else they say.\n` +
                `This drifted four times in three days (handover §75.2, §76.3, §78.4, §82).\n\n` +
                `Add it to the other route, or record it with --write-baseline if the\n` +
                `difference is genuinely correct.\n`,
        );
    }

    if (goneA.length || goneB.length) {
        bad = true;
        console.log('\nSTALE BASELINE ENTRIES — these asymmetries are resolved; re-record:');
        for (const n of [...goneA, ...goneB]) console.log(`  ${n}`);
        console.log('\nRun with --write-baseline.\n');
    }

    if (bad) process.exit(1);

    console.log(
        `\nRoute parity holds. ${callsA.size} calls in ${ROUTE_A}, ${callsB.size} in ${ROUTE_B}, ` +
            `${onlyA.length + onlyB.length} recorded difference(s).\n`,
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(2);
});
