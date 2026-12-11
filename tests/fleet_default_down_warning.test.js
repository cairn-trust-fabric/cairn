/**
 * tests/fleet_default_down_warning.test.js
 * ------------------------------------------
 * HANDOVER §60.5. `resolveForPillar()` already discloses failover — but only
 * PER TURN: an operator learns their default host is unreachable by
 * generating something and reading the decision record. §60.4 made "follow
 * the default" an explicit, visible choice for potentially several pillars at
 * once, which the operator asked to have proactively surfaced: *"we must be
 * able to automate the fallback/failover of the 'everything moves together'
 * and tell the operator."*
 *
 * `describeInferencePlacement()` already computes reachability for the
 * single ACTIVE endpoint; the piece it does not have is which PILLARS depend
 * on the default. Rather than add a server-side probe the settings panel
 * already performs (`/api/inference/endpoints` probes every endpoint for its
 * own online/offline dots), this reads that same already-fetched data
 * client-side in `renderInferencePanel()` and renders a warning naming the
 * host and the affected pillars — no new network round trip.
 *
 * WHY STATIC. No DOM in this test environment (testEnvironment is 'node',
 * jsdom is not a dependency) — see tests/upgrade_panel_wiring.test.js,
 * tests/fleet_panel_merge.test.js and tests/fleet_host_default_split.test.js,
 * which established this pattern for exactly this reason.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => fs.readFile(path.join(ROOT, ...p), 'utf8');

// Comments quote the old/contrasting behaviour they explain, so a raw
// `not.toMatch` on that literal can fail on the very commit that fixed it —
// see fleet_panel_merge.test.js and fleet_host_default_split.test.js for the
// same guard, same reason.
const stripComments = (src) =>
    src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
        .replace(/<!--[\s\S]*?-->/g, '');

let html;
let js;
let css;
let block;

beforeAll(async () => {
    html = stripComments(await read('public', 'index.html'));
    js = stripComments(await read('public', 'components', 'index.js'));
    css = stripComments(await read('public', 'styles', 'index.css'));

    const i = js.indexOf("document.getElementById('ui-fleet-default-warning')");
    expect(i).toBeGreaterThan(-1);
    // Bounded to the `if (warn) { ... }` block, not the rest of the render
    // function — `INFERENCE_STATE.pillars` and `allPillars` are read
    // elsewhere in this file for the per-pillar loop, and a test that matched
    // anywhere in the file could pass against the wrong code entirely.
    const blockStart = js.indexOf('{', i);
    block = js.slice(blockStart, js.indexOf("document.getElementById('ui-inference-rejected')", i));
});

describe('the warning banner exists, sits above the role grid, and collapses when empty', () => {
    test('the container is declared once, before #ui-fleet-roles', () => {
        expect((html.match(/id="ui-fleet-default-warning"/g) || []).length).toBe(1);
        const warnAt = html.indexOf('id="ui-fleet-default-warning"');
        const gridAt = html.indexOf('id="ui-fleet-roles"');
        expect(warnAt).toBeGreaterThan(-1);
        expect(gridAt).toBeGreaterThan(-1);
        expect(warnAt).toBeLessThan(gridAt);
    });

    test('it is an ARIA alert, so a screen reader announces it without the operator hunting for it', () => {
        const start = html.indexOf('id="ui-fleet-default-warning"');
        const tag = html.slice(Math.max(0, start - 60), html.indexOf('>', start) + 1);
        expect(tag).toMatch(/role="alert"/);
    });

    test('.fleet-default-warning collapses to nothing when empty, like the other disclosure banners', () => {
        expect(css).toMatch(/\.fleet-default-warning\s*\{/);
        const start = css.indexOf('.fleet-default-warning:empty');
        expect(start).toBeGreaterThan(-1);
        const rule = css.slice(start, css.indexOf('}', start));
        expect(rule).toMatch(/display:\s*none/);
    });
});

describe('reachability is read from data the panel already fetched, not a new probe', () => {
    test('an absent probe result reads as unknown, never as down', () => {
        // `health` is `null` when the panel was refreshed with probing
        // skipped — that must not collapse into "unreachable". Only an
        // explicit `reachable === false` may trigger the warning.
        expect(block).toMatch(/defaultEp\?\.health && defaultEp\.health\.reachable === false/);
    });

    test('no separate fetch or probe call is introduced for this feature', () => {
        expect(block).not.toMatch(/fetch\(/);
        expect(block).not.toMatch(/probeEndpoint|probeAllEndpoints/);
    });
});

describe('only pillars actually riding on the default are named', () => {
    test('a pinned pillar is excluded — it never follows the default (ADR-0010 §1)', () => {
        expect(block).toMatch(/!INFERENCE_STATE\.pinnedLocal\[role\]/);
    });

    test('a pillar with an explicit host pin is excluded — it is not affected by the default at all', () => {
        expect(block).toMatch(/!INFERENCE_STATE\.pillars\[role\]/);
    });

    test('the default being down with nobody following it produces no warning', () => {
        // `following` only has entries when `defaultDown` is true, and the
        // rendered banner is gated on `following.length` — not on
        // `defaultDown` alone. A down default that nothing depends on (every
        // pillar pinned or explicitly assigned elsewhere) is not the
        // operator's problem to see a banner about.
        expect(block).toMatch(/const following = defaultDown\s*\n?\s*\?/);
        expect(block).toMatch(/warn\.innerHTML = following\.length/);
    });
});

describe('the warning text names the host, the reason, and every affected pillar', () => {
    test('the host label and the probe error are both included', () => {
        expect(block).toMatch(/defaultEp\.label \|\| defaultEp\.id/);
        expect(block).toMatch(/defaultEp\.health\.error \|\| 'no reason recorded'/);
    });

    test('pillar names are upper-cased, matching how every other row in this panel names a pillar', () => {
        expect(block).toMatch(/following\s*\.map\(\(r\) => r\.toUpperCase\(\)\)/);
    });

    test('the copy points at the existing per-turn disclosure rather than duplicating or contradicting it', () => {
        // §60.5 is explicitly additive to `resolveForPillar()`'s disclosure
        // (HANDOVER: "this is REACTIVE... what is missing... a proactive
        // warning"), not a replacement for it — the banner should say the
        // fallback will still happen and still be disclosed per turn.
        expect(block).toMatch(/fall back to this machine/);
        expect(block).toMatch(/decision record/);
    });
});
