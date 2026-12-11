/**
 * graph.js
 * --------
 * CAIRN Knowledge Graph — "how things relate."
 *
 * Thin wrapper over db.js entity/relationship tables.
 * Relationships carry full provenance metadata:
 *   - confidence    : how certain this relationship is (0.0–1.0)
 *   - source_episode: the episode that established this relationship
 *   - created/updated: timestamps for explainability
 *
 * Traversal uses recursive CTEs — no external graph library needed.
 *
 * Example usage:
 * await rememberRelation('CAIRN', 'uses', 'SQLite', { fromType: 'project', toType: 'tool' })
 * await traverse('CAIRN', 2)
 *   // → CAIRN → uses → SQLite → contains → FTS5
 */

import { upsertEntity, upsertRelationship, traverseGraph, getEntityByName } from './db.js';

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Records a relationship between two named entities.
 * Auto-creates entities if they don't exist.
 *
 * @param {string} fromName       - Source entity name.
 * @param {string} relation       - Relationship type ('uses', 'contains', 'relates_to', 'owns', etc.)
 * @param {string} toName         - Target entity name.
 * @param {object} [options]
 * @param {string} [options.fromType]       - Entity type for source (default 'concept')
 * @param {string} [options.toType]         - Entity type for target (default 'concept')
 * @param {number} [options.confidence]     - 0.0–1.0, default 1.0
 * @param {string} [options.sourceEpisodeId] - UUID of the episode that established this relation
 * @returns {string} Relationship UUID
 */
export function rememberRelation(fromName, relation, toName, options = {}) {
    if (!fromName || !relation || !toName)
        throw new Error('[Graph] fromName, relation, and toName are all required');

    return upsertRelationship(fromName, relation, toName, options);
}

/**
 * Ensures an entity exists in the graph.
 * @param {string} name
 * @param {string} [type] - 'project' | 'tool' | 'concept' | 'person' | 'system'
 * @returns {string} Entity UUID
 */
export function rememberEntity(name, type = 'concept') {
    return upsertEntity(name, type);
}

/**
 * Traverses the knowledge graph from a named entity up to `depth` hops.
 *
 * @param {string} entityName - Starting entity.
 * @param {number} [depth]    - Max traversal depth, default 2.
 * @returns {object[]} Array of { from_name, relation, to_name, confidence, source_episode, depth }
 */
export function traverse(entityName, depth = 2) {
    return traverseGraph(entityName, depth);
}

/**
 * Returns a human-readable chain string from a traversal result.
 * Useful for prompt injection.
 *
 * @param {object[]} rows - from traverse()
 * @returns {string}
 */
export function formatTraversalForPrompt(rows) {
    if (!rows || rows.length === 0) return '';

    // Group by depth level for readability
    const grouped = {};
    for (const row of rows) {
        if (!grouped[row.depth]) grouped[row.depth] = [];
        grouped[row.depth].push(row);
    }

    const lines = [];
    for (const [depth, rels] of Object.entries(grouped)) {
        const indent = '  '.repeat(parseInt(depth) - 1);
        for (const r of rels) {
            const conf = r.confidence < 1.0 ? ` [confidence: ${(r.confidence * 100).toFixed(0)}%]` : '';
            lines.push(`${indent}${r.from_name} → ${r.relation} → ${r.to_name}${conf}`);
        }
    }

    return lines.join('\n');
}

/**
 * Formats graph context for prompt injection.
 * @param {string} entityName
 * @param {number}   [depth]
 * @returns {string}
 */
export async function getEntityContext(entityName, depth = 2) {
    const entity = getEntityByName(entityName);
    if (!entity) return '';

    const rows = traverse(entityName, depth);
    if (rows.length === 0) return `Entity: ${entityName} (${entity.type}) — no relationships recorded yet.`;

    return `Knowledge Graph for "${entityName}":\n${formatTraversalForPrompt(rows)}`;
}
