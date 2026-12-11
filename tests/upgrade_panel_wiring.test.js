/**
 * tests/upgrade_panel_wiring.test.js
 * -----------------------------------
 * Guard for the "Switch all N pillars to the recommended models" button, which
 * shipped inert: clicking it produced nothing at all.
 *
 * WHY A STATIC TEST. The failure was that an inline
 * `onclick="window._acceptAllUpgrades()"` attribute resolves its target by NAME,
 * at CLICK time, and does nothing whatsoever if that name is not defined. No
 * throw, no console entry the operator would see, no visual change — identical
 * on screen to a handler that ran and decided to do nothing. The panel is now
 * wired with addEventListener at render time, which turns a missing handler into
 * a disabled button and a visible message.
 *
 * That leaves one way to reintroduce it: a rename or typo that breaks the pairing
 * between the markup, the dispatch table and the global. There is no DOM in this
 * test environment (testEnvironment is 'node' and jsdom is not a dependency), so
 * this reads public/index.html as text and checks the three sides agree. It
 * cannot prove a click works, and does not claim to — it proves the wiring
 * contract is internally consistent, which is the part that silently rotted.
 *
 * Deliberately NOT done here: rebuilding the expected handler list from the same
 * file it is checking. A harness that derives its expectations from current
 * source cannot fail — see rpchk.mjs in the handover. These assertions
 * cross-reference three structures that are authored independently, so a change
 * to one without the others is what fails.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML = path.resolve(__dirname, '..', 'public', 'index.html');

let html;

beforeAll(async () => {
    html = await fs.readFile(INDEX_HTML, 'utf8');
});

describe('the upgrade panel binds its controls rather than naming them inline', () => {
    test('no upgrade-panel button uses an inline onclick', () => {
        // The specific regression. Inline handlers elsewhere in the file are out
        // of scope; this asserts only that the panel that broke does not use them.
        const offenders = [...html.matchAll(/onclick="window\._(accept|decline|clear)[A-Za-z]*\(/g)].map(
            (m) => m[0],
        );
        expect(offenders).toEqual([]);
    });

    test('every button kind in the markup has a dispatch entry and a required global', () => {
        const kinds = [...new Set([...html.matchAll(/data-upgrade-action="([a-z-]+)"/g)].map((m) => m[1]))];
        expect(kinds.length).toBeGreaterThan(0);

        const requiredBlock = html.match(/const REQUIRED = \{([\s\S]*?)\};/);
        expect(requiredBlock).not.toBeNull();
        const required = {};
        for (const m of requiredBlock[1].matchAll(/'?([a-z-]+)'?:\s*'(_[A-Za-z]+)'/g)) {
            required[m[1]] = m[2];
        }

        const handlersBlock = html.match(/const HANDLERS = \{([\s\S]*?)\n {16}\};/);
        expect(handlersBlock).not.toBeNull();
        const handlerKeys = [...handlersBlock[1].matchAll(/^\s{20}'?([a-z-]+)'?:/gm)].map((m) => m[1]);

        for (const kind of kinds) {
            // A button whose kind is not in the dispatch table is a dead control:
            // it renders, it is enabled, and clicking it falls through every branch.
            expect(handlerKeys).toContain(kind);
            expect(Object.keys(required)).toContain(kind);
        }
    });

    test('every global the panel requires is actually assigned in this file', () => {
        const requiredBlock = html.match(/const REQUIRED = \{([\s\S]*?)\};/);
        const globals = [...requiredBlock[1].matchAll(/'(_[A-Za-z]+)'/g)].map((m) => m[1]);
        expect(globals.length).toBeGreaterThan(0);

        for (const name of globals) {
            // If this fails, the render-time check would disable the button and
            // print the broken-panel notice — correct behaviour, but the operator
            // should never get there. Catch the rename here.
            expect(html).toMatch(new RegExp(`window\\.${name}\\s*=`));
        }
    });

    test('a render that wires nothing tells the operator, and does not fail silently', () => {
        // The whole point of the rewrite. If this message is ever deleted, the
        // panel goes back to failing in the one way the operator cannot diagnose.
        expect(html).toMatch(/could not attach its controls/);
        expect(html).toMatch(/No pillar has been changed/);
    });
});
