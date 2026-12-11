/**
 * tests/fleet_panel_merge.test.js
 * -------------------------------
 * "Loaded Models" and "Fleet Model Overrides" showed the same mapping twice.
 *
 * They were transposed views of one relation — model→roles and role→model — so
 * the mapping appeared in two places and could disagree. Merging them surfaced
 * four defects that had been sitting underneath:
 *
 *   1. The model table existed TWICE (index.html and components/index.js) and the
 *      copies had already drifted: one carried an SVG, the other shipped an empty
 *      <button></button>. Which icon rendered depended on which refresh path ran.
 *   2. `POST /api/fleet/delete-model` was declared twice. Express serves the
 *      first, so the second — the one whose comment promised an fleet_config
 *      purge — never ran. The documented behaviour lived in unreachable code.
 *   3. The slider save loop iterated ten roles; seven had rows. `chat`,
 *      `synthesiser` and `planner` resolved to null and were skipped in silence,
 *      so three preferences could never be set by anyone.
 *   4. Deleting a model assigned to a role was permitted, silently reassigning
 *      the pillar to whatever the benchmarks picked next.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const read = (...p) => fs.readFile(path.join(ROOT, ...p), 'utf8');

/**
 * Source with comments removed.
 *
 * Every negative assertion below MUST use this. Nine times in this session a
 * `not.toMatch` matched the comment that explained the very bug it was guarding
 * — the comment quotes the old code, so the raw file still contains it and the
 * check fails on the commit that fixed it. Reading the file is not reading the
 * code.
 */
const stripComments = (src) =>
    src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
        .replace(/<!--[\s\S]*?-->/g, '');

describe('One renderer, not two', () => {
    test('the old model table is gone from both files', async () => {
        const html = await read('public', 'index.html');
        const js = await read('public', 'components', 'index.js');
        // The id was the shared symptom: two renderers writing the same tbody.
        expect(html).not.toContain('ui-health-models');
        expect(js).not.toContain('ui-health-models');
    });

    test('renderFleetPanels is defined once and called from both refresh paths', async () => {
        const html = await read('public', 'index.html');
        const js = await read('public', 'components', 'index.js');
        expect((js.match(/function renderFleetPanels/g) || []).length).toBe(1);
        expect(js).toContain('window._renderFleetPanels = renderFleetPanels;');
        // index.html's own refresh path now delegates rather than rebuilding.
        expect(html).toContain('window._renderFleetPanels(health)');
    });

    test('the role selects are populated by one function, called from both paths', async () => {
        // The second divergence, found after the renderer was merged: only
        // components/index.js ever appended the cloud optgroup, so whether a
        // pillar could be pointed at a cloud model depended on which refresh
        // path had run last. Same third-order trap as the four PowerShell
        // launch sites — fixing one route does not fix its siblings.
        const html = await read('public', 'index.html');
        const js = await read('public', 'components', 'index.js');
        expect((js.match(/async function populateRoleControls/g) || []).length).toBe(1);
        expect(js).toContain('window._populateRoleControls = populateRoleControls;');
        expect(html).toContain('window._populateRoleControls(');
        // index.html must not address the role selects itself. The tells are a
        // per-role `ui-override-${role}` lookup and the cloud optgroup — the two
        // things the copies disagreed about. (A bare `createElement('option')`
        // is not a tell: the cloud-model picker legitimately builds its own.)
        const stripped = stripComments(html);
        expect(stripped).not.toMatch(/ui-override-\$\{/);
        expect(stripped).not.toMatch(/createElement\('optgroup'\)/);
    });

    test('a missing populator is disclosed, not left as a permanent placeholder', async () => {
        // The fallback branch matters more than it looks. If the shared function
        // is not loaded, the selects keep their static "(Probing Hardware &
        // Fleet...)" markup — a control that reads as still loading when in fact
        // nothing is ever going to fill it, which is exactly the shape §1 is
        // about. The failure has to look different from the working state.
        const html = stripComments(await read('public', 'index.html'));
        expect(html).toContain('Fleet panel failed to load');
    });

    test('neither file builds model rows inline any more', async () => {
        const html = stripComments(await read('public', 'index.html'));
        const js = stripComments(await read('public', 'components', 'index.js'));
        // The tell-tale of a second renderer: a <tr> template for a model row.
        expect(html).not.toMatch(/_jarvisDeleteModel\('\$\{name\}'\)[\s\S]{0,200}<\/tr>/);
        expect((js.match(/_jarvisDeleteModel && window\._jarvisDeleteModel/g) || []).length).toBe(1);
    });

    test('panels that open with Settings hang off the SHARED renderer', async () => {
        // Settings has two refresh paths — `refreshSettingsView` in
        // components/index.js and `loadHealthSettings` in index.html — and the nav
        // button calls the first. The Model Library's auto-load was wired into the
        // second, so opening Settings the ordinary way ran none of it: the panel
        // sat on its "Reading the registry..." placeholder with no request ever
        // issued. It read exactly like the bug it was meant to fix.
        //
        // Found by watching the network in the running app. Reading the source, it
        // looked right — which is the whole reason this guard is here rather than
        // a note in a comment.
        //
        // `renderFleetPanels` is the one function both paths call, so anything
        // that must happen when Settings opens is driven from there.
        const js = stripComments(await read('public', 'components', 'index.js'));
        const html = stripComments(await read('public', 'index.html'));

        const body = js.slice(js.indexOf('function renderFleetPanels'));
        expect(body).toMatch(/renderSupersededPanel\(\)/);
        expect(body).toMatch(/window\._loadModelLibrary\(\)/);

        // And index.html must not have grown its own copy of either trigger.
        expect(html).not.toMatch(/window\._loadModelLibrary\(\)\s*;/);
        expect(html).not.toMatch(/_renderSupersededPanel\(/);
    });

    test('the remove button has ONE emitter, whatever lists it appears in', async () => {
        // A second removable-model list arrived (models superseded by a newer
        // version of themselves) and wrote its own copy of the delete button.
        // That is how the Loaded Models table came to exist twice and drift, one
        // copy carrying an SVG and the other an empty <button></button>.
        //
        // Counting call sites, as the test above does, would now force every new
        // list to be either a duplicate or a test edit. The stable property is
        // that the button is EMITTED once and called from wherever it is needed,
        // so that is what this asserts.
        const js = stripComments(await read('public', 'components', 'index.js'));
        expect((js.match(/function modelDeleteButton\(/g) || []).length).toBe(1);
        // And both model lists reach it through that emitter rather than writing
        // their own. NOT asserted by counting `.model-delete-btn`: the language
        // runtime list shares that CSS class and is a different control on a
        // different endpoint, so counting the class conflates a shared style with
        // a shared behaviour.
        expect(js).toMatch(/\$\{modelDeleteButton\(name\)\}/);
        expect(js).toMatch(/modelDeleteButton\(r\.model\)/);
    });
});

describe('Roles lead; models are inventory', () => {
    test('all seven roles have a select and a capability slot', async () => {
        const html = await read('public', 'index.html');
        for (const r of ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible']) {
            expect({ role: r, ok: html.includes(`id="ui-override-${r}"`) }).toEqual({ role: r, ok: true });
            // Tool calling and t/s for the resolved model, so the merge loses
            // nothing the old table showed.
            expect({ role: r, ok: html.includes(`id="ui-caps-${r}"`) }).toEqual({ role: r, ok: true });
        }
    });

    test('inventory lists only models holding no role', async () => {
        const js = await read('public', 'components', 'index.js');
        expect(js).toContain('!window._jarvisAssignedModels.has(name)');
        // A role string can name several roles ("path, forge, crucible"), so it
        // is split rather than compared whole.
        expect(js).toMatch(/String\(data\.role\)\.split\(','\)/);
    });

    test('an empty inventory reads as a statement, not a failure to load', async () => {
        const js = await read('public', 'components', 'index.js');
        expect(js).toContain('Every installed model holds a role');
        // And "no models at all" stays a distinct message from "none spare".
        expect(js).toContain('No models found');
    });
});

describe('A role row states the model it is running', () => {
    test('the unpinned option names the resolved model, not the mechanism', async () => {
        const js = stripComments(await read('public', 'components', 'index.js'));
        const html = stripComments(await read('public', 'index.html'));
        // "(Auto-Matched via Probed Hardware)" describes how the question would
        // be answered and answers it nowhere. An operator looking at the panel to
        // find out what CAIRN is running was shown a sentence about matching.
        expect(js).not.toContain('Auto-Matched via Probed Hardware');
        expect(html).not.toContain('Auto-Matched via Probed Hardware');
        expect(js).toMatch(/`Auto · \$\{running\}`/);
    });

    test('an unresolved role says so rather than looking like a resolved one', async () => {
        // A role with no model and a role whose model we simply failed to render
        // must not produce the same label. That is the §1 rule applied to a
        // string: the failure has to be structurally distinguishable.
        const js = stripComments(await read('public', 'components', 'index.js'));
        expect(js).toContain('Auto · no model resolved yet');
    });

    test('the label and the capability column read one resolver', async () => {
        // The dropdown and the caps column both name a model for the same role.
        // Two walks of MODEL_REGISTRY could disagree; one cannot.
        const js = stripComments(await read('public', 'components', 'index.js'));
        expect((js.match(/function resolvedRoleModels/g) || []).length).toBe(1);
        // Both consumers call it: the dropdown populator and the panel renderer.
        expect((js.match(/=\s*resolvedRoleModels\(models\)/g) || []).length).toBe(2);
        // The split lives in the resolver now, and only there.
        expect((js.match(/String\(data\.role\)\.split\(','\)/g) || []).length).toBe(1);
    });
});

describe('The SOTA assessment refreshes what it is being compared against', () => {
    test('recommendations_ready refreshes the role rows before rendering', async () => {
        // The assessment listed recommended models while the Fleet Roles panel
        // above it did not move, so proposals and current state read as one
        // statement. The refresh also rewrites _jarvisInstalledModels, which the
        // Installed/NEW badge is computed from — rendering first would label the
        // recommendations against a snapshot the panel no longer agrees with.
        // Strip BEFORE slicing. The handler's comment explaining the ordering is
        // longer than the code it explains, so a fixed-width slice of the raw
        // file ends inside the comment and the assertions look for code that is
        // there — the test failing for the length of its own explanation.
        // Strip BEFORE slicing, and collapse the blank lines the strip leaves
        // behind. The handler's comment explaining the ordering is longer than
        // the code it explains, so a fixed-width slice of the raw file ends
        // inside the comment and the assertions look for code that is there —
        // the test failing for the length of its own explanation.
        const html = stripComments(await read('public', 'index.html')).replace(/\n\s*\n/g, '\n');
        const i = html.indexOf("msg.type === 'recommendations_ready'");
        expect(i).toBeGreaterThan(-1);
        const handler = html.slice(i, html.indexOf("msg.type === 'recommendations_error'", i));
        expect(handler).toContain('window._refreshSettingsView()');
        // Ordering: the refresh is awaited and the render is its continuation,
        // not a line that happens to sit above it.
        expect(handler).toMatch(/_refreshSettingsView\(\)\)\.then\(renderRecs, renderRecs\)/);
        // A failed refresh must still render the recommendations rather than
        // swallowing them — hence the same callback on both arms.
        expect(handler.indexOf('renderRecs')).toBeLessThan(handler.indexOf('_refreshSettingsView'));
    });
});

describe('Deleting a model', () => {
    let src;
    beforeAll(async () => {
        src = await read('src', 'api', 'server.js');
    });

    test('the route is declared exactly once', () => {
        expect((src.match(/app\.post\('\/api\/fleet\/delete-model'/g) || []).length).toBe(1);
    });

    test('the surviving route keeps the HTTP API, not the shell command', () => {
        // stripComments: the route's own comment explains why the shell version
        // was rejected, and quotes it.
        // The dead copy interpolated a client-supplied modelName into
        // `ollama rm "..."`. Keeping that would have traded a documentation bug
        // for a command-injection surface.
        const code = stripComments(src);
        const start = code.indexOf("app.post('/api/fleet/delete-model'");
        const body = code.slice(start, start + 3500);
        expect(body).toContain('/api/delete');
        expect(body).not.toMatch(/exec\(`ollama rm/);
    });

    test('it purges fleet_config, which the dead route only promised', () => {
        const start = src.indexOf("app.post('/api/fleet/delete-model'");
        const body = src.slice(start, start + 3500);
        expect(body).toContain('fleet_config.json');
        expect(body).toContain('delete cfg[modelName]');
        // A deleted model that kept its benchmark entry could still be chosen as
        // a role's "best" model despite no longer existing.
    });

    test('a model holding a role is refused, with the role named', () => {
        const start = src.indexOf("app.post('/api/fleet/delete-model'");
        const body = src.slice(start, start + 3500);
        expect(body).toContain('MODEL_REGISTRY?.[modelName]');
        expect(body).toMatch(/status\(409\)/);
        expect(body).toMatch(/is assigned to/);
        // The guard reads the same object /api/system/health serves, so the
        // panel and the endpoint agree by construction.
    });

    test('the guard is server-side, not only a hidden button', () => {
        // The UI omits assigned models from the inventory list, but a UI that
        // hides a destructive option is a convenience, not a control.
        const start = src.indexOf("app.post('/api/fleet/delete-model'");
        const body = src.slice(start, start + 3500);
        expect(body.indexOf('status(409)')).toBeLessThan(body.indexOf('/api/delete'));
    });
});

describe('Styling resolves', () => {
    test('every new class has a rule, and the retired ones are gone', async () => {
        const css = await read('public', 'styles', 'index.css');
        for (const c of [
            'fleet-panel',
            'fleet-role-grid',
            'fleet-role-row',
            'fleet-role-select',
            'fleet-role-caps',
            'fleet-inventory',
            'fleet-inventory-row',
            'fleet-inventory-empty',
            'model-delete-btn',
        ]) {
            expect({ cls: c, defined: css.includes(`.${c}`) }).toEqual({ cls: c, defined: true });
        }
        // The override rules went with the markup that used them — dead CSS is
        // the next reader's false lead.
        expect(css).not.toContain('.fleet-override-row');
        expect(css).not.toContain('.fleet-role-slider');
    });

    test('the role columns are measured once, across all rows', async () => {
        // `display: grid` on each ROW is seven independent grids, not one table.
        // Each sized its own auto tracks to its own content, so ATLAS — whose
        // capability column reads "Fallback - not benchmarked" where the others
        // read "Native - 0.8 t/s" — widened its last track and pushed every
        // control on that row inboard of the other six.
        const css = stripComments(await read('public', 'styles', 'index.css'));
        const grid = css.slice(css.indexOf('.fleet-role-grid {'));
        const block = grid.slice(0, grid.indexOf('}'));
        expect(block).toContain('display: grid');
        expect(block).toContain('grid-template-columns');
        // The tracks belong to the container; the row inherits them.
        const rowStart = css.indexOf('.fleet-role-row {');
        const row = css.slice(rowStart, css.indexOf('}', rowStart));
        expect(row).toContain('grid-template-columns: subgrid');
        expect(row).toContain('grid-column: 1 / -1');
        // The narrow layout opts out of subgrid, so the container has to drop to
        // one column with it — otherwise the row spans six tracks it no longer
        // defines.
        const mq = css.slice(css.indexOf('@media (max-width: 900px)'));
        expect(mq).toMatch(/\.fleet-role-grid\s*\{[^}]*grid-template-columns:\s*1fr/);
    });

    test('the delete button has a glyph and an accessible name', async () => {
        const js = stripComments(await read('public', 'components', 'index.js'));
        // UI-STYLE.md: "an empty <button></button> has no size and no affordance."
        // Stripped, because the comment recording that defect quotes it verbatim.
        expect(js).not.toMatch(/<button[^>]*><\/button>/);
        expect(js).toMatch(/CarbonIcons\.get\('trashCan'/);
        // Read off the single emitter. This used to match `${name}` inline in the
        // inventory row; the button now has one emitter shared by both removable
        // model lists, and its parameter is escaped before it reaches the
        // attribute — so the accessible name is asserted where it is now built.
        const emitter = js.slice(js.indexOf('function modelDeleteButton('));
        expect(emitter).toMatch(/aria-label="Remove \$\{safe\} from Ollama"/);
    });
});
