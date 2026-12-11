/**
 * tests/electron_fuses.test.js
 * ----------------------------
 * The packaged binary must not be a Node interpreter.
 *
 * Found 2026-09-30 on the 2.10.15 build: `ELECTRON_RUN_AS_NODE=1 "CAIRN Trust
 * Fabric.exe" script.cjs` ran the script, because every Electron fuse was at its
 * default. `scripts/electron-fuses.cjs` is the afterPack hook that turns them
 * off; this file holds it to that without needing a 230 MB build.
 *
 * ── THE TEST THAT CARRIES THE CLAIM ─────────────────────────────────────────
 *
 * `[F1]` runs the REAL hook, through the real @electron/fuses, against a file
 * carrying a fuse wire in Electron's format with Electron's default states — the
 * state 2.10.15 shipped in. Asserting on the table alone would pass with the hook
 * unregistered, or registered and never flipping anything. `[F3]` is the other
 * half: the release-time checker FAILS that default binary, so it is not a
 * checker that passes everything.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { FuseV1Options, getCurrentFuseWire, FuseState } from '@electron/fuses';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const hook = require('../scripts/electron-fuses.cjs');

const SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
/** Electron 42's shipped defaults, in FuseV1Options order: what 2.10.15 carried. */
const ELECTRON_DEFAULT_WIRE = '101100011';
const PRODUCT = 'CAIRN Trust Fabric';

let dir;

/** A file with padding either side of a fuse wire, as the real binary has. */
function fakeBinary(name, wire = ELECTRON_DEFAULT_WIRE) {
    const file = path.join(dir, name);
    fs.writeFileSync(
        file,
        Buffer.concat([
            Buffer.alloc(4096, 0xcc),
            Buffer.from(SENTINEL, 'ascii'),
            Buffer.from([1, wire.length]),
            Buffer.from(wire, 'ascii'),
            Buffer.alloc(4096, 0xcc),
        ]),
    );
    return file;
}

function packContext(platform, binaryName) {
    return {
        appOutDir: dir,
        electronPlatformName: platform,
        arch: 1, // x64
        packager: { appInfo: { productFilename: PRODUCT }, executableName: binaryName },
    };
}

async function stateOf(file, name) {
    const wire = await getCurrentFuseWire(file);
    return wire[FuseV1Options[name]];
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-fuses-'));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('the build registers the hook', () => {
    test('electron-builder.json runs scripts/electron-fuses.cjs after packing', () => {
        const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron-builder.json'), 'utf8'));
        expect(cfg.afterPack).toBe('./scripts/electron-fuses.cjs');
        expect(fs.existsSync(path.join(ROOT, cfg.afterPack))).toBe(true);
    });

    test('build:win reads the fuses of what it built', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        expect(pkg.scripts['build:win']).toMatch(/electron-builder --win.*&& node scripts\/verify-fuses\.js/);
    });
});

describe('the table', () => {
    test.each(['win32', 'linux', 'darwin'])('%s: Node entry points off, app only from asar', (platform) => {
        const t = hook.fuseTable(platform);
        expect(t.RunAsNode).toBe(false);
        expect(t.EnableNodeOptionsEnvironmentVariable).toBe(false);
        expect(t.EnableNodeCliInspectArguments).toBe(false);
        expect(t.OnlyLoadAppFromAsar).toBe(true);
    });

    test('names every fuse this Electron has, so a new one fails the build rather than shipping its default', () => {
        const known = Object.keys(FuseV1Options).filter((k) => Number.isNaN(Number(k)));
        expect(Object.keys(hook.fuseTable('win32')).sort()).toEqual(known.sort());
    });

    test('asar integrity is claimed only where Electron validates it', () => {
        expect(hook.fuseTable('win32').EnableEmbeddedAsarIntegrityValidation).toBe(true);
        expect(hook.fuseTable('darwin').EnableEmbeddedAsarIntegrityValidation).toBe(true);
        expect(hook.fuseTable('linux').EnableEmbeddedAsarIntegrityValidation).toBe(false);
    });
});

describe('[F1] the hook flips a default binary', () => {
    test.each([
        ['win32', `${PRODUCT}.exe`],
        ['linux', 'cairn-trust-fabric'],
    ])('%s', async (platform, name) => {
        const file = fakeBinary(name);
        expect(await stateOf(file, 'RunAsNode')).toBe(FuseState.ENABLE); // the 2.10.15 state

        await hook(packContext(platform, name));

        expect(await stateOf(file, 'RunAsNode')).toBe(FuseState.DISABLE);
        expect(await stateOf(file, 'EnableNodeOptionsEnvironmentVariable')).toBe(FuseState.DISABLE);
        expect(await stateOf(file, 'EnableNodeCliInspectArguments')).toBe(FuseState.DISABLE);
        expect(await stateOf(file, 'OnlyLoadAppFromAsar')).toBe(FuseState.ENABLE);
        expect(await hook.checkFuses(file, platform)).toEqual([]);
    });

    test('[F2] a binary the hook cannot find fails the build, never passes it', async () => {
        await expect(hook(packContext('win32', 'x'))).rejects.toThrow();
    });
});

describe('[F3] the release-time checker', () => {
    const run = (file) =>
        spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify-fuses.js'), '--app', file], {
            encoding: 'utf8',
        });

    test('fails a binary with RunAsNode on, and names it', () => {
        const r = run(fakeBinary(`${PRODUCT}.exe`));
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/RunAsNode is Enabled, expected Disabled/);
    });

    test('passes a binary the hook has flipped', async () => {
        const file = fakeBinary(`${PRODUCT}.exe`);
        await hook(packContext('win32', `${PRODUCT}.exe`));
        const r = run(file);
        expect(r.status).toBe(0);
    });

    test('reports UNCHECKED, not a pass, when there is nothing to read', () => {
        expect(run(path.join(dir, 'absent.exe')).status).toBe(2);
    });
});

describe('nothing in CAIRN runs its own binary as Node', () => {
    // With the fuse off, a spawn of process.execPath with ELECTRON_RUN_AS_NODE
    // launches a second copy of the GUI instead of a script — silently, in the
    // packaged app only, where no test runs. The Forge syntax check did exactly
    // this until 2026-09-30.
    test('no shipped source sets ELECTRON_RUN_AS_NODE', () => {
        const offenders = [];
        const walk = (d) => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const p = path.join(d, e.name);
                if (e.isDirectory()) walk(p);
                else if (/\.(c|m)?js$/.test(e.name)) {
                    const src = fs.readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
                    if (src.includes('ELECTRON_RUN_AS_NODE')) offenders.push(path.relative(ROOT, p));
                }
            }
        };
        for (const d of ['src', 'bin', 'tools', 'public']) walk(path.join(ROOT, d));
        expect(offenders).toEqual([]);
    });
});
