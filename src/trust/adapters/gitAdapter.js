/**
 * src/trust/adapters/gitAdapter.js
 * ---------------------------------
 * Evidence Adapter for Git Commits, Diffs, and Releases.
 */

import { createCanonicalEvidence } from '../schemas.js';

export function adaptGitCommitToEvidence(commitObj = {}, options = {}) {
    const rawEvidence = {
        id: `ev-git-${commitObj.hash || Date.now()}`,
        source: 'github',
        author: commitObj.author || 'git-author',
        timestamp: commitObj.date || new Date().toISOString(),
        owner: options.owner || 'engineering-team',
        classification: 'INTERNAL',
        confidence: 0.98,
        content: `[Git Commit ${commitObj.hash || 'HEAD'}] ${commitObj.message || ''}\nFiles Changed: ${(commitObj.files || []).join(', ')}`,
        metadata: {
            hash: commitObj.hash,
            branch: commitObj.branch || 'main',
            filesChanged: commitObj.files || [],
        },
    };

    return createCanonicalEvidence(rawEvidence).evidence;
}
