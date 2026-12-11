/**
 * src/observability/telemetry.js
 * -------------------------------
 * Trace correlation, metrics and decision-chain reconstruction. WS-8.
 *
 * WHAT WAS WRONG
 * Observability was console.log plus WebSocket status events. There was no trace
 * correlation, no metrics surface, and execution graphs were never persisted. The
 * brief asked whether "every decision is explainable"; the honest answer was no —
 * you could see that a tool ran, but not reconstruct *why* it ran, what evidence
 * informed it, which model produced the decision, or what verification concluded.
 *
 * DESIGN NOTE — WHY NOT OpenTelemetry (YET)
 * The remediation plan named OTel. Pulling in the SDK adds ~40 dependencies to a
 * local-first desktop app whose main security work this quarter was *reducing*
 * supply-chain surface, and the immediate need is not distributed tracing across
 * services — there is one process. What is actually needed is: one trace id that
 * spans a request, spans persisted where they can be queried, and a metrics
 * endpoint.
 *
 * So this implements the span model directly against the existing SQLite layer,
 * with an OTel-compatible shape (traceId / spanId / parentSpanId / attributes),
 * so exporting to a real collector later is a mapping exercise rather than a
 * rewrite. Stated plainly because "we have OpenTelemetry" would be the kind of
 * claim CLAIMS.md exists to prevent.
 */

import { randomUUID } from 'node:crypto';
import { getDb, initDb } from '../memory/db.js';

let _init = false;

export function initTelemetry() {
    if (_init) return;
    initDb();
    getDb().exec(`
 CREATE TABLE IF NOT EXISTS spans (
 span_id TEXT PRIMARY KEY,
 trace_id TEXT NOT NULL,
 parent_span_id TEXT,
 name TEXT NOT NULL,
 kind TEXT NOT NULL DEFAULT 'internal',
 started_at TEXT NOT NULL,
 ended_at TEXT,
 duration_ms INTEGER,
 status TEXT NOT NULL DEFAULT 'unset',
 error TEXT,
 attributes TEXT NOT NULL DEFAULT '{}'
      );
 CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id);
 CREATE INDEX IF NOT EXISTS idx_spans_name ON spans(name);
 CREATE INDEX IF NOT EXISTS idx_spans_start ON spans(started_at);
    `);
    _init = true;
}

export function newTraceId() {
    return `tr-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

/**
 * Start a span. Returns a handle with end()/fail()/setAttributes().
 *
 * Telemetry must never be able to break the thing it observes, so every method
 * here swallows its own errors — this is one of the few places where catching
 * silently is correct, and it is called out rather than left to look like the
 * H-9 pattern.
 */
export function startSpan(name, { traceId, parentSpanId = null, kind = 'internal', attributes = {} } = {}) {
    const spanId = `sp-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const startedAt = new Date();

    try {
        initTelemetry();
        getDb()
            .prepare(
                `
 INSERT INTO spans (span_id, trace_id, parent_span_id, name, kind, started_at, attributes)
 VALUES (?,?,?,?,?,?,?)
        `,
            )
            .run(
                spanId,
                traceId,
                parentSpanId,
                name,
                kind,
                startedAt.toISOString(),
                JSON.stringify(attributes),
            );
    } catch {
        /* telemetry must not break execution */
    }

    const finish = (status, error, extraAttrs) => {
        try {
            const endedAt = new Date();
            const merged = extraAttrs ? JSON.stringify({ ...attributes, ...extraAttrs }) : null;
            getDb()
                .prepare(
                    `
 UPDATE spans SET ended_at = ?, duration_ms = ?, status = ?, error = ?
                ${merged ? ', attributes = ?' : ''}
 WHERE span_id = ?
            `,
                )
                .run(
                    ...[
                        endedAt.toISOString(),
                        endedAt - startedAt,
                        status,
                        error || null,
                        ...(merged ? [merged] : []),
                        spanId,
                    ],
                );
        } catch {
            /* as above */
        }
    };

    return {
        spanId,
        traceId,
        setAttributes(extra) {
            Object.assign(attributes, extra);
        },
        end(extra) {
            finish('ok', null, extra);
        },
        fail(err, extra) {
            finish('error', err?.message || String(err), extra);
        },
    };
}

/** Wrap an async function in a span without changing its behaviour. */
export async function withSpan(name, opts, fn) {
    const span = startSpan(name, opts);
    try {
        const result = await fn(span);
        span.end();
        return result;
    } catch (e) {
        span.fail(e);
        throw e;
    }
}

// ── Decision chain ───────────────────────────────────────────────────────────

/**
 * Reconstruct everything that happened under one trace: spans, governance
 * decisions from the ledger, and audit events — merged into a single ordered
 * narrative.
 *
 * This is the concrete answer to "is every decision explainable". Before, the
 * pieces existed in three unrelated places with no shared key, so answering
 * "why did it do that" meant grepping three logs and guessing at ordering.
 */
export async function getDecisionChain(traceId) {
    initTelemetry();

    // Every source starts as read; a catch below downgrades its own entry. The
    // default is the optimistic one deliberately: a source that is never touched
    // by a failure path genuinely was read, and a pessimistic default would make
    // the warning fire always and so mean nothing.
    const sources = {
        spans: { read: true, error: null },
        decisions: { read: true, error: null },
        audit: { read: true, error: null },
    };

    let spans = [];
    try {
        spans = getDb()
            .prepare('SELECT * FROM spans WHERE trace_id = ? ORDER BY started_at ASC')
            .all(traceId)
            .map((s) => ({
                type: 'span',
                at: s.started_at,
                name: s.name,
                kind: s.kind,
                durationMs: s.duration_ms,
                status: s.status,
                error: s.error,
                attributes: JSON.parse(s.attributes || '{}'),
                spanId: s.span_id,
                parentSpanId: s.parent_span_id,
            }));
    } catch (e) {
        // "The telemetry table may not exist on an old vault" is true and was
        // the only case considered. A locked database, a corrupt page or a
        // query bug land here too, and all four used to look identical to a
        // trace in which nothing was ever instrumented.
        sources.spans = { read: false, error: e.message };
    }

    let decisions = [];
    try {
        const { getTrace } = await import('../trust/ledgerStore.js');
        decisions = getTrace(traceId).map((d) => ({
            type: 'decision',
            at: d.timestamp,
            decision: d.decision,
            outcome: d.outcome,
            reasoning: d.reasoning,
            actor: d.actor,
            policyIds: d.policyIds,
            hash: d.hash,
        }));
    } catch (e) {
        sources.decisions = { read: false, error: e.message };
    }

    let audit = [];
    try {
        // `readSessionTrace`, not `getSessionTrace`: this function REPORTS A
        // COUNT, so it must know what the read could not reach. The bare array
        // cannot tell a quiet session from an unreadable one.
        const { readSessionTrace } = await import('../utils/audit.js');
        const trace = await readSessionTrace(traceId);
        audit = trace.events.map((a) => ({
            type: 'audit',
            at: a.timestamp,
            pillar: a.pillar,
            decision: a.decision,
            rationale: a.rationale,
        }));
        if (!trace.archivesRead || trace.filesSkipped.length > 0 || trace.malformedLines > 0) {
            // Read, but not wholly. Distinguished from `read: false` because the
            // remedy differs: a partial read has events to show and a hole to
            // explain, an absent read has neither.
            sources.audit = {
                read: true,
                partial: true,
                error: null,
                archivesRead: trace.archivesRead,
                archiveError: trace.archiveError,
                filesSkipped: trace.filesSkipped,
                malformedLines: trace.malformedLines,
            };
        }
    } catch (e) {
        sources.audit = { read: false, error: e.message };
    }

    const timeline = [...spans, ...decisions, ...audit].sort((a, b) =>
        String(a.at).localeCompare(String(b.at)),
    );

    // ── "NOTHING RECORDED" AND "COULD NOT LOOK" ARE DIFFERENT ANSWERS ───────
    // `complete` used to carry the first meaning while the three reads above
    // swallowed the second, so a chain assembled from sources that had all
    // FAILED reported `complete: false` — and `/api/trace/:traceId` turned that
    // into a 404 reading "nothing was recorded under this trace id. This is not
    // the same as 'nothing happened'". It was not the same as that either: the
    // strongest available negative, asserted about a lookup that never ran, in
    // the endpoint whose stated purpose is explainability. §56.4.
    //
    // Worse in the partial case, which is the likely one: ONE source failing
    // left `complete: true` with three counts presented as facts and an entire
    // source missing from the timeline, saying nothing at all.
    //
    // So the two questions are now answered separately. `complete` keeps its
    // meaning — something was found — and `allSourcesRead` says whether the
    // counts beside it are totals or floors.
    const allSourcesRead = Object.values(sources).every((v) => v.read && !v.partial);
    return {
        traceId,
        spanCount: spans.length,
        decisionCount: decisions.length,
        auditCount: audit.length,
        complete: spans.length > 0 || decisions.length > 0 || audit.length > 0,
        // False means at least one of the three sources could not be read in
        // full, so every count above is a FLOOR rather than a total.
        allSourcesRead,
        sources,
        timeline,
    };
}

// ── Metrics ──────────────────────────────────────────────────────────────────

/** Prometheus text exposition. Derived from persisted spans + ledger, not counters
 * held in memory, so a restart does not zero the picture. */
export async function renderMetrics() {
    initTelemetry();
    const lines = [];
    const push = (name, type, help, value, labels = '') => {
        lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name}${labels} ${value}`);
    };

    try {
        const db = getDb();

        const total = db.prepare('SELECT COUNT(*) n FROM spans').get().n;
        push('cairn_spans_total', 'counter', 'Total spans recorded.', total);

        const errors = db.prepare("SELECT COUNT(*) n FROM spans WHERE status = 'error'").get().n;
        push('cairn_spans_error_total', 'counter', 'Spans that ended in error.', errors);

        for (const row of db
            .prepare(
                `
 SELECT name, COUNT(*) n, AVG(duration_ms) avg_ms
 FROM spans WHERE duration_ms IS NOT NULL GROUP BY name ORDER BY n DESC LIMIT 20
        `,
            )
            .all()) {
            const safe = String(row.name).replace(/"/g, '');
            push(
                'cairn_span_duration_ms_avg',
                'gauge',
                'Mean span duration by operation.',
                Math.round(row.avg_ms || 0),
                `{operation="${safe}"}`,
            );
        }

        const led = db
            .prepare(
                `
 SELECT outcome, COUNT(*) n FROM decision_ledger GROUP BY outcome
        `,
            )
            .all();
        for (const row of led) {
            push(
                'cairn_governance_decisions_total',
                'counter',
                'Governance decisions by outcome.',
                row.n,
                `{outcome="${row.outcome}"}`,
            );
        }

        const ev = db.prepare('SELECT COUNT(*) n FROM evidence').get().n;
        push('cairn_evidence_rows', 'gauge', 'Persisted evidence records.', ev);

        const ep = db.prepare('SELECT COUNT(*) n FROM episodes').get().n;
        push('cairn_memory_episodes', 'gauge', 'Episodic memory records.', ep);
    } catch (e) {
        push('cairn_metrics_error', 'gauge', 'Metrics collection failed (1 = failing).', 1);
        lines.push(`# collection error: ${String(e.message).replace(/\n/g, ' ')}`);
    }

    return lines.join('\n') + '\n';
}

/** Compact operational summary for the UI. */
export async function getHealthSummary() {
    initTelemetry();
    try {
        const db = getDb();
        const spans = db.prepare('SELECT COUNT(*) n FROM spans').get().n;
        const errs = db.prepare("SELECT COUNT(*) n FROM spans WHERE status='error'").get().n;
        const denials = db.prepare("SELECT COUNT(*) n FROM decision_ledger WHERE outcome='REJECTED'").get().n;
        // Incremental, because this runs on every evidence-card load and full
        // verification is O(n) over the whole ledger — 19ms at 632 rows, ~30s at
        // a million. The scope and the age of the last full check travel with the
        // result and MUST be rendered: "intact since checkpoint 47" is a weaker
        // statement than "intact", and displaying the two identically is the
        // defect ADR-0020 exists to prevent.
        const { verifyChain } = await import('../trust/ledgerStore.js');
        const chain = verifyChain({ mode: 'incremental' });

        // WHICH ruleset is in force, not merely how many calls it refused. A
        // denial count says the gate did something; the digest and rule count
        // say what it was enforcing when it did — and a rule count of zero is
        // the state the fail-closed invariant exists to make impossible, so it
        // should be visible rather than inferred from an absence of denials.
        const { defaultPolicyEngine } = await import('../trust/policyEngine.js');

        return {
            spans,
            spanErrors: errs,
            errorRate: spans ? +(errs / spans).toFixed(4) : 0,
            governanceDenials: denials,
            ledgerValid: chain.valid,
            ledgerLength: chain.length,
            ledgerIssue: chain.valid ? null : chain.reason,
            ledgerScope: chain.scope,
            ledgerRowsVerified: chain.rowsVerified,
            ledgerRowsTrusted: chain.rowsTrustedViaCheckpoint,
            ledgerLastFullVerification: chain.lastFullVerification,
            ledgerLastFullVerificationAgeDays: chain.lastFullVerificationAgeDays,
            ledgerFullVerificationStale: chain.fullVerificationStale,
            policyRuleCount: defaultPolicyEngine.policies.size,
            policyDigest: defaultPolicyEngine.getPolicyDigest(),
        };
    } catch (e) {
        return { error: e.message };
    }
}
