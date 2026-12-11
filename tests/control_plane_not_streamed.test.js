/**
 * tests/control_plane_not_streamed.test.js
 * ----------------------------------------
 * A model call whose output is NOT the answer must not stream into the
 * answer's position.
 *
 * ── THE DEFECT, FOUND BY THE FIRST OUTSIDE REVIEW (2026-09-19) ──────────────
 *
 * Asking CAIRN for its status rendered this into the chat bubble, and left it
 * there for several seconds before prose replaced it:
 *
 *     {"capability":"general","instruction":"Report CAIRN's configuration...",
 *      "action":"cairn_status","actionArgs":{"section":"all"}}
 *
 * That is the local fallback ROUTING call. It is constrained by
 * `ROUTING_SCHEMA`, so its output is a control-plane decision BY CONSTRUCTION
 * and can never be an answer -- and it passed `broadcastMsg` straight through,
 * so every token of the decision was painted where the reply goes.
 *
 * ── THE REASONING ALREADY EXISTED, ONE PATH OVER ────────────────────────────
 *
 * The FORGE code-generation path had already solved this, with a long and
 * correct comment: what streams there is raw output, before the artefact is
 * extracted, the syntax checked, the sandbox run and up to three repair cycles
 * applied, so the operator was shown something provisional in the position
 * reserved for something established.
 *
 * None of that was specific to FORGE. The wrapper was a local `const` in one
 * method, so the routing call could not have used it without copying it.
 * Written to the instance, not the class -- the same shape as the import guard
 * scoped to twelve builtin names and H-4's fix handing its value to cmd.exe.
 *
 * ── WHAT THIS ASSERTS ───────────────────────────────────────────────────────
 *
 * A structural rule with a precise trigger: **a `runLocalModel` call that is
 * given a response schema is a control-plane call, and must not be given a raw
 * broadcaster.** It may be given `null`, or the suppressing wrapper.
 *
 * Schema-constrained is the right test rather than a list of call sites,
 * because the list is what went stale.
 */

import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';

const ORCHESTRATOR = fileURLToPath(new URL('../src/orchestrator/index.js', import.meta.url));

/**
 * Comments are BLANKED, never deleted -- line numbers keep matching the file,
 * and the prose explaining this rule mentions `broadcastMsg` several times.
 * A scanner that read its own documentation would report the explanation as the
 * crime, which is the failure tests/shutdown_handlers.test.js recorded.
 */
function stripComments(src) {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/^(\s*)\/\/.*$/gm, '$1')
        .replace(/([^:])\/\/.*$/gm, '$1');
}

/** Every `runLocalModel(...)` call, as {args, line}, by paren matching. */
function callsOf(src, fnName) {
    const out = [];
    const needle = `${fnName}(`;
    let from = 0;
    for (;;) {
        const at = src.indexOf(needle, from);
        if (at === -1) break;
        from = at + needle.length;
        // Skip a definition rather than a call.
        const before = src.slice(Math.max(0, at - 10), at);
        if (/function\s+$/.test(before)) continue;

        let depth = 1;
        let i = from;
        while (i < src.length && depth > 0) {
            const c = src[i];
            if (c === '(') depth++;
            else if (c === ')') depth--;
            i++;
        }
        const inner = src.slice(from, i - 1);

        // Split on TOP-LEVEL commas only.
        const args = [];
        let cur = '';
        let d = 0;
        for (const ch of inner) {
            if ('([{'.includes(ch)) d++;
            else if (')]}'.includes(ch)) d--;
            if (ch === ',' && d === 0) {
                args.push(cur.trim());
                cur = '';
            } else cur += ch;
        }
        if (cur.trim()) args.push(cur.trim());

        out.push({ args, line: src.slice(0, at).split('\n').length });
    }
    return out;
}

describe('a control-plane decision is never painted where the answer goes', () => {
    let calls;
    beforeAll(async () => {
        calls = callsOf(stripComments(await readFile(ORCHESTRATOR, 'utf8')), 'runLocalModel');
    });

    test('the sweep found the call sites, so the rule below is not an empty loop', () => {
        expect(calls.length).toBeGreaterThanOrEqual(6);
    });

    test('THE PROPERTY: a schema-constrained call is not given a raw broadcaster', () => {
        const offenders = [];
        for (const { args, line } of calls) {
            const broadcaster = args[3] || '';
            const schema = args[4] || '';
            const isControlPlane = /_SCHEMA\b/.test(schema);
            if (!isControlPlane) continue;
            // `null` and the suppressing wrapper are both correct. A bare
            // identifier that forwards everything is not.
            if (/^broadcastMsg$/.test(broadcaster)) {
                offenders.push(`runLocalModel at line ${line} streams a ${schema.trim()} decision`);
            }
        }
        expect(offenders).toEqual([]);
    });

    test('at least one control-plane call exists, or the property is vacuous', () => {
        const controlPlane = calls.filter(({ args }) => /_SCHEMA\b/.test(args[4] || ''));
        expect(controlPlane.length).toBeGreaterThan(0);
    });

    test('the suppressor forwards everything except the token stream', async () => {
        // Behavioural, not structural: the wrapper is the control, so what it
        // drops and what it keeps is the thing worth asserting.
        const src = stripComments(await readFile(ORCHESTRATOR, 'utf8'));
        const body = src.slice(src.indexOf('function withoutTokenStream'));
        expect(body).toMatch(/type\s*===\s*'stream_token'/);
        expect(body.slice(0, 400)).toMatch(/broadcastMsg\(msg\)/);
    });

    test('and it is defined ONCE, so a second copy cannot drift from the first', async () => {
        const src = stripComments(await readFile(ORCHESTRATOR, 'utf8'));
        const definitions = src.match(/withoutTokenStream\s*=|function\s+withoutTokenStream/g) || [];
        expect(definitions).toHaveLength(1);
    });
});
