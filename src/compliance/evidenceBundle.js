/**
 * src/compliance/evidenceBundle.js
 * ---------------------------------
 * Signed, independently verifiable compliance evidence export.
 *
 * WHY THIS IS THE HIGHEST-VALUE THING BUILT ON TOP OF THE REMEDIATION
 * The C-1..C-5 work produced three things an auditor actually asks for: a
 * hash-chained decision ledger (who authorised what, and was the record altered),
 * execution spans (what then happened, and how long it took), and an append-only
 * audit stream (the surrounding narrative). They existed, but only inside the
 * product — you had to trust CAIRN's own UI to read them.
 *
 * An auditor cannot accept that. Evidence has to leave the system in a form that
 * can be checked WITHOUT the system that produced it, by someone who assumes the
 * producer might be lying. That is the difference between a dashboard and an
 * audit artefact, and it is why this module ships a verifier that depends on
 * nothing but Node's crypto.
 *
 * WHAT A BUNDLE CONTAINS
 * manifest.json    — what is inside, over what period, and a SHA-256 per file
 * ledger.jsonl     — decision records, with the chain intact
 * spans.jsonl      — execution spans correlated by trace id
 * audit.jsonl      — audit events for the same window
 * integrity.json   — chain verification result AT EXPORT TIME
 * controls.json    — which artefact relates to which control, and what each one
 *                    does NOT evidence. See loadControlMap below.
 * signature.txt    — Ed25519 over the manifest (reuses the licensing keypair)
 * VERIFY.md        — how to check all of this without trusting CAIRN
 *
 * THE INTEGRITY REPORT IS NOT A PASS STAMP
 * If the ledger chain is broken, the bundle still exports — and says so, loudly,
 * in integrity.json and VERIFY.md. Refusing to export tampered evidence would be
 * the worst possible behaviour: it would let anyone suppress an audit trail by
 * corrupting it. Export always; disclose always. ADR-0006 applied to compliance.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'url';
import { VAULT_DIR, ROOT_DIR } from '../../config/index.js';
import { getDb, initDb } from '../memory/db.js';
import { verifyChain, anchorCoverage } from '../trust/ledgerStore.js';
import { coverageSummary, formatDuration } from '../trust/ledgerCoverage.js';
import { RECORD_KIND } from '../trust/callRecord.js';
import { summariseActorEras, describeActor, ACTOR_ERA } from '../trust/actorEra.js';

const BUNDLE_ROOT = () => path.join(VAULT_DIR, 'compliance');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_CONTROL_MAP = path.join(__dirname, 'controlMap.json');
const OPERATOR_CONTROL_MAP = () => path.join(VAULT_DIR, 'controlMap.json');

/**
 * Which artefact in this bundle relates to which control.
 *
 * ── WHY THIS IS DATA, AND WHY IT TRAVELS INSIDE THE BUNDLE ──────────────────
 *
 * An auditor handed a hash-chained ledger and a span file has to work out for
 * themselves which of their controls those speak to. That reverse-engineering is
 * the work the customer is paying to avoid, and it is the difference between
 * "here are our logs" and an audit artefact.
 *
 * It is a FILE rather than code for the same reason `pricing.json` is: the
 * mapping is a judgement that goes stale, differs by assessor, and belongs to
 * the operator. The vault copy wins over the bundled one, and whichever was used
 * is named in the manifest, so a bundle carrying an amended map says so.
 *
 * ── THE DANGEROUS PART, AND HOW IT IS HANDLED ───────────────────────────────
 *
 * A control map is the single most over-claimable artefact this product could
 * ship. "SOC2 CC6.1 ✓" beside a green tick would be read as certification by
 * everyone who sees it, and CAIRN holds no certification of any kind.
 *
 * So the map states, in the file that travels to the auditor: what it is not,
 * that it certifies nothing, and — per control — what the evidence does NOT
 * establish. Controls a locally installed developer tool cannot speak to are
 * listed as `not-evidenced` rather than omitted, because a map showing only the
 * flattering controls is worse than no map at all. `docs/CLAIMS.md` carries the
 * matching **Never** row for the certification claim itself.
 */
export async function loadControlMap() {
    for (const [candidate, source] of [
        [OPERATOR_CONTROL_MAP(), 'vault'],
        [BUNDLED_CONTROL_MAP, 'bundled'],
    ]) {
        try {
            const parsed = JSON.parse(await fs.readFile(candidate, 'utf8'));
            return { map: parsed, source };
        } catch {
            /* try the next candidate */
        }
    }
    // Absent rather than invented. A bundle without a map is a smaller claim,
    // which is the correct direction to fail in.
    return { map: null, source: 'unavailable' };
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function inWindow(ts, from, to) {
    if (!ts) return false;
    if (from && ts < from) return false;
    if (to && ts > to) return false;
    return true;
}

/**
 * Build a compliance bundle for a time window.
 *
 * @param {object} opts
 * @param {string} [opts.from] ISO timestamp, inclusive
 * @param {string} [opts.to] ISO timestamp, inclusive
 * @param {string} [opts.reason] why the export was made (recorded in the manifest)
 * @param {string} [opts.privateKeyPem] signing key; omit to produce an UNSIGNED bundle
 */
export async function exportEvidenceBundle({
    from = null,
    to = null,
    reason = 'Scheduled compliance export',
    privateKeyPem = null,
    outDir = null,
} = {}) {
    initDb();
    const db = getDb();

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = outDir || path.join(BUNDLE_ROOT(), `evidence-${stamp}`);
    await fs.mkdir(dir, { recursive: true });

    // ── Ledger ───────────────────────────────────────────────────────────────
    const ledgerRows = db
        .prepare('SELECT * FROM decision_ledger ORDER BY rowid ASC')
        .all()
        .filter((r) => inWindow(r.timestamp, from, to));

    // ── EVERY FIELD OF THE HASHED BODY, AND NOTHING SILENTLY DROPPED ─────────
    //
    // These twelve keys are exactly the body `appendDecision` hashes, plus
    // `prevHash` and `hash` which are the chain links and are NOT part of it. An
    // auditor removes those two, canonicalises the rest, and reproduces the hash.
    //
    // ── WHY THIS COMMENT IS LONGER THAN THE CODE ─────────────────────────────
    // Until 2026-08-31 this projection omitted `evidenceIds`, `trustScore` and
    // `confidence`. All three are inside the hashed body, so **no record in any
    // bundle CAIRN has ever exported could be verified by following VERIFY.md**.
    // Section 3 told the auditor to compute
    //     hash = SHA256(prevHash || canonical_json(record_without_hash))
    // and the input it named did not contain the bytes that were hashed. 0 of 3
    // records reproduced, measured, before the fix.
    //
    // The chain was intact the whole time and `verifyChain()` was right — it reads
    // the database, where the fields exist. The defect was entirely in the
    // artefact handed to the outside world, which is the one place this product
    // cannot afford one: the bundle's whole proposition is that you do not have to
    // trust CAIRN, and it was not checkable without trusting CAIRN.
    //
    // Anything added to the hashed body in `appendDecision` MUST be added here in
    // the same commit. `tests/evidence_bundle.test.js` reproduces the chain from
    // the exported files alone and fails if the two ever drift again.
    const ledgerLines = ledgerRows
        .map((r) =>
            JSON.stringify({
                id: r.id,
                timestamp: r.timestamp,
                traceId: r.trace_id,
                actor: r.actor,
                decision: r.decision,
                outcome: r.outcome,
                reasoning: r.reasoning,
                policyIds: JSON.parse(r.policy_ids || '[]'),
                evidenceIds: JSON.parse(r.evidence_ids || '[]'),
                payload: JSON.parse(r.payload || '{}'),
                trustScore: r.trust_score,
                confidence: r.confidence,
                prevHash: r.prev_hash,
                hash: r.hash,
            }),
        )
        .join('\n');

    // ── Spans ────────────────────────────────────────────────────────────────
    let spanLines = '';
    try {
        const spans = db
            .prepare('SELECT * FROM spans ORDER BY started_at ASC')
            .all()
            .filter((s) => inWindow(s.started_at, from, to));
        spanLines = spans
            .map((s) =>
                JSON.stringify({
                    spanId: s.span_id,
                    traceId: s.trace_id,
                    parentSpanId: s.parent_span_id,
                    name: s.name,
                    kind: s.kind,
                    startedAt: s.started_at,
                    endedAt: s.ended_at,
                    durationMs: s.duration_ms,
                    status: s.status,
                    error: s.error,
                    attributes: JSON.parse(s.attributes || '{}'),
                }),
            )
            .join('\n');
    } catch {
        /* telemetry table may not exist on an older vault */
    }

    // ── Audit stream (live file plus rotated archives) ────────────────────────
    //
    // ── "0 AUDIT EVENTS" MUST NOT MEAN "WE COULD NOT LOOK" (2026-09-20) ──────
    //
    // `auditLines` starts empty, is filled inside the try below, and the catch
    // swallowed. So any failure to read the audit stream — a permissions error,
    // a corrupt archive, a ReferenceError in this file — produced a bundle
    // carrying an EMPTY `audit.jsonl`, a manifest asserting
    // `auditEvents: 0`, and a summary line reading "0 audit event(s)".
    //
    // A reader could not distinguish "there were no audit events in this
    // window" from "CAIRN could not read its own audit log", in the artefact
    // whose entire purpose is to be evidence. That is §56.4 — UNCHECKED
    // presented as a pass — at the worst possible address.
    //
    // `anchors`, 60 lines below, already does this correctly and says why:
    // *"Silence would be indistinguishable from 'there were none'."* The same
    // reasoning was never applied here. Found by surveying every catch block
    // under src/ with a parser rather than a grep.
    //
    // `auditRead` goes in the MANIFEST, so it is covered by the signature for
    // the same reason `coverageGaps` is: whether the record is complete is a
    // load-bearing fact about the window, and must not be alterable without
    // breaking the seal the decisions sit behind.
    let auditLines = '';
    let auditRead = { ok: true, error: null };
    const skippedFiles = [];
    let malformedLines = 0;
    try {
        const files = [];
        const archiveDir = path.join(VAULT_DIR, 'audit');
        try {
            for (const f of (await fs.readdir(archiveDir)).sort()) {
                if (f.startsWith('audit-') && f.endsWith('.jsonl')) files.push(path.join(archiveDir, f));
            }
        } catch {
            /* no archives */
        }
        files.push(path.join(VAULT_DIR, 'audit.jsonl'));

        const kept = [];
        for (const f of files) {
            let content;
            try {
                content = await fs.readFile(f, 'utf8');
            } catch (e) {
                // ── A DROPPED FILE IS A GAP IN THE EVIDENCE, NOT A NON-EVENT ──
                //
                // This was a bare `continue`. An archive that could not be read
                // -- permissions, corruption, a half-written rotation -- was
                // omitted from the bundle and from every count derived from it,
                // with nothing anywhere recording that it had been skipped.
                //
                // The live `audit.jsonl` is ALWAYS in this list, so on a node
                // that has never rotated, one unreadable file is the whole audit
                // stream. The bundle would then report 0 events for a window
                // that may have been busy.
                //
                // Named, not counted: which file could not be read is the first
                // thing an auditor asks, and a bare number cannot answer it.
                skippedFiles.push({ file: path.basename(f), error: e.message });
                continue;
            }
            for (const line of content.split('\n')) {
                if (!line.trim()) continue;
                try {
                    const e = JSON.parse(line);
                    if (inWindow(e.timestamp, from, to)) kept.push(JSON.stringify(e));
                } catch {
                    // Counted rather than merely skipped. One malformed line in a
                    // rotated archive is ordinary; a thousand is a corrupt audit
                    // stream, and the difference is invisible if neither is
                    // recorded.
                    malformedLines += 1;
                }
            }
        }
        auditLines = kept.join('\n');
    } catch (e) {
        // Recorded, not swallowed. The bundle still exports -- a partial record
        // is more useful than none -- but it now says so in the signed manifest
        // rather than presenting an empty stream as an empty window.
        auditRead = { ok: false, error: e.message };
    }

    // ── Integrity, verified at export time ───────────────────────────────────
    const chain = verifyChain();
    const integrity = {
        verifiedAt: new Date().toISOString(),
        ledgerChainValid: chain.valid,
        ledgerRecordsInChain: chain.length,
        legacyUnchainedRecords: chain.legacyCount ?? 0,
        firstBrokenRecord: chain.brokenAt,
        detail: chain.reason,
        // Stated explicitly so nobody reads a partial export as a full one.
        interpretation: chain.valid
            ? // ── WHAT "INTACT" CAN MEAN (corrected 2026-09-16) ─────────────────────
              // This read "any alteration or deletion of an earlier record would have
              // been detected". It would not: altering record N and recomputing every
              // hash from N forward produces a chain that verifies, and the checkpoint
              // key is on the same host (CLAIMS.md, 'Checkpointing makes the ledger
              // more secure' / Not claimed). The website's receipt page executes that
              // rewrite. The sentence went into every bundle an auditor ever received,
              // so it is corrected here rather than only on the site.
              'The decision ledger chain verified intact at export time. Each record commits to the hash of its predecessor, so an altered or deleted earlier record breaks the chain - unless every record after it was rewritten as well, which a chain alone cannot reveal. What reveals that is something the rewriter could not reach: an external timestamp token in anchors.json, or an earlier copy of this bundle kept elsewhere.'
            : 'WARNING: the decision ledger chain did NOT verify. The evidence is exported anyway — suppressing a tampered trail would be worse than disclosing it — but records at and after the break point must be treated as unreliable.',
    };

    // ── Control mapping ──────────────────────────────────────────────────────
    const { map: controlMap, source: controlMapSource } = await loadControlMap();

    // ── Write payload files ──────────────────────────────────────────────────
    // ── External attestation (ADR-0020 §5, R4) ───────────────────────────────
    // The bundle's whole purpose is to be checkable without trusting CAIRN, and
    // every timestamp in it up to now came from a host clock CAIRN's operator
    // controls. Where checkpoints carry RFC 3161 tokens, they travel WITH the
    // evidence — a token left behind in the database is not evidence anyone
    // receives.
    //
    // `anchors.json` is written even when there are none. An absent file reads as
    // "this export forgot"; a file saying zero reads as "there are none", and
    // those are different facts about the same bundle.
    let anchors = { supported: true, coverage: null, tokens: [] };
    try {
        const coverage = anchorCoverage();
        const { getCheckpointAnchor } = await import('../trust/ledgerStore.js');
        const { getDb } = await import('../memory/db.js');
        const seqs = getDb()
            .prepare('SELECT seq FROM ledger_checkpoints WHERE anchor IS NOT NULL ORDER BY seq')
            .all()
            .map((r) => r.seq);

        anchors = {
            supported: true,
            coverage,
            // Said here rather than only in VERIFY.md, because integrity.json is
            // what a machine reads.
            note:
                'CAIRN obtained these tokens and stored them verbatim. CAIRN did NOT validate them. ' +
                'Validation is yours to perform, against roots you chose - see VERIFY.md.',
            tokens: seqs.map((seq) => ({ seq, ...(getCheckpointAnchor(seq) || {}) })),
        };
    } catch (e) {
        // A bundle that cannot read its anchors still exports. Silence would be
        // indistinguishable from "there were none".
        anchors = { supported: false, error: e.message, coverage: null, tokens: [] };
    }

    // ── COVERAGE (ADR-0019 §5) ───────────────────────────────────────────────
    // Which parts of this window CAIRN was present for. Without it the bundle
    // answers "what did CAIRN see" and leaves "was CAIRN there" to be assumed —
    // and the assumption a reader makes is always the flattering one. An empty
    // window and a fully-covered one produce the same ledger; only this file
    // tells them apart.
    //
    // Written even when there are no gaps, for the reason anchors.json is: an
    // absent file reads as "this export forgot", a file saying zero reads as
    // "there were none", and those are different facts about the same bundle.
    let coverage;
    try {
        const summary = coverageSummary({ from, to });
        coverage = {
            supported: true,
            window: { from: from || 'beginning-of-record', to: to || 'now' },
            ...summary,
            unobserved: formatDuration(summary.unobservedMs),
            interpretation:
                summary.gapCount === 0
                    ? 'No coverage gap is recorded in this window. That means no interval was recorded ' +
                      'in which CAIRN was not running — it does not by itself prove continuous coverage, ' +
                      'which begins only at the first LEDGER_COVERAGE_OPEN record in the ledger.'
                    : `${summary.gapCount} interval(s) in this window, totalling ${formatDuration(summary.unobservedMs)}, ` +
                      'were NOT observed by CAIRN. Activity during them, if any, is absent from this ' +
                      'bundle and CAIRN makes no claim about it either way. These are not failures: an ' +
                      'operator shutting a machine down produces one.',
        };
    } catch (e) {
        // A vault older than coverage tracking has no session table. Saying so is
        // the honest answer; a silently empty gap list would read as "no gaps".
        coverage = {
            supported: false,
            error: e.message,
            gaps: [],
            gapCount: null,
            interpretation:
                'Coverage could not be read from this vault, so this bundle cannot say whether CAIRN ' +
                'was running throughout the window. Treat the window as of unknown coverage.',
        };
    }

    // ── ATTRIBUTION (ADR-0021 §5) ────────────────────────────────────────────
    // What does the `actor` on each record actually mean?
    //
    // `src/trust/actorEra.js` has answered this since 2.6.0 and the answer reached
    // the operator's UI and nobody else. An auditor holding the bundle — the one
    // reader the field exists for — could not tell a record whose actor is a
    // checked principal from one whose actor is a Windows login, and would
    // reasonably assume the stronger reading of both.
    //
    // Deliberately its own file rather than a field on each ledger line: those
    // lines are now exactly the hashed body plus the two chain links, and
    // `tests/evidence_bundle.test.js` enforces that. A derived field mixed in
    // would break the auditor's recomputation, which is the defect this same
    // commit fixes.
    let attribution;
    try {
        const parsed = ledgerRows.map((r) => ({
            id: r.id,
            actor: r.actor,
            payload: JSON.parse(r.payload || '{}'),
        }));
        const summary = summariseActorEras(parsed);
        attribution = {
            supported: true,
            boundary: summary.boundary,
            summary,
            // Per record, so a reader examining one decision can resolve it
            // without re-deriving the rule from the summary.
            records: parsed.map((r) => {
                const d = describeActor(r);
                return {
                    id: r.id,
                    actor: d.actor,
                    era: d.era,
                    build: d.build,
                    basis: d.basis,
                    // ── WHAT THE ACTOR NAMES, NOT ONLY WHAT IT MEANT ────────
                    // An auditor holding this file could tell a login-era record
                    // from a principal-era one and could NOT tell a person from a
                    // pillar — so `PATH`, `cairn:lifecycle` and `unattributed`
                    // all read as principals of some era. `subjectBasis` says
                    // whether the record stated its own kind or this was inferred
                    // from it, because those are not equally strong and a bundle
                    // that presented them identically would be overstating one.
                    subject: d.subject.kind,
                    subjectBasis: d.subject.basis,
                };
            }),
            interpretation:
                summary[ACTOR_ERA.PRINCIPAL] === summary.total
                    ? `Every record in this window was written at or after ${summary.boundary}, so each names an acting principal.`
                    : summary.note,
            // The limit, stated beside the number rather than left to be inferred.
            authenticationNote:
                'No record in any CAIRN bundle is authenticated in the SSO sense. A principal is ' +
                'established from the operating system and from operator-declared vault files, and ' +
                'the record states which. `authenticated` here means every identity attribute the ' +
                'autonomy decision consumed was one of those - it does NOT mean an identity ' +
                'provider verified anybody. Read it as "the basis is recorded", not "the person was ' +
                'checked".',
        };
    } catch (e) {
        attribution = {
            supported: false,
            error: e.message,
            interpretation:
                'Attribution could not be resolved for this bundle, so do not assume what the ' +
                '`actor` field on these records means.',
        };
    }

    const files = {
        'ledger.jsonl': ledgerLines,
        'spans.jsonl': spanLines,
        'audit.jsonl': auditLines,
        'integrity.json': JSON.stringify(integrity, null, 2),
        'anchors.json': JSON.stringify(anchors, null, 2),
        'coverage.json': JSON.stringify(coverage, null, 2),
        'attribution.json': JSON.stringify(attribution, null, 2),
    };
    // Inside `files`, so it is hashed in the manifest and therefore covered by
    // the signature. A mapping an auditor cannot verify the integrity of is a
    // loose claim travelling next to evidence.
    if (controlMap) files['controls.json'] = JSON.stringify(controlMap, null, 2);
    for (const [name, content] of Object.entries(files)) {
        await fs.writeFile(path.join(dir, name), content, 'utf8');
    }

    // ── Manifest ─────────────────────────────────────────────────────────────
    // ── WHICH NODE PRODUCED THIS (v3 D1 T2) ─────────────────────────────
    //
    // Inside the manifest, and therefore inside the signature, for the same
    // reason the coverage gap count is: an organisation collecting bundles from
    // twenty machines otherwise has twenty verifiable artefacts and no signed
    // statement of whose each one is. The filename might say. The filename is
    // not signed, and whoever collects the bundles can relabel it.
    //
    // **Aggregation without attribution is not evidence, it is a total.**
    //
    // The NAME is operator-declared and the fingerprint is derived, and the
    // grade travels with them — an aggregate that joined on a name without
    // knowing it was a convention would be presenting one as an identity.
    let node = { name: null, fingerprint: null, state: 'UNKNOWN', nameBasis: null };
    try {
        const { nodeIdentityForManifest } = await import('../trust/nodeIdentity.js');
        node = await nodeIdentityForManifest();
    } catch (e) {
        // An export must not fail because a node has no name. It says it does
        // not know, which is a different claim from being unnamed and is the one
        // that is true here.
        node = { name: null, fingerprint: null, state: 'UNKNOWN', nameBasis: null, error: e.message };
    }

    const ofKind = (kind) =>
        ledgerRows.filter((row) => {
            try {
                return JSON.parse(row.payload)?.kind === kind;
            } catch {
                return false; // an unreadable payload is counted as a record and as no kind
            }
        }).length;
    const manifest = {
        bundleVersion: 1,
        product: 'CAIRN Trust Fabric',
        node,
        generatedAt: new Date().toISOString(),
        window: { from: from || 'beginning-of-record', to: to || 'now' },
        reason,
        counts: {
            // Every ledger record, and it has to stay that: a reader compares it
            // with the lines of ledger.jsonl. The two below say how many of them
            // are what followed a decision rather than a decision.
            decisions: ledgerRows.length,
            humanAnswers: ofKind(RECORD_KIND.HUMAN_DECISION),
            callOutcomes: ofKind(RECORD_KIND.CALL_OUTCOME),
            spans: spanLines ? spanLines.split('\n').length : 0,
            auditEvents: auditLines ? auditLines.split('\n').length : 0,
            // `auditEvents: 0` is ambiguous on its own -- no events, or no read.
            // This disambiguates it, inside the signature.
            auditStreamRead: auditRead.ok,
            auditStreamError: auditRead.error,
            // A file that could not be read is a hole in this window. Inside the
            // manifest, so the signature covers it.
            auditFilesSkipped: skippedFiles,
            auditMalformedLines: malformedLines,
            // In the manifest, so it is covered by the signature. A gap count is
            // a load-bearing fact about the window and must not be alterable
            // without breaking the same seal the decisions sit behind.
            coverageGaps: coverage.gapCount,
            // Inside the signed manifest: how much of this window predates the
            // identity model is a load-bearing fact about what the records mean.
            recordsPredatingIdentityModel: attribution.supported
                ? attribution.summary.total - attribution.summary[ACTOR_ERA.PRINCIPAL]
                : null,
            // ── HOW MANY PEOPLE, AT MOST ────────────────────────────────────
            // Inside the signed manifest for the same reason as the line above:
            // it is the number anybody pricing or auditing a seat count will
            // reach for, and it must not be alterable without breaking the seal.
            //
            // An UPPER BOUND, and named as one. Distinct actor strings are not
            // distinct humans while any of them predates `payload.actorSubject`:
            // on the install this was measured against, two of them were one
            // operator whose SID lookup failed in one shell and succeeded in
            // another. `personRecordsWithoutActorStamp` is how much of the window
            // that caveat covers, so a reader can see it shrink to zero rather
            // than take the caveat on trust forever.
            distinctPersonActorsUpperBound: attribution.supported
                ? attribution.summary.subjects.people.distinctActors
                : null,
            personRecordsWithoutActorStamp: attribution.supported
                ? attribution.summary.subjects.people.unstamped
                : null,
        },
        ledgerChainValid: chain.valid,
        // Which map was used, and as of when. An operator-amended mapping must
        // be distinguishable from the one CAIRN shipped.
        controlMap: controlMap
            ? {
                  source: controlMapSource,
                  version: controlMap.mapVersion ?? null,
                  asOf: controlMap.asOf ?? null,
              }
            : { source: 'unavailable', version: null, asOf: null },
        files: {},
    };
    for (const [name, content] of Object.entries(files)) {
        manifest.files[name] = {
            sha256: sha256(Buffer.from(content, 'utf8')),
            bytes: Buffer.byteLength(content, 'utf8'),
        };
    }

    const manifestJson = JSON.stringify(manifest, null, 2);
    await fs.writeFile(path.join(dir, 'manifest.json'), manifestJson, 'utf8');

    // ── Signature ────────────────────────────────────────────────────────────
    // Signing the MANIFEST rather than each file is sufficient and simpler: the
    // manifest contains a hash of every file, so one signature transitively
    // covers all content while remaining a single thing to verify.
    let signed = false;
    if (privateKeyPem) {
        const sig = crypto.sign(
            null,
            Buffer.from(manifestJson, 'utf8'),
            crypto.createPrivateKey(privateKeyPem),
        );
        await fs.writeFile(path.join(dir, 'signature.txt'), sig.toString('base64'), 'utf8');
        signed = true;
    } else {
        await fs.writeFile(
            path.join(dir, 'signature.txt'),
            'UNSIGNED — no signing key was supplied at export time. File hashes in manifest.json still detect accidental corruption, but cannot prove origin.\n',
            'utf8',
        );
    }

    await fs.writeFile(
        path.join(dir, 'VERIFY.md'),
        renderVerifyInstructions(manifest, integrity, signed, controlMap, anchors, coverage, attribution),
        'utf8',
    );

    return {
        dir,
        manifest,
        integrity,
        signed,
        coverage,
        attribution,
        controlMap: controlMap ? controlMapSource : null,
    };
}

/**
 * The trusted-time section of VERIFY.md.
 *
 * Written to be read by someone who does not trust CAIRN, which is why it leads
 * with the limitation rather than the feature. A bundle with no anchors says so
 * plainly: "host-asserted" is a real answer and a reader who is not told will
 * assume the stronger one.
 */
function anchorSection(anchors) {
    const count = anchors?.tokens?.length ?? 0;

    if (!anchors?.supported) {
        return `**Could not be determined.** This export failed to read the anchor table (${anchors?.error || 'unknown error'}), so treat every timestamp below as host-asserted.`;
    }

    if (count === 0) {
        return `**Every timestamp in this bundle is host-asserted.**

They come from \`new Date()\` on the machine CAIRN ran on, and that machine's clock
is under its operator's control. The hash chain proves the ORDER records were
written in. It proves nothing about when.

No checkpoint in this bundle carries external attestation. If wall-clock time
matters to your assessment, that is the gap, and it is stated here rather than
left for you to discover.`;
    }

    const list = anchors.tokens
        .map(
            (t) =>
                `| ${t.seq} | ${t.authority || 'unrecorded'} | ${t.messageImprint ? t.messageImprint.slice(0, 16) + '…' : 'unrecorded'} |`,
        )
        .join('\n');

    return `${count} checkpoint(s) in this bundle carry an RFC 3161 timestamp from an
external authority. ${anchors.coverage?.unanchored ?? '?'} do not.

| Checkpoint | Authority | Attests hash |
| --- | --- | --- |
${list}

**CAIRN did not validate these tokens, and you should not take its word for them.**
It obtained each one and stored it verbatim. A check CAIRN performed against roots
CAIRN shipped would be the same party asserting and checking.

To verify one yourself, extract the token and check it against roots you trust:

\`\`\`bash
# Extract token N from anchors.json
node -e "const a=require('./anchors.json');const t=a.tokens.find(x=>x.seq===N);require('fs').writeFileSync('anchor-N.tsr',Buffer.from(t.token,'base64'))"

# Verify it attests the checkpoint hash, against YOUR trusted roots
openssl ts -verify -digest <messageImprint from anchors.json> -in anchor-N.tsr -CAfile <your-roots.pem>
\`\`\`

A successful verification tells you the authority saw that hash at the time inside
the token. It does not tell you the ledger is correct — sections 1 to 3 do that.
The two together are the claim: *this content, and it already existed then.*`;
}

/**
 * The coverage section of VERIFY.md (ADR-0019 §5).
 *
 * Placed BEFORE trace correlation deliberately. A reader who has just verified
 * the chain is at their most confident, and that is the moment to tell them what
 * the chain cannot cover — an unbroken chain over an interval CAIRN was not
 * running is unbroken and uninformative, and nothing else in this document says
 * so.
 */
function coverageSection(coverage) {
    if (!coverage || coverage.supported === false) {
        return `**Coverage is unknown for this bundle.** ${coverage?.error ? `Coverage could not be read: ${coverage.error}. ` : ''}This export cannot tell you whether CAIRN was running for the whole window, so do not assume it was. A quiet ledger here may mean nothing happened, or may mean nothing was watching.`;
    }

    const head =
        'A hash chain proves that the records present were not altered. It cannot prove that a ' +
        'record was ever written. The largest reason one would not have been is that CAIRN was ' +
        'not running — so this bundle states, separately, which intervals it was present for.\n\n' +
        '`coverage.json` carries the detail. Each gap is also a `LEDGER_GAP` record inside ' +
        '`ledger.jsonl`, chained like every other record, so the statement below is covered by the ' +
        'check you just performed in section 3 and cannot be edited without breaking it.';

    if (!coverage.gapCount) {
        return `${head}

**No coverage gap is recorded in this window.**

Read that precisely: no interval was *recorded* in which CAIRN was not running. It is
evidence of continuous coverage only from the first \`LEDGER_COVERAGE_OPEN\` record in
\`ledger.jsonl\` onward — anything before that record predates coverage tracking on this
installation and is of unknown coverage.`;
    }

    const rows = coverage.gaps
        .map(
            (g) =>
                `| ${g.gapFrom} | ${g.gapUntil} | ${formatDuration(g.durationMs)} | ${g.boundary}${g.startIsLowerBound ? ' (start is a lower bound)' : ''} |`,
        )
        .join('\n');

    return `${head}

**${coverage.gapCount} interval(s) in this window — ${coverage.unobserved} in total — were NOT observed.**

| Not running from | Until | Duration | Start determined by |
| --- | --- | --- | --- |
${rows}

**These are not failures and are not incidents.** An operator shutting a machine down
overnight produces one. What they mean is narrower and more important: for these
intervals CAIRN makes **no claim in either direction**. It did not observe activity, and
it does not assert there was none. CAIRN made no attempt to reconstruct them.

Where "Start determined by" is \`heartbeat\` or \`ledger-tail\`, the previous run ended
without recording a shutdown and the start of the interval is taken from the last
evidence that CAIRN was alive. The interval is therefore stated **no smaller than it
actually was**; each record in \`ledger.jsonl\` carries its own precision.`;
}

/**
 * The attribution section of VERIFY.md (ADR-0021 §5).
 *
 * An auditor's second question, after "were these altered", is "who did this".
 * The `actor` field answers it differently depending on when the record was
 * written, and a reader who is not told that will take the stronger reading of
 * every record — which is the overstatement ADR-0021 exists to remove.
 */
function attributionSection(attribution) {
    if (!attribution || attribution.supported === false) {
        return `**Attribution could not be resolved for this bundle.**${attribution?.error ? ` (${attribution.error})` : ''} Do not assume what the \`actor\` field on these records means.`;
    }

    const s = attribution.summary;
    const preV1 = s.total - s[ACTOR_ERA.PRINCIPAL];

    const head = `\`attribution.json\` states, per record, what its \`actor\` was grounded in. There are
two eras, and the boundary is **CAIRN ${attribution.boundary}**:

| Era | \`actor\` means | Records here |
| --- | --- | --- |
| \`principal\` | the acting principal, with the basis the record states | ${s[ACTOR_ERA.PRINCIPAL]} |
| \`os-login\` | the operating-system user who was logged in — a login session, not an identity CAIRN established anything about | ${s[ACTOR_ERA.OS_LOGIN]} |
| \`unstamped\` | written before CAIRN stamped its own build; pre-boundary, exact build unknown | ${s[ACTOR_ERA.UNSTAMPED]} |`;

    const notRewritten = `**The older records were not rewritten, and that is deliberate.** \`actor\` is inside
the hashed body, so restating it would break every hash after it and would be
indistinguishable from tampering. The field's *meaning* is versioned instead; the
records themselves are untouched and the chain over them is intact. You verified
that yourself in section 3.`;

    const authLimit = `**What \`authenticated\` does not mean.** ${attribution.authenticationNote}`;

    // ── AND WHAT SORT OF THING EACH ACTOR IS ────────────────────────────────
    // Added after B2's T0 counted this column on a single-operator desktop and
    // found 17 distinct values for one human — people, pillars, subsystems and
    // placeholders, indistinguishable. An auditor asked to accept "N actors" as
    // "N people" needs both halves of that correction: what is not a person, and
    // why the remainder is a bound rather than a count.
    const subjects = attribution.summary?.subjects;
    const kinds = subjects
        ? Object.entries(subjects.byKind)
              .filter(([, n]) => n > 0)
              .map(([k, n]) => `| \`${k}\` | ${n} |`)
              .join('\n')
        : '';
    const subjectSection = subjects
        ? `**Not every \`actor\` is a person.** CAIRN's own pillars, its subsystems and its
placeholders are written into the same column, and this bundle says which is which:

| Actor names | Records here |
| --- | --- |
${kinds}

${subjects.note}

A record written after this was fixed carries its own answer in
\`payload.actorSubject\`, inside the hashed body you verified in section 3. An
older record has no such field and its kind is **inferred** — from the writer
where another chain-protected field identifies one, and otherwise from the shape
of the string. \`subjectBasis\` in \`attribution.json\` tells you which happened for
each record, and \`unknown\` means this reader declined to guess rather than that
the record is suspect.`
        : '';

    if (preV1 === 0) {
        return `${head}

Every record in this window names an acting principal.

${subjectSection}

${notRewritten}

${authLimit}`;
    }

    return `${head}

**${preV1} of ${s.total} record(s) in this window predate ${attribution.boundary}.** Their
\`actor\` names a login session. Do not read those records as identifying the person
who was accountable — CAIRN had no principal model when they were written, and
saying otherwise would be a claim about a check that never happened.

${subjectSection}

${notRewritten}

${authLimit}`;
}

function renderVerifyInstructions(
    manifest,
    integrity,
    signed,
    controlMap = null,
    anchors = null,
    coverage = null,
    attribution = null,
) {
    return `# Verifying this evidence bundle

Generated ${manifest.generatedAt} by ${manifest.product}.
Window: ${manifest.window.from} → ${manifest.window.to}
Reason: ${manifest.reason}

Contents: ${manifest.counts.decisions} ledger record(s), of which ${manifest.counts.humanAnswers} are a person's answer and ${manifest.counts.callOutcomes} are how a call ended, ${manifest.counts.spans} execution span(s), ${manifest.counts.auditEvents} audit event(s).${manifest.counts.auditStreamRead ? '' : ` **The audit stream could not be read (${manifest.counts.auditStreamError}), so the audit event count above is NOT a statement that the window was empty.**`}${manifest.counts.auditFilesSkipped.length ? ` **${manifest.counts.auditFilesSkipped.length} audit file(s) could not be read and are absent from this bundle: ${manifest.counts.auditFilesSkipped.map((f) => `${f.file} (${f.error})`).join('; ')}. The count above is therefore a FLOOR, not a total.**` : ''}${manifest.counts.auditMalformedLines ? ` ${manifest.counts.auditMalformedLines} malformed audit line(s) were skipped.` : ''}

## Why you should not have to trust CAIRN

Every check below uses only Node's built-in crypto. None of them requires CAIRN
to be installed, running, or honest.

## 0. What time says, and who says it

${anchorSection(anchors)}

## 1. File integrity

Each file's SHA-256 is recorded in \`manifest.json\`. Recompute and compare:

\`\`\`bash
sha256sum ledger.jsonl spans.jsonl audit.jsonl integrity.json coverage.json
\`\`\`

Any mismatch means the bundle was altered after export.

## 2. Bundle authenticity

${
    signed
        ? `\`signature.txt\` is an Ed25519 signature over the exact bytes of \`manifest.json\`,
made with the issuer's private key. Verify with the corresponding public key:

\`\`\`bash
node -e "
const c=require('crypto'),f=require('fs');
const ok=c.verify(null,
        f.readFileSync('manifest.json'),
        c.createPublicKey(f.readFileSync('licence-public.pem','utf8')),
        Buffer.from(f.readFileSync('signature.txt','utf8').trim(),'base64'));
console.log(ok ? 'SIGNATURE VALID' : 'SIGNATURE INVALID');"
\`\`\`

Because the manifest contains a hash of every file, a valid signature covers the
whole bundle.`
        : `**This bundle is UNSIGNED.** File hashes still detect accidental corruption,
but provide no proof of origin — anyone could have produced this. Re-export with a
signing key if provenance matters.`
}

## 3. Decision-chain integrity

Each record in \`ledger.jsonl\` carries \`prevHash\` and \`hash\`, where

 hash = SHA256(prevHash ‖ canonical_json(body))

**\`body\` is the record with \`hash\` and \`prevHash\` removed** — those two are the
chain links and are not part of what was hashed. Every remaining key is:

 id · timestamp · traceId · actor · decision · outcome · reasoning
 policyIds · evidenceIds · payload · trustScore · confidence

\`canonical_json\` sorts object keys recursively at every level, so the byte string
does not depend on the order the fields happen to appear in. Altering, inserting or
removing any record breaks every record after it. The first record's \`prevHash\` is
64 zeros (genesis).

Reproduce it yourself — this needs nothing but Node:

\`\`\`bash
node -e "
const c=require('crypto'),f=require('fs');
const canon=v=>v===null||typeof v!=='object'?JSON.stringify(v)
  :Array.isArray(v)?'['+v.map(canon).join(',')+']'
  :'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}';
let prev='0'.repeat(64),bad=0,n=0;
for(const line of f.readFileSync('ledger.jsonl','utf8').split('\\n').filter(Boolean)){
  const r=JSON.parse(line),{hash,prevHash,...body}=r;n++;
  if(c.createHash('sha256').update(prevHash+canon(body)).digest('hex')!==hash){bad++;console.log('ALTERED:',r.id);}
  if(prevHash!==prev&&n>1)console.log('OUT OF ORDER:',r.id);
  prev=hash;
}
console.log(bad?bad+' of '+n+' record(s) FAILED':'all '+n+' record(s) verified');"
\`\`\`

**Chain status at export: ${integrity.ledgerChainValid ? 'VALID' : 'BROKEN at record ' + integrity.firstBrokenRecord}**

${integrity.interpretation}

## 4. What this bundle was awake for

${coverageSection(coverage)}

## 5. Who each record is attributed to

${attributionSection(attribution)}

## 6. Correlating a single action end to end

Pick any \`traceId\` from \`ledger.jsonl\` and filter all three files by it. You
will see the authorisation decision (who, what policy, allowed or refused), the
execution spans that followed, and the surrounding audit events — in order.

**\`EXECUTED\` on a gate decision means "allowed", not "ran".** It is written before
anybody is asked and before the tool starts. What followed is in later records whose
\`payload.gateRecord\` is that decision's \`id\`:

| \`payload.kind\` | \`outcome\` | Meaning |
| --- | --- | --- |
| \`human-decision\` | \`APPROVED\`, \`DECLINED\` | What a person answered, or that nobody did |
| \`call-outcome\` | \`RETURNED\` | The tool ran and returned. Not that it did what was wanted |
| \`call-outcome\` | \`FAILED\` | The tool raised an error |
| \`call-outcome\` | \`DECLINED\`, \`NOT_RUN\` | The tool did not run |

A decision with no such record was written by a version before these existed, or the
process stopped during the call. The bundle cannot say which.

## 7. Which control does each artefact speak to

${
    controlMap
        ? `\`controls.json\` maps the files in this bundle to specific controls — ${[
              ...new Set((controlMap.controls || []).map((c) => c.framework)),
          ].join(
              ', ',
          )} — so you do not have to derive that yourself. Map version ${controlMap.mapVersion}, as of ${controlMap.asOf}.

**Read its \`whatThisIsNot\` block first.** Every entry carries a \`doesNotEvidence\`
list alongside its evidence, and controls this product cannot speak to are listed
as \`not-evidenced\` rather than left out.

**This bundle is not a certification and does not claim to be one.** ${manifest.product}
holds no SOC 2 report and no ISO 27001 certificate. These artefacts evidence what
this software did; whether that satisfies a control is your determination, not ours.`
        : `No control mapping was included in this bundle.`
}

## What this evidence does and does not establish

**Does:** that these records were produced by this installation, have not been
altered since export, and form an unbroken chain across the stated window. And —
section 4 — **which parts of that window CAIRN was running for**, so a stretch of
quiet ledger can be told apart from a stretch of absence.

**Does not:** that the records are a complete account of everything the system
did. A record absent from the ledger cannot be detected by hashing the ledger.
Completeness rests on the governance gate being the sole execution path — an
architectural property, verified by the test suite (\`tests/governance_gate.test.js\`),
not by cryptography.

Section 4 narrows that limit; it does not remove it. It closes the one form of
incompleteness the product can actually detect — CAIRN not being there — and says
where those intervals are. It cannot tell you about a decision that went
unrecorded while CAIRN *was* running, and it does not claim to.

That distinction is stated deliberately. An evidence package that implies more
than it proves is worse than one that states its own limits.
`;
}

/** Verify a bundle in place — the same checks an auditor would run. */
export async function verifyEvidenceBundle(dir, { publicKeyPem = null } = {}) {
    const results = { files: {}, allFilesMatch: true, signature: 'not-checked', chainReported: null };

    const manifestJson = await fs.readFile(path.join(dir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestJson);

    for (const [name, meta] of Object.entries(manifest.files || {})) {
        const content = await fs.readFile(path.join(dir, name), 'utf8');
        const actual = sha256(Buffer.from(content, 'utf8'));
        const match = actual === meta.sha256;
        results.files[name] = { expected: meta.sha256, actual, match };
        if (!match) results.allFilesMatch = false;
    }

    if (publicKeyPem) {
        try {
            const sig = (await fs.readFile(path.join(dir, 'signature.txt'), 'utf8')).trim();
            results.signature = crypto.verify(
                null,
                Buffer.from(manifestJson, 'utf8'),
                crypto.createPublicKey(publicKeyPem),
                Buffer.from(sig, 'base64'),
            )
                ? 'valid'
                : 'invalid';
        } catch (e) {
            results.signature = `unverifiable: ${e.message}`;
        }
    }

    try {
        results.chainReported = JSON.parse(
            await fs.readFile(path.join(dir, 'integrity.json'), 'utf8'),
        ).ledgerChainValid;
    } catch {
        /* absent */
    }

    results.verdict =
        results.allFilesMatch && results.signature !== 'invalid'
            ? 'Bundle intact.'
            : 'Bundle FAILED verification — do not rely on its contents.';
    return results;
}

export async function listBundles() {
    try {
        const out = [];
        for (const d of (await fs.readdir(BUNDLE_ROOT())).sort().reverse()) {
            try {
                const m = JSON.parse(await fs.readFile(path.join(BUNDLE_ROOT(), d, 'manifest.json'), 'utf8'));
                out.push({
                    dir: d,
                    generatedAt: m.generatedAt,
                    counts: m.counts,
                    chainValid: m.ledgerChainValid,
                });
            } catch {
                /* not a bundle */
            }
        }
        return out;
    } catch {
        return [];
    }
}
