/**
 * src/trust/identityEngine.js
 * ----------------------------
 * CAIRN V2 Zero-Trust Identity Engine.
 * Enforces attribute-based access control (ABAC) and role-based access control (RBAC)
 * over evidence, knowledge graph nodes, and reasoning outputs.
 */

import { createIdentityContext } from './schemas.js';

export class IdentityEngine {
    constructor() {
        this.clearanceLevels = {
            UNCLASSIFIED: 1,
            INTERNAL: 2,
            CONFIDENTIAL: 3,
            SECRET: 4,
            TOP_SECRET: 5,
        };
    }

    /**
     * Verifies whether an Identity can view or execute an Evidence item.
     *
     * @param {object} identityInput
     * @param {object} evidenceItem
     * @returns {boolean}
     */
    canAccessEvidence(identityInput, evidenceItem) {
        if (!evidenceItem) return false;
        const identity = createIdentityContext(identityInput);

        const reqClearance = (evidenceItem.classification || 'INTERNAL').toUpperCase();
        const userClearance = (identity.clearance || 'INTERNAL').toUpperCase();

        const reqLevel = this.clearanceLevels[reqClearance] || 2;
        const userLevel = this.clearanceLevels[userClearance] || 2;

        if (userLevel < reqLevel) {
            return false;
        }

        if (identity.projects.includes('*')) {
            return true;
        }

        const itemProject = evidenceItem.owner || evidenceItem.metadata?.project;
        if (itemProject && !identity.projects.includes(itemProject)) {
            return false;
        }

        return true;
    }

    /**
     * Filters an array of Evidence items based on Zero-Trust identity rules.
     * @param {object} identityInput
     * @param {object[]} evidenceList
     * @returns {object[]} Filtered evidence list
     */
    filterEvidenceForIdentity(identityInput, evidenceList = []) {
        return evidenceList.filter((item) => this.canAccessEvidence(identityInput, item));
    }
}

export const defaultIdentityEngine = new IdentityEngine();
