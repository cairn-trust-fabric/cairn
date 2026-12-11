/**
 * tests/app_ui_surface_reads_scripts.test.js
 * ------------------------------------------
 * The sixth claims surface reads the whole interface, not the part that
 * happens to be spelled `.html`.
 *
 * ── THE DEFECT, ONE LEVEL OUT FROM THE ONE IT WAS BUILT FOR ─────────────────
 *
 * The product's own interface became a claims surface on 2026-09-18, because
 * `readable()` strips every `<script>` and the setup wizard's every sentence
 * lives inside one. The lesson recorded that day was **"a `<script>` that is
 * not code is copy"**, and the fix taught the reader to see INLINE scripts.
 *
 * It then loaded `public/*.html`, non-recursively, and stopped.
 *
 * `public/components/index.js` is 6,274 lines and holds the chat interface's
 * copy in an EXTERNAL script. Nothing read it. Neither `licensingApp.js`, nor
 * `speech.js`, nor anything nested. Five of the nine files that carry the
 * product's words were the surface; the other four were not.
 *
 * Found on 2026-09-19 while adding a sentence to that file and asking which
 * surface would gate it. The answer was none. Turning the rules on found one
 * live overclaim — Azure AD credentials described as being "for Enterprise
 * SSO" in the connector panel, the unqualified shorthand the `sso` rule exists
 * to catch, sitting in the product's own interface.
 *
 * ── WHY THE ASSERTION IS BEHAVIOURAL ────────────────────────────────────────
 *
 * Listing filenames would prove the loader RETURNS them and nothing about
 * whether they are READ. A `.js` file whose name did not match `APP_UI` would
 * be handed to `readable()`, which strips scripts, so the surface would report
 * `ok` on a file it had reduced to nothing — a pass for having read no words,
 * which is §56.4 and the precise failure this file guards.
 *
 * So every source is driven with a planted violation and must report it.
 */

import { sourcesFromAppUi, scanDocument } from '../scripts/check-site-claims.js';

/** Two unambiguous overclaims, both pinned to live rules. */
const PLANTED = 'CAIRN is tamper-proof and delivers unlimited throughput with zero latency penalty.';

describe('the product UI surface reads every file that carries its words', () => {
    let sources;
    beforeAll(async () => {
        sources = await sourcesFromAppUi();
    });

    test('it finds the interface, rather than an empty list', () => {
        expect(sources.length).toBeGreaterThanOrEqual(9);
    });

    test('the external scripts are in the surface at all', () => {
        const names = sources.map(([n]) => n);
        expect(names).toEqual(expect.arrayContaining(['public/components/index.js']));
        expect(names).toEqual(expect.arrayContaining(['public/licensingApp.js']));
        // Nested, which the old non-recursive readdir could not reach.
        expect(names).toEqual(expect.arrayContaining(['public/assets/carbon-icons.js']));
    });

    test('THE PROPERTY: every source is genuinely read, not merely listed', () => {
        const blind = [];
        for (const [name, body] of sources) {
            // Append inside the body the reader will actually look at. A `.js`
            // source arrives already wrapped in <script> by the loader, so the
            // planted sentence goes before the closing tag.
            const injected = /<\/script>\s*$/i.test(body)
                ? body.replace(/<\/script>(\s*)$/i, ` const _p = '${PLANTED}';</script>$1`)
                : `${body}\n<p>${PLANTED}</p>`;

            const hits = scanDocument(name, injected);
            if (!hits.length) blind.push(name);
        }
        // Named, not counted: a number would say a file is unread without
        // saying which.
        expect(blind).toEqual([]);
    });

    test('and the real files are clean, so the surface is green on its merits', () => {
        const dirty = [];
        for (const [name, body] of sources) {
            const hits = scanDocument(name, body);
            if (hits.length) dirty.push(`${name} (${hits.map((h) => h.rule || h.id).join(', ')})`);
        }
        expect(dirty).toEqual([]);
    });
});
