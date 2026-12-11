/**
 * src/trust/decisionLedger.js
 * ----------------------------
 * An in-memory archive of reasoning results for the /api/v2 surface.
 *
 * ── WHAT THIS HEADER USED TO SAY, AND WHY IT WAS CORRECTED (2026-08-20) ─────
 *
 * It described this file as the "CAIRN V2 Immutable Decision Ledger (ARCHIVE)",
 * recording every reasoning result, tool execution, policy approval and
 * autonomous action "into an append-only, cryptographically hashed decision
 * trail".
 *
 * Read the code below. It is a JavaScript array and a Map. The records carry a
 * `hash` field computed from their own content and the current time, which
 * chains to nothing and verifies nothing; `verifyChain()` has never heard of
 * them; and the whole archive is discarded when the process exits. It is neither
 * immutable, nor append-only in any sense that survives a restart, nor a chain.
 *
 * No individual sentence there was invented maliciously — the file was written
 * alongside a real hash-chained ledger and inherited its vocabulary. That is
 * exactly the pattern `docs/CLAIMS.md` exists to catch, and it was still sitting
 * here after the register had caught it twice elsewhere.
 *
 * ── WHERE THE REAL LEDGER IS ────────────────────────────────────────────────
 *
 * `src/trust/ledgerStore.js` — SHA-256 chained over SQLite, verified by
 * `verifyChain()`, checkpointed, and exported by the compliance evidence bundle.
 * Anything that must survive a restart or be shown to an auditor goes there.
 *
 * `src/trust/idr.js` (§29 Phase 4) writes decision records to that store, and
 * treats reading one back by identifier as an acceptance criterion rather than
 * an assumption.
 *
 * ── WHY THIS FILE STILL EXISTS ──────────────────────────────────────────────
 *
 * `src/api/reasonerRouter.js` imports it, and it is a per-process cache of
 * reasoning results rather than a governance record — a legitimate thing to have,
 * under an accurate name. Retiring it is tracked as an open item in the handover
 * STATE block; correcting what it claims about itself was not worth waiting for
 * that.
 *
 * NOTE for anything built on top of this: `createDecisionRecord` in schemas.js
 * defaults `confidence` and `trustScore` to `1.0`. A confidence nobody computed
 * is fabricated precision on a governance artefact, and §29.3 forbids it. Do not
 * carry those fields onto any new surface.
 */

import { createDecisionRecord } from './schemas.js';

export class DecisionLedger {
    constructor() {
        this.records = [];
        this.recordsById = new Map();
    }

    /**
     * Appends a new immutable decision record.
     * @param {object} decisionInput
     * @returns {object} DecisionRecord
     */
    recordDecision(decisionInput) {
        const { valid, record, errors } = createDecisionRecord(decisionInput);
        if (!valid) {
            throw new Error(`[DecisionLedger] Invalid decision payload: ${errors.join(', ')}`);
        }

        this.records.push(record);
        this.recordsById.set(record.id, record);
        return record;
    }

    /**
     * Retrieves a decision record by ID.
     * @param {string} id
     * @returns {object|null}
     */
    getDecision(id) {
        return this.recordsById.get(id) || null;
    }

    /**
     * Searches decision records by keyword or outcome.
     * @param {object} filter
     * @returns {object[]}
     */
    listDecisions(filter = {}) {
        return this.records.filter((r) => {
            if (filter.outcome && r.outcome !== filter.outcome) return false;
            if (filter.query && !r.decision.toLowerCase().includes(filter.query.toLowerCase())) return false;
            return true;
        });
    }
}

export const defaultDecisionLedger = new DecisionLedger();
