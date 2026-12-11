/**
 * tests/linux_packaging.test.js
 *
 * A `.deb` that installs cleanly and cannot start is not a package.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * The first `.deb` this project ever built installed without a single warning
 * into a clean `debian:bookworm`, reported itself correctly to `dpkg -s`, and
 * then:
 *
 *     /opt/CAIRN Trust Fabric/cairn-trust-fabric:
 *     error while loading shared libraries: libgbm.so.1:
 *     cannot open shared object file: No such file or directory
 *
 * electron-builder's generated dependency list — `libgtk-3-0, libnotify4,
 * libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1,
 * libsecret-1-0` — predates the libraries a current Electron links against.
 * `ldd` on the installed binary named two it had never heard of: **libgbm.so.1**
 * and **libasound.so.2**.
 *
 * ── WHY IT MATTERS MORE THAN IT LOOKS ───────────────────────────────────────
 * It installs on a developer's machine, because a developer's machine has those
 * libraries for other reasons. It fails on a user's. That is the same shape as
 * ROADMAP-V3 R1's MSI — an installer that had never been installed — arriving in
 * a different package format three items later.
 *
 * ── WHAT THIS FILE CAN AND CANNOT CHECK ─────────────────────────────────────
 * The authoritative check is the one that found it: install the package into a
 * clean container and run the binary with nothing added by hand. That needs
 * Docker and several minutes, so it belongs in the release checklist rather than
 * in `npm test`.
 *
 * What a unit test CAN hold is the part that silently regressed: the list must be
 * declared HERE rather than inherited from electron-builder's default, and it
 * must keep the two entries whose absence was measured. If a future Electron
 * needs a third, this test will not know — the container will, and the checklist
 * says to run it.
 */

import fs from 'fs/promises';

const BUILDER = new URL('../electron-builder.json', import.meta.url);
const PKG = new URL('../package.json', import.meta.url);

/**
 * Measured missing from electron-builder's default list on 2026-08-22, by running
 * `ldd` against the installed binary in a clean debian:bookworm.
 */
const MEASURED_MISSING = ['libgbm1', 'libasound2'];

/** The default list electron-builder generated, kept so the override cannot shrink. */
const GENERATED_DEFAULT = [
    'libgtk-3-0',
    'libnotify4',
    'libnss3',
    'libxss1',
    'libxtst6',
    'xdg-utils',
    'libatspi2.0-0',
    'libuuid1',
    'libsecret-1-0',
];

async function builder() {
    return JSON.parse(await fs.readFile(BUILDER, 'utf8'));
}

describe('the deb declares what the binary actually needs', () => {
    test('depends is declared explicitly, not inherited', async () => {
        // Inheriting is how this happened. electron-builder's default is a fixed
        // list that does not track the Electron version being packaged.
        const c = await builder();
        expect(Array.isArray(c.deb?.depends)).toBe(true);
    });

    test.each(MEASURED_MISSING)('it includes %s, measured missing by ldd', async (lib) => {
        const c = await builder();
        expect(c.deb.depends).toContain(lib);
    });

    test('it still contains everything the generated default had', async () => {
        // Declaring `depends` REPLACES the default rather than extending it, so
        // the override has to carry the original entries too. Dropping one would
        // be invisible until an install on a machine that lacked it.
        const c = await builder();
        const missing = GENERATED_DEFAULT.filter((d) => !c.deb.depends.includes(d));
        expect(missing).toEqual([]);
    });
});

describe('the deb can be built at all', () => {
    // Each of these three made the deb target refuse outright, with an error that
    // named the field. They are cheap to assert and were expensive to discover
    // one rebuild at a time.
    test('package.json has a homepage', async () => {
        const p = JSON.parse(await fs.readFile(PKG, 'utf8'));
        expect(typeof p.homepage).toBe('string');
        expect(p.homepage).toMatch(/^https?:\/\//);
    });

    test('package.json has an author with an email', async () => {
        const p = JSON.parse(await fs.readFile(PKG, 'utf8'));
        expect(typeof p.author).toBe('object');
        expect(p.author.name).toBeTruthy();
        expect(p.author.email).toMatch(/^[^@\s]+@[^@\s]+$/);
    });

    test('the maintainer address is not a personal inbox', async () => {
        // It is embedded in every package anyone installs. The address used is the
        // GitHub noreply one, which is already public in every commit in this
        // repository, so the package discloses nothing the git history does not.
        const p = JSON.parse(await fs.readFile(PKG, 'utf8'));
        expect(p.author.email).toMatch(/noreply|@cairn|support@|security@/i);
    });
});

describe('the Linux targets are both still built', () => {
    test('AppImage and deb', async () => {
        const c = await builder();
        expect(c.linux.target).toEqual(expect.arrayContaining(['AppImage', 'deb']));
    });

    test('there is a way to build them from a non-Linux host', async () => {
        // `npm run build:linux` cannot produce an AppImage on Windows: the icon
        // theme needs symlinks and Windows refuses without elevation. The
        // container path is the answer, and a missing script here would send the
        // next person back to the failing command.
        const p = JSON.parse(await fs.readFile(PKG, 'utf8'));
        expect(p.scripts['build:linux:docker']).toContain('scripts/build-linux.mjs');
    });
});
