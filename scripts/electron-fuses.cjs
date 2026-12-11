/**
 * scripts/electron-fuses.cjs — electron-builder `afterPack` hook
 *
 * Flips Electron's fuses in the packaged binary before it is signed, then reads
 * them back and fails the build if the binary does not say what this file says.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 *
 * Found 2026-09-30 while verifying the 2.10.15 build: every fuse was at
 * Electron's default. With `RunAsNode` on, `ELECTRON_RUN_AS_NODE=1 "CAIRN Trust
 * Fabric.exe" script.js` ran the script as Node — so the perMachine install
 * under Program Files, carrying CAIRN's signature, was a general-purpose Node
 * interpreter for anyone who set one environment variable. That is a known
 * living-off-the-land vector, and it sits beside a product whose claim is that
 * it governs what runs on the machine. `NODE_OPTIONS` and `--inspect` are the
 * same door by other routes (inject a `--require`, attach a debugger to the
 * main process that holds the decrypted keys).
 *
 * The one thing that used the fuse was the Forge JavaScript syntax check, which
 * spawned `process.execPath --check`; it now parses in process
 * (`src/forge/verifier.js`). Nothing else in CAIRN runs its own binary as Node:
 * daemons spawn `node` from PATH, and the MCP bridge is launched by the host
 * with the host's `node`.
 *
 * ── WHAT IS SET, AND WHY EACH ───────────────────────────────────────────────
 *
 * Every fuse is set explicitly and `strictlyRequireAllFuses` is on, so an
 * Electron upgrade that adds a fuse fails the build until someone decides it,
 * rather than shipping its default unexamined — which is how this was found.
 *
 * `EnableEmbeddedAsarIntegrityValidation` is on for Windows and macOS only.
 * electron-builder 25 embeds the asar hash in the Windows executable's
 * resources (and in Info.plist on macOS), and Electron validates it only on
 * those platforms. On Linux Electron has no integrity check to enable, so the
 * fuse is left off there rather than claimed.
 *
 * `GrantFileProtocolExtraPrivileges` stays on: the boot screen is loaded with
 * `loadFile` (src/desktop/main.js), and turning it off is a separate change
 * with its own test, not something to fold into this one.
 *
 * `tests/electron_fuses.test.js` pins this table; `scripts/verify-fuses.js`
 * reads a built binary against it after `build:win`.
 */

'use strict';

const path = require('path');
const { Arch } = require('electron-builder');

/** true = enabled. Keyed by FuseV1Options name, so the table reads without the enum. */
function fuseTable(platform) {
    return {
        RunAsNode: false,
        EnableCookieEncryption: false,
        EnableNodeOptionsEnvironmentVariable: false,
        EnableNodeCliInspectArguments: false,
        EnableEmbeddedAsarIntegrityValidation: platform === 'win32' || platform === 'darwin',
        OnlyLoadAppFromAsar: true,
        LoadBrowserProcessSpecificV8Snapshot: false,
        GrantFileProtocolExtraPrivileges: true,
        WasmTrapHandlers: true,
    };
}

/** The file @electron/fuses edits, from electron-builder's pack context. */
function electronBinary(context) {
    const { appOutDir, packager, electronPlatformName } = context;
    const name = packager.appInfo.productFilename;
    if (electronPlatformName === 'win32') return path.join(appOutDir, `${name}.exe`);
    if (electronPlatformName === 'darwin' || electronPlatformName === 'mas')
        return path.join(appOutDir, `${name}.app`);
    return path.join(appOutDir, packager.executableName);
}

/**
 * Compare a binary's fuse wire with the table. Returns the mismatches, one
 * string each; an empty array means the binary says exactly what the table says.
 */
async function checkFuses(binary, platform) {
    const { getCurrentFuseWire, FuseV1Options, FuseState } = await import('@electron/fuses');
    const wire = await getCurrentFuseWire(binary);
    const problems = [];
    for (const [name, want] of Object.entries(fuseTable(platform))) {
        const state = wire[FuseV1Options[name]];
        const got = state === FuseState.ENABLE ? true : state === FuseState.DISABLE ? false : null;
        if (got !== want) {
            const shown = got === null ? `state ${state}` : got ? 'Enabled' : 'Disabled';
            problems.push(`${name} is ${shown}, expected ${want ? 'Enabled' : 'Disabled'}`);
        }
    }
    return problems;
}

async function afterPack(context) {
    const { flipFuses, FuseV1Options, FuseVersion } = await import('@electron/fuses');
    const platform = context.electronPlatformName;
    const binary = electronBinary(context);

    const config = {
        version: FuseVersion.V1,
        strictlyRequireAllFuses: true,
        // An arm64 macOS binary will not launch with an invalidated ad-hoc
        // signature; electron-builder re-signs afterwards when an identity exists.
        resetAdHocDarwinSignature: platform === 'darwin' && context.arch === Arch.arm64,
    };
    for (const [name, on] of Object.entries(fuseTable(platform))) config[FuseV1Options[name]] = on;

    await flipFuses(binary, config);

    const problems = await checkFuses(binary, platform);
    if (problems.length) {
        throw new Error(
            `[FUSES] ${binary} does not carry the configured fuses:\n  - ${problems.join('\n  - ')}`,
        );
    }
    console.log(`  • [FUSES] set and read back on ${path.basename(binary)} (RunAsNode off)`);
}

module.exports = afterPack;
module.exports.default = afterPack;
module.exports.fuseTable = fuseTable;
module.exports.checkFuses = checkFuses;
module.exports.electronBinary = electronBinary;
