#!/usr/bin/env node
/**
 * scripts/check-version.js
 * -------------------------
 * Refuse to build a version that cannot say what changed in it.
 *
 * Runs in `npm run build` beside `verify-deps` and `verify-styles`, and follows
 * the same principle those two established: a rule enforced only by asking holds
 * right up until someone is in a hurry, which is exactly when a release goes out.
 *
 * Four checks, each of which has already gone wrong here:
 *
 *   1. package.json carries a plain semver.
 *   2. src/version.js exists and agrees with it. A stale generated module would
 *      let the app report one version while the installer is named another.
 *   3. CHANGELOG.md has a section for it, and that section is not empty. An
 *      empty heading satisfies a naive grep and tells a user nothing, which is
 *      the placeholder-in-finished-output pattern from handover §2.
 *   4. No second version literal has appeared in src/. `server.js` served a
 *      hardcoded '2.0.0' from `/api/health` for the life of 2.0.0.
 *   5. src/version.js's COMMIT still describes this tree.
 *
 * -- WHY 5 EXISTS -----------------------------------------------------------
 * Checks 1-4 all compare version NUMBERS, and `src/version.js` carries a second
 * fact the build also asserts: the commit it came from. Nothing regenerated it.
 * `npm run build:win` runs this file, not `scripts/version.js --stamp`, so a
 * rebuild at the same version keeps whatever sha was stamped last -- and a
 * rebuild at the same version is the ordinary case, because it is what happens
 * when a build is repeated after a fix.
 *
 * It had already happened. On 2026-08-22 an installer was rebuilt three and a
 * half hours after 2.5.0 was published; `dist/RELEASE.md` and the app's own
 * `buildIdentity()` both named commit 57d7686, and the tree it was actually
 * built from was several commits later with uncommitted changes on top. The
 * binary's hash differed from the published one while claiming the same
 * provenance -- so the artefact was unidentifiable by the one field that exists
 * to identify it, and every ledger record it wrote carried that sha too.
 *
 * A provenance field nothing verifies is the "comment asserting a property"
 * pattern from HANDOVER's standing lesson 2, applied to a release.
 */

import fs from 'fs/promises';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

const problems = [];

/**
 * Run a git command, or return null where git cannot answer.
 *
 * Null means "not a repository" and is handled as a skip rather than as a
 * failure. It must never be compared against a string as though it were one.
 */
function git(args) {
    try {
        return execSync(`git ${args}`, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
            .toString()
            .trim();
    } catch {
        return null;
    }
}

/**
 * Files permitted to hold a version literal that is not "the current version".
 *
 * Keep this short and make every entry earn its place. The check exists because
 * four places once answered "what version is this" and drifted; an entry here
 * that is really a fifth answer defeats it entirely. A legitimate entry states a
 * HISTORICAL BOUNDARY — see the note at the check itself.
 */
const HISTORICAL_BOUNDARY_FILES = [
    // ACTOR_PRINCIPAL_SINCE — the release at which a ledger record's actor began
    // naming a principal rather than an OS login (ADR-0021 §5).
    'src/trust/actorEra.js',
];

async function main() {
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
    const version = pkg.version;

    if (!SEMVER.test(version)) {
        problems.push(`package.json version "${version}" is not a plain MAJOR.MINOR.PATCH semver.`);
    }

    // 2 — the generated module agrees
    let generated = null;
    try {
        const src = await fs.readFile(path.join(ROOT, 'src', 'version.js'), 'utf8');
        generated = (/export const VERSION = '([^']+)'/.exec(src) || [])[1] || null;
    } catch {
        problems.push('src/version.js is missing. Run `node scripts/version.js --stamp`.');
    }
    if (generated && generated !== version) {
        problems.push(
            `src/version.js says ${generated} but package.json says ${version}. Run \`node scripts/version.js --stamp\`.`,
        );
    }

    // 3 — the changelog says something
    const changelog = await fs.readFile(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
    const escaped = version.replace(/\./g, '\\.');
    const sectionRe = new RegExp(`^##\\s*\\[${escaped}\\][^\\n]*\\n([\\s\\S]*?)(?=^##\\s*\\[|\\Z)`, 'm');
    const section = sectionRe.exec(changelog);
    if (!section) {
        problems.push(
            `CHANGELOG.md has no "## [${version}]" section. A release that cannot say what changed in it is not a release.`,
        );
    } else {
        // Strip headings and separators; whatever is left is the actual content.
        const content = section[1]
            .replace(/^###.*$/gm, '')
            .replace(/^-{3,}$/gm, '')
            .trim();
        if (content.length === 0) {
            problems.push(
                `The CHANGELOG.md section for ${version} is empty. An empty heading passes a grep and tells a user nothing.`,
            );
        }
    }

    // 4 — no second source of truth
    const offenders = [];
    async function walk(dir) {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name === 'version.js') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
                continue;
            }
            if (!entry.name.endsWith('.js')) continue;
            const text = await fs.readFile(full, 'utf8');
            const rel = path.relative(ROOT, full).split(path.sep).join('/');

            // A HISTORICAL BOUNDARY is not a second answer to "what version is
            // this". It names the release at which some meaning changed — a fact
            // about the past, which must NOT track the running version, because
            // deriving one from VERSION would silently re-date every past record
            // on the next release.
            //
            // `tests/version_identity.test.js` carries the same exemption and
            // additionally asserts each exempted file still contains a boundary
            // constant, so an exemption cannot outlive the reason it was granted
            // for. Two lists, deliberately — a guard deriving its expectations from
            // the thing it checks cannot fail.
            if (HISTORICAL_BOUNDARY_FILES.includes(rel)) continue;

            text.split('\n').forEach((line, i) => {
                // Only a quoted literal equal to the CURRENT version. A version
                // mentioned inside a comment recording history is legitimate and
                // must not fail the build, so comment lines are skipped.
                const trimmed = line.trim();
                if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
                if (new RegExp(`['"\`]${escaped}['"\`]`).test(line)) {
                    offenders.push(`${rel}:${i + 1}`);
                }
            });
        }
    }
    await walk(path.join(ROOT, 'src'));
    if (offenders.length) {
        problems.push(
            `The version literal "${version}" appears outside src/version.js at: ${offenders.join(', ')}. ` +
                `Import VERSION instead — four copies of this string is how /api/health came to serve a number nothing updated.`,
        );
    }

    // 5 - the recorded commit still describes this tree
    //
    // ── WHY THIS ONE IS OPT-OUT, AND WHAT THAT COSTS ────────────────────────
    // Checks 1-4 ask "is this commit coherent". Check 5 asks a different
    // question: **could this tree be BUILT truthfully right now.** That is a
    // release question, and the two only look alike.
    //
    // The stamp records HEAD and is then committed, which moves HEAD past it. So
    // a tree is provenance-clean immediately after a stamp commit and stops being
    // so on the very next commit. Enforcing it per-commit in CI would demand a
    // paired stamp commit after every change, forever, and a check that goes red
    // on ordinary work is a check somebody turns off - taking checks 1-4 with it.
    //
    // So CI passes `--skip-provenance` and says why in the workflow. **The build
    // does not**, and must not: `npm run build:win` gets all five, which is where
    // the defect this check exists for actually shipped (§56.2).
    //
    // Skipped, not failed, where git is unavailable: a build from a tarball has
    // no repository, and version.js records that as `null` rather than inventing
    // a value.
    const skipProvenance = process.argv.includes('--skip-provenance');
    if (skipProvenance) {
        console.log(
            '[VERSION] check 5 (build provenance) skipped by --skip-provenance. The BUILD still enforces it.',
        );
    }
    const headSha = skipProvenance ? null : git('rev-parse --short HEAD');
    if (headSha !== null) {
        let recordedSha = null;
        let recordedDirty = null;
        try {
            const src = await fs.readFile(path.join(ROOT, 'src', 'version.js'), 'utf8');
            const m = /export const GIT_SHA = (?:'([^']+)'|null)/.exec(src);
            recordedSha = m ? (m[1] ?? null) : null;
            const d = /export const BUILT_FROM_DIRTY_TREE = (true|false|null)/.exec(src);
            recordedDirty = d ? (d[1] === 'null' ? null : d[1] === 'true') : null;
        } catch {
            /* check 2 has already reported the missing file */
        }

        // ── WHY THIS IS NOT `recordedSha === headSha` ───────────────────────
        // Because that can never be true, and a check that can never pass gets
        // deleted rather than satisfied.
        //
        // The stamp records the sha at the moment it runs and is then COMMITTED,
        // which moves HEAD past it. `bf9e5b4` — "re-stamp build identity after
        // the AppUserModelID fix" — is that flow in this repository's own
        // history. Demanding equality would fail every release by construction.
        //
        // What actually matters is whether the tree DIFFERS MATERIALLY from what
        // was recorded. So: the recorded commit is acceptable when everything
        // between it and HEAD is `src/version.js` itself. That admits
        // stamp-then-commit and still refuses the 2026-08-22 case, where several
        // commits of real change sat between the recorded sha and the tree that
        // was built.
        const SELF = 'src/version.js';
        if (recordedSha !== headSha) {
            const drift = git(`diff --name-only ${recordedSha} HEAD`);
            const changed =
                drift === null
                    ? null
                    : drift
                          .split('\n')
                          .map((f) => f.trim())
                          .filter(Boolean);
            const material = changed === null ? null : changed.filter((f) => f !== SELF);

            if (material === null) {
                // The recorded sha is not a commit this repository has. That is
                // not drift, it is a value from somewhere else entirely.
                problems.push(
                    `src/version.js records commit ${recordedSha ?? 'null'}, which is not a commit in this ` +
                        `repository. Run \`npm run version:stamp\`.`,
                );
            } else if (material.length > 0) {
                const shown = material.slice(0, 5).join(', ');
                problems.push(
                    `src/version.js records commit ${recordedSha} but HEAD is ${headSha}, and ` +
                        `${material.length} file(s) changed in between: ${shown}` +
                        `${material.length > 5 ? ', …' : ''}. This build would tell every user, every ledger ` +
                        `record and every evidence bundle that it came from a commit it did not. ` +
                        `Run \`npm run version:stamp\`.`,
                );
            }
        }

        // Dirty is asserted as well as recorded, and the two can disagree in
        // either direction. Stamping a clean tree and then editing it produces
        // `dirty: false` over changes no commit contains.
        //
        // `src/version.js` is excluded for the same reason as above: it is the
        // file being generated, so its own modification is not evidence that the
        // SOURCE was uncommitted. scripts/version.js excludes it symmetrically
        // when deciding what to record, and the two must agree or this check
        // fires on every stamp.
        const porcelain = git('status --porcelain');
        const headDirty =
            porcelain === null
                ? null
                : porcelain
                      .split('\n')
                      .map((l) => l.trim())
                      .filter(Boolean)
                      .some((l) => !l.endsWith(SELF));

        if (recordedDirty !== null && headDirty !== null && recordedDirty !== headDirty) {
            problems.push(
                `src/version.js records BUILT_FROM_DIRTY_TREE = ${recordedDirty} but the tree is ` +
                    `${headDirty ? 'dirty' : 'clean'} (ignoring ${SELF} itself). Run \`npm run version:stamp\`.`,
            );
        }
    }

    // ── CHECK 6: A PUBLISHED VERSION HAS A TAG ──────────────────────────────
    //
    // Added 2026-08-24, after docs/HANDOVER.md spent a fortnight stating
    // "Version: 2.5.1, tagged and published". 2.5.1 was published. It was never
    // tagged, in the local repository or the remote — so the source held no marker
    // for what the immediately preceding release was built from, and recovering it
    // meant reading the commit out of that release's own published RELEASE.md.
    //
    // WARNS RATHER THAN REFUSING, deliberately. A tag is created AFTER the release
    // commit, so the version being cut legitimately has no tag yet; refusing here
    // would fail every build of the version in flight, which is the surest way to
    // get a check switched off. What it catches is the state that actually went
    // wrong: an EARLIER version, already released, with nothing marking its commit.
    //
    // It reads `git tag --list` rather than asking GitHub. The tag's job is to mark
    // a commit in THIS repository; one that exists only on a remote does not answer
    // "what was this built from" for somebody holding a clone.
    if (!skipProvenance) {
        const tags = new Set(
            (git('tag --list') ?? '')
                .split('\n')
                .map((t) => t.trim())
                .filter(Boolean),
        );
        const untagged = changelogVersions(changelog)
            .filter((v) => v !== version)
            .filter((v) => !tags.has(`v${v}`) && !tags.has(v));
        if (untagged.length) {
            console.warn(
                `[VERSION] Note: ${untagged.length} version(s) with a CHANGELOG section have no tag ` +
                    `in this repository: ${untagged.join(', ')}. Two records this repository keeps ` +
                    `disagree, and both readings are worth knowing: either it shipped and nothing ` +
                    `marks the commit it was built from, or it never shipped and the changelog says ` +
                    `otherwise. Tag it at the commit its published RELEASE.md names, or say in the ` +
                    `changelog section that it was never released.`,
            );
        }
    }

    if (problems.length) {
        console.error('[VERSION] Build refused:\n');
        for (const p of problems) console.error(`  - ${p}`);
        console.error('');
        process.exitCode = 1;
        return;
    }
    console.log(
        `[VERSION] ${version} — src/version.js agrees (commit ${git('rev-parse --short HEAD') ?? 'not recorded'}), ` +
            `CHANGELOG.md has content, no duplicate literals.`,
    );
}

/** Every version carrying a CHANGELOG section, newest first. */
function changelogVersions(text) {
    return [...String(text).matchAll(/^##\s*\[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1]);
}

main().catch((e) => {
    console.error(`[VERSION] check failed: ${e.message}`);
    process.exitCode = 1;
});
