/**
 * scripts/intent-coverage.js
 * ---------------------------
 * Answers a question that is otherwise a matter of impression: what can CAIRN
 * actually be asked to do, and what can it do that nobody can ask for?
 *
 * THE FAILURE MODE THIS EXISTS TO EXPOSE
 * CAIRN's routing model chooses an `action` from the tool registry. That list is
 * built at runtime, which is a genuine strength — a new tool becomes routable with
 * no prompt change. But it has an exact inverse: a capability that is NOT a
 * registered tool is invisible to intent, however plainly the operator asks for it.
 *
 * The router then falls back to `reply_to_user` and CAIRN answers conversationally
 * about something it could have done. To the operator that is indistinguishable
 * from a refusal or a misunderstanding, and it is neither. It is unawareness, and
 * it is silent — nothing logs "I had no vocabulary for that", because from the
 * router's point of view nothing went wrong.
 *
 * Licence activation and the SOTA fleet assessment were both in exactly this state:
 * fully implemented, reachable over HTTP and from the UI, and unreachable by asking.
 *
 * WHAT THIS REPORTS
 *   1. Registered tools, and how each is treated by the approval gate.
 *   2. HTTP endpoints that mutate state but have no corresponding tool — the
 *      "CAIRN can do this but cannot be asked" set.
 *   3. Tools that are auto-approved, listed explicitly, because that set is the
 *      real security boundary and it should never grow by accident.
 *
 * It is a report, not a test. There is no correct number of uncovered endpoints;
 * plenty of them should never be conversational. The value is in looking at the
 * list deliberately rather than discovering an omission through a user's confusion.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** Tool names declared in the native definitions file. */
function registeredTools() {
    const src = read('tools/definitions.js');
    return [...src.matchAll(/^\s*name:\s*'([a-z0-9_]+)'/gm)].map((m) => m[1]);
}

/** How the default-deny gate classifies each tool. */
function approvalClasses() {
    const src = read('tools/executor.js');
    const grab = (setName) => {
        const m = src.match(new RegExp(`const ${setName} = new Set\\(\\[([\\s\\S]*?)\\]\\)`));
        return m ? [...m[1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]) : [];
    };
    return {
        readOnly: grab('READ_ONLY_TOOLS'),
        lowRiskAuto: grab('LOW_RISK_AUTO_TOOLS'),
        selfGated: grab('SELF_GATED_TOOLS'),
    };
}

/** State-changing HTTP endpoints, as a proxy for "capabilities that exist". */
function mutatingEndpoints() {
    const src = read('src/api/server.js');
    return [...src.matchAll(/app\.(post|put|patch|delete)\(\s*'([^']+)'/g)].map((m) => ({
        method: m[1].toUpperCase(),
        route: m[2],
    }));
}

/**
 * Crude but useful: does any registered tool name share meaningful words with the
 * endpoint path? Deliberately generous — the goal is to shrink the list a human
 * has to think about, not to be authoritative about coverage.
 */
function looksCovered(route, tools) {
    const words = route
        .split(/[/\-_]/)
        .filter((w) => w.length > 3 && !['api', 'from'].includes(w))
        .map((w) => w.toLowerCase());
    if (words.length === 0) return true;
    return tools.some((t) => {
        const tw = t.split('_');
        return words.some((w) => tw.some((x) => x.includes(w) || w.includes(x)));
    });
}

function main() {
    const tools = registeredTools();
    const cls = approvalClasses();
    const endpoints = mutatingEndpoints();

    const auto = new Set([...cls.readOnly, ...cls.lowRiskAuto, ...cls.selfGated]);
    const needsApproval = tools.filter((t) => !auto.has(t));

    console.log('\n=== INTENT COVERAGE ===\n');
    console.log(`Registered native tools: ${tools.length}`);
    console.log(`  read-only (no prompt):        ${cls.readOnly.length}`);
    console.log(`  low-risk auto (no prompt):    ${cls.lowRiskAuto.length}`);
    console.log(`  self-gated (own prompt):      ${cls.selfGated.length}`);
    console.log(`  default-deny (asks first):    ${needsApproval.length}`);

    console.log('\n--- Runs without asking. This IS the security boundary. ---');
    for (const t of [...cls.readOnly, ...cls.lowRiskAuto].sort()) {
        console.log(`  ${t}`);
    }

    const uncovered = endpoints.filter((e) => !looksCovered(e.route, tools));
    console.log(`\n--- State-changing endpoints with no obvious tool (${uncovered.length}) ---`);
    console.log('    CAIRN can do these, but cannot be ASKED to. Not all of them should be');
    console.log('    conversational — the point is to decide, rather than to find out later.\n');
    for (const e of uncovered) console.log(`  ${e.method.padEnd(6)} ${e.route}`);

    console.log('\n--- Tools with no handler in executor.js ---');
    const execSrc = read('tools/executor.js');
    const orphaned = tools.filter((t) => !execSrc.includes(`'${t}'`));
    if (orphaned.length === 0) {
        console.log('  none: every registered tool has an implementation.');
    } else {
        for (const t of orphaned) console.log(`  ${t}  (routable, but would fail if chosen)`);
    }
    console.log('');
}

main();
