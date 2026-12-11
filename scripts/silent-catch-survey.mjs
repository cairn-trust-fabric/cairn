#!/usr/bin/env node
/**
 * scripts/silent-catch-survey.mjs
 * -------------------------------
 * Find `catch` blocks that leave a variable at a value a CONSUMER CANNOT TELL
 * FROM A LEGITIMATE RESULT.
 *
 * ── WHY THIS IS A FILE AND NOT A NUMBER IN THE HANDOVER ─────────────────────
 * `docs/HANDOVER.md` carried "150 catch blocks under src/ discard the error
 * entirely, 80 of them assigning inside an awaited try". Both figures were
 * wrong, because they came from grep, and grep cannot see scope. The real
 * figures are below and they are reproducible, which is the entire point:
 * `tests/audit_rotation_zero_loss.test.js` exists because a measurement was
 * taken by hand, believed for weeks, and could not be repeated by the person
 * who took it. A survey that lives in a commit message is that defect again.
 *
 * ── WHY IT IS NOT A GATE ────────────────────────────────────────────────────
 * Run against 2026-09-20 `main` this reports 72 sites. Of the 15 read by hand,
 * **4 were defects and 11 were correct code** -- failures handled properly in a
 * shape the classifier cannot see. A gate at that precision is a gate somebody
 * switches off, and this repository has written down what that costs. So this
 * MEASURES. It exits 0 always. Judgement stays with the reader.
 *
 * ── WHAT IT DOES AND DOES NOT FLAG, AND HOW THAT WAS ARRIVED AT ─────────────
 * The first version asked "does this catch log anything?" and flagged
 * `governanceGate`'s two AST-analyser catches -- which are among the most
 * carefully written error paths in the project, assigning `{ checked: false,
 * reason }` into the signed decision record. Three refinements followed, each
 * forced by a false positive on code that was already right:
 *
 *   1. A value that SAYS IT IS NOT A RESULT is not a swallow. An object
 *      carrying `checked`, `ok`, `error`, `reason`, `failed`, `partial` or the
 *      error itself is a report. (Found on `governanceGate.js:1037`.)
 *   2. A COMPOUND assignment is a counter, and a counter is a record.
 *      `malformedLines += 1` is how `evidenceBundle` now says how much of the
 *      audit stream it could not read. (Found on the fix made hours earlier.)
 *   3. The record may live in a SIBLING variable. `evidenceBundle`'s outer
 *      catch assigns `auditRead` while the try was filling `auditLines`; what
 *      matters is that a durable record exists, not which name holds it.
 *   4. The record may be a PROPERTY. `sources.audit = { read: false, error }`
 *      is a record; counting only bare identifiers made this file flag the
 *      `telemetry.js` fix it had itself pointed at, one hour after it was
 *      written. Each of the four refinements has the same cause -- the tool
 *      seeing less than the code says -- which is the argument in the section
 *      below, made against the tool itself.
 *
 * A catch that `return`s or `throw`s also changes control flow, so the caller
 * cannot proceed on a phantom value, and is not flagged.
 *
 * Known blind spot 1: an EXISTENCE PROBE. `windowsSandbox.js:757/765/774` poll
 * with `fs.access` inside a loop, where the catch means "not there yet" and the
 * exception IS the expected branch. No parsing distinguishes that from a
 * swallow, and it is written down rather than chased -- which is this header's
 * own argument applied to itself.
 *
 * Known blind spot 2: a catch whose recovery is CORRECT BY CONTEXT --
 * `enterpriseCeilings.loadCeilings` fails open deliberately, documents why, and
 * is backed by a real chokepoint in `governanceGate`. No parser can see that.
 * Read the site before believing the tool.
 *
 * Usage:  npm run survey:silent-catch  [-- --json]
 */
import { readFile, readdir } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');

async function jsFiles(dir, out = []) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await jsFiles(full, out);
        else if (e.name.endsWith('.js')) out.push(full);
    }
    return out;
}

const anyNode = (node, pred) => {
    let found = false;
    walk.full(node, (n) => {
        if (!found && pred(n)) found = true;
    });
    return found;
};

/** Does the body reach a human, a record, or the caller? */
const reports = (body) =>
    anyNode(body, (n) => {
        if (n.type === 'ThrowStatement' || n.type === 'ReturnStatement') return true;
        if (n.type !== 'CallExpression') return false;
        const c = n.callee;
        const txt =
            c.type === 'MemberExpression'
                ? `${c.object?.name ?? ''}.${c.property?.name ?? ''}`
                : (c.name ?? '');
        return /console|log|warn|error|audit|trace|report|broadcast|emit|push|notify|record/i.test(txt);
    });

/** Does this expression CARRY the failure -- name the error, or say "not checked"? */
const carriesFailure = (expr, param) =>
    !!expr &&
    anyNode(
        expr,
        (n) =>
            (n.type === 'Identifier' && !!param && n.name === param) ||
            (n.type === 'Property' &&
                !!n.key?.name &&
                /^(checked|ok|error|reason|failed|err|message|stale|partial|complete)$/i.test(n.key.name)),
    );

/** A bare default -- null, undefined, [], {}, a literal -- with nothing said. */
function isBareDefault(expr, param) {
    if (!expr) return true;
    if (carriesFailure(expr, param)) return false;
    if (expr.type === 'Literal') return true;
    if (expr.type === 'Identifier' && expr.name === 'undefined') return true;
    if (expr.type === 'ArrayExpression' && expr.elements.length === 0) return true;
    if (expr.type === 'ObjectExpression' && expr.properties.length === 0) return true;
    return false;
}

/** Names assigned in the try that were NOT declared there, so they outlive it. */
function outerAssignments(tryBlock) {
    const declared = new Set();
    walk.full(tryBlock, (n) => {
        if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier') declared.add(n.id.name);
    });
    const assigned = new Set();
    walk.full(tryBlock, (n) => {
        if (
            n.type === 'AssignmentExpression' &&
            n.left?.type === 'Identifier' &&
            !declared.has(n.left.name)
        ) {
            assigned.add(n.left.name);
        }
    });
    return [...assigned];
}

const findings = [];
const totals = { catches: 0, files: 0 };

for (const file of await jsFiles(SRC)) {
    totals.files += 1;
    const src = await readFile(file, 'utf8');
    let ast;
    try {
        ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    } catch (e) {
        console.error(`  ! could not parse ${path.relative(ROOT, file)}: ${e.message}`);
        continue;
    }

    walk.full(ast, (n) => {
        if (n.type !== 'TryStatement' || !n.handler) return;
        totals.catches += 1;

        const handler = n.handler;
        const param = handler.param?.type === 'Identifier' ? handler.param.name : null;

        const outer = outerAssignments(n.block);
        if (outer.length === 0) return; // nothing outlives the try
        if (!anyNode(n.block, (x) => x.type === 'AwaitExpression')) return; // the shape that bit
        if (reports(handler.body)) return;

        // Does the catch record the failure ANYWHERE durable?
        let recorded = false;
        walk.full(handler.body, (x) => {
            if (x.type !== 'AssignmentExpression') return;
            // Identifier OR MemberExpression. `sources.audit = { read: false,
            // error }` is a record, and the first version of this file counted
            // only bare identifiers -- so it flagged the fix in
            // `telemetry.js` that this survey had itself pointed at, one hour
            // after that fix was written. Fourth refinement, same cause as the
            // other three: the tool seeing less than the code says.
            if (x.left?.type !== 'Identifier' && x.left?.type !== 'MemberExpression') return;
            if (x.operator !== '=' || !isBareDefault(x.right, param)) recorded = true;
        });
        if (recorded) return;

        findings.push({
            file: path.relative(ROOT, file),
            line: handler.loc.start.line,
            empty: handler.body.body.length === 0,
            leaves: outer,
        });
    });
}

if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ totals, findings }, null, 2));
} else {
    console.log(
        `\nSilent-default catch survey — ${totals.files} files, ${totals.catches} catch blocks under src/\n`,
    );
    for (const f of findings) {
        console.log(`  ${f.file}:${f.line}${f.empty ? '  [EMPTY]' : ''}  leaves ${f.leaves.join(', ')}`);
    }
    console.log(
        `\n  ${findings.length} sites, ${findings.filter((f) => f.empty).length} with an empty catch body.` +
            `\n  These are CANDIDATES, not defects. Read each one — the header says why.\n`,
    );
}

// Always 0. This measures; it does not gate. See the header.
process.exit(0);
