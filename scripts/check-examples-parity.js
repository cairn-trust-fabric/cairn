#!/usr/bin/env node
/**
 * scripts/check-examples-parity.js
 * ---------------------------------
 * The examples people READ before installing must be the examples they GET.
 *
 * ── THE PROBLEM THIS CLOSES ─────────────────────────────────────────────────
 * `examples/` in this repository is the source of truth. It is tested by
 * `tests/example_configs.test.js`, which fails the build if an example stops
 * loading or an entry in one stops applying, and since 2026-08-21 it ships
 * inside the installer.
 *
 * Copies are also published in the DISTRIBUTION repository, at
 * <https://github.com/cairn-trust-fabric/cairn/tree/main/examples>, so somebody
 * evaluating CAIRN can read a worked register before downloading anything.
 * Nothing checked that the two agreed.
 *
 * Two files with the same name and different contents is the drift pattern this
 * codebase keeps finding — §11's fleet panel, §4's `detectLanguage`, the
 * component copies that had "already drifted a second time". Here it is worse
 * than usual, because the reader cannot see both: they read the published copy,
 * form a view of what CAIRN enforces, and then install something else.
 *
 * ── WHY A CHECK AND NOT A GENERATOR ─────────────────────────────────────────
 * The published copy is served by GitHub from a branch this repository pushes to.
 * There is no pipeline in between to be the honest place to generate from, so a
 * generator would be a second mechanism inventing a problem it then solves. A
 * check is the smaller thing that catches the same defect.
 *
 * If the two ever diverge in PURPOSE — published copies annotated for readers,
 * say — then generate, and say so out loud. Do not let them drift into it.
 *
 * ── COULD-NOT-CHECK IS NOT A PASS ───────────────────────────────────────────
 * The same rule `checkWindowsSandboxAvailable()` follows, and the same rule the
 * syntax checkers follow with `{valid: true, checked: false}`: a probe that could
 * not run must not assert an answer. An unreachable network exits 2 and says
 * UNVERIFIED — distinct from the 1 that means the files genuinely differ, and
 * distinct from the 0 that means they match. Both non-zero codes block a release;
 * they need different actions from whoever is holding it.
 *
 * Run:  node scripts/check-examples-parity.js
 *       node scripts/check-examples-parity.js --ref v2.4.0   (pin to a tag)
 */

import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const PUBLISHED_OWNER = 'cairn-trust-fabric';
const PUBLISHED_REPO = 'cairn';

const EXIT = { MATCH: 0, DIFFERS: 1, UNVERIFIED: 2 };

const args = process.argv.slice(2);
const refIndex = args.indexOf('--ref');
const REF = refIndex !== -1 ? args[refIndex + 1] : 'main';

/**
 * ── ONE CHECKER, TWO SURFACES (generalised 2026-09-05) ──────────────────────
 *
 * `docs/user/` is published to the distribution repository for the same reason
 * `examples/` is: a stranger reads it BEFORE downloading anything, forms a view
 * of what CAIRN does, and then installs something else if the two disagree.
 *
 * Writing a second parity checker for it would have been the drift pattern this
 * file exists to catch, in the checker itself. So the directory is a parameter
 * and the surfaces are declared — `--dir` selects one, no argument checks all.
 */
const SURFACES = [
    { id: 'examples', local: 'examples', remote: 'examples' },
    { id: 'user-docs', local: path.join('docs', 'user'), remote: 'docs' },
];

const dirIndex = args.indexOf('--dir');
const SELECTED = dirIndex !== -1 ? SURFACES.filter((s) => s.id === args[dirIndex + 1]) : SURFACES;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * Fetch one published example.
 *
 * Returns a discriminated result rather than throwing, because "the file is not
 * published" and "the network is down" need different words in the report and
 * only one of them is the author's fault.
 */
async function fetchPublished(fileName, remoteDir) {
    const url = `https://raw.githubusercontent.com/${PUBLISHED_OWNER}/${PUBLISHED_REPO}/${REF}/${remoteDir}/${fileName}`;
    try {
        const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
        if (res.status === 404) {
            // ── A 404 FROM A CDN IS NOT PROOF OF ABSENCE ────────────────────
            //
            // `raw.githubusercontent.com` is cached and lags a push by minutes.
            // Publishing three documents and immediately running this reported
            // "is not published at all" for all three while the API could see
            // every one of them — a false accusation that sends somebody
            // chasing a push that already worked.
            //
            // So a 404 is confirmed against the API, which is not cached. If the
            // API can see the file, the state is UNVERIFIED (the CDN has not
            // caught up) and not ABSENT. Two different facts, and only one of
            // them is somebody's fault.
            const api = `https://api.github.com/repos/${PUBLISHED_OWNER}/${PUBLISHED_REPO}/contents/${remoteDir}/${fileName}?ref=${REF}`;
            try {
                const check = await fetch(api, {
                    headers: { Accept: 'application/vnd.github+json' },
                    signal: AbortSignal.timeout(15000),
                });
                if (check.ok) {
                    return {
                        state: 'UNREACHABLE',
                        url,
                        detail: 'published, but the CDN has not caught up yet',
                    };
                }
            } catch {
                /* the API could not be reached either; fall through to ABSENT */
            }
            return { state: 'ABSENT', url };
        }
        if (!res.ok) return { state: 'UNREACHABLE', url, detail: `HTTP ${res.status}` };
        return { state: 'FOUND', url, body: Buffer.from(await res.arrayBuffer()) };
    } catch (e) {
        return { state: 'UNREACHABLE', url, detail: e.message };
    }
}

async function checkSurface({ id, local: localDir, remote }) {
    const dir = path.join(ROOT, localDir);
    let files;
    try {
        files = (await fs.readdir(dir)).filter((f) => !f.startsWith('.')).sort();
    } catch (e) {
        console.error(`[PARITY] Cannot read ${dir}: ${e.message}`);
        return { id, verdict: EXIT.UNVERIFIED };
    }

    if (files.length === 0) {
        // An empty directory is not a clean parity result. It is the thing that
        // would make every other check here vacuously pass.
        console.error(`[PARITY] ${localDir} has no files. Nothing was compared.`);
        return { id, verdict: EXIT.UNVERIFIED };
    }

    console.log(
        `
[PARITY] ${id}: ${files.length} file(s) in ${localDir} against ${PUBLISHED_OWNER}/${PUBLISHED_REPO}@${REF}/${remote}
`,
    );

    const differs = [];
    const unverified = [];

    for (const fileName of files) {
        const localBody = await fs.readFile(path.join(dir, fileName));
        const localHash = sha256(localBody);
        const published = await fetchPublished(fileName, remote);

        if (published.state === 'UNREACHABLE') {
            unverified.push({ fileName, detail: published.detail });
            console.log(`  ?  ${fileName}  could not be fetched (${published.detail})`);
            continue;
        }
        if (published.state === 'ABSENT') {
            differs.push({ fileName, detail: 'not published' });
            console.log(`  ✗  ${fileName}  is not published at all`);
            continue;
        }
        if (sha256(published.body) === localHash) {
            console.log(`  ✓  ${fileName}  ${localHash.slice(0, 12)}…`);
        } else {
            differs.push({ fileName, detail: 'differs' });
            console.log(`  ✗  ${fileName}  local ${localHash.slice(0, 12)}… vs published`);
        }
    }

    // UNVERIFIED outranks DIFFERS: a file that could not be fetched is not known
    // to match, and reporting a clean run over it would be the vacuous pass.
    if (unverified.length) {
        console.error(
            `
[PARITY] ${unverified.length} file(s) could not be fetched. Nothing was established for them.`,
        );
        return { id, verdict: EXIT.UNVERIFIED };
    }
    if (differs.length) {
        console.error(
            `
[PARITY] ${id}: ${differs.length} file(s) differ from the published copy.
` +
                `          The published copy is what an evaluator reads BEFORE installing, so a
` +
                `          difference means somebody forms a view of what CAIRN does and then
` +
                `          installs something else. Push ${localDir} to ${PUBLISHED_OWNER}/${PUBLISHED_REPO}
` +
                `          as ${remote}/ and re-run. This repository is the source of truth.`,
        );
        return { id, verdict: EXIT.DIFFERS };
    }

    console.log(`
[PARITY] ${id}: all ${files.length} file(s) match the published copy.`);
    return { id, verdict: EXIT.MATCH };
}

async function main() {
    if (SELECTED.length === 0) {
        console.error(`[PARITY] No such surface. Known: ${SURFACES.map((s) => s.id).join(', ')}`);
        process.exit(EXIT.UNVERIFIED);
    }

    const results = [];
    for (const surface of SELECTED) results.push(await checkSurface(surface));

    // The worst verdict wins, and UNVERIFIED is worse than DIFFERS.
    if (results.some((r) => r.verdict === EXIT.UNVERIFIED)) process.exit(EXIT.UNVERIFIED);
    if (results.some((r) => r.verdict === EXIT.DIFFERS)) process.exit(EXIT.DIFFERS);
    process.exit(EXIT.MATCH);
}

main().catch((e) => {
    console.error(`[PARITY] Failed: ${e.message}`);
    process.exit(EXIT.UNVERIFIED);
});
