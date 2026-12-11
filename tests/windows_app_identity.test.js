/**
 * tests/windows_app_identity.test.js
 *
 * The identity the app claims at runtime must be the identity its shortcuts carry.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * `src/desktop/main.js` called `app.setAppUserModelId('com.cairn.trustfabric')`.
 * `electron-builder.json`'s `appId` — which electron-builder stamps onto the
 * Start-menu and desktop shortcuts as `System.AppUserModel.ID` — is
 * `com.cairn.desktop`. Measured on the installed 2.5.0 build:
 *
 *     shortcut AUMID   com.cairn.desktop
 *     runtime  AUMID   com.cairn.trustfabric
 *
 * The comment directly above that call states the requirement — "It must match
 * the NSIS shortcut identity to be honoured" — and the code broke it. Correct in
 * every part, wrong as a whole, with the reason written down beside it.
 *
 * ── WHY IT MATTERED TWICE ───────────────────────────────────────────────────
 * When a window's AUMID matches no installed shortcut, Windows cannot associate
 * the taskbar button with that shortcut. It does not inherit the shortcut's icon
 * and falls back — reported as "the tray/taskbar icon reverted to Electron's".
 * And the toast this line was added for is attributed to an identity nothing
 * registered, so the original fix may never have worked either.
 *
 * ── WHY THIS KEPT COMING BACK ───────────────────────────────────────────────
 * The earlier icon fixes were to asset LOADING — `loadAssetImage` was corrected
 * twice, on 2026-08-16 and 2026-08-20, and both were right. This is identity
 * ASSOCIATION: the same symptom from a different cause, so every asset-side fix
 * looked correct and changed nothing an operator could see.
 *
 * ── WHY A TEST AND NOT ONE SOURCE ───────────────────────────────────────────
 * electron-builder does not write `appId` into the packaged metadata —
 * `extraMetadata` only sets `main` — so main.js cannot read it at runtime. Two
 * copies are unavoidable; a disagreement between them is not.
 */

import fs from 'fs/promises';

const MAIN = new URL('../src/desktop/main.js', import.meta.url);
const BUILDER = new URL('../electron-builder.json', import.meta.url);

/** The single `setAppUserModelId('...')` argument in the desktop entry point. */
function runtimeAumid(source) {
    const calls = [...source.matchAll(/setAppUserModelId\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    return { calls, only: calls.length === 1 ? calls[0] : null };
}

describe('Windows application identity', () => {
    test('the runtime AppUserModelID equals electron-builder appId', async () => {
        // The assertion the defect needed. Nothing else in the suite compares a
        // value in a JS file against a value in a build config.
        const src = await fs.readFile(MAIN, 'utf8');
        const builder = JSON.parse(await fs.readFile(BUILDER, 'utf8'));

        const { only } = runtimeAumid(src);
        expect(only).toBe(builder.appId);
    });

    test('there is exactly one place that sets it', async () => {
        // Two calls would mean the last one wins and the first is a decoy — the
        // shape that made the original defect survive review, since the correct
        // requirement was written directly above the incorrect value.
        const src = await fs.readFile(MAIN, 'utf8');
        expect(runtimeAumid(src).calls).toHaveLength(1);
    });

    test('the retired identity does not reappear anywhere', async () => {
        // `com.cairn.trustfabric` is a plausible-looking string that matches the
        // product name, which is exactly why it was written. It matches no
        // shortcut Windows ever creates.
        const src = await fs.readFile(MAIN, 'utf8');
        const setterLines = src
            .split('\n')
            .filter(
                (l) =>
                    l.includes('setAppUserModelId') &&
                    !l.trim().startsWith('//') &&
                    !l.trim().startsWith('*'),
            );
        for (const line of setterLines) {
            expect(line).not.toContain('com.cairn.trustfabric');
        }
    });

    test('appId is set, and is the reverse-DNS form Windows expects', async () => {
        // If appId were ever removed, electron-builder would generate one and the
        // assertion above would start comparing against a value nobody chose.
        const builder = JSON.parse(await fs.readFile(BUILDER, 'utf8'));
        expect(typeof builder.appId).toBe('string');
        expect(builder.appId).toMatch(/^[a-z0-9]+(\.[a-z0-9-]+)+$/i);
    });

    test('changing appId is called out as orphaning every install', async () => {
        // The tempting fix is to change appId to match main.js instead. The NSIS
        // uninstall GUID is derived from appId, so that orphans every existing
        // installation — the exact defect 2.5.0 was cut to repair. The warning
        // lives beside the code; this keeps it there.
        const src = await fs.readFile(MAIN, 'utf8');
        expect(src).toMatch(/uninstall GUID is\s*\n?\s*\/\/ derived from `appId`|derived from `appId`/);
    });
});
