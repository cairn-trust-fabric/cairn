/**
 * scripts/verify-deps.js
 * -----------------------
 * Pre-flight check for a corrupt dependency tree, run before every packaged build.
 *
 * WHY THIS EXISTS
 * A broken install of `brace-expansion` surfaced as this, four frames deep inside
 * electron-builder:
 *
 *     ⨯ (0 , brace_expansion_1.expand) is not a function
 *
 * Nothing in that message says the dependency tree is corrupt, that `npm ci` will
 * faithfully reproduce the corruption, or which package to look at. It reads like a
 * bug in the build config, so that is where the time goes.
 *
 * THE UNDERLYING SHAPE OF THE FAULT
 * `minimatch@10` requires `brace-expansion@^5`, which requires `balanced-match@^4`.
 * Those majors moved from a default export to NAMED exports:
 *
 *     v2:  module.exports = expand              →  require(...)          is the fn
 *     v5:  export function expand(...)          →  require(...).expand   is the fn
 *
 * If an older major is resolved in their place, `require()` still succeeds — the
 * module is real and loads cleanly — and the failure only appears when the named
 * export is *called*. A version mismatch therefore presents as a type error at an
 * arbitrary call site rather than as a missing module, which is why it is worth
 * checking explicitly instead of relying on the import succeeding.
 *
 * WHAT THIS DOES, AND DELIBERATELY DOES NOT, DO
 * It exercises the real code path — constructing the glob matcher electron-builder
 * uses to select files — rather than comparing version strings. Version numbers are
 * a proxy; whether the thing actually works is the question. It does not attempt to
 * reimplement npm's resolver or to repair the tree: a build script that silently
 * rewrites node_modules would hide the very corruption it is meant to surface.
 */

import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(path.join(ROOT, 'package.json'));

/** Blocking faults: the build genuinely cannot produce a working artefact. */
const problems = [];

/**
 * Non-blocking observations: real risks that are not currently breaking anything.
 *
 * Kept separate on purpose. A pre-flight check that blocks on suspicion becomes the
 * failure it exists to prevent — a build that stops for a reason that is not
 * actually wrong. Warnings inform the next diagnosis; only proven breakage blocks.
 */
const warnings = [];

/**
 * Leftover npm staging directories (`.<pkg>-XXXXXXXX`).
 *
 * npm extracts into a temporary name and then atomically renames it into place. A
 * staging directory that still exists means the rename never happened — the install
 * was interrupted or blocked, typically by a file lock on Windows from a running
 * Electron process or on-access antivirus scan. The tree is then part-old,
 * part-new, and nothing reports it.
 */
function findStagingDirs(dir, depth = 0, found = []) {
    if (depth > 4) return found;
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return found;
    }
    for (const e of entries) {
        if (!e.isDirectory()) continue;
        const full = path.join(dir, e.name);
        if (e.name === 'node_modules') {
            findStagingDirs(full, depth + 1, found);
        } else if (/^\.[^.].*-[A-Za-z0-9_-]{8}$/.test(e.name)) {
            found.push(path.relative(ROOT, full));
        } else if (e.name.startsWith('@') || depth === 0) {
            findStagingDirs(full, depth + 1, found);
        }
    }
    return found;
}

/** Exercise the packager's glob engine exactly as electron-builder does. */
function checkGlobEngine() {
    let minimatchPath;
    try {
        // Resolve from app-builder-lib so we test the copy the BUILD will load,
        // not whichever version happens to sit at the root.
        const appBuilder = require.resolve('app-builder-lib/package.json');
        const fromBuilder = createRequire(appBuilder);
        minimatchPath = fromBuilder.resolve('minimatch');
    } catch {
        try {
            minimatchPath = require.resolve('minimatch');
        } catch {
            problems.push({
                what: 'minimatch could not be resolved at all.',
                fix: 'Dependencies are not installed. Run: npm install',
            });
            return;
        }
    }

    try {
        const { Minimatch } = createRequire(minimatchPath)(minimatchPath);
        // Brace expansion is the specific path that breaks, so the probe pattern
        // must contain braces. A pattern without them would pass against a broken
        // tree and report a false all-clear.
        const m = new Minimatch('**/*.{js,json}');
        if (!m.match('src/app.js') || !m.match('a.json') || m.match('a.txt')) {
            problems.push({
                what: `minimatch at ${path.relative(ROOT, minimatchPath)} loaded but matched incorrectly.`,
                fix: 'Reinstall dependencies (see below).',
            });
        }
    } catch (e) {
        const named = /is not a function/.test(e.message)
            ? e.message.match(/\b(\w+)\)? is not a function/)
            : null;
        problems.push({
            what:
                `The glob engine electron-builder uses is broken: ${e.message}\n` +
                `      This is a dependency VERSION mismatch, not a build-config error. ` +
                `minimatch@10 needs brace-expansion@^5, which needs balanced-match@^4; ` +
                `older majors of those export a bare function instead of the named export ` +
                `${named ? `'${named[1]}'` : 'being called'}, so the module loads and then fails when used.`,
            fix: 'Reinstall dependencies (see below).',
        });
    }
}

/**
 * A blanket `overrides` entry that cannot satisfy every consumer of the package.
 *
 * This is the fault that actually broke this build, and it is worth checking
 * first because it *survives a clean reinstall*. An override is an instruction, so
 * `npm install` obeys it, writes the impossible pairing into the lockfile, and
 * reports success. Deleting node_modules changes nothing.
 *
 * The trap is that a blanket pin looks like the safe, thorough choice — it is the
 * standard remediation when an advisory names a transitive package. It only fails
 * when consumers in the same tree need DIFFERENT majors, which nothing warns about
 * at install time.
 */
function checkOverrides() {
    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    } catch {
        return;
    }
    const overrides = pkg.overrides || {};

    for (const [name, pin] of Object.entries(overrides)) {
        if (typeof pin !== 'string') continue; // nested/scoped form — not a blanket pin

        // Find every installed package that depends on this one, and what it asks for.
        const consumers = findConsumers(name);
        const ranges = [...new Set(consumers.map((c) => c.range))];
        if (ranges.length <= 1) continue;

        // Different majors requested by different consumers means one blanket pin
        // cannot be right for all of them.
        const majors = new Set(ranges.map((r) => (r.match(/(\d+)/) || [])[1]).filter(Boolean));
        if (majors.size > 1) {
            // WARNING, not a failure.
            //
            // A conflicting override is a real risk but not proof of breakage: the
            // forced version often still satisfies its consumers in practice, and
            // `tar` pinned to 7 across packages asking for 6 built successfully for
            // weeks. Blocking on suspicion turned this check into the thing it was
            // written to prevent — a build that fails for a reason that is not
            // actually wrong.
            //
            // The functional probe below is the arbiter. This tells the operator
            // where to look FIRST if that probe fails, which is the value it has.
            warnings.push(
                `package.json pins "${name}": "${pin}" as a blanket override, but packages in this ` +
                    `tree ask for incompatible majors:\n` +
                    consumers
                        .slice(0, 8)
                        .map((c) => `        ${c.from} needs ${name}@${c.range}`)
                        .join('\n') +
                    `\n      This is working today, so it is not blocking the build. But it is fragile: if\n` +
                    `      anything downstream breaks, remove the pin and let npm resolve naturally before\n` +
                    `      investigating anything else. Reinstalling will NOT change it — an override is an\n` +
                    `      instruction, so npm obeys it and writes the pairing into package-lock.json.`,
            );
        }
    }
}

/** Every installed package that depends on `name`, and the range it asks for. */
function findConsumers(name, dir = path.join(ROOT, 'node_modules'), depth = 0, out = []) {
    if (depth > 3) return out;
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const full = path.join(dir, e.name);
        if (e.name.startsWith('@')) {
            findConsumers(name, full, depth, out);
            continue;
        }
        try {
            const p = JSON.parse(fs.readFileSync(path.join(full, 'package.json'), 'utf8'));
            const range = p.dependencies?.[name];
            if (range) out.push({ from: `${p.name}@${p.version}`, range });
        } catch {}
        const nested = path.join(full, 'node_modules');
        if (fs.existsSync(nested)) findConsumers(name, nested, depth + 1, out);
    }
    return out;
}

/**
 * electron-builder validates its config against a strict schema and rejects unknown
 * top-level keys outright.
 *
 * Worth checking here because JSON has no comments, so the natural instinct when
 * parking a config block is to rename the key with an underscore and leave it in
 * place. That looks harmless and fails the entire build — which is exactly what it
 * did, after the dependency checks had already passed and several minutes of
 * cleaning had run. Catching it in pre-flight costs milliseconds and reports the
 * offending key by name.
 */
function checkBuilderConfig() {
    const file = path.join(ROOT, 'electron-builder.json');
    let cfg;
    try {
        cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        problems.push({ what: `electron-builder.json is not valid JSON: ${e.message}` });
        return;
    }

    // Top-level keys electron-builder 25.x accepts, taken from its own validation
    // error output. Anything else is rejected before packaging starts.
    const VALID = new Set([
        '$schema',
        'afterAllArtifactBuild',
        'afterExtract',
        'afterPack',
        'afterSign',
        'apk',
        'appId',
        'appImage',
        'appx',
        'appxManifestCreated',
        'artifactBuildCompleted',
        'artifactBuildStarted',
        'artifactName',
        'asar',
        'asarUnpack',
        'beforeBuild',
        'beforePack',
        'buildDependenciesFromSource',
        'buildNumber',
        'buildVersion',
        'compression',
        'copyright',
        'cscKeyPassword',
        'cscLink',
        'deb',
        'defaultArch',
        'detectUpdateChannel',
        'directories',
        'disableDefaultIgnoredFiles',
        'disableSanityCheckAsar',
        'dmg',
        'downloadAlternateFFmpeg',
        'electronBranding',
        'electronCompile',
        'electronDist',
        'electronDownload',
        'electronLanguages',
        'electronUpdaterCompatibility',
        'electronVersion',
        'executableName',
        'extends',
        'extraFiles',
        'extraMetadata',
        'extraResources',
        'fileAssociations',
        'files',
        'flatpak',
        'forceCodeSigning',
        'framework',
        'freebsd',
        'generateUpdatesFilesForAllChannels',
        'icon',
        'includePdb',
        'includeSubNodeModules',
        'launchUiVersion',
        'linux',
        'mac',
        'mas',
        'masDev',
        'msi',
        'msiProjectCreated',
        'msiWrapped',
        'nativeRebuilder',
        'nodeGypRebuild',
        'nodeVersion',
        'npmArgs',
        'npmRebuild',
        'nsis',
        'nsisWeb',
        'onNodeModuleFile',
        'p5p',
        'pacman',
        'pkg',
        'portable',
        'productName',
        'protocols',
        'publish',
        'releaseInfo',
        'removePackageKeywords',
        'removePackageScripts',
        'rpm',
        'snap',
        'squirrelWindows',
        'target',
        'win',
    ]);

    const unknown = Object.keys(cfg).filter((k) => !VALID.has(k));
    if (unknown.length) {
        problems.push({
            what:
                `electron-builder.json has ${unknown.length} key(s) its schema does not accept: ` +
                `${unknown.map((k) => `"${k}"`).join(', ')}.\n` +
                `      electron-builder rejects unknown top-level keys outright, so the build cannot start.\n` +
                `      JSON has no comments — park disabled config in a doc or a .example file, not as an\n` +
                `      underscore-prefixed key in this file.`,
        });
    }
}

function main() {
    // Order matters: an impossible override explains a broken glob engine, so
    // report the cause before the symptom.
    checkOverrides();
    checkBuilderConfig();
    checkGlobEngine();

    const staging = findStagingDirs(path.join(ROOT, 'node_modules'));
    if (staging.length) {
        problems.push({
            what:
                `${staging.length} leftover npm staging director${staging.length === 1 ? 'y' : 'ies'} found — ` +
                `a previous install was interrupted and node_modules is part-old, part-new:\n` +
                staging
                    .slice(0, 6)
                    .map((s) => `        ${s}`)
                    .join('\n') +
                (staging.length > 6 ? `\n        ... and ${staging.length - 6} more` : ''),
            fix: 'Reinstall dependencies (see below).',
        });
    }

    for (const w of warnings) {
        console.warn(`\n[DEPS] Note (not blocking): ${w}\n`);
    }

    if (problems.length === 0) {
        console.log(
            `[DEPS] Dependency tree verified: glob engine functional, no interrupted installs.` +
                (warnings.length ? ` ${warnings.length} non-blocking note(s) above.` : ''),
        );
        return;
    }

    console.error('\n[DEPS] BUILD BLOCKED — the dependency tree is not usable.\n');
    for (const p of problems) console.error(`  - ${p.what}\n`);

    console.error('  Remedy, in order:\n');
    console.error('    1. Check package.json "overrides" FIRST. A blanket pin survives a clean');
    console.error('       reinstall, because npm treats it as an instruction rather than a');
    console.error('       preference. If a pin is reported above, remove it before anything else.');
    console.error('    2. Close CAIRN and any running Electron process (they lock files).');
    console.error('    3. Remove the lock and tree, then reinstall:');
    console.error('         Windows PowerShell:');
    console.error('           Remove-Item -Recurse -Force node_modules');
    console.error('           Remove-Item -Force package-lock.json');
    console.error('           npm install');
    console.error('');
    console.error('    Use `npm install`, NOT `npm ci`. `npm ci` reproduces the lock exactly, so');
    console.error('    if the lock records a version that cannot satisfy its parent it will');
    console.error('    rebuild the same broken tree. Only `npm install` re-resolves.');
    console.error('');
    console.error('    4. Re-run `npm audit` afterwards. If an advisory prompted a blanket pin,');
    console.error('       check whether normal resolution already yields patched versions —');
    console.error('       it usually does, which makes the pin unnecessary as well as harmful.');
    console.error('');
    console.error('    Prefer a scoped override to a blanket one, and verify it: npm hoists, so');
    console.error('    a carve-out for one consumer can silently change what another resolves to');
    console.error('    (minimatch@3 needs the old default-export form of brace-expansion,');
    console.error('    minimatch@10 needs the named-export form) — so a pin that fixes one');
    console.error('    can break the other without either failing at install time.\n');

    process.exit(1);
}

// ── HANDOVER STALENESS ───────────────────────────────────────────────────────
// Advisory, and reported here because this script runs before every build — so the
// note is seen at the moment someone is about to ship, rather than in a file nobody
// opens. It never affects the exit code: a build stopped over documentation is a
// check that gets removed, and the rule would then be worse off than unwritten.
async function reportHandoverStaleness() {
    try {
        const { pathToFileURL } = await import('url');
        const path = await import('path');
        await import(pathToFileURL(path.join(import.meta.dirname, 'check-handover.js')).href);
    } catch {
        /* never the reason a build stops */
    }
}

main();
reportHandoverStaleness();
