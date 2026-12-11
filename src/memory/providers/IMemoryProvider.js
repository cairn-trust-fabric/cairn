/**
 * IMemoryProvider.js
 * ------------------
 * CAIRN Memory Fabric — pluggable provider interface.
 *
 * Define this interface to allow future providers:
 * HybridMemory   — default (SQLite + Markdown, all four layers)
 * SQLiteMemory   — SQLite only (no Markdown files written)
 * MarkdownMemory — Markdown vault only (no SQLite)
 * EnterpriseMemory
 * AzureMemory
 * PostgresMemory
 *
 * Usage:
 * import { IMemoryProvider } from './IMemoryProvider.js';
 * class MyProvider extends IMemoryProvider { ... }
 */

export class IMemoryProvider {
    /**
     * Returns a prompt-ready context string assembled from memory layers
     * relevant to the given messages.
     *
     * @param {object[]} messages     - Conversation history (role/content pairs).
     * @param {object}   [lensProfile] - Optional pre-computed lens profile. If omitted,
     * the provider should derive one from messages.
     * @returns {Promise<string>}
     */
    async getContext(messages, lensProfile = null) {
        throw new Error('IMemoryProvider.getContext() must be implemented');
    }

    /**
     * Records a memory action (episode, knowledge note, entity, relationship, etc.)
     *
     * @param {string} action - One of: 'append' | 'record_episode' | 'upsert_knowledge' |
     *                          'remember_entity' | 'relate' | 'clear'
     * @param {*} data   - Action-specific payload.
     * @returns {Promise<string>} Human-readable confirmation message.
     */
    async record(action, data) {
        throw new Error('IMemoryProvider.record() must be implemented');
    }

    /**
     * Searches memory and returns matching items.
     *
     * @param {string} query
     * @param {object} [filters] - Provider-specific filter options.
     * @returns {Promise<object[]>}
     */
    async search(query, filters = {}) {
        throw new Error('IMemoryProvider.search() must be implemented');
    }
}
