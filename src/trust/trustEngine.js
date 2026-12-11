/**
 * src/trust/trustEngine.js
 * -------------------------
 * CAIRN V2 Trust Engine & Provenance Subsystem.
 * Calculates, ranks, and audits trust scores for Evidence, Knowledge, and Decisions.
 */

import { createHash } from 'node:crypto';
import { createTrustScore, createCanonicalEvidence } from './schemas.js';

export class TrustEngine {
    constructor() {
        this.trustCache = new Map();
        this.sourceReputations = new Map([
            ['github', 0.95],
            ['jira', 0.9],
            ['confluence', 0.88],
            ['sharepoint', 0.85],
            ['workspace', 0.92],
            ['manual_input', 0.7],
            ['web_scrape', 0.5],
        ]);
    }

    /**
     * Calculates trust score for a canonical Evidence or Knowledge item.
     * @param {object} entity
     * @param {object} options
     * @returns {object} TrustScore
     */
    evaluateEntityTrust(entity, options = {}) {
        if (!entity) {
            return createTrustScore({
                entityId: 'null',
                verified: false,
                freshness: 0,
                sourceReputation: 0,
                policyAlignment: 0,
            });
        }

        const entityId = entity.id || 'unknown';
        const source = (entity.source || 'workspace').toLowerCase();

        // 1. Check Hash / Verification
        let verified = true;
        if (entity.content && entity.hash) {
            const contentStr =
                typeof entity.content === 'object' ? JSON.stringify(entity.content) : String(entity.content);
            const computedHash = createHash('sha256').update(contentStr).digest('hex');
            verified = computedHash === entity.hash;
        }

        // 2. Freshness Decay calculation (exponential decay over time)
        const timestamp = entity.timestamp || entity.updated || new Date().toISOString();
        const ageMs = Date.now() - new Date(timestamp).getTime();
        const ageDays = Math.max(0, ageMs / (1000 * 60 * 60 * 24));
        // Half-life of 90 days for technical evidence
        const freshness = Math.max(0.1, Math.exp(-0.0077 * ageDays));

        // 3. Source Reputation
        const sourceReputation = this.sourceReputations.get(source) ?? 0.75;

        // 4. Policy Alignment
        const policyAlignment = typeof options.policyAlignment === 'number' ? options.policyAlignment : 1.0;

        // 5. Conflict Count
        const conflictCount = options.conflictCount || 0;

        const trustScore = createTrustScore({
            entityId,
            verified,
            freshness,
            sourceReputation,
            policyAlignment,
            conflictCount,
        });

        this.trustCache.set(entityId, trustScore);
        return trustScore;
    }

    /**
     * Ranks an array of Evidence items by Trust Score descending.
     * @param {object[]} evidenceList
     * @returns {object[]} Ranks with attached trust scores
     */
    rankEvidenceByTrust(evidenceList = []) {
        return evidenceList
            .map((item) => {
                const norm = createCanonicalEvidence(item).evidence || item;
                const score = this.evaluateEntityTrust(norm);
                return {
                    evidence: norm,
                    trustScore: score,
                };
            })
            .sort((a, b) => b.trustScore.score - a.trustScore.score);
    }
}

export const defaultTrustEngine = new TrustEngine();
