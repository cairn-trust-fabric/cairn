#!/usr/bin/env node
/**
 * scripts/verify-fuses.js
 * -----------------------
 * Read the Electron fuses of a BUILT binary and fail if they are not the ones
 * `scripts/electron-fuses.cjs` sets — above all, if `RunAsNode` is on.
 *
 *   node scripts/verify-fuses.js                              # dist/win-unpacked
 *   node scripts/verify-fuses.js --app "path/to/binary" [--platform linux]
 *
 * Exit 0 pass · 1 fail · 2 UNCHECKED (no binary to read)
 *
 * The afterPack hook already reads the fuses back after flipping them. This is
 * the independent check on the artefact: it catches the hook being dropped from
 * electron-builder.json, or a build made some other way, which the hook cannot
 * see because it never runs. For a Linux package, extract it (see
 * validation/README.md in the distribution repo) and pass the binary with
 * `--platform linux`.
 */

import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const { checkFuses } = require('./electron-fuses.cjs');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_APP = path.join(ROOT, 'dist', 'win-unpacked', 'CAIRN Trust Fabric.exe');

function arg(name) {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : null;
}

const app = arg('--app') || DEFAULT_APP;
const platform =
    arg('--platform') || (app.endsWith('.exe') ? 'win32' : app.endsWith('.app') ? 'darwin' : 'linux');

if (!fs.existsSync(app)) {
    console.error(`[FUSES] UNCHECKED — no binary at ${app}. Build first, or pass --app.`);
    process.exit(2);
}

const problems = await checkFuses(app, platform);
if (problems.length) {
    console.error(`[FUSES] FAIL — ${app}:\n  - ${problems.join('\n  - ')}`);
    process.exit(1);
}
console.log(
    `[FUSES] PASS — ${path.basename(app)} (${platform}): RunAsNode, NODE_OPTIONS and --inspect are off.`,
);
