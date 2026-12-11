/**
 * src/trust/adapters/workspaceAdapter.js
 * ---------------------------------------
 * Evidence Adapter for local Workspace & Local Documents.
 * Transforms raw files, specs, and docs into normalized Canonical Evidence items.
 */

import fs from 'fs/promises';
import path from 'path';
import { createCanonicalEvidence } from '../schemas.js';

export async function adaptFileToEvidence(filePath, options = {}) {
    try {
        const stats = await fs.stat(filePath);
        const content = await fs.readFile(filePath, 'utf8');
        const relativePath = path.relative(process.cwd(), filePath).replace(/\\/g, '/');

        const rawEvidence = {
            id: `ev-file-${Buffer.from(relativePath).toString('hex').substring(0, 12)}`,
            source: 'workspace',
            author: options.author || 'system',
            timestamp: stats.mtime.toISOString(),
            owner: options.owner || 'enterprise-admin',
            classification: options.classification || 'INTERNAL',
            confidence: 1.0,
            content: `[File: ${relativePath}]\n${content.substring(0, 4000)}`,
            metadata: {
                path: relativePath,
                sizeBytes: stats.size,
                extension: path.extname(filePath),
            },
        };

        const result = createCanonicalEvidence(rawEvidence);
        return result.evidence;
    } catch (err) {
        console.error(`[WorkspaceAdapter] Failed to adapt file ${filePath}:`, err.message);
        return null;
    }
}
