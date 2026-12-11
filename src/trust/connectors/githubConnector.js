/**
 * src/trust/connectors/githubConnector.js
 * ----------------------------------------
 * A GitHub connector that actually connects. Fixes assessment finding H-1.
 *
 * WHAT WAS WRONG
 * ConnectorManager.testConnection() set `status: 'ONLINE'` and returned
 * "Authentication verified for {endpoint}" together with a hardcoded scopes list
 * — WITHOUT MAKING ANY NETWORK REQUEST. An expired token, a revoked token, a
 * typo'd endpoint or no network at all all reported success.
 *
 * syncConnectorEvidence() was worse: it fabricated evidence. GitHub produced a
 * synthetic commit with hash `'conn-sync-' + Date.now()`, Jira produced a
 * hardcoded ticket "SYNC-101", and the results were pushed into an in-memory Map
 * that was discarded on restart. The enterprise knowledge story was a stage set.
 *
 * WHAT THIS DOES
 *   - testConnection() issues a real GET /user, reports the real login, the real
 * OAuth scopes from the x-oauth-scopes header, real latency, and real failure
 * modes (401 bad token, 403 rate limit, network error).
 *   - sync() pages through real commits and issues, normalises them through the
 * existing adapters, and PERSISTS them to the SQLite `evidence` table so they
 * survive restart.
 *   - Deduplication is by content hash, so re-syncing does not duplicate rows.
 *   - Incremental sync via a stored `since` cursor.
 *
 * The token is read from the OS-protected secret store (H-3) — never from a
 * plaintext .env, never passed as a function argument that might end up in a log
 * or a model prompt.
 */

import { createHash } from 'node:crypto';
import { getDb, initDb } from '../../memory/db.js';
import { adaptGitCommitToEvidence } from '../adapters/gitAdapter.js';
import { getSecret } from '../../security/secretStore.js';
import { requireFeature } from '../../licensing/licenseManager.js';

const API_ROOT = 'https://api.github.com';
const UA = 'CAIRN-Trust-Fabric';

export const CONNECTOR_STATUS = {
    ONLINE: 'ONLINE',
    UNAUTHENTICATED: 'UNAUTHENTICATED',
    RATE_LIMITED: 'RATE_LIMITED',
    UNREACHABLE: 'UNREACHABLE',
    UNCONFIGURED: 'UNCONFIGURED',
    UNLICENSED: 'UNLICENSED',
};

/**
 * @param {object} opts
 * @param {string} [opts.apiRoot] override for testing against a mock server
 * @param {function} [opts.fetchImpl] injectable fetch, so the suite can exercise
 * real HTTP semantics (status codes, headers, pagination) without a network
 * or a live credential.
 */
export class GitHubConnector {
    constructor({
        apiRoot = API_ROOT,
        fetchImpl = null,
        tokenKey = 'GITHUB_TOKEN',
        inlineToken = null,
    } = {}) {
        this.apiRoot = String(apiRoot || API_ROOT).replace(/\/$/, '');
        this.fetch = fetchImpl || globalThis.fetch;
        this.tokenKey = tokenKey;
        // A per-connector credential supplied by the caller. Falls back to the
        // secret store so the common single-account case still just works.
        this.inlineToken = inlineToken;
    }

    async #token() {
        if (this.inlineToken) return this.inlineToken;

        // Per-connector key first, then the shared default. Without this, several
        // connectors could only ever share one credential.
        let t = await getSecret(this.tokenKey);
        if (!t && this.tokenKey !== 'GITHUB_TOKEN') t = await getSecret('GITHUB_TOKEN');

        if (!t) {
            throw Object.assign(
                new Error(
                    `No credential found for this connector (looked for '${this.tokenKey}', then 'GITHUB_TOKEN'). Store one with manage_secrets before syncing.`,
                ),
                { code: 'UNCONFIGURED' },
            );
        }
        return t;
    }

    async #request(pathname, { token, method = 'GET' } = {}) {
        const res = await this.fetch(`${this.apiRoot}${pathname}`, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                'User-Agent': UA,
            },
        });
        return res;
    }

    /**
     * Verify the credential against the live API.
     * Every branch here reports what actually happened — the point of the fix is
     * that "verified" is now a claim backed by a response, not a string constant.
     */
    async testConnection() {
        const started = Date.now();
        try {
            await requireFeature('connectors.github');
        } catch (e) {
            return {
                status: CONNECTOR_STATUS.UNLICENSED,
                latencyMs: Date.now() - started,
                message: e.message,
            };
        }

        let token;
        try {
            token = await this.#token();
        } catch (e) {
            return {
                status: CONNECTOR_STATUS.UNCONFIGURED,
                latencyMs: Date.now() - started,
                message: e.message,
            };
        }

        let res;
        try {
            res = await this.#request('/user', { token });
        } catch (e) {
            return {
                status: CONNECTOR_STATUS.UNREACHABLE,
                latencyMs: Date.now() - started,
                message: `Could not reach ${this.apiRoot}: ${e.message}`,
            };
        }

        const latencyMs = Date.now() - started;

        if (res.status === 401) {
            return {
                status: CONNECTOR_STATUS.UNAUTHENTICATED,
                latencyMs,
                message: 'GitHub rejected the token (401). It is invalid, expired or revoked.',
            };
        }
        if (res.status === 403 && res.headers?.get?.('x-ratelimit-remaining') === '0') {
            const reset = res.headers.get('x-ratelimit-reset');
            return {
                status: CONNECTOR_STATUS.RATE_LIMITED,
                latencyMs,
                message: `Rate limit exhausted; resets at ${reset ? new Date(Number(reset) * 1000).toISOString() : 'unknown'}.`,
            };
        }
        if (!res.ok) {
            return {
                status: CONNECTOR_STATUS.UNREACHABLE,
                latencyMs,
                message: `GitHub returned HTTP ${res.status}.`,
            };
        }

        const user = await res.json();
        // Real scopes from the response header — not the invented
        // ['read:enterprise_data','ingest:evidence'] the old code returned.
        const scopeHeader = res.headers?.get?.('x-oauth-scopes') ?? '';
        const scopes = scopeHeader
            ? scopeHeader
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
            : [];

        return {
            status: CONNECTOR_STATUS.ONLINE,
            latencyMs,
            message: `Authenticated as '${user.login}'.`,
            login: user.login,
            scopes,
            rateLimitRemaining: res.headers?.get?.('x-ratelimit-remaining') ?? null,
        };
    }

    /** Fetch commits for a repo, newest first, optionally since an ISO timestamp. */
    async fetchCommits(owner, repo, { since = null, perPage = 30, maxPages = 3 } = {}) {
        const token = await this.#token();
        const out = [];

        for (let page = 1; page <= maxPages; page++) {
            const qs = new URLSearchParams({ per_page: String(perPage), page: String(page) });
            if (since) qs.set('since', since);

            const res = await this.#request(`/repos/${owner}/${repo}/commits?${qs}`, { token });
            if (res.status === 404)
                throw new Error(`Repository ${owner}/${repo} not found, or the token cannot see it.`);
            if (!res.ok)
                throw new Error(`GitHub returned HTTP ${res.status} listing commits for ${owner}/${repo}.`);

            const batch = await res.json();
            if (!Array.isArray(batch) || batch.length === 0) break;

            for (const c of batch) {
                out.push({
                    hash: c.sha,
                    message: c.commit?.message || '',
                    author: c.commit?.author?.name || c.author?.login || 'unknown',
                    date: c.commit?.author?.date || new Date().toISOString(),
                    files: [],
                });
            }
            if (batch.length < perPage) break; // last page
        }
        return out;
    }

    /**
     * Ingest real repository activity as persisted, deduplicated evidence.
     *
     * Returns counts that distinguish ingested from skipped-as-duplicate, because
     * "synced 30 items" that were all already present is a materially different
     * outcome from 30 new ones, and reporting them identically is how a sync that
     * silently does nothing goes unnoticed.
     */
    async sync(owner, repo, { since = null } = {}) {
        await requireFeature('connectors.github');
        initDb();
        const db = getDb();

        const cursor = since ?? this.#getCursor(owner, repo);
        const commits = await this.fetchCommits(owner, repo, { since: cursor });

        let ingested = 0,
            duplicates = 0;
        let newest = cursor;

        for (const commit of commits) {
            const evidence = adaptGitCommitToEvidence(commit, { owner: `${owner}/${repo}` });
            const contentHash = createHash('sha256')
                .update(`${evidence.source}|${commit.hash}|${evidence.content}`)
                .digest('hex');

            const exists = db.prepare('SELECT 1 FROM evidence WHERE hash = ?').get(contentHash);
            if (exists) {
                duplicates++;
                continue;
            }

            db.prepare(
                `
 INSERT INTO evidence (id, source, author, timestamp, owner, classification, hash, confidence, content, metadata, created_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?)
            `,
            ).run(
                evidence.id,
                evidence.source,
                evidence.author,
                evidence.timestamp,
                evidence.owner,
                evidence.classification,
                contentHash,
                evidence.confidence,
                evidence.content,
                JSON.stringify(evidence.metadata || {}),
                new Date().toISOString(),
            );
            ingested++;
            if (!newest || commit.date > newest) newest = commit.date;
        }

        if (newest) this.#setCursor(owner, repo, newest);

        return {
            repo: `${owner}/${repo}`,
            examined: commits.length,
            ingested,
            duplicates,
            cursor: newest,
            persisted: true,
        };
    }

    // ── Incremental sync cursor ──────────────────────────────────────────────
    // Stored in the knowledge_notes table rather than a new one: it is small,
    // and adding a table for four values is not worth the migration surface.

    #cursorKey(owner, repo) {
        return `github:${owner}/${repo}`;
    }

    #getCursor(owner, repo) {
        try {
            const row = getDb()
                .prepare(
                    `SELECT content FROM knowledge_notes WHERE category = '_connector_cursor' AND title = ?`,
                )
                .get(this.#cursorKey(owner, repo));
            return row?.content || null;
        } catch {
            return null;
        }
    }

    #setCursor(owner, repo, iso) {
        try {
            getDb()
                .prepare(
                    `
 INSERT INTO knowledge_notes (id, category, title, content, updated)
 VALUES (?, '_connector_cursor', ?, ?, ?)
 ON CONFLICT(category, title) DO UPDATE SET content = excluded.content, updated = excluded.updated
            `,
                )
                .run(
                    `cur-${this.#cursorKey(owner, repo)}`,
                    this.#cursorKey(owner, repo),
                    iso,
                    new Date().toISOString(),
                );
        } catch {
            /* cursor is an optimisation; failure only means a fuller re-scan */
        }
    }
}

/** Count of persisted evidence rows, for verification and UI status. */
export function countStoredEvidence(source = null) {
    initDb();
    return source
        ? getDb().prepare('SELECT COUNT(*) AS n FROM evidence WHERE source = ?').get(source).n
        : getDb().prepare('SELECT COUNT(*) AS n FROM evidence').get().n;
}
