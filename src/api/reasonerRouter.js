/**
 * src/api/reasonerRouter.js
 * -------------------------
 * CAIRN V2 Enterprise Reasoner API Express Router.
 * Exposes core Trust Operating System endpoints:
 * POST /api/v2/reason   — Grounded reasoning with full provenance lineage
 * GET  /api/v2/evidence — Inspect normalized evidence
 * GET  /api/v2/trust    — Evaluate trust scores
 * POST /api/v2/policy   — Validate action against policies
 * GET  /api/v2/decision — Audit immutable decision ledger
 */

import express from 'express';
import { defaultEOREngine } from '../trust/eorEngine.js';
import { defaultTrustEngine } from '../trust/trustEngine.js';
import { defaultDecisionLedger } from '../trust/decisionLedger.js';
import { defaultConnectorManager } from '../trust/connectorManager.js';
import { enforcePillarContract } from '../contracts/pillarContracts.js';

export const reasonerRouter = express.Router();

// ── CONNECTORS MANAGEMENT REST API ──────────────────────────────────────────

// GET /api/v2/connectors
reasonerRouter.get('/connectors', async (req, res) => {
    try {
        const connectors = await defaultConnectorManager.listConnectors();
        res.json({ success: true, count: connectors.length, connectors });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/v2/connectors
reasonerRouter.post('/connectors', async (req, res) => {
    try {
        const connector = await defaultConnectorManager.upsertConnector(req.body);
        res.json({ success: true, connector });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// DELETE /api/v2/connectors/:id
reasonerRouter.delete('/connectors/:id', async (req, res) => {
    try {
        const deleted = await defaultConnectorManager.deleteConnector(req.params.id);
        res.json({ success: true, deleted });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/v2/connectors/:id/test
reasonerRouter.post('/connectors/:id/test', async (req, res) => {
    try {
        const testResult = await defaultConnectorManager.testConnection(req.params.id);
        res.json({ success: true, connectorId: req.params.id, ...testResult });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/v2/connectors/:id/sync
reasonerRouter.post('/connectors/:id/sync', async (req, res) => {
    try {
        const syncResult = await defaultConnectorManager.syncConnectorEvidence(req.params.id);
        res.json({ success: true, connectorId: req.params.id, ...syncResult });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/v2/reason
reasonerRouter.post('/reason', async (req, res) => {
    try {
        const { query, identity, options } = req.body || {};
        if (!query) {
            return res.status(400).json({ error: 'Field "query" is required for /reason.' });
        }

        // 1. Evidence-Oriented Retrieval
        const evidenceContext = defaultEOREngine.retrieveGroundedContext(query, options);

        // 2. Synthesize Lineage & Provenance Chain
        const provenanceChain = evidenceContext.map((item) => ({
            evidenceId: item.evidence.id,
            source: item.evidence.source,
            trustScore: item.trustScore.score,
            hash: item.evidence.hash,
            verified: item.trustScore.verified,
        }));

        // 3. Overall Trust Score calculation for the query
        const avgTrust =
            evidenceContext.length > 0
                ? Math.round(
                      (evidenceContext.reduce((acc, c) => acc + c.trustScore.score, 0) /
                          evidenceContext.length) *
                          100,
                  ) / 100
                : 1.0;

        // 4. Record to Immutable Decision Ledger
        const record = defaultDecisionLedger.recordDecision({
            decision: `Reasoning execution for query: "${query.substring(0, 80)}"`,
            reasoning: `Grounded across ${evidenceContext.length} verified evidence items.`,
            evidenceIds: provenanceChain.map((p) => p.evidenceId),
            trustScore: avgTrust,
            outcome: 'EXECUTED',
        });

        // 5. Pillar contract — CAIRN is BLOCKING (E2)
        //
        // This reported `contractCompliant: false` in a 200 response and carried on.
        // A caller reading `success: true` has already been told the answer is good;
        // a boolean further down the body is not a refusal, and nothing consuming
        // this endpoint was checking it. If the CAIRN record for this reasoning turn
        // is malformed, the trust plane cannot state what it concluded — so it says
        // so with a status code rather than a field.
        const contractCheck = enforcePillarContract(
            'cairn',
            { toolName: 'reasoner', approved: true },
            { throwOnBlock: false },
        );
        if (contractCheck.blocked) {
            return res.status(422).json({
                success: false,
                error: contractCheck.disclosure,
                contractCompliant: false,
            });
        }

        return res.json({
            success: true,
            query,
            reasoningOutput: `[CAIRN V2 TRUST PLANE] Query analysed across ${evidenceContext.length} verified evidence items. Trust Score: ${avgTrust * 100}%.`,
            overallTrustScore: avgTrust,
            provenanceChain,
            decisionRecordId: record.id,
            contractCompliant: contractCheck.valid,
            timestamp: new Date().toISOString(),
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// GET /api/v2/evidence
reasonerRouter.get('/evidence', (req, res) => {
    const query = req.query.q || '';
    const results = defaultEOREngine.retrieveGroundedContext(query, { limit: 20 });
    res.json({ count: results.length, evidence: results });
});

// GET /api/v2/trust
reasonerRouter.get('/trust', (req, res) => {
    const entityId = req.query.entityId || 'system';
    const score = defaultTrustEngine.evaluateEntityTrust({ id: entityId, source: 'workspace' });
    res.json({ entityId, trustScore: score });
});

// GET /api/v2/decision
reasonerRouter.get('/decision', (req, res) => {
    const query = req.query.q || '';
    const decisions = defaultDecisionLedger.listDecisions({ query });
    res.json({ count: decisions.length, decisions });
});
