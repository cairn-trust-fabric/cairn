/**
 * tests/fleet_host_default_split.test.js
 * ---------------------------------------
 * HANDOVER §60.4. The merged Fleet Roles row (§60.3) put `Default (dgx-spark)`
 * in the host `<select>` as if it were a third sibling device alongside
 * `This machine` and `DGX Spark (lab)`. It is not: the empty-value option
 * meant "follow whatever the default is, now and after it changes" (no entry
 * in `pillars.role`), and a named endpoint meant "pinned here regardless of
 * what the default becomes" (an entry written). Reported live, 2026-08-25 —
 * looked redundant once both meanings sat in one flat dropdown.
 *
 * The fix splits the host cell into a device picker that only ever names a
 * concrete device, plus a separate "follow default" checkbox. This is a
 * PRESENTATION split, not a data-model change: `pillars.role` absent vs. set
 * is exactly the two states `tests/inference_endpoint.test.js` already covers
 * on the data side. What is new here, and untested until now, is that the UI
 * produces those same two states through the checkbox/select pair rather than
 * through one dropdown's empty option — so this file stays entirely on the UI
 * side and does not re-assert the registry's own validation.
 *
 * WHY STATIC. No DOM in this test environment (testEnvironment is 'node',
 * jsdom is not a dependency) — see tests/upgrade_panel_wiring.test.js and
 * tests/fleet_panel_merge.test.js, which established this pattern for exactly
 * this reason. These assertions read the markup, the render loop and the
 * change handler as text and cross-check that they agree with each other,
 * which is the part that silently drifts.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => fs.readFile(path.join(ROOT, ...p), 'utf8');

// Comments quote the old code they replaced (the `Default (dgx-spark)`
// option, in this file's case), so a raw `not.toMatch` on that literal would
// fail on the very commit that removed it. Strip first — see
// fleet_panel_merge.test.js for the same guard, same reason.
const stripComments = (src) =>
    src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
        .replace(/<!--[\s\S]*?-->/g, '');

const ROLES = ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible'];

let html;
let js;
let css;

beforeAll(async () => {
    html = stripComments(await read('public', 'index.html'));
    js = stripComments(await read('public', 'components', 'index.js'));
    css = stripComments(await read('public', 'styles', 'index.css'));
});

describe('the host cell pairs a device picker with its own follow-default checkbox', () => {
    test('every pillar row carries both controls inside one .fleet-role-host wrapper', () => {
        for (const role of ROLES) {
            const rowStart = html.indexOf(`data-role="${role}"`);
            expect({ role, found: rowStart }).not.toEqual({ role, found: -1 });
            const hostStart = html.indexOf('class="fleet-role-host"', rowStart);
            const hostEnd = html.indexOf('</div>', hostStart);
            expect({ role, wrapperFound: hostStart }).not.toEqual({ role, wrapperFound: -1 });
            const cell = html.slice(hostStart, hostEnd);
            expect({ role, ok: cell.includes(`id="ui-follow-default-${role}"`) }).toEqual({
                role,
                ok: true,
            });
            expect({ role, ok: cell.includes(`id="ui-host-${role}"`) }).toEqual({ role, ok: true });
            expect({ role, ok: cell.includes(`data-follow-default-pillar="${role}"`) }).toEqual({
                role,
                ok: true,
            });
            expect({ role, ok: cell.includes(`data-inference-pillar="${role}"`) }).toEqual({
                role,
                ok: true,
            });
        }
    });

    test('the checkbox defaults to checked — an unassigned pillar starts by following the default', () => {
        for (const role of ROLES) {
            const boxStart = html.indexOf(`id="ui-follow-default-${role}"`);
            const tagEnd = html.indexOf('/>', boxStart);
            const tag = html.slice(Math.max(0, boxStart - 40), tagEnd);
            expect({ role, ok: /\bchecked\b/.test(tag) }).toEqual({ role, ok: true });
        }
    });
});

describe('the device picker never offers a "Default (...)" hybrid option again', () => {
    test('the old empty-value hybrid option is gone from the render loop', () => {
        // This was the actual defect: an <option value=""> reading "Default
        // (dgx-spark)" sitting beside concrete devices as if it were one.
        expect(js).not.toMatch(/<option value="">Default \(/);
    });

    test('the render loop derives selection from two states, not from a third option', () => {
        const i = js.indexOf('for (const role of INFERENCE_STATE.allPillars)');
        expect(i).toBeGreaterThan(-1);
        const loop = js.slice(i, js.indexOf('// ── Anything the loader refused', i));
        // "following" decides whether the picker shows the default's current
        // resolution or the explicit pin — never a third value on the select.
        expect(loop).toMatch(/const following = !assigned/);
        expect(loop).toMatch(/following \? e\.id === INFERENCE_STATE\.defaultId : e\.id === assigned/);
        expect(loop).toMatch(/select\.disabled = following/);
        expect(loop).toMatch(/followBox\.checked = following/);
    });

    test('a pinned pillar hides the follow control — CAIRN has no default to follow (ADR-0010 §1)', () => {
        const i = js.indexOf('for (const role of INFERENCE_STATE.allPillars)');
        const loop = js.slice(i, js.indexOf('// ── Anything the loader refused', i));
        // Sliced to `continue;` rather than to the next `if (followRow)` — the
        // NON-pinned branch a few lines below re-uses that exact substring
        // (to switch the row back on), so matching on it would find the
        // wrong occurrence and cut the pinned branch off before its own line.
        const pinnedStart = loop.indexOf('if (pinned) {');
        const pinnedBranch = loop.slice(pinnedStart, loop.indexOf('continue;', pinnedStart));
        expect(pinnedBranch).toMatch(/followRow\.style\.display = 'none'/);
    });
});

describe('the checkbox and the picker write the same two on-disk states inference_endpoint.test.js checks', () => {
    let handler;
    beforeAll(() => {
        const i = js.indexOf("const follow = ev.target.closest('[data-follow-default-pillar]');");
        expect(i).toBeGreaterThan(-1);
        // Cannot stop at the first `});` — the nested
        // `saveInferenceRegistry((p) => { ... });` call closes with the same
        // three characters well before this handler does. The outer
        // `document.addEventListener('change', ...)` closes at 4-space
        // indent; every nested closer in this block sits deeper than that,
        // so matching the indentation is what finds the real end.
        const end = js.indexOf('\n    });', i);
        expect(end).toBeGreaterThan(i);
        handler = js.slice(i, end);
    });

    test('checking it saves immediately and clears the pin — the "absent" state', () => {
        const checkedBranch = handler.slice(
            handler.indexOf('if (follow.checked) {'),
            handler.indexOf('} else {'),
        );
        expect(checkedBranch).toMatch(/saveInferenceRegistry/);
        expect(checkedBranch).toMatch(/delete p\.pillars\[role\]/);
    });

    test('unchecking does NOT save — it only enables the picker, per the agreed design', () => {
        // "writes an explicit pillars.role entry the moment a device is
        // chosen" (§60.4) — not the moment the box is unchecked. Saving here
        // would pin the role to whatever the default happened to resolve to
        // at that instant, which is not a decision the operator made.
        const elseBranch = handler.slice(handler.indexOf('} else {'));
        expect(elseBranch).not.toMatch(/saveInferenceRegistry/);
        expect(elseBranch).toMatch(/select\.disabled = false/);
    });

    test('picking a device writes the explicit pin — the "set" state', () => {
        const i = js.indexOf("const sel = ev.target.closest('[data-inference-pillar]');");
        const selHandler = js.slice(i, js.indexOf('return;', i));
        expect(selHandler).toMatch(/p\.pillars\[role\] = val/);
    });
});

describe('the host column absorbed the new control rather than growing a fifth track', () => {
    test('.fleet-role-grid still measures exactly the four tracks §60.3 set', () => {
        // The handover flagged this explicitly: the column count changed once
        // already this session (§60.3) and warned the next change would need
        // to check the subgrid math rather than eyeball it. The host and
        // follow controls are stacked INSIDE the existing host track
        // (.fleet-role-host), so the grid itself must be unchanged.
        const start = css.indexOf('.fleet-role-grid {');
        const block = css.slice(start, css.indexOf('}', start));
        expect((block.match(/minmax\(/g) || []).length).toBe(3);
        expect(block).toMatch(/max-content/);
    });

    test('.fleet-role-host stacks its two children rather than sitting beside them', () => {
        const start = css.indexOf('.fleet-role-host {');
        expect(start).toBeGreaterThan(-1);
        const block = css.slice(start, css.indexOf('}', start));
        expect(block).toMatch(/display:\s*flex/);
        expect(block).toMatch(/flex-direction:\s*column/);
    });

    test('.fleet-role-follow is styled distinctly from the row-spanning pin note', () => {
        expect(css).toMatch(/\.fleet-role-follow\s*\{/);
        // Must not collide with the unrelated full-row pin-note class this
        // panel already has (§60.1–§60.3).
        const start = css.indexOf('.fleet-role-follow {');
        const block = css.slice(start, css.indexOf('}', start));
        expect(block).not.toMatch(/grid-column/);
    });
});
