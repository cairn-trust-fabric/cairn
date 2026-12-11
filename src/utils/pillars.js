/**
 * Standardized Enterprise Pillar normalization utility.
 * Maps legacy role names (coder, executor, researcher, checker, planner)
 * to official Enterprise Pillars (FORGE, PATH, BEACON, COMPASS, ATLAS, CAIRN).
 */
export function normalizeAgentToPillar(role) {
    if (!role) return 'FORGE';
    const r = String(role).toLowerCase().trim();
    if (r === 'coder' || r === 'executor' || r === 'forge' || r === 'coding' || r === 'os') return 'FORGE';
    if (r === 'planner' || r === 'path' || r === 'workflow' || r === 'routing') return 'PATH';
    if (r === 'beacon' || r === 'chat' || r === 'general' || r === 'messenger' || r === 'assistant')
        return 'BEACON';
    if (
        r === 'compass' ||
        r === 'checker' ||
        r === 'reviewer' ||
        r === 'evaluator' ||
        r === 'reasoning' ||
        r === 'audit'
    )
        return 'COMPASS';
    if (r === 'atlas' || r === 'researcher' || r === 'rag' || r === 'memory' || r === 'knowledge')
        return 'ATLAS';
    if (r === 'cairn' || r === 'security' || r === 'gate') return 'CAIRN';
    return r.toUpperCase();
}
