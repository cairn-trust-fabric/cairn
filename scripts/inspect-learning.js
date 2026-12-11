/**
 * scripts/inspect-learning.js
 * ----------------------------
 * What has CAIRN actually learned? Read-only.
 *
 * WHY THIS EXISTS
 * Both learning tiers were built, unit-tested and listed as working in
 * docs/CLAIMS.md while never having run once: `model_outcomes` held 0 rows against
 * 302 ledger entries. The failure was invisible because nothing reported the
 * loop's state — the weekly digest mentions skills, but a digest that fires once a
 * week is not how you check whether a change you just made works.
 *
 * So: one command, run whenever you want to know. `npm run inspect:learning`
 *
 * STRICTLY READ-ONLY, and that is load-bearing rather than tidy. `initRouting()`
 * creates tables when they are absent, so calling it here would make an empty
 * database look initialised and a missing table indistinguishable from an empty
 * one. This checks sqlite_master first and reports "table does not exist yet" as
 * its own state, because on a fresh install that is the truth and it means
 * something different from "no outcomes recorded".
 *
 * Reads the DEV vault by default (<repo>/vault) since `getVaultDir()` gates on
 * app.isPackaged. Pass CAIRN_VAULT_DIR to point it at the packaged one:
 *   %APPDATA%\cairn-trust-fabric\vault
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../config/index.js';

const line = (s = '') => console.log(s);
const rule = (t) => {
    line();
    line(`── ${t} ${'─'.repeat(Math.max(0, 68 - t.length))}`);
};

async function main() {
    line(`Vault: ${VAULT_DIR}`);

    // ── Tier 2: measured outcomes ────────────────────────────────────────────
    rule('MODEL OUTCOMES (tier 2 — routing)');
    let db = null;
    try {
        const { DatabaseSync } = await import('node:sqlite');
        db = new DatabaseSync(path.join(VAULT_DIR, 'memory.db'), { readOnly: true });
    } catch (e) {
        line(`  memory.db could not be opened read-only: ${e.message}`);
    }

    if (db) {
        const exists = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='model_outcomes'")
            .get();

        if (!exists) {
            // Distinct from "0 rows": the table is created on first use, so its
            // absence means the loop has not been reached even once.
            line('  model_outcomes does not exist yet — nothing has reached recordOutcome.');
        } else {
            const cols = new Set(
                db
                    .prepare('PRAGMA table_info(model_outcomes)')
                    .all()
                    .map((c) => c.name),
            );
            const hasSource = cols.has('source');
            const total = db.prepare('SELECT COUNT(*) n FROM model_outcomes').get().n;
            line(`  rows: ${total}`);

            if (total > 0) {
                const rows = db
                    .prepare(
                        `SELECT model, capability, ${hasSource ? 'source' : "'unclassified' AS source"} AS source,
                                COUNT(*) AS observations,
                                ROUND(AVG(succeeded) * 100) AS pct,
                                ROUND(AVG(COALESCE(duration_ms,0))) AS avg_ms
                         FROM model_outcomes
                         GROUP BY model, capability, source
                         ORDER BY source, capability, observations DESC`,
                    )
                    .all();
                line();
                line('  model                          capability  source        obs  success  avg ms');
                for (const r of rows) {
                    line(
                        `  ${String(r.model).padEnd(30)} ${String(r.capability).padEnd(11)} ` +
                            `${String(r.source).padEnd(13)} ${String(r.observations).padStart(3)} ` +
                            `${String(r.pct + '%').padStart(8)} ${String(r.avg_ms).padStart(7)}`,
                    );
                }
                line();
                line('  A score is only USED for routing at 5+ observations for that');
                line('  capability and source. Below that, selection stays on heuristics and');
                line("  says so via basis: 'heuristic'.");
                line();
                line('  turn_outcome = the operator got what they asked for (an outcome).');
                line('  agent_step   = the model drove its ReAct loop cleanly (process only,');
                line('                 NOT a claim that any answer was correct).');
            }
        }
        db.close();
    }

    // ── Tier 1: induced skills ───────────────────────────────────────────────
    rule('INDUCED SKILLS (tier 1 — reuse)');
    try {
        const idx = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'skills', 'induced.json'), 'utf8'));
        const skills = Object.values(idx.skills || {});
        line(`  ${skills.length} induced`);
        for (const s of skills) {
            line(`  - ${s.name}  grade=${s.grade}  proven=${s.timesProven}  reused=${s.timesReused}`);
        }
    } catch {
        line('  induced.json does not exist — nothing has been promoted yet.');
        line('  Expected until a contract reaches `deterministic` or `idempotent`:');
        line('  the bar is deliberately high, because code that ran without');
        line('  throwing was never checked against intent.');
    }

    // ── Defect ledger ────────────────────────────────────────────────────────
    rule('RECORDED DEFECTS (what CAIRN remembers going wrong)');
    try {
        const idx = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'defects', 'recorded.json'), 'utf8'));
        const defects = Object.values(idx.defects || {});
        line(`  ${defects.length} recorded`);
        for (const d of defects.sort((a, b) => (b.timesSeen || 0) - (a.timesSeen || 0))) {
            line(
                `  - [${d.kind}] seen ${d.timesSeen}x, surfaced ${d.timesAvoided}x` +
                    `${d.instructive ? '' : '  (environment — withheld from the planner)'}`,
            );
            line(`      goal: ${String(d.goal).slice(0, 90)}`);
            line(`      ${String(d.summary).slice(0, 110)}`);
        }
    } catch {
        line('  recorded.json does not exist — no measured failure has been recorded yet.');
    }

    // ── The audit trail for the loop itself ──────────────────────────────────
    rule('RECENT LEARNING EVENTS (from the audit log)');
    try {
        const raw = await fs.readFile(path.join(VAULT_DIR, 'audit.jsonl'), 'utf8');
        const events = raw
            .split('\n')
            .filter((l) => l.trim())
            .map((l) => {
                try {
                    return JSON.parse(l);
                } catch {
                    return null;
                }
            })
            .filter((e) => e && /^(LEARNING_|DEFECT_|AGENT_STEP_)/.test(String(e.decision)))
            .slice(-15);

        if (events.length === 0) {
            line('  none. If you have just run a turn, this is the thing to worry about:');
            line('  the loop logs on every settle, so silence here means the finaliser');
            line('  never reached #settleTurnContract.');
        }
        for (const e of events) {
            line(`  ${e.timestamp.slice(0, 19).replace('T', ' ')}  ${e.decision}`);
            line(`      ${String(e.rationale).slice(0, 120)}`);
            if (e.metadata?.attributed === false) {
                line(`      NOT attributed: ${e.metadata.attributionGap}`);
            }
        }
    } catch {
        line('  audit.jsonl could not be read.');
    }

    line();
}

main().catch((e) => {
    console.error(`[INSPECT] ${e.message}`);
    process.exit(1);
});
