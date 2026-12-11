#!/usr/bin/env node
/**
 * CAIRN Aggregate — read many nodes' evidence, report across them
 * ================================================================
 * v3 D1 T3. `docs/D1-CONTROL-PLANE-PLAN.md`.
 *
 *   node cairn-aggregate.mjs <directory-of-bundles> [--pub key.pem] [--expect nodes.txt] [--json]
 *
 * ── IT AGGREGATES, IT DOES NOT POOL ─────────────────────────────────────────
 *
 * The tempting design for a control plane is a server that nodes write their
 * decisions to, so an organisation has one ledger. **It would destroy the claim
 * the product is built on.** CAIRN's proposition is that its records can be
 * checked *without trusting CAIRN*; a pooled ledger makes every record's
 * integrity depend on the collector instead.
 *
 * So this reads artefacts it does not have to be trusted with. Each node exports
 * its own signed, self-verifying bundle. **This verifies every one of them
 * independently before counting it**, using the same computation `VERIFY.md`
 * hands the auditor, and an auditor can re-verify any bundle without this tool
 * existing. The aggregate is only ever as trustworthy as its parts — which is
 * the honest amount, and which makes CAIRN's single-writer ledger the reason
 * this is verifiable rather than the limitation it is usually called.
 *
 * ── THE THREE RULES IT IS BUILT TO OBEY (plan §2) ───────────────────────────
 *
 *   **A number is a claim.** Twenty nodes with three that do not verify is not
 *   seventeen. It is seventeen counted and three named and excluded — the shape
 *   `seatRoster` uses answering `used: null` rather than 0, and `isRevoked`
 *   answering `null` rather than false.
 *
 *   **Absence is not compliance.** A node that sent nothing is not a node with
 *   nothing to report. This cannot see a node that never exported, so it says so
 *   — and `--expect` lets an operator name the estate, which turns a silent
 *   absence into a reported one.
 *
 *   **Nothing here says "compliant".** It says what a node recorded and whether
 *   the record verifies. `docs/CLAIMS.md` carries certification as **Never**, and
 *   a view across machines is exactly where that line gets crossed by accident.
 *
 * ── WHY TWO DECISION NUMBERS AND NEVER ONE ──────────────────────────────────
 *
 * A bundle exported without a signing key still has file hashes, so it detects
 * corruption — and proves nothing about its origin. Dropping those bundles would
 * show an operator who never configured signing a zero, which reads as "nothing
 * happened". Folding them in would present unproven records as proven. So they
 * are counted **in their own figure**: a decision is `verified` if it appears in
 * at least one bundle whose seal this run checked, and `unverified` otherwise.
 * There is deliberately no single total to quote.
 *
 * ── DEDUPLICATION IS ON RECORD IDS, NOT ON COUNTS ───────────────────────────
 *
 * Bundles overlap: an operator exporting weekly produces windows that share
 * decisions, and summing `manifest.counts.decisions` would count those twice,
 * inflating an estate's activity in a report somebody may act on. Decisions are
 * counted by distinct ledger record `id` across accepted bundles, so overlapping
 * exports converge on the truth instead of accumulating.
 *
 * Standalone, node built-ins only, no install — the shape `tools/licence-minter`
 * established, and for the same reason: it runs where the artefacts are.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** What this run was able to establish about one bundle. No value is a guess. */
export const BUNDLE_STATE = Object.freeze({
    /** Hashes match and the seal verified against the supplied key. Counted as verified. */
    VERIFIED: 'VERIFIED',
    /** Hashes match; the bundle is signed but no key was supplied. Counted as unverified. */
    SEAL_NOT_CHECKED: 'SEAL_NOT_CHECKED',
    /** Hashes match; the bundle was exported with no signing key at all. Counted as unverified. */
    UNSEALED: 'UNSEALED',
    /** Contents do not match the signed manifest, or the seal is wrong. NOT counted. */
    TAMPERED: 'TAMPERED',
    /** Not readable as a bundle. NOT counted. */
    UNREADABLE: 'UNREADABLE',
});

/** Bundles whose decisions may be counted at all. */
const COUNTABLE = new Set([BUNDLE_STATE.VERIFIED, BUNDLE_STATE.SEAL_NOT_CHECKED, BUNDLE_STATE.UNSEALED]);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Check a bundle's contents against its own signed manifest.
 *
 * Deliberately the same computation `VERIFY.md` tells an auditor to run, and
 * deliberately against `manifest.files` rather than `integrity.json` —
 * `integrity.json` records whether the ledger CHAIN verified at export time,
 * which is a different question, and is itself one of the hashed files. If this
 * tool and the document ever disagree, the document is the one the customer
 * follows, and A0 is this project's scar from exactly that divergence.
 */
async function checkFileHashes(dir, manifest) {
    const listed = manifest.files || {};
    if (!Object.keys(listed).length) {
        return {
            ok: false,
            reason: 'the manifest lists no files, so nothing in this bundle is covered by its seal',
        };
    }

    const mismatches = [];
    for (const [name, meta] of Object.entries(listed)) {
        try {
            const actual = sha256(await fs.readFile(path.join(dir, name)));
            if (actual !== meta?.sha256) mismatches.push(name);
        } catch {
            mismatches.push(`${name} (missing)`);
        }
    }

    return mismatches.length
        ? { ok: false, reason: `contents do not match the signed manifest: ${mismatches.join(', ')}` }
        : { ok: true, reason: null };
}

/** Verify the manifest signature over the manifest's exact bytes. */
async function checkSignature(dir, manifestJson, publicKeyPem) {
    let raw;
    try {
        raw = (await fs.readFile(path.join(dir, 'signature.txt'), 'utf8')).trim();
    } catch {
        return { signed: false, valid: null, reason: 'the bundle has no signature.txt' };
    }

    // Export without a key writes a sentence here rather than a signature, so
    // "unsigned" is a stated fact inside the bundle rather than an empty file
    // somebody has to interpret.
    if (raw.startsWith('UNSIGNED')) {
        return {
            signed: false,
            valid: null,
            reason: 'exported with no signing key, so its origin is unproven',
        };
    }

    if (!publicKeyPem) {
        return {
            signed: true,
            valid: null,
            reason: 'no public key was supplied to this run, so the seal was not checked',
        };
    }

    try {
        const ok = crypto.verify(
            null,
            Buffer.from(manifestJson, 'utf8'),
            crypto.createPublicKey(publicKeyPem),
            Buffer.from(raw, 'base64'),
        );
        return {
            signed: true,
            valid: ok,
            reason: ok ? null : 'the signature does not verify against the supplied key',
        };
    } catch (e) {
        return { signed: true, valid: false, reason: `the signature could not be checked: ${e.message}` };
    }
}

/** Read one bundle directory and say what it is. Never throws. */
export async function readBundle(dir, { publicKeyPem = null } = {}) {
    const failed = (state, reason, node = null) => ({
        dir,
        node,
        state,
        decisions: [],
        window: null,
        generatedAt: null,
        reason,
    });

    let manifestJson;
    let manifest;
    try {
        manifestJson = await fs.readFile(path.join(dir, 'manifest.json'), 'utf8');
        manifest = JSON.parse(manifestJson);
    } catch (e) {
        return failed(BUNDLE_STATE.UNREADABLE, `no readable manifest.json (${e.message})`);
    }

    // ── A BUNDLE THAT CANNOT SAY WHOSE IT IS ────────────────────────────────
    // Three different facts, kept apart: a bundle exported before D1 has no
    // `node` key at all; an unnamed node carries `name: null` with state
    // UNNAMED; a node whose identity record is damaged carries UNREADABLE. An
    // aggregate showing all three as "unknown node" could not tell an
    // organisation which machine needs attention.
    const node = manifest.node
        ? {
              name: manifest.node.name ?? null,
              fingerprint: manifest.node.fingerprint ?? null,
              state: manifest.node.state ?? 'UNKNOWN',
              nameBasis: manifest.node.nameBasis ?? null,
          }
        : { name: null, fingerprint: null, state: 'PRE-D1', nameBasis: null };

    const hashes = await checkFileHashes(dir, manifest);
    if (!hashes.ok) return failed(BUNDLE_STATE.TAMPERED, hashes.reason, node);

    const sig = await checkSignature(dir, manifestJson, publicKeyPem);
    // Contents match their hashes and the seal does not: somebody rebuilt the
    // manifest after editing. Refused, and named.
    if (sig.valid === false) return failed(BUNDLE_STATE.TAMPERED, sig.reason, node);

    // Decision IDs, for deduplication across overlapping windows. Read only
    // after the hash check, so nothing from a failed bundle can reach a count.
    const decisions = [];
    try {
        const raw = await fs.readFile(path.join(dir, 'ledger.jsonl'), 'utf8');
        for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
                const rec = JSON.parse(line);
                if (rec?.id) decisions.push(rec.id);
            } catch {
                /* not a record; the hash check already established the file is as exported */
            }
        }
    } catch {
        /* a bundle with no ledger is a bundle with no decisions, not an error */
    }

    const state = sig.valid
        ? BUNDLE_STATE.VERIFIED
        : sig.signed
          ? BUNDLE_STATE.SEAL_NOT_CHECKED
          : BUNDLE_STATE.UNSEALED;

    return {
        dir,
        node,
        state,
        decisions,
        window: manifest.window ?? null,
        generatedAt: manifest.generatedAt ?? null,
        ledgerChainValid: manifest.ledgerChainValid ?? null,
        coverageGaps: manifest.counts?.coverageGaps ?? null,
        reason: sig.reason,
    };
}

/**
 * Parse an expected-node roster: one node name per line, `#` comments allowed.
 *
 * Without this, "no bundle from accounts-01" and "accounts-01 does not exist"
 * are the same silence. §2's second rule needs them to be different, and only
 * the operator can supply the difference.
 */
export function parseExpectedNodes(text) {
    return [
        ...new Set(
            String(text)
                .split(/\r?\n/)
                .map((l) => l.replace(/#.*$/, '').trim())
                .filter(Boolean),
        ),
    ];
}

/**
 * The age of a node's newest counted bundle, in days, or `null` if none.
 *
 * ── LIVENESS INFERRED FROM EVIDENCE, NEVER ASSERTED BY A PINGBACK ───────────
 *
 * `generatedAt` is inside the signed manifest, so the age of a node's newest
 * bundle is a sealed fact about when it last recorded anything. With scheduled
 * export (v3 D2 T2) that age IS the liveness signal, and it is a better one than
 * a heartbeat in one specific way: **a heartbeat can be sent by a process that
 * is running while CAIRN is not recording.** This cannot — the only thing that
 * refreshes it is evidence.
 *
 * What it does not buy is sub-day resolution, and it never will. **It is not a
 * heartbeat and nothing here may call it one.**
 */
function ageInDaysOfNewest(bundles, now) {
    const times = bundles
        .filter((b) => COUNTABLE.has(b.state))
        .map((b) => Date.parse(b.generatedAt ?? ''))
        .filter((t) => Number.isFinite(t));
    return times.length ? (now - Math.max(...times)) / 86_400_000 : null;
}

/** Aggregate a directory of bundle directories. */
export async function aggregate(
    root,
    { publicKeyPem = null, expectedNodes = null, staleAfterDays = null, now = Date.now() } = {},
) {
    let entries;
    try {
        entries = await fs.readdir(root, { withFileTypes: true });
    } catch (e) {
        throw new Error(`Cannot read ${root}: ${e.message}`);
    }

    const bundles = [];
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!e.isDirectory()) continue;
        const dir = path.join(root, e.name);
        try {
            await fs.access(path.join(dir, 'manifest.json'));
        } catch {
            continue; // not a bundle directory; not an error
        }
        bundles.push(await readBundle(dir, { publicKeyPem }));
    }

    // ── GROUPED BY FINGERPRINT, LABELLED BY NAME ────────────────────────────
    // The name is operator-declared and labels collide; the fingerprint is
    // derived and is what actually identifies a machine. Grouping on the name
    // would silently merge two machines somebody called the same thing — and
    // T1's grading is what lets this tool know the difference.
    const nodes = new Map();
    for (const b of bundles) {
        const key = b.node?.fingerprint || `unidentified:${path.basename(b.dir)}`;
        if (!nodes.has(key)) {
            nodes.set(key, {
                fingerprint: b.node?.fingerprint ?? null,
                names: new Set(),
                nodeStates: new Set(),
                bundles: [],
                verifiedIds: new Set(),
                unverifiedIds: new Set(),
                excluded: [],
            });
        }
        const n = nodes.get(key);
        if (b.node?.name) n.names.add(b.node.name);
        if (b.node?.state) n.nodeStates.add(b.node.state);
        n.bundles.push(b);

        if (!COUNTABLE.has(b.state)) {
            n.excluded.push({ dir: path.basename(b.dir), state: b.state, reason: b.reason });
            continue;
        }
        for (const id of b.decisions) {
            if (b.state === BUNDLE_STATE.VERIFIED) n.verifiedIds.add(id);
            else n.unverifiedIds.add(id);
        }
    }

    const nodeReports = [...nodes.values()].map((n) => {
        // A decision seen in a verified bundle is verified, whichever other
        // bundle also carried it. Overlapping windows should raise confidence,
        // never lower it.
        const unverifiedOnly = [...n.unverifiedIds].filter((id) => !n.verifiedIds.has(id));
        const counted = n.bundles.filter((b) => COUNTABLE.has(b.state));
        const ageDays = ageInDaysOfNewest(n.bundles, now);
        return {
            fingerprint: n.fingerprint,
            // The age of the newest evidence, and `null` when there is none to
            // age. A node whose every bundle was excluded has an UNKNOWN age,
            // not an infinite one — the same rule as every other figure here.
            newestEvidenceAgeDays: ageDays,
            stale: staleAfterDays != null && ageDays != null && ageDays > staleAfterDays,
            // Plural on purpose: a machine that was renamed carries both, and a
            // report showing one would be hiding the rename.
            names: [...n.names],
            nodeStates: [...n.nodeStates],
            reported: true,
            bundlesRead: n.bundles.length,
            bundlesCounted: counted.length,
            decisionsVerified: n.verifiedIds.size,
            decisionsUnverified: unverifiedOnly.length,
            windows: counted.map((b) => ({
                dir: path.basename(b.dir),
                window: b.window,
                generatedAt: b.generatedAt,
            })),
            // Never summarised away. Each one is a bundle an organisation
            // believes it has and does not.
            excluded: n.excluded,
        };
    });

    // ── NODES THE OPERATOR EXPECTED AND THIS DID NOT SEE ────────────────────
    const seenNames = new Set(nodeReports.flatMap((n) => n.names));
    const notReported = (expectedNodes || []).filter((name) => !seenNames.has(name));

    // ── AND NODES THAT REPORTED, THEN STOPPED ───────────────────────────────
    // Kept apart from `notReported` and never merged into it. *Never exported*
    // and *stopped exporting* are different facts about different problems: the
    // first is a machine nobody set up, the second is a machine whose collection
    // has broken — and from the far end of a share they look identical, which is
    // exactly why the aggregate has to tell them apart.
    const stale = nodeReports
        .filter((n) => n.stale)
        .map((n) => ({
            names: n.names,
            fingerprint: n.fingerprint,
            ageDays: n.newestEvidenceAgeDays,
        }));

    const excludedTotal = nodeReports.reduce((a, n) => a + n.excluded.length, 0);

    return {
        root,
        generatedAt: new Date().toISOString(),
        nodes: nodeReports.sort((a, b) => (a.names[0] || '~').localeCompare(b.names[0] || '~')),
        // Its own list rather than zero-valued node rows: a node that sent
        // nothing is not a node that reported nothing.
        notReported,
        stale,
        staleAfterDays,
        expectedRosterSupplied: Array.isArray(expectedNodes),
        totals: {
            nodesReporting: nodeReports.length,
            nodesExpected: Array.isArray(expectedNodes) ? expectedNodes.length : null,
            nodesNotReporting: Array.isArray(expectedNodes) ? notReported.length : null,
            // `null`, not `0`, with no threshold: without one, how many nodes
            // have gone quiet is not a question this run asked.
            nodesStale: staleAfterDays != null ? stale.length : null,
            bundlesRead: bundles.length,
            bundlesCounted: bundles.filter((b) => COUNTABLE.has(b.state)).length,
            // NEVER folded into the counted figure. An excluded bundle is an
            // unknown, and an unknown rendered as a zero is the defect this
            // codebase has already found in the licence verdict, the seat
            // roster, the revocation list and the coverage record.
            bundlesExcluded: excludedTotal,
            decisionsVerified: nodeReports.reduce((a, n) => a + n.decisionsVerified, 0),
            decisionsUnverified: nodeReports.reduce((a, n) => a + n.decisionsUnverified, 0),
        },
        signatureKeySupplied: Boolean(publicKeyPem),
    };
}

/**
 * Render the report.
 *
 * The wording is part of the design: it never says "compliant", it never
 * presents the nodes it can see as the estate, and every excluded bundle is
 * named rather than quietly missing from a total.
 */
export function render(result) {
    const t = result.totals;
    const L = [];
    L.push('');
    L.push(`CAIRN — evidence across ${t.nodesReporting} reporting node(s)`);
    L.push(`  ${result.root}`);
    L.push('');

    for (const n of result.nodes) {
        L.push(`  ${n.names.length ? n.names.join(' / ') : '(unnamed node)'}`);
        L.push(`    fingerprint   ${n.fingerprint ?? '(none — this bundle predates node identity)'}`);
        L.push(`    bundles       ${n.bundlesCounted} counted of ${n.bundlesRead} read`);
        L.push(`    decisions     ${n.decisionsVerified} verified`);
        if (n.newestEvidenceAgeDays != null) {
            // "newest evidence", never "last seen" and never "running". This is
            // the age of an artefact, and the wording has to keep saying so.
            L.push(
                `    newest        ${n.newestEvidenceAgeDays.toFixed(1)} day(s) old${n.stale ? '  — STALE' : ''}`,
            );
        }
        if (n.decisionsUnverified) {
            L.push(
                `                  ${n.decisionsUnverified} UNVERIFIED — seal not checked, or the bundle is unsealed`,
            );
        }
        for (const x of n.excluded) {
            L.push(`    EXCLUDED      ${x.dir} — ${x.state}: ${x.reason}`);
        }
        L.push('');
    }

    if (result.expectedRosterSupplied) {
        if (result.notReported.length) {
            L.push(`  NOT REPORTED: ${result.notReported.length} expected node(s) sent nothing:`);
            for (const name of result.notReported) L.push(`    ${name}`);
            L.push(`    A node that sent nothing is NOT a node with nothing to report.`);
        } else {
            L.push(`  Every node on the expected roster (${t.nodesExpected}) is present.`);
        }
        L.push('');
    }

    if (result.staleAfterDays != null) {
        if (result.stale.length) {
            L.push(
                `  STALE: ${result.stale.length} node(s) reported, then stopped — nothing newer than ${result.staleAfterDays} day(s):`,
            );
            for (const s of result.stale) {
                L.push(
                    `    ${s.names.join(' / ') || '(unnamed node)'} — newest ${s.ageDays.toFixed(1)} day(s) old`,
                );
            }
            L.push(`    This is the AGE OF THE LAST EVIDENCE, not a statement that a node is down.`);
            L.push(`    A node that stopped exporting and a node nobody set up are different problems.`);
        } else {
            L.push(`  No reporting node's newest evidence is older than ${result.staleAfterDays} day(s).`);
        }
        L.push('');
    }

    L.push(`  Counted:     ${t.bundlesCounted} bundle(s)`);
    L.push(`  Verified:    ${t.decisionsVerified} distinct decision(s)`);
    if (t.decisionsUnverified) {
        L.push(
            `  Unverified:  ${t.decisionsUnverified} distinct decision(s) — kept separate, never added in`,
        );
    }
    if (t.bundlesExcluded) {
        L.push(`  EXCLUDED:    ${t.bundlesExcluded} bundle(s), named above. They are NOT in any count.`);
    }
    if (!result.signatureKeySupplied) {
        L.push(`  No public key was supplied: pass --pub <key.pem> to check the seals.`);
    }
    if (!result.expectedRosterSupplied) {
        L.push(`  No expected-node roster was supplied: pass --expect <file> so a node that`);
        L.push(`  sent nothing is reported rather than silently absent.`);
    }

    L.push('');
    L.push(`  This is what these nodes RECORDED, and whether the records verify. It is`);
    L.push(`  not a statement that any node is correctly configured, and it cannot see a`);
    L.push(`  node that never exported a bundle — absence here is absence of evidence,`);
    L.push(`  not evidence of absence.`);
    L.push('');
    return L.join('\n');
}

// ── ENTRY, only when run ────────────────────────────────────────────────────

const RUN_DIRECTLY = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

const USAGE = `CAIRN Aggregate — read many nodes' evidence, report across them

  node cairn-aggregate.mjs <directory-of-bundles> [options]

  --pub <key.pem>      public key to check each bundle's seal against
  --expect <file>      one expected node name per line, so a node that sent
                       nothing is reported rather than silently absent
  --stale-after <days> name a node whose newest evidence is older than this.
                       It is the age of an artefact, not a heartbeat
  --json               emit the report as JSON

  Every bundle is verified independently before it is counted. One that does not
  verify is named and excluded rather than dropped. Exits 1 if anything was
  excluded, an expected node did not report, or a node has gone stale.
`;

if (RUN_DIRECTLY) {
    const args = process.argv.slice(2);
    const flagValue = (flag) => {
        const i = args.indexOf(flag);
        return i > -1 ? (args[i + 1] ?? null) : null;
    };
    const consumed = new Set(
        [flagValue('--pub'), flagValue('--expect'), flagValue('--stale-after')].filter(Boolean),
    );
    const root = args.find((a) => !a.startsWith('--') && !consumed.has(a));

    if (!root) {
        console.error(USAGE);
        process.exit(2);
    }

    try {
        const pub = flagValue('--pub');
        const expect = flagValue('--expect');
        const staleRaw = flagValue('--stale-after');
        const staleAfterDays = staleRaw == null ? null : Number(staleRaw);
        if (staleRaw != null && !(Number.isFinite(staleAfterDays) && staleAfterDays > 0)) {
            console.error(`--stale-after needs a positive number of days, not '${staleRaw}'.`);
            process.exit(2);
        }

        const result = await aggregate(root, {
            publicKeyPem: pub ? await fs.readFile(pub, 'utf8') : null,
            expectedNodes: expect ? parseExpectedNodes(await fs.readFile(expect, 'utf8')) : null,
            staleAfterDays,
        });
        console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : render(result));
        // A report nobody reads should still fail a pipeline that runs it.
        const wrong =
            result.totals.bundlesExcluded > 0 || result.notReported.length > 0 || result.stale.length > 0;
        process.exit(wrong ? 1 : 0);
    } catch (e) {
        console.error(`Cannot aggregate: ${e.message}`);
        process.exit(2);
    }
}
