/**
 * scripts/check-version-surfaces.js
 * ---------------------------------
 * Every public surface names the SAME version, and it is the one you can download.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * `check-site-claims.js` holds five surfaces to `docs/CLAIMS.md`. It asks *is
 * anything here unsupported by the register* — and a stale version number is not
 * an unsupported claim, it is a supported claim about the wrong release. So the
 * register gate passes a site that describes a version nobody can download any
 * more, which is precisely the state the site was in between 2.10.1 shipping and
 * this check being written.
 *
 * `check-release-assets.js` asks a different question again: *are the right files
 * attached to this tag.* Nothing asked whether the site, the download repository
 * and the published release agree with each other.
 *
 * This is the third question. It is the one an evaluator asks first, because it is
 * the one they can answer without installing anything: **does the vendor's own
 * website describe the thing on its own download page?**
 *
 * ── WHY IT READS PUBLISHED SURFACES AND NOT CHECKOUTS ───────────────────────
 *
 * Deliberately no `--dir`. A working copy can be correct while the deployment is
 * stale — that is recorded on the first live run of the claims gate, where the
 * DORA fix was committed and not yet deployed and only `--live` saw it. The
 * failure mode this catches is *published disagreement*, so it reads what is
 * published: the release list from the GitHub API, the site over HTTPS, the
 * distribution repository from raw.githubusercontent.
 *
 * The local `package.json` is the one exception and is checked last, because a
 * tree that has already been bumped to the NEXT version is normal between
 * releases and must not fail this. It is reported, not enforced.
 *
 * ── WHERE IT CANNOT LOOK, IT SAYS SO ────────────────────────────────────────
 *
 * Exit 2 for UNCHECKED, never 0. The house rule, and the reason for it is
 * §56.4: a documented Linux verification printed ALL LIBRARIES RESOLVED over an
 * empty container for weeks. A check that reports success for having read nothing
 * is worse than no check.
 *
 *     node scripts/check-version-surfaces.js
 *
 * Exit 0 every surface agrees · 1 they disagree · 2 could not be established.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DIST_REPO = 'cairn-trust-fabric/cairn';
const RAW = `https://raw.githubusercontent.com/${DIST_REPO}/main`;
const SITE = 'https://cairnetp.com';

const TIMEOUT_MS = 20000;

/** A semantic version as this project writes them, with or without a leading v. */
const VERSION = /\b(\d+\.\d+\.\d+)\b/;

async function get(url) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
        // `redirect: follow` is not the default everywhere and cairnetp.com serves
        // a 308 to its canonical host — a check that read the redirect body would
        // find 15 bytes and no version, and report a disagreement that is not one.
        const res = await fetch(url, { signal: ctl.signal, redirect: 'follow' });
        if (!res.ok) return { error: `HTTP ${res.status}` };
        return { text: await res.text() };
    } catch (e) {
        return { error: e.name === 'AbortError' ? `timed out after ${TIMEOUT_MS}ms` : e.message };
    } finally {
        clearTimeout(t);
    }
}

/**
 * The version GitHub currently serves as latest. This is the authority: it is what
 * a stranger gets from the download button, and every other surface is checked
 * against it rather than against the tree.
 */
function publishedLatest() {
    try {
        const out = execFileSync(
            'gh',
            ['release', 'view', '--repo', DIST_REPO, '--json', 'tagName,isDraft,isPrerelease'],
            { encoding: 'utf8', timeout: TIMEOUT_MS },
        );
        const { tagName, isDraft, isPrerelease } = JSON.parse(out);
        const m = VERSION.exec(tagName || '');
        if (!m) return { error: `latest release tag "${tagName}" is not a version` };
        if (isDraft) return { error: `latest release ${tagName} is a DRAFT` };
        return { version: m[1], prerelease: isPrerelease };
    } catch (e) {
        return { error: `gh could not read the release list: ${String(e.message).split('\n')[0]}` };
    }
}

/**
 * Each surface: how to fetch it, and how to read the version it claims.
 * A surface whose pattern does not match at all is a FAILURE, not a skip — the
 * marker moving is exactly the drift this catches.
 */
const SURFACES = [
    {
        name: 'website — llms-full.txt header',
        url: `${SITE}/llms-full.txt`,
        find: /describing release (\d+\.\d+\.\d+)/,
        note: 'the file a language model repeats to a buyer verbatim',
    },
    {
        name: 'website — homepage performance claim',
        url: `${SITE}/`,
        find: /On CAIRN (\d+\.\d+\.\d+) a decision/,
        note: 'a measured figure is only meaningful beside the version it was measured on',
    },
    {
        name: 'distribution — README release badge',
        url: `${RAW}/README.md`,
        find: /badge\/Release-v(\d+\.\d+\.\d+)-/,
        note: 'the first thing on the page most people land on',
    },
    {
        name: 'distribution — CHANGELOG newest entry',
        url: `${RAW}/CHANGELOG.md`,
        find: /^## \[(\d+\.\d+\.\d+)\]/m,
        note: 'a release with no entry is a release nobody can read the reason for',
    },
    {
        name: 'distribution — validation/ applies-to',
        url: `${RAW}/validation/README.md`,
        find: /\*\*Applies to:\*\* CAIRN Trust Fabric (\d+\.\d+\.\d+)/,
        note: 'the method an outsider uses to re-take a published figure',
    },
];

async function main() {
    const latest = publishedLatest();
    if (latest.error) {
        console.log(
            `\n  UNCHECKED  ${latest.error}\n\n` +
                `             Nothing was established. This needs \`gh\` authenticated and a network.\n`,
        );
        process.exit(2);
    }

    console.log(
        `\n  Version surfaces — against the published latest release\n` +
            `  --------------------------------------------------------------\n` +
            `  published latest  ${latest.version}${latest.prerelease ? '  (pre-release)' : ''}\n`,
    );

    const disagree = [];
    const unreadable = [];

    for (const s of SURFACES) {
        const res = await get(s.url);
        if (res.error) {
            unreadable.push({ ...s, why: res.error });
            console.log(`  UNREAD   ${s.name}  —  ${res.error}`);
            continue;
        }
        const m = s.find.exec(res.text);
        if (!m) {
            disagree.push({ ...s, found: null });
            console.log(`  NO MATCH ${s.name}  —  the marker this reads is gone`);
            continue;
        }
        if (m[1] !== latest.version) {
            disagree.push({ ...s, found: m[1] });
            console.log(`  STALE    ${s.name}  —  says ${m[1]}`);
            continue;
        }
        console.log(`  ok       ${s.name}`);
    }

    // Reported, never enforced: a tree bumped ahead of the last release is the
    // normal state of Stage 3, and failing on it would make this check something
    // people turn off during exactly the work it exists to support.
    try {
        const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
        if (pkg.version !== latest.version) {
            console.log(
                `\n  note     this tree is at ${pkg.version}, the published latest is ${latest.version}.\n` +
                    `           Normal mid-cycle. It is only a problem if you meant to have released it.`,
            );
        }
    } catch {
        /* not fatal; the surfaces above are the check */
    }

    if (unreadable.length) {
        console.log(
            `\n  UNCHECKED  ${unreadable.length} surface(s) could not be read, so nothing is established\n` +
                `             about them. This is not a pass.\n`,
        );
        process.exit(2);
    }

    if (disagree.length) {
        console.log(`\n  FAILED  ${disagree.length} surface(s) do not name the published release:\n`);
        for (const d of disagree) {
            console.log(`    ${d.name}`);
            console.log(`      says:  ${d.found ?? 'nothing this could read'}`);
            console.log(`      why it matters: ${d.note}`);
        }
        console.log(
            `\n  A visitor reading any of these forms a view of what CAIRN is, and then\n` +
                `  downloads something else. Update the surface, or — if the marker moved —\n` +
                `  update the pattern in this file, deliberately and in a diff.\n`,
        );
        process.exit(1);
    }

    console.log(`\n  PASSED  ${SURFACES.length} published surface(s) all name ${latest.version}.\n`);
}

main().catch((e) => {
    console.error(e);
    process.exit(2);
});
