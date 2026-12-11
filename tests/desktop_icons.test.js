/**
 * tests/desktop_icons.test.js
 * ----------------------------
 * The application icon reaches the window, in a packaged build.
 *
 * ── THIS DEFECT HAS NOW BEEN FIXED THREE TIMES ──────────────────────────────
 *
 * 2026-08-16  The TRAY icon showed nothing in packaged builds. Cause:
 *             `createFromPath` cannot read from inside `app.asar` and fails
 *             SILENTLY. Fixed by reading bytes through the patched `fs` and
 *             decoding with `createFromBuffer`.
 *
 * 2026-08-20  The WINDOW icon was Electron's default in packaged builds. Same
 *             cause, in the same file, two hundred lines below the comment
 *             explaining it — `BrowserWindow({ icon })` was still being handed a
 *             raw path. Fixed by reusing the tray's loader.
 *
 * 2026-08-20  That fix was itself wrong, and shipped in 2.3.1. `createFromBuffer`
 *             decodes **PNG and JPEG only**. Handed an `.ico` it does not throw —
 *             it returns an EMPTY image. So the loader silently skipped
 *             `icon.ico` and landed on the 512px PNG: one representation, nothing
 *             for the 16 and 32 pixel slots Windows asks for.
 *
 * Measured against Electron 42:
 *
 *     icon.ico    createFromBuffer EMPTY      createFromPath 256x256
 *     icon.png    createFromBuffer 512x512    createFromPath 512x512
 *
 * Every one of the three was invisible to the test suite and visible in one
 * glance at a running screen. This file exists so the fourth is not.
 *
 * ── WHAT CAN AND CANNOT BE ASSERTED HERE ────────────────────────────────────
 *
 * These suites run in Node, not Electron, so `nativeImage` is unavailable and no
 * test here can prove an icon renders. What it CAN prove is the set of facts the
 * three fixes turned on, each of which is checkable without a display: what the
 * icon files actually are, that a format needing a path decode is decoded by
 * path, and that the files a path decode requires are placed outside the archive.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ASSETS = path.join(ROOT, 'public', 'assets');

/** The four bytes that begin every ICO file: reserved 0, type 1. */
const ICO_MAGIC = Buffer.from([0x00, 0x00, 0x01, 0x00]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

let mainSource;
let builder;

beforeAll(async () => {
    mainSource = await fs.readFile(path.join(ROOT, 'src', 'desktop', 'main.js'), 'utf8');
    builder = JSON.parse(await fs.readFile(path.join(ROOT, 'electron-builder.json'), 'utf8'));
});

describe('the icon files are what the loader assumes they are', () => {
    test('icon.ico is a real multi-size ICO, not a renamed PNG', async () => {
        const buf = await fs.readFile(path.join(ASSETS, 'icon.ico'));

        expect(buf.subarray(0, 4)).toEqual(ICO_MAGIC);
        const count = buf.readUInt16LE(4);
        // Windows asks for 16 and 32 for the taskbar and 256 for large views. A
        // single-size ICO would reintroduce the 2.3.1 defect wearing the right
        // file extension.
        expect(count).toBeGreaterThanOrEqual(4);

        const sizes = [];
        for (let i = 0; i < count; i++) {
            const off = 6 + i * 16;
            sizes.push(buf[off] || 256);
        }
        expect(sizes).toEqual(expect.arrayContaining([16, 32, 256]));
    });

    test('the PNG fallbacks really are PNGs, which is the only thing a buffer decode handles', async () => {
        for (const name of ['icon.png', 'tray-16.png', 'tray-32.png']) {
            const buf = await fs.readFile(path.join(ASSETS, name));
            expect(buf.subarray(0, 4)).toEqual(PNG_MAGIC);
        }
    });
});

describe('the loader decodes by path as well as by buffer', () => {
    test('loadAssetImage attempts a path decode', () => {
        // The 2.3.1 defect exactly: a buffer-only loader silently skips every
        // .ico it is handed, because createFromBuffer returns an empty image
        // rather than throwing.
        const fn = mainSource.match(/function loadAssetImage\([\s\S]*?\n}/);
        expect(fn).not.toBeNull();

        expect(fn[0]).toContain('createFromPath');
        expect(fn[0]).toContain('createFromBuffer');
    });

    test('the path decode is tried BEFORE the buffer decode', () => {
        // Order is the whole fix. Buffer-first would find the PNG fallback and
        // never reach the .ico, which is what shipped.
        const fn = mainSource.match(/function loadAssetImage\([\s\S]*?\n}/)[0];
        const body = fn.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(body.indexOf('createFromPath')).toBeGreaterThan(-1);
        expect(body.indexOf('createFromPath')).toBeLessThan(body.indexOf('createFromBuffer'));
    });

    test('an undecodable image is rejected by isEmpty, not by a thrown error', () => {
        // Neither call throws on a file it cannot decode. A try/catch alone would
        // accept an empty image and display nothing — which is how the tray
        // showed nothing for weeks with no error in the log.
        const fn = mainSource.match(/function loadAssetImage\([\s\S]*?\n}/)[0];
        expect(fn).toContain('isEmpty()');
    });

    test('the window icon is a loaded image, never a raw path', () => {
        // `BrowserWindow({ icon: '<path inside app.asar>' })` is the 2.3.0
        // defect. The option accepts a NativeImage, so there is no reason to hand
        // it a path at all.
        //
        // ── THE DECLARATION MOVED 2026-09-19, THE PROPERTY DID NOT ─────────
        //
        // This matched `const appIcon = ...`. `no-undef`, on its first run,
        // found that `appIcon` was local to `createWindow` while `createTray`
        // read it too — so the tray's "Open log" error notifications threw
        // ReferenceError rather than showing. It is a module-scoped `let`
        // assigned in `createWindow` now, so the assignment has no keyword.
        //
        // The regex is updated and the assertions are untouched: what this
        // test exists to prevent is a PATH reaching Electron, and that is
        // still exactly what it checks.
        const assignment = mainSource.match(/^\s*(?:const |let )?appIcon = [^;]+;/m);
        expect(assignment).not.toBeNull();
        expect(assignment[0]).toContain('loadAssetImage');
        expect(assignment[0]).not.toMatch(/path\.join/);
    });
});

describe('the packaged build puts the icons where a path decode can reach them', () => {
    test('every icon the loader names is unpacked from the asar', () => {
        // createFromPath cannot read from inside app.asar and fails silently, so
        // an .ico left in the archive is an .ico that can never be decoded.
        expect(Array.isArray(builder.asarUnpack)).toBe(true);

        for (const asset of ['icon.ico', 'icon.png', 'tray-16.png', 'tray-32.png']) {
            expect(builder.asarUnpack).toContain(`public/assets/${asset}`);
        }
    });

    test('the executable still gets the .ico as its own embedded icon', () => {
        // Separate from the window icon and separately load-bearing: this is what
        // Windows shows for the file itself and for a Start Menu shortcut.
        expect(builder.win.icon).toBe('public/assets/icon.ico');
    });

    test('the assets directory is included in the package at all', () => {
        expect(builder.files).toContain('public/**/*');
    });
});
