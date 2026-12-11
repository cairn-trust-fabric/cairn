#!/usr/bin/env node
/**
 * scripts/check-release-assets.js
 * --------------------------------
 * Read back what is ACTUALLY published on a release, and compare it against what
 * the release procedure says should be there.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * `tests/installer_targets.test.js` already enforces two things: that no two
 * Windows targets share an install directory, and that the `gh release create`
 * list in docs/RELEASE-CHECKLIST.md names only artefacts the build can produce.
 * Both are checks on INTENT. Neither looks at the download page.
 *
 * On 2026-08-22 that gap shipped. The MSI was removed from `electron-builder.json`
 * at 18:29 and a test was added asserting it is not shipped — three and a half
 * hours AFTER 2.5.0 went out carrying `CAIRN-Trust-Fabric-2.5.0.msi`, signed into
 * SHA256SUMS.txt and offered to every visitor. For the next day the build config,
 * the test suite, CLAIMS.md and the handover all said "the MSI is withdrawn", and
 * the latest release served it. Every one of those statements was true about the
 * repository and false about the artefact a user would download.
 *
 * This is the same shape as the installer verifier that printed PASSED over a
 * destroyed installation (§45) and the Dockerfile that had never been executed
 * (R5a): a thing everyone believed was checked, adjacent to something that was.
 *
 * ── WHAT IT REFUSES TO DO ───────────────────────────────────────────────────
 * Report success when it could not look. No network, no `gh`, no such release and
 * an empty asset list are each reported as UNCHECKED with exit 2, never as a pass.
 * A verifier that cannot distinguish "correct" from "not examined" is the defect
 * it exists to catch.
 *
 *   node scripts/check-release-assets.js            # the current version
 *   node scripts/check-release-assets.js 2.5.0      # a specific tag
 *   node scripts/check-release-assets.js --all      # every release, enumerated
 *
 * Use --all after any retrospective change across the archive. It asks GitHub
 * which releases exist rather than being told: withdrawing the MSI from "all
 * nine historical releases" on 2026-08-23 worked from a hardcoded tag list built
 * by reading `gh release list`, which pages at ten. 2.1.0 was below the fold and
 * was missed.
 */

import fs from 'fs/promises';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { VERSION } from '../src/version.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECKLIST = path.join(ROOT, 'docs', 'RELEASE-CHECKLIST.md');
const REPO = 'cairn-trust-fabric/cairn';

/** The fenced `gh release create` block, which docs/RELEASE-CHECKLIST.md calls exhaustive. */
const UPLOAD_BLOCK = /^gh release create[\s\S]*?```/m;

const UNCHECKED = 2;

/**
 * A release whose installer has been deliberately removed.
 *
 * ── WHY THIS IS A STATE AND NOT AN EXCEPTION ────────────────────────────────
 * On 2026-08-24 the installers were withdrawn from every release before 2.5.0.
 * Each of those carries at least one defect that makes the product do less than
 * its documentation said — credentials handed to generated scripts, obfuscated
 * code undetected, signed policy rules enforced by nothing — and there is no
 * auto-updater, so a copy installed from an old page stays installed.
 *
 * What is KEPT is the point: `SHA256SUMS.txt`, its signature, the public key and
 * the verifier all remain, so somebody who already installed 2.2.3 can still
 * check what they are running. Deleting the manifest would remove that in order
 * to tidy a page.
 *
 * Without this state the checker reports every one of those releases as broken,
 * twice over — an artefact the checklist names is absent, and the signed manifest
 * advertises a file nobody can download. Both are TRUE and both are INTENDED, and
 * ten permanent false alarms is how a check's output stops being read. That is
 * the same reasoning as the historical-filename tolerance below, and it is the
 * reasoning this whole file exists to serve.
 *
 * The marker is an ASSET rather than a phrase in the notes, because prose gets
 * reworded and an asset is a fact. And the rules INVERT rather than relax: a
 * withdrawn release must have no installer at all, and must still carry the full
 * verification set. A release that lost its manifest along with its binary has
 * stranded whoever holds the binary, and that fails.
 */
const WITHDRAWN_MARKER = 'WITHDRAWN.md';

/** Everything a holder needs to verify a copy they already have. */
const VERIFICATION_SET = ['SHA256SUMS.txt', 'SHA256SUMS.txt.sig', 'release-pubkey.pem', 'verify-release.cjs'];

/**
 * When an asset first shipped.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * The expected list is derived from the checklist's `gh release create` block,
 * which is right: one source of truth, and the block is what a human follows.
 * But it made the list TIMELESS, so adding a ninth artefact would have failed
 * every release already published — 2.1.0 does not carry a file invented in
 * 2026-09-19 and never will.
 *
 * The alternative was to leave `evaluate.mjs` unshipped, which is what
 * `docs/EVALUATE.md` had to admit on 2026-09-18: its two-minute evaluation began
 * with commands needing a checkout nobody outside this project has.
 *
 * An asset absent from this map is expected in EVERY release. One listed here is
 * expected from its stated version onward and not before. Declared rather than
 * inferred, for the reason the ADR invariant registry is declared: a rule about
 * history that is computed from history can be argued with.
 */
export const INTRODUCED_IN = { 'evaluate.mjs': '2.10.5' };

/** a < b, on the three numeric parts. Tags here are always plain `X.Y.Z`. */
function versionLessThan(a, b) {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
    }
    return false;
}

/** Is `name` expected in the release tagged `tag`? Exported so a test can drive it. */
export function assetAppliesTo(name, tag) {
    const from = INTRODUCED_IN[name];
    if (!from) return true;
    const m = /(\d+\.\d+\.\d+)/.exec(String(tag));
    if (!m) return true; // an unparseable tag is not a reason to drop an expectation
    return !versionLessThan(m[1], from);
}

const INSTALLER_EXT = /\.(exe|msi|AppImage|deb|dmg|pkg)$/i;

/** Is this release marked withdrawn? Exported so the rules can be driven in a test. */
export function isWithdrawn(publishedNames) {
    return publishedNames.includes(WITHDRAWN_MARKER);
}

/**
 * The two obligations a withdrawal must meet. Returns the problems, so a test can
 * drive it with real asset lists rather than assert that the source mentions it —
 * a structural guard proves an arrangement exists, never that it does anything.
 */
export function checkWithdrawn(publishedNames) {
    const problems = [];

    const stillServing = publishedNames.filter((n) => INSTALLER_EXT.test(n));
    if (stillServing.length) {
        problems.push(
            `marked withdrawn but still serving ${stillServing.join(', ')} — a withdrawal that leaves the ` +
                `download in place is a note, not a withdrawal.`,
        );
    }

    const strandedBy = VERIFICATION_SET.filter((n) => !publishedNames.includes(n));
    if (strandedBy.length) {
        problems.push(
            `marked withdrawn but missing ${strandedBy.join(', ')} — anyone who already installed this ` +
                `version can no longer verify the copy they hold. The manifest is the reason the record is kept.`,
        );
    }

    return problems;
}

/**
 * A filename reduced to the artefact it names, ignoring how the separators were
 * spelled.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 * `7b4ce69` — "one filename everywhere, and no blockmap" — changed the installer
 * from `CAIRN Trust Fabric Setup X.Y.Z.exe` to the dashed form. Releases 2.1.1
 * through 2.2.2 predate it and are published under the OLD spelling, and GitHub
 * serves names with spaces under a third spelling again, with dots.
 *
 * So one artefact has three spellings across this project's history, and a
 * literal comparison against today's name reports every release before 2.2.3 as
 * carrying an undocumented `.exe`. That is a false alarm on four releases, and a
 * check that cries wolf on the archive is a check whose output gets skimmed —
 * which is how the MSI survived a day on the download page in the first place.
 *
 * `verify-release.cjs` already carries this tolerance for exactly this reason,
 * and states the name it actually read rather than hiding the difference. This
 * does the same: the match is reported as a rename, never silently.
 *
 * Renaming cannot change a hash, so tolerating a spelling costs nothing: the
 * signed manifest still pins the bytes.
 */
export function artefactKey(name) {
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    return stem.replace(/[\s._-]/g, '').toLowerCase() + ext.toLowerCase();
}

function unchecked(why, ...detail) {
    console.error(`\n  UNCHECKED  ${why}\n`);
    for (const d of detail) console.error(`             ${d}`);
    console.error('');
    process.exit(UNCHECKED);
}

function gh(args) {
    return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * The artefact names the release procedure says to upload, with the placeholder
 * resolved. Derived from the checklist rather than hardcoded here, so there is
 * one list and `installer_targets.test.js` already holds it to the build config.
 */
async function expectedAssets(tag) {
    const checklist = await fs.readFile(CHECKLIST, 'utf8');
    const block = checklist.match(UPLOAD_BLOCK)?.[0];
    if (!block) {
        unchecked(
            'docs/RELEASE-CHECKLIST.md has no `gh release create` block.',
            'The expected asset list is derived from it. Without it there is nothing to compare',
            'against, and comparing against an empty list would pass every release trivially.',
        );
    }
    const names = [...block.matchAll(/^\s*dist\/(\S+?)\s*(?:\\)?$/gm)].map((m) =>
        m[1].replace(/X\.Y\.Z/g, tag),
    );
    if (names.length === 0) {
        unchecked(
            'The `gh release create` block names no dist/ files.',
            'See the note above about empty lists.',
        );
    }
    // An asset introduced later is not expected of an older release.
    return names.filter((n) => assetAppliesTo(path.basename(n), tag));
}

/**
 * Every release this repository has, asked of the repository.
 *
 * ── WHY THIS IS NOT A LIST ──────────────────────────────────────────────────
 * The MSI was withdrawn from "all nine historical releases" on 2026-08-23 using
 * a hardcoded set of tags — 2.1.1 through 2.4.1 — built by reading the output of
 * `gh release list`, which pages at ten. **2.1.0 was below the fold**, and it
 * carried an MSI, and it was missed. The sweep that found it was the one that
 * paginated instead.
 *
 * That is this session's own lesson turned on itself: a check whose subject is a
 * list someone typed is a check on that list. `--all` exists so nobody has to
 * remember which releases there are.
 */
function allTags() {
    return gh(['api', `repos/${REPO}/releases`, '--paginate', '--jq', '.[].tag_name'])
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
}

async function checkAll() {
    let tags;
    try {
        tags = allTags();
    } catch (e) {
        unchecked(
            'Could not enumerate the releases.',
            (e.stderr || e.message || '').toString().split('\n')[0],
        );
    }
    if (tags.length === 0) unchecked('This repository has no releases, so nothing was examined.');

    console.log(`\n  Every release on ${REPO} — ${tags.length} found\n`);
    const failed = [];
    for (const tag of tags) {
        const r = await checkOne(tag, { quiet: true });
        console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${tag}`);
        for (const p of r.problems) console.log(`          - ${p}`);
        if (!r.ok) failed.push(tag);
    }
    if (failed.length) {
        console.error(`\n  FAILED  ${failed.length} of ${tags.length}: ${failed.join(', ')}\n`);
        process.exitCode = 1;
    } else {
        console.log(`\n  PASSED  all ${tags.length} published releases match the release procedure.\n`);
    }
}

/**
 * Check one release. `quiet` suppresses the per-asset table so `--all` can print
 * one line per release; problems are RETURNED either way, never only printed.
 */
async function checkOne(tag, { quiet = false } = {}) {
    const say = (...a) => {
        if (!quiet) console.log(...a);
    };

    let release;
    try {
        release = JSON.parse(gh(['api', `repos/${REPO}/releases/tags/${tag}`]));
    } catch (e) {
        const msg = (e.stderr || e.message || '').toString().trim().split('\n')[0];
        if (quiet) return { ok: false, problems: [`could not be read: ${msg}`] };
        unchecked(
            `Could not read release ${tag} from ${REPO}.`,
            msg,
            'Is `gh` installed and authenticated, and does the tag exist?',
        );
    }

    const published = (release.assets || []).map((a) => a.name);
    if (published.length === 0) {
        unchecked(
            `Release ${tag} has no assets at all.`,
            'That is not an empty diff — it is a release with nothing attached.',
        );
    }

    // A withdrawn release is checked against inverted rules, not relaxed ones.
    if (isWithdrawn(published)) {
        const problems = checkWithdrawn(published);

        if (problems.length) {
            if (quiet) return { ok: false, problems };
            console.error(`\n  FAILED  ${tag} is withdrawn, but not correctly:\n`);
            for (const p of problems) console.error(`    - ${p}`);
            console.error('');
            process.exitCode = 1;
            return { ok: false, problems };
        }

        say(`\n  Release ${tag} on ${REPO}`);
        say('  --------------------------------------------------------------');
        say('  WITHDRAWN — the installer was deliberately removed');
        for (const n of VERIFICATION_SET) say(`  present  ${n}`);
        say(
            `\n  PASSED  no installer is served, and all ${VERIFICATION_SET.length} files needed to verify an\n` +
                `          existing install are still attached.\n`,
        );
        return { ok: true, problems: [] };
    }

    const expected = await expectedAssets(tag);

    // Matched by artefact rather than by literal name, so a release published
    // under an older filename spelling is recognised rather than reported as
    // carrying something undocumented. Every rename is listed below.
    const publishedByKey = new Map(published.map((n) => [artefactKey(n), n]));
    const expectedKeys = new Set(expected.map(artefactKey));

    const missing = expected.filter((n) => !publishedByKey.has(artefactKey(n)));
    const unexpected = published.filter((n) => !expectedKeys.has(artefactKey(n)));
    const renamed = expected
        .map((n) => [n, publishedByKey.get(artefactKey(n))])
        .filter(([want, got]) => got && got !== want);

    // The manifest is a third surface and can disagree with both. It is read
    // through the API rather than browser_download_url, because the download CDN
    // serves a cached copy for some minutes after an asset is replaced — observed
    // 2026-08-23, when a freshly re-signed manifest read back as the old one.
    let manifestOrphans = [];
    const manifestAsset = (release.assets || []).find((a) => a.name === 'SHA256SUMS.txt');
    if (manifestAsset) {
        try {
            const manifest = gh([
                'api',
                '-H',
                'Accept: application/octet-stream',
                `repos/${REPO}/releases/assets/${manifestAsset.id}`,
            ]);
            const listed = manifest
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean)
                .map((l) => l.replace(/^[0-9a-f]{64}\s+/, ''));
            // Same rename tolerance. The manifest records the name the BUILD
            // produced; GitHub serves spaces as dots. On 2.1.1 the manifest says
            // `CAIRN Trust Fabric Setup 2.1.1.exe` and the asset is served as
            // `CAIRN.Trust.Fabric.Setup.2.1.1.exe` — the same bytes under the
            // download host's spelling, which is the case verify-release.cjs was
            // given its rename tolerance for.
            manifestOrphans = listed.filter((n) => !publishedByKey.has(artefactKey(n)));
        } catch {
            unchecked(
                'SHA256SUMS.txt is attached but could not be read back.',
                'Not reporting a pass on a manifest that was not examined.',
            );
        }
    }

    say(`\n  Release ${tag} on ${REPO}`);
    say('  --------------------------------------------------------------');
    for (const name of expected) {
        const got = publishedByKey.get(artefactKey(name));
        const state = got ? 'present ' : tag === VERSION ? 'MISSING ' : 'absent  ';
        // The name actually read is stated whenever it differs from the name
        // recorded, so a tolerated rename is visible rather than assumed.
        say(`  ${state} ${name}${got && got !== name ? `   (served as ${got})` : ''}`);
    }
    for (const name of unexpected) say(`  EXTRA    ${name}`);
    if (tag !== VERSION) {
        say(`\n  (${tag} is not the current version, so artefacts absent from it are not reported as`);
        say(`   defects — the checklist describes today's procedure, not the one in force then.`);
        say(`   An artefact that is PRESENT and undocumented is still a failure at any age.)`);
    }

    // ── THE TWO HALVES ARE NOT SYMMETRIC ────────────────────────────────────
    // An artefact that is present and undocumented is ALWAYS wrong: it is either
    // a withdrawn one still being served — the MSI, which is why this exists — or
    // one nothing describes. That check applies to every release, forever.
    //
    // A MISSING artefact only means something for the release being cut. The
    // checklist describes the procedure as it stands today, and older releases
    // legitimately predate changes to it: 2.5.0 has no Linux packages because
    // Linux packages were not published until 2.5.1, and reporting that as a
    // defect would train whoever runs this to ignore its output.
    const isCurrent = tag === VERSION;

    const problems = [];
    if (missing.length && isCurrent) {
        problems.push(`${missing.length} expected artefact(s) are not published: ${missing.join(', ')}`);
    }
    if (unexpected.length) {
        problems.push(
            `${unexpected.length} artefact(s) are published that the checklist does not list: ${unexpected.join(', ')}. ` +
                `The checklist calls its list exhaustive, so this is either a withdrawn artefact still being ` +
                `served or an undocumented one.`,
        );
    }
    if (manifestOrphans.length) {
        problems.push(
            `SHA256SUMS.txt advertises ${manifestOrphans.length} file(s) that are not attached: ` +
                `${manifestOrphans.join(', ')}. A signed manifest naming a file nobody can download is a hash ` +
                `for something the user must find elsewhere.`,
        );
    }

    if (problems.length) {
        if (quiet) return { ok: false, problems };
        console.error('\n  FAILED  the published release does not match the release procedure:\n');
        for (const p of problems) console.error(`    - ${p}`);
        console.error('');
        process.exitCode = 1;
        return { ok: false, problems };
    }

    if (renamed.length) {
        say(
            `
  ${renamed.length} artefact(s) are served under a different filename from the one the build
` + `  produced. Renaming cannot change a hash, so the signed manifest still pins the bytes.`,
        );
    }

    if (isCurrent) {
        say(
            `\n  PASSED  ${published.length} asset(s) published, and they are exactly the ` +
                `${expected.length} the checklist names.\n`,
        );
    } else {
        say(
            `\n  PASSED  ${published.length} asset(s) published, and none of them is undocumented. ` +
                `${missing.length} artefact(s) the checklist names are absent, which is not\n` +
                `          reported as a defect on a release this old — see the note above.\n`,
        );
    }
    return { ok: true, problems: [] };
}

async function main() {
    if (process.argv.includes('--all')) return checkAll();
    return checkOne(process.argv[2] || VERSION);
}

// Only when RUN, never when imported.
//
// `artefactKey` is exported so `tests/installer_targets.test.js` can prove the
// rename tolerance does not collapse an `.msi` into an `.exe` — and without this
// guard, importing it to do so would fire `main()`, which makes live GitHub API
// calls. A test that reaches the network to check a string function is a test
// that goes red when the network does.
const invokedDirectly =
    process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
    main().catch((e) => {
        console.error(`check-release-assets failed: ${e.message}`);
        process.exitCode = 1;
    });
}
