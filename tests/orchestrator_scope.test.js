/**
 * tests/orchestrator_scope.test.js
 * ---------------------------------
 * A variable read outside the block it was declared in.
 *
 * ── THE DEFECT, WHICH SHIPPED IN 2.9.0 ──────────────────────────────────────
 *
 * `#processIntentInner` declared `let synthesisedBy = null` INSIDE an else-branch,
 * while the only return that reads it sits one scope out. `let` is block-scoped,
 * so the read threw:
 *
 *     ReferenceError: synthesisedBy is not defined
 *
 * and the operator got "I encountered an error processing that request."
 *
 * ── WHY NOTHING CAUGHT IT ───────────────────────────────────────────────────
 *
 * The branch needs a tool call that produces output to synthesise. For the whole
 * period the defect existed, this machine's pillars were pinned to models on an
 * unreachable host, so turns failed EARLIER — at dispatch, with a 404 — and never
 * reached the return. Fixing the pins is what exposed it.
 *
 * That is the shape worth keeping: **a defect behind a defect is invisible until
 * the first is fixed.** A turn still failing after a fix is not evidence the fix
 * was wrong.
 *
 * ── WHY THIS IS A SOURCE TEST AND NOT A BEHAVIOURAL ONE ─────────────────────
 *
 * Reaching that return in a unit test needs a routed turn, a tool that produces
 * output, and a synthesiser — most of the orchestrator, stubbed. A test that
 * elaborate is one nobody trusts when it goes red.
 *
 * The property is structural and can be read directly: a variable a return
 * depends on must be declared in a scope that return can see. Asserted against
 * the source, the way `route-parity` and the ADR-invariant checker assert
 * properties no unit test can see.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'orchestrator', 'index.js');

/** Indentation is scope in this file: 8 spaces is a class method's own body. */
const METHOD_SCOPE = 8;

describe('a return may only read what its own scope declares', () => {
    let source;
    let lines;
    beforeAll(async () => {
        source = await fs.readFile(SRC, 'utf8');
        lines = source.split('\n');
    });

    test('[1] every `synthesisedBy` declaration is at method scope', () => {
        const decls = [...source.matchAll(/^( *)let synthesisedBy = null;$/gm)].map((m) => m[1].length);
        expect(decls.length).toBeGreaterThan(0);
        for (const indent of decls) expect(indent).toBe(METHOD_SCOPE);
    });

    test('[2] every return that reads it is at or inside that scope', () => {
        // The actual failure: the read sat at 8 spaces and the declaration at 12.
        const reads = lines.map((l, i) => ({ l, i })).filter(({ l }) => /return .*synthesisedBy/.test(l));
        expect(reads.length).toBeGreaterThan(0);

        for (const { l, i } of reads) {
            const readIndent = l.match(/^( *)/)[1].length;
            // Find the nearest preceding declaration.
            const declIndent = (() => {
                for (let j = i; j >= 0; j--) {
                    const m = lines[j].match(/^( *)let synthesisedBy = null;$/);
                    if (m) return m[1].length;
                }
                return null;
            })();
            expect(declIndent).not.toBeNull();
            // A declaration deeper than the read is invisible to it.
            expect(declIndent).toBeLessThanOrEqual(readIndent);
        }
    });

    test('[3] the file has no other read-before-scope of this shape', () => {
        // Cheap sweep for the same mistake elsewhere: a `let` at 12+ spaces whose
        // name is then returned at 8. Not exhaustive — a real scope analyser is a
        // different project — and it is stated as a sample rather than a proof.
        const deepDecls = [...source.matchAll(/^ {12,}let ([A-Za-z_$][\w$]*) = /gm)].map((m) => m[1]);
        const returnedAtMethodScope = new Set(
            [...source.matchAll(/^ {8}return .*?\b([A-Za-z_$][\w$]*)\b.*$/gm)].flatMap(
                (m) => m[0].match(/[A-Za-z_$][\w$]*/g) || [],
            ),
        );
        const suspicious = [...new Set(deepDecls)].filter((n) => returnedAtMethodScope.has(n));
        // `synthesisedBy` was the one. If this list grows, read each before
        // widening the expectation.
        expect(suspicious).toEqual([]);
    });
});
