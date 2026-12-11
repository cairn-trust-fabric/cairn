/**
 * HybridMemory.js
 * ---------------
 * CAIRN Memory Fabric — default multi-layer provider.
 * Implements IMemoryProvider by coordinating all four memory layers
 * through the Memory Lens.
 *
 * Prompt assembly order (when layer is enabled by lens profile):
 *   1. Core Identity   (owner.md — immutable, always injected when identity=true)
 *   2. Working Memory  (in-process structured state)
 *   3. Episodic Memory (FTS5 + scored episodes)
 *   4. Semantic Memory (knowledge vault FTS5)
 *   5. Graph Context   (entity relationship traversal)
 *   6. Vector Search   (optional fallback when episodes returns nothing)
 *
 * Future providers (stub comments):
 * SQLiteMemory   — SQLite layers only, no Markdown file writes
 * MarkdownMemory — Markdown vault only, no SQLite
 * EnterpriseMemory / AzureMemory / PostgresMemory — swappable backends
 */

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR, OWNER_NAME } from '../../../config/index.js';
import { IMemoryProvider } from './IMemoryProvider.js';
import { resolveLens } from '../lens.js';
import { getWorkingContext } from '../working.js';
import { searchEpisodes, getRecent, formatEpisodesForPrompt, recordEpisode } from '../episodic.js';
import { searchKnowledge, upsertKnowledgeNote, formatKnowledgeForPrompt } from '../semantic.js';
import { getEntityContext, rememberRelation, rememberEntity } from '../graph.js';
import { searchRagMemory } from '../rag.js'; // optional vector fallback

// ── Helpers ───────────────────────────────────────────────────────────────────

let _coreIdentityCache = null;

async function getCoreIdentity() {
    if (_coreIdentityCache) return _coreIdentityCache;
    try {
        const safeName = (OWNER_NAME || 'user').replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
        const memPath = path.join(VAULT_DIR, `${safeName}.md`);
        const content = await fs.readFile(memPath, 'utf8');
        _coreIdentityCache = content ? `<CORE_IDENTITY>\n${content}\n</CORE_IDENTITY>` : '';
        return _coreIdentityCache;
    } catch {
        return '';
    }
}

function getLastUserMessage(messages) {
    if (!messages || messages.length === 0) return '';
    return [...messages].reverse().find((m) => m.role === 'user')?.content || '';
}

/** Extracts named entity mentions from the last user message (heuristic). */
function extractMentionedEntities(text) {
    // Match capitalised words/phrases that look like proper nouns or project names
    const matches = text.match(/\b([A-Z][A-Za-z0-9]+(?:\s[A-Z][A-Za-z0-9]+)*)\b/g) || [];
    return [...new Set(matches)].filter((e) => e.length > 2).slice(0, 5);
}

import {
    validatePillarContract,
    logPillarContractAudit,
    noteAdvisoryViolation,
} from '../../contracts/pillarContracts.js';

// ── HybridMemory ──────────────────────────────────────────────────────────────

export class HybridMemory extends IMemoryProvider {
    /**
     * Assembles a prompt-ready context string using the Memory Lens to
     * select only the relevant layers for this message.
     *
     * @param {object[]} messages
     * @param {object}   [precomputedProfile] - Skip Lens classification if already done.
     * @returns {Promise<string>}
     */
    async getContext(messages = [], precomputedProfile = null) {
        const lastMessage = getLastUserMessage(messages);
        const { intent, profile } = precomputedProfile
            ? { intent: 'precomputed', profile: precomputedProfile }
            : resolveLens(lastMessage);

        const atlasPayload = {
            query: lastMessage || 'memory_query',
            vectorMatches: {},
            memoryFacts: {},
        };
        const atlasValidation = validatePillarContract('atlas', atlasPayload);
        await logPillarContractAudit(null, 'ATLAS', atlasPayload, atlasValidation, 'hybrid-memory');
        // Queued rather than returned: this provider hands back memory context, not
        // a reply. Without this the ATLAS half of "advisory means surfaced" was
        // false. E3 / §88.2.
        if (!atlasValidation.valid) noteAdvisoryViolation('atlas', atlasValidation.errors);

        console.log(`[HybridMemory] Lens intent: ${intent}`);

        const parts = [];

        // ── Layer 1: Core Identity ────────────────────────────────────────────
        if (profile.identity) {
            const identity = await getCoreIdentity();
            if (identity) parts.push(identity);
        }

        // ── Layer 2: Working Memory ───────────────────────────────────────────
        if (profile.working) {
            const working = getWorkingContext();
            if (working) parts.push(working);
        }

        // ── Layer 3: Episodic Memory ──────────────────────────────────────────
        if (profile.episodes && lastMessage) {
            // reinforce: false -- automatic recall runs on every turn and must not
            // feed the frequency term it is ranked by. See searchEpisodes.
            const episodes = await searchEpisodes(lastMessage, {
                topK: 5,
                minScore: 0.3,
                reinforce: false,
            });
            const episodeStr = formatEpisodesForPrompt(episodes);
            if (episodeStr) {
                parts.push(`<RELEVANT_EPISODES>\n${episodeStr}\n</RELEVANT_EPISODES>`);
            }
        }

        // ── Layer 4: Semantic Memory ──────────────────────────────────────────
        let knowledgeLayers = 0;
        if (profile.knowledge && lastMessage) {
            const notes = await searchKnowledge(lastMessage, { limit: 3 });
            const noteStr = formatKnowledgeForPrompt(notes);
            if (noteStr) {
                parts.push(`<KNOWLEDGE_VAULT>\n${noteStr}\n</KNOWLEDGE_VAULT>`);
                knowledgeLayers = 1;
            }
        }

        // ── Layer 5: Knowledge Graph ──────────────────────────────────────────
        if (profile.graph && lastMessage) {
            const entities = extractMentionedEntities(lastMessage);
            const graphParts = [];
            for (const entity of entities.slice(0, 3)) {
                const ctx = await getEntityContext(entity, 2);
                if (ctx) graphParts.push(ctx);
            }
            if (graphParts.length > 0) {
                parts.push(`<KNOWLEDGE_GRAPH>\n${graphParts.join('\n\n')}\n</KNOWLEDGE_GRAPH>`);
            }
        }

        // ── Layer 6: Vector Search (optional fallback) ────────────────────────
        // Only invoke vectors if other layers returned little content. A
        // knowledge note does not count: it is derived from episodes, and since
        // the recall lens reads notes (2.10.15) counting it would switch off
        // vector recall of the raw text because a summary of it was found.
        // Recall is the only lens with vectors, so this keeps its behaviour.
        if (profile.vectors && lastMessage && parts.length - knowledgeLayers < 2) {
            try {
                const ragResults = await searchRagMemory(lastMessage, 3);
                if (ragResults && ragResults.length > 0) {
                    const ragText = ragResults
                        .map((r) => `[${r.timestamp?.slice(0, 10)}] ${r.text}`)
                        .join('\n');
                    parts.push(`<VECTOR_MEMORY>\n${ragText}\n</VECTOR_MEMORY>`);
                }
            } catch (e) {
                // H-9: was `catch {}`. The vector layer depends on an embedding
                // model (nomic-embed-text) that may simply not be installed. That
                // is a legitimate degraded mode — recall continues via FTS5 — but
                // it must be visible: silently returning no vector context looks
                // exactly like "nothing relevant was found", so a missing model
                // could degrade recall indefinitely without anyone noticing.
                console.warn(
                    `[MEMORY] Vector recall unavailable, continuing with FTS5 layers only: ${e.message}`,
                );
            }
        }

        return parts.join('\n\n');
    }

    /**
     * Records a memory action.
     *
     * Supported actions:
     *   'append'           — record a simple episode (backward compat with old manage_memory)
     *   'record_episode'   — full episode with metadata
     *   'upsert_knowledge' — create/update a knowledge note
     *   'remember_entity'  — add an entity to the graph
     *   'relate'           — add a relationship to the graph
     *   'read'             — returns recent episodes as a string
     *   'search'           — FTS search (alias for read)
     *   'clear'            — no-op (data is never bulk-deleted in the Fabric)
     *
     * @param {string} action
     * @param {*} data
     * @returns {Promise<string>}
     */
    async record(action, data) {
        switch (action) {
            // ── Backward compatibility ─────────────────────────────────────
            case 'append': {
                const fact = typeof data === 'string' ? data : data?.fact || JSON.stringify(data);
                const id = await recordEpisode({ summary: fact, importance: 5 });
                return `Episode recorded (id: ${id}): ${fact}`;
            }

            // ── New actions ────────────────────────────────────────────────
            case 'record_episode': {
                const id = await recordEpisode(data);
                return `Episode recorded (id: ${id})`;
            }
            case 'upsert_knowledge': {
                const { category, title, content, tags, project } = data;
                const id = await upsertKnowledgeNote(category, title, content, { tags, project });
                return `Knowledge note upserted (id: ${id}): [${category}] ${title}`;
            }
            case 'remember_entity': {
                const { name, type } = data;
                const id = rememberEntity(name, type);
                return `Entity remembered (id: ${id}): ${name} [${type}]`;
            }
            case 'relate': {
                const { from: fromName, relation, to: toName, confidence, sourceEpisodeId } = data;
                const id = rememberRelation(fromName, relation, toName, { confidence, sourceEpisodeId });
                return `Relationship recorded (id: ${id}): ${fromName} → ${relation} → ${toName}`;
            }
            case 'read':
            case 'search': {
                const recent = await getRecent(10);
                if (!recent || recent.length === 0) return 'No episodes recorded yet.';
                return formatEpisodesForPrompt(recent);
            }
            case 'clear': {
                return 'Memory is never bulk-deleted in the Memory Fabric. Use archive or project-scoped queries instead.';
            }
            default:
                return `Unknown memory action: "${action}"`;
        }
    }

    /**
     * Direct search across memory layers.
     * @param {string} query
     * @param {object} filters
     * @returns {Promise<object[]>}
     */
    async search(query, filters = {}) {
        const [episodes, knowledge] = await Promise.all([
            searchEpisodes(query, { topK: 5, ...filters }),
            searchKnowledge(query, { limit: 5 }),
        ]);
        return { episodes, knowledge };
    }
}

// Export a singleton instance for use by index.js
export const hybridMemory = new HybridMemory();
