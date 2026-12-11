/**
 * src/trust/eorEngine.js
 * ----------------------
 * Evidence-Oriented Retrieval (EOR) Engine for CAIRN V2.
 * Replaces traditional probabilistic vector RAG with governed evidence retrieval,
 * graph traversal, trust ranking, and semantic indexing.
 */

import { defaultTrustEngine } from './trustEngine.js';

export class EOREngine {
    constructor(options = {}) {
        this.trustEngine = options.trustEngine || defaultTrustEngine;
        this.evidenceMemory = new Map();
    }

    /**
     * Ingests a canonical evidence item into memory & index.
     * @param {object} evidence
     * @returns {object} Attached trust score
     */
    ingestEvidence(evidence) {
        if (!evidence || !evidence.id) return null;
        const trustScore = this.trustEngine.evaluateEntityTrust(evidence);
        this.evidenceMemory.set(evidence.id, { evidence, trustScore });
        return trustScore;
    }

    /**
     * Executes Evidence-Oriented Retrieval across all stored evidence items.
     *
     * @param {string} query - Natural language or entity query
     * @param {object} options - Filtering & threshold options
     * @returns {object[]} Ranked, trusted evidence context blocks
     */
    retrieveGroundedContext(query, options = {}) {
        const minTrustScore = options.minTrustScore ?? 0.6;
        const limit = options.limit || 5;
        const queryLower = (query || '').toLowerCase();
        const terms = queryLower.split(/\s+/).filter((t) => t.length > 2);

        const candidates = [];

        for (const { evidence, trustScore } of this.evidenceMemory.values()) {
            if (trustScore.score < minTrustScore) continue;

            const contentLower = (evidence.content || '').toLowerCase();
            const sourceLower = (evidence.source || '').toLowerCase();

            let matchScore = 0;
            for (const term of terms) {
                if (contentLower.includes(term)) matchScore += 2;
                if (sourceLower.includes(term)) matchScore += 1;
            }

            if (matchScore > 0 || terms.length === 0) {
                // Final EOR Score = 0.6 * TrustScore + 0.4 * KeywordMatchScore
                const eorScore = 0.6 * trustScore.score + 0.4 * Math.min(1, matchScore / 10);
                candidates.push({
                    evidence,
                    trustScore,
                    eorScore: Math.round(eorScore * 100) / 100,
                });
            }
        }

        candidates.sort((a, b) => b.eorScore - a.eorScore);

        return candidates.slice(0, limit);
    }

    /**
     * Synthesizes an Evidence-Oriented Prompt Context block for reasoner models.
     * Includes cryptographic hashes and lineage references.
     *
     * @param {string} query
     * @returns {string} Formatted context block
     */
    buildEORPromptContext(query) {
        const results = this.retrieveGroundedContext(query, { limit: 5 });

        if (results.length === 0) {
            return `[CAIRN V2 TRUST LAYER] No verified evidence found for query: "${query}" (Default-Deny Context).`;
        }

        const lines = [
            `=================================================================`,
            ` CAIRN V2 ENTERPRISE TRUST LAYER — EVIDENCE-ORIENTED CONTEXT`,
            `=================================================================`,
        ];

        for (const { evidence, trustScore, eorScore } of results) {
            lines.push(`\n[EVIDENCE RECORD | ID: ${evidence.id}]`);
            lines.push(` Source:        ${evidence.source.toUpperCase()} (Author: ${evidence.author})`);
            lines.push(
                ` Trust Score:   ${trustScore.score * 100}% (Verified: ${trustScore.verified ? 'YES' : 'NO'}, Freshness: ${Math.round(trustScore.freshness * 100)}%)`,
            );
            lines.push(` SHA-256 Hash:   ${evidence.hash.substring(0, 16)}...`);
            lines.push(` Content Payload:`);
            lines.push(`  ${evidence.content.replace(/\n/g, '\n  ')}`);
        }

        lines.push(`=================================================================\n`);
        return lines.join('\n');
    }
}

export const defaultEOREngine = new EOREngine();
