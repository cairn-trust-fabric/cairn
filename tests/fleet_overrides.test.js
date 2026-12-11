/**
 * tests/fleet_overrides.test.js
 * ------------------------------
 * Acceptance suite for: saving fleet overrides must not discard the ones it was
 * not asked about.
 *
 * WHAT HAPPENED. `POST /api/settings/fleet-overrides` read three keys from a
 * ten-key body and then replaced the entire overrides object with them:
 *
 *     const { planner, synthesiser, chat } = req.body;
 *     config.overrides = { planner, synthesiser, chat };
 *
 * Every pillar assignment — cairn, path, beacon, compass, atlas, forge,
 * crucible — was destroyed on save, and the endpoint returned `{success: true}`.
 *
 * Two distinct harms, and the second is the one that took a session to notice:
 *
 *   1. An operator pinning a model in Settings and pressing Save had the choice
 *      silently dropped. The control accepted input and did nothing.
 *   2. An override written by `/api/fleet/apply-upgrade` was destroyed by the
 *      next Save. So an accepted SOTA upgrade reverted with no event anywhere
 *      recording it, and the next assessment proposed the identical upgrade
 *      again — indistinguishable from the upgrade never having been applied.
 *
 * The tests below drive the same merge logic the route uses. They are about the
 * RULE — absent means untouched, explicit null means clear — because that rule is
 * what makes a partial write safe, and its absence is what made a partial write
 * look total.
 *
 * Runs fully offline. No server is started; the merge is exercised directly.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// `new URL(import.meta.url).pathname` yields "/C:/Users/..." on Windows — with a
// LEADING SLASH — so path.resolve produced "C:\C:\Users\...". It works on Linux,
// which is why the sandbox harness passed and the operator's machine did not.
// `fileURLToPath` is the only correct conversion. This is the same platform trap
// recorded in the handover's testing section, walked into again.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TEST_VAULT = path.join(os.tmpdir(), `cairn-overrides-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

/**
 * Source with comments removed.
 *
 * Every negative assertion over source MUST use this. A comment that quotes the
 * defective code in order to explain it still contains that code, so a raw
 * `not.toMatch` fails on the very commit that fixes the bug — which teaches the
 * next person to delete the explanation rather than keep it.
 */
const stripComments = (src) =>
    src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
        .replace(/<!--[\s\S]*?-->/g, '');

const PILLAR_ROLES = ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible'];
const LEGACY_ROLES = ['planner', 'synthesiser', 'chat'];

/**
 * The merge rule under test, mirroring src/api/server.js.
 *
 * Kept as a local implementation deliberately: importing the Express route would
 * mean booting the server and its SQLite, WebSocket and fleet dependencies to
 * assert a pure function. The structural guard that the ROUTE uses this rule is
 * the assertion at the bottom of this file, which reads the source.
 */
function mergeOverrides(previous, body) {
    const next = { ...previous };
    const changed = [];
    for (const role of [...PILLAR_ROLES, ...LEGACY_ROLES]) {
        if (!Object.prototype.hasOwnProperty.call(body, role)) continue;
        const value = body[role] || null;
        if ((previous[role] || null) !== value) {
            changed.push({ role, from: previous[role] || null, to: value });
        }
        if (value === null) delete next[role];
        else next[role] = value;
    }
    return { next, changed };
}

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('saving overrides preserves what it was not asked about', () => {
    test('the exact regression: legacy-only body does not wipe pillar overrides', () => {
        const previous = {
            cairn: 'llama3.2:1b',
            path: 'qwen2.5-coder:14b',
            forge: 'qwen2.5-coder:14b',
            crucible: 'qwen2.5-coder:14b',
        };

        // The shape the old handler effectively acted on.
        const { next } = mergeOverrides(previous, { planner: 'x', synthesiser: 'y', chat: 'z' });

        expect(next.cairn).toBe('llama3.2:1b');
        expect(next.path).toBe('qwen2.5-coder:14b');
        expect(next.forge).toBe('qwen2.5-coder:14b');
        expect(next.crucible).toBe('qwen2.5-coder:14b');
        expect(next.planner).toBe('x');
    });

    test('an accepted upgrade survives a subsequent save', () => {
        // apply-upgrade writes forge, then the operator presses Save in Settings
        // having changed only cairn. Before the fix, forge reverted here.
        const afterUpgrade = { forge: 'qwen2.5-coder:14b' };
        const { next } = mergeOverrides(afterUpgrade, { cairn: 'llama3.2:1b' });

        expect(next.forge).toBe('qwen2.5-coder:14b');
        expect(next.cairn).toBe('llama3.2:1b');
    });

    test('all seven pillar roles round-trip', () => {
        const body = {
            cairn: 'a',
            path: 'b',
            beacon: 'c',
            compass: 'd',
            atlas: 'e',
            forge: 'f',
            crucible: 'g',
        };
        const { next } = mergeOverrides({}, body);
        for (const role of PILLAR_ROLES) {
            expect(next[role]).toBe(body[role]);
        }
    });
});

describe('absent and cleared are different instructions', () => {
    test('an absent key leaves the existing value untouched', () => {
        const { next } = mergeOverrides({ forge: 'keep-me' }, { cairn: 'new' });
        expect(next.forge).toBe('keep-me');
    });

    test('an explicit null clears that role and only that role', () => {
        const { next } = mergeOverrides({ forge: 'drop-me', cairn: 'keep-me' }, { forge: null });
        expect(next.forge).toBeUndefined();
        expect(next.cairn).toBe('keep-me');
    });

    test('an empty string is treated as clear, matching the client', () => {
        // The dropdown's unpinned option — now "Auto · <resolved model>" — has
        // value "". Selecting it means "stop pinning this role", not "pin it to
        // empty". The label changed; the contract on the value did not.
        const { next } = mergeOverrides({ forge: 'drop-me' }, { forge: '' });
        expect(next.forge).toBeUndefined();
    });

    test('unknown keys in the body are ignored, not written', () => {
        const { next } = mergeOverrides({}, { forge: 'f', nonsense: 'x', __proto__: 'y' });
        expect(next.forge).toBe('f');
        expect(next.nonsense).toBeUndefined();
    });
});

describe('what changed is reported, so a save is auditable', () => {
    test('only genuine changes are listed', () => {
        const { changed } = mergeOverrides({ forge: 'same', cairn: 'old' }, { forge: 'same', cairn: 'new' });
        expect(changed).toHaveLength(1);
        expect(changed[0]).toEqual({ role: 'cairn', from: 'old', to: 'new' });
    });

    test('a save that changes nothing reports nothing', () => {
        const { changed } = mergeOverrides({ forge: 'same' }, { forge: 'same' });
        expect(changed).toEqual([]);
    });
});

describe('structural: the route and the UI agree on the role list', () => {
    test('the server route merges rather than replaces', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/api/server.js'), 'utf8');
        const route = src.slice(src.indexOf("app.post('/api/settings/fleet-overrides'"));
        const raw = route.slice(0, route.indexOf('\napp.'));

        // Comment lines are stripped before asserting. The route's own comment
        // quotes the defective code in order to explain it, and matching that
        // quotation would fail the test for documenting the bug — which would
        // teach the next person to delete the explanation rather than keep it.
        const body = raw
            .split('\n')
            .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
            .join('\n');

        // The destructure-and-replace shape must not come back.
        expect(body).not.toMatch(/config\.overrides\s*=\s*\{\s*planner/);
        expect(body).toMatch(/hasOwnProperty\.call\(req\.body, role\)/);
        // The route iterates the shared list rather than naming roles inline.
        expect(body).toMatch(/PILLAR_ROLES/);

        // And that shared list must actually contain every pillar. Asserted against
        // the whole file, not the route slice: the constant is declared above the
        // handler, so slicing from `app.post` would miss it and fail a correct
        // implementation.
        const declared = src.match(/const PILLAR_ROLES = \[([\s\S]*?)\]/);
        expect(declared).not.toBeNull();
        for (const role of PILLAR_ROLES) {
            expect(declared[1]).toContain(`'${role}'`);
        }
    });

    test('the client has ONE role list, and it names every pillar', async () => {
        // Two copies of ALL_ROLES used to exist — one in index.html, one in
        // components/index.js — and they had drifted: crucible was in the first
        // and not the second, so its dropdown was never populated and sat on the
        // "(Probing Hardware & Fleet...)" placeholder forever.
        //
        // The previous version of this test asserted that BOTH copies were
        // complete, which is the weaker property: it accepted the duplication and
        // only policed its contents, so the next divergence (the cloud optgroup,
        // which only ever existed in one copy) went straight past it. There is
        // one list now, and this asserts that rather than its contents.
        const html = await fs.readFile(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
        const comp = await fs.readFile(path.join(REPO_ROOT, 'public/components/index.js'), 'utf8');

        const declared = [...comp.matchAll(/const PANEL_ROLES = \[([\s\S]*?)\]/g)];
        expect(declared).toHaveLength(1);
        for (const role of PILLAR_ROLES) {
            expect(declared[0][1]).toContain(`'${role}'`);
        }

        // And no second list has grown back in either file.
        expect(html).not.toMatch(/const (ALL_ROLES|PANEL_ROLES) = \[/);
        expect(comp).not.toMatch(/const ALL_ROLES = \[/);
    });

    test('the list holds only roles that have a control on the page', async () => {
        // It used to carry 'chat', 'synthesiser' and 'planner' as well.
        // getElementById returned null for each and the loop skipped them in
        // silence, so three preferences could never be set by anyone. A list of
        // controls that do not exist is not a feature waiting to be built.
        const comp = await fs.readFile(path.join(REPO_ROOT, 'public/components/index.js'), 'utf8');
        const html = await fs.readFile(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
        const declared = comp.match(/const PANEL_ROLES = \[([\s\S]*?)\]/);
        const roles = [...declared[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
        expect(roles).toHaveLength(PILLAR_ROLES.length);
        for (const role of roles) {
            expect({ role, hasSelect: html.includes(`id="ui-override-${role}"`) }).toEqual({
                role,
                hasSelect: true,
            });
        }
    });
});

/**
 * The rule the previous suite never stated: the endpoint has to be CALLED.
 *
 * Every test above drives the merge logic directly, and all of them passed for
 * nine days while the control that reaches the endpoint did not exist. Commit
 * 794da15 deleted `<button id="btn-save-overrides">` from index.html and left the
 * `getElementById('btn-save-overrides')?.addEventListener('click', ...)` behind.
 * `?.` on a null element is a no-op, so there was no error, no warning, and no
 * caller of POST /api/settings/fleet-overrides anywhere on the page. Choosing a
 * model changed the <select> and nothing else.
 *
 * Testing the merge and not the wiring is how a correct endpoint and a dead
 * control coexisted. These assert the wiring.
 */
describe('the control that saves an override is actually connected', () => {
    test('changing a role select posts to the overrides endpoint', async () => {
        const html = await fs.readFile(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
        const body = stripComments(html);

        // A change listener that recognises the role selects...
        expect(body).toMatch(/addEventListener\(\s*'change'/);
        expect(body).toMatch(/classList\?\.contains\('fleet-role-select'\)/);
        // ...and, in the same file, a POST to the endpoint.
        expect(body).toMatch(/fetch\(\s*'\/api\/settings\/fleet-overrides'\s*,\s*\{[\s\S]*?method:\s*'POST'/);
    });

    test('no handler is bound to a control that is not in the markup', async () => {
        // The exact shape of the defect: a listener attached through `?.` to an id
        // that no element carries. It fails silently by design, which is why it
        // survived — so the check is that every id bound this way exists.
        const html = await fs.readFile(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
        const body = stripComments(html);

        const bound = [...body.matchAll(/getElementById\('([a-zA-Z0-9_-]+)'\)\?\.addEventListener/g)].map(
            (m) => m[1],
        );
        const missing = bound.filter((id) => !html.includes(`id="${id}"`));
        expect(missing).toEqual([]);
    });

    test('a refusal from the server is not left showing as applied', async () => {
        // The server validates backings and can reject one. A <select> still
        // displaying a model the server refused claims a pin that does not exist,
        // which is the original defect with the failure moved one step later.
        const html = await fs.readFile(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
        const body = stripComments(html);
        expect(body).toMatch(/out\.rejected/);
        expect(body).toMatch(/select\.value = previous/);
    });
});
