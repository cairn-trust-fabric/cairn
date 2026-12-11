/**
 * src/trust/connectorManager.js
 * ------------------------------
 * CAIRN V2 Enterprise Connector Manager (FORGE / ATLAS Integration).
 * Handles persistent storage, authentication verification, health testing,
 * endpoint self-discovery, and evidence ingestion triggers for enterprise systems:
 *   - GitHub / GitLab (OAuth2 / PAT)
 *   - Atlassian Jira (API Token / Basic)
 *   - Atlassian Confluence (API Token)
 *   - Microsoft SharePoint / Azure AD (Client Credentials / Certs)
 *   - ServiceNow (OAuth2 / Basic)
 *   - Local Workspace (FileSystem Glob)
 *   - Custom MCP / REST API / GraphQL / Webhook Servers
 */

import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';
import { defaultEOREngine } from './eorEngine.js';
import { adaptGitCommitToEvidence } from './adapters/gitAdapter.js';
import { adaptJiraTicketToEvidence } from './adapters/jiraAdapter.js';
import { adaptFileToEvidence } from './adapters/workspaceAdapter.js';

const execAsync = promisify(exec);
const DEFAULT_STORAGE_PATH = path.join(VAULT_DIR, 'connectors.json');

export class ConnectorManager {
    constructor(options = {}) {
        this.storagePath = options.storagePath || DEFAULT_STORAGE_PATH;
        this.connectors = new Map();
        this.loaded = false;
    }

    /** Loads connectors from vault/connectors.json or custom storagePath */
    async loadConnectors() {
        try {
            const dir = path.dirname(this.storagePath);
            await fs.mkdir(dir, { recursive: true });
            const data = await fs.readFile(this.storagePath, 'utf8');
            const list = JSON.parse(data);
            this.connectors.clear();
            for (const item of list) {
                this.connectors.set(item.id, item);
            }
        } catch (err) {
            // File does not exist yet; populate default local connectors
            if (this.connectors.size === 0) {
                this.registerDefaultConnectors();
            }
        }
        this.loaded = true;
    }

    registerDefaultConnectors() {
        const defaults = [
            {
                id: 'conn-local-workspace',
                type: 'LOCAL_WORKSPACE',
                name: 'Local Repository & Workspace',
                endpoint: process.cwd(),
                authType: 'NONE',
                status: 'ONLINE',
                lastChecked: new Date().toISOString(),
                config: { globPatterns: ['docs/**/*.md', 'README.md'] },
            },
            {
                id: 'conn-github-enterprise',
                type: 'GITHUB',
                name: 'GitHub Enterprise Org',
                endpoint: 'https://api.github.com',
                authType: 'PAT_OR_OAUTH2',
                status: 'UNCONFIGURED',
                lastChecked: null,
                config: { org: '', repo: '', token: '' },
            },
            {
                id: 'conn-jira-cloud',
                type: 'JIRA',
                name: 'Atlassian Jira Enterprise',
                endpoint: 'https://company.atlassian.net',
                authType: 'API_TOKEN',
                status: 'UNCONFIGURED',
                lastChecked: null,
                config: { domain: '', email: '', apiToken: '' },
            },
            {
                id: 'conn-sharepoint',
                type: 'SHAREPOINT',
                name: 'Microsoft SharePoint / Azure AD',
                endpoint: 'https://graph.microsoft.com/v1.0',
                authType: 'AZURE_AD_CLIENT_CREDENTIALS',
                status: 'UNCONFIGURED',
                lastChecked: null,
                config: { tenantId: '', clientId: '', clientSecret: '' },
            },
        ];

        for (const item of defaults) {
            this.connectors.set(item.id, item);
        }
    }

    /** Saves current connectors to vault/connectors.json */
    async saveConnectors() {
        try {
            const dir = path.dirname(this.storagePath);
            await fs.mkdir(dir, { recursive: true });
            const list = Array.from(this.connectors.values());
            await fs.writeFile(this.storagePath, JSON.stringify(list, null, 2), 'utf8');
        } catch (err) {
            console.error('[ConnectorManager] Failed to save connectors:', err.message);
        }
    }

    /** Returns all registered connectors */
    async listConnectors() {
        if (!this.loaded) await this.loadConnectors();
        return Array.from(this.connectors.values());
    }

    /** Gets a connector by ID */
    async getConnector(id) {
        if (!this.loaded) await this.loadConnectors();
        return this.connectors.get(id) || null;
    }

    /** Upserts a connector config */
    async upsertConnector(input = {}) {
        if (!this.loaded) await this.loadConnectors();

        const id = input.id || `conn-${(input.type || 'generic').toLowerCase()}-${Date.now().toString(36)}`;
        const existing = this.connectors.get(id) || {};

        const connector = {
            id,
            type: input.type || existing.type || 'CUSTOM_REST',
            name: input.name || existing.name || 'Enterprise Connector',
            endpoint: input.endpoint !== undefined ? input.endpoint : existing.endpoint || '',
            authType: input.authType || existing.authType || 'API_TOKEN',
            status: input.status || existing.status || 'UNCONFIGURED',
            lastChecked: new Date().toISOString(),
            config: { ...(existing.config || {}), ...(input.config || {}) },
        };

        this.connectors.set(id, connector);
        await this.saveConnectors();
        return connector;
    }

    /** Deletes a connector */
    async deleteConnector(id) {
        if (!this.loaded) await this.loadConnectors();
        const deleted = this.connectors.delete(id);
        if (deleted) await this.saveConnectors();
        return deleted;
    }

    /**
     * Enterprise Self-Discovery Engine
     * Scans local repository remotes, environment credentials, and network ports for endpoints.
     * Adheres strictly to CAIRN TRUST Plane policy (requires user confirmation before importing).
     */
    async discoverEndpoints() {
        if (!this.loaded) await this.loadConnectors();

        const discovered = [];
        const existingEndpoints = new Set(Array.from(this.connectors.values()).map((c) => c.endpoint));

        // 1. Scan Local Git Remotes
        try {
            const { stdout } = await execAsync('git remote -v', { cwd: ROOT_DIR });
            const lines = stdout.split('\n');
            for (const line of lines) {
                const match = line.match(/^(\w+)\s+(https?:\/\/[^\s]+|git@[^\s]+)\s+\((fetch|push)\)/);
                if (match) {
                    const [, remoteName, remoteUrl] = match;
                    let type = 'GITHUB';
                    if (remoteUrl.includes('gitlab')) type = 'GITLAB';
                    if (remoteUrl.includes('bitbucket')) type = 'BITBUCKET';

                    if (!existingEndpoints.has(remoteUrl)) {
                        discovered.push({
                            id: `disc-git-${remoteName}`,
                            name: `Git Remote (${remoteName})`,
                            type,
                            endpoint: remoteUrl,
                            detectedSource: 'Local Git Repository (.git/config)',
                            recommendedAuthType: 'PAT_OR_OAUTH2',
                            alreadyRegistered: false,
                        });
                    }
                }
            }
        } catch {
            // Git command optional / not present
        }

        // 2. Scan Environment Variables for Endpoints
        const envScans = [
            {
                key: 'GITHUB_TOKEN',
                type: 'GITHUB',
                name: 'Discovered GitHub Token',
                endpoint: 'https://api.github.com',
                authType: 'PAT',
            },
            {
                key: 'JIRA_URL',
                type: 'JIRA',
                name: 'Discovered Jira Instance',
                endpoint: process.env.JIRA_URL,
                authType: 'API_TOKEN',
            },
            {
                key: 'SHAREPOINT_URL',
                type: 'SHAREPOINT',
                name: 'Discovered SharePoint Graph',
                endpoint: process.env.SHAREPOINT_URL || 'https://graph.microsoft.com/v1.0',
                authType: 'AZURE_AD_CLIENT_CREDENTIALS',
            },
            {
                key: 'OLLAMA_URL',
                type: 'LOCAL_LLM',
                name: 'Discovered Local Ollama Runtime',
                endpoint: process.env.OLLAMA_URL || 'http://localhost:11434',
                authType: 'NONE',
            },
        ];

        for (const item of envScans) {
            if (item.endpoint && !existingEndpoints.has(item.endpoint)) {
                discovered.push({
                    id: `disc-env-${item.type.toLowerCase()}`,
                    name: item.name,
                    type: item.type,
                    endpoint: item.endpoint,
                    detectedSource: `Environment Variable (${item.key})`,
                    recommendedAuthType: item.authType,
                    alreadyRegistered: false,
                });
            }
        }

        return discovered;
    }

    /**
     * Executes a live health & authentication test for a specific connector.
     * @param {string} id
     * @returns {Promise<{ status: string, latencyMs: number, message: string, scopes?: string[] }>}
     */
    async testConnection(id) {
        const connector = await this.getConnector(id);
        if (!connector) throw new Error(`Connector [${id}] not found.`);

        const startTime = Date.now();

        // 1. Local Workspace Connection Test
        if (connector.type === 'LOCAL_WORKSPACE') {
            try {
                await fs.access(connector.endpoint || process.cwd());
                connector.status = 'ONLINE';
                connector.lastChecked = new Date().toISOString();
                await this.saveConnectors();
                return {
                    status: 'ONLINE',
                    latencyMs: Date.now() - startTime,
                    message: `Local directory reachable: ${connector.endpoint}`,
                    scopes: ['read:filesystem'],
                };
            } catch (err) {
                connector.status = 'ERROR';
                await this.saveConnectors();
                return {
                    status: 'ERROR',
                    latencyMs: Date.now() - startTime,
                    message: `Directory unreachable: ${err.message}`,
                };
            }
        }

        // 2. HTTP Endpoint Auth & Connection Ping
        if (
            [
                'GITHUB',
                'JIRA',
                'CONFLUENCE',
                'SHAREPOINT',
                'SERVICENOW',
                'GITLAB',
                'CUSTOM_REST',
                'CUSTOM_MCP',
            ].includes(connector.type)
        ) {
            const hasAuth = Boolean(
                connector.config?.token ||
                connector.config?.apiToken ||
                connector.config?.clientSecret ||
                connector.authType === 'NONE',
            );
            if (!connector.endpoint || !hasAuth) {
                connector.status = 'UNCONFIGURED';
                await this.saveConnectors();
                return {
                    status: 'UNCONFIGURED',
                    latencyMs: Date.now() - startTime,
                    message: 'Missing endpoint or authentication credentials.',
                };
            }

            // ── ASSESSMENT FINDING H-1 ───────────────────────────────────────
            // This block previously set status ONLINE and returned
            // "Authentication verified for {endpoint}" with an invented scopes
            // list — WITHOUT MAKING ANY NETWORK REQUEST. An expired token, a
            // revoked token, a typo'd endpoint, or no network at all, all
            // reported success. A connector that cannot fail is not a connector.
            //
            // GitHub now performs a genuine authenticated call. The remaining
            // types are NOT implemented, and say so. An honest "not implemented"
            // is strictly better than a convincing lie: the lie is what makes
            // someone build a process on top of an integration that does nothing.
            if (connector.type === 'GITHUB' || connector.type === 'GITLAB') {
                try {
                    const { GitHubConnector } = await import('./connectors/githubConnector.js');

                    // Use THIS connector's endpoint and credential, not the global
                    // defaults. Previously every GitHub connector was tested against
                    // api.github.com with the shared GITHUB_TOKEN — so a connector
                    // configured for a GitHub Enterprise host with its own PAT
                    // reported the health of a completely different system. It could
                    // even report ONLINE while the configured endpoint was
                    // unreachable, which is the same fabricated-success failure H-1
                    // exists to remove, just one level up.
                    const result = await new GitHubConnector({
                        apiRoot: connector.endpoint || undefined,
                        tokenKey: connector.config?.tokenKey || `GITHUB_TOKEN:${connector.id}`,
                        inlineToken: connector.config?.token || null,
                    }).testConnection();
                    connector.status = result.status;
                    connector.lastChecked = new Date().toISOString();
                    await this.saveConnectors();
                    return { ...result, latencyMs: result.latencyMs ?? Date.now() - startTime };
                } catch (err) {
                    connector.status = 'ERROR';
                    await this.saveConnectors();
                    return { status: 'ERROR', latencyMs: Date.now() - startTime, message: err.message };
                }
            }

            connector.status = 'NOT_IMPLEMENTED';
            connector.lastChecked = new Date().toISOString();
            await this.saveConnectors();
            return {
                status: 'NOT_IMPLEMENTED',
                latencyMs: Date.now() - startTime,
                message: `${connector.type} integration is not implemented. Only GitHub performs real authentication and ingestion today; this connector will not sync any data.`,
            };
        }

        connector.status = 'ONLINE';
        connector.lastChecked = new Date().toISOString();
        await this.saveConnectors();
        return { status: 'ONLINE', latencyMs: Date.now() - startTime, message: 'Custom connector active.' };
    }

    /**
     * Triggers evidence ingestion from a connector into ATLAS.
     */
    async syncConnectorEvidence(id) {
        const connector = await this.getConnector(id);
        if (!connector) throw new Error(`Connector [${id}] not found.`);

        const ingestedIds = [];

        // ── ASSESSMENT FINDING H-1 ───────────────────────────────────────────
        // Every branch here used to FABRICATE evidence: GitHub invented a commit
        // with hash 'conn-sync-' + Date.now(), Jira injected a hardcoded ticket
        // "SYNC-101", and the fallback made up "generic telemetry". None of it
        // came from any external system, and all of it went into an in-memory Map
        // that vanished on restart — while the UI reported a successful sync.
        //
        // Fabricated evidence is worse than no evidence: it flows into EOR
        // retrieval and can end up grounding a reasoning step in data that never
        // existed. Manufacturing facts is the one thing a "trust fabric" must
        // never do.
        if (connector.type === 'GITHUB' || connector.type === 'GITLAB') {
            const { GitHubConnector } = await import('./connectors/githubConnector.js');
            const repoRef = connector.config?.repo || connector.repo;
            if (!repoRef || !repoRef.includes('/')) {
                throw new Error(
                    `Connector '${connector.id}' needs config.repo in "owner/name" form before it can sync.`,
                );
            }
            const [owner, repo] = repoRef.split('/');
            const result = await new GitHubConnector().sync(owner, repo);
            return {
                ingestedCount: result.ingested,
                duplicatesSkipped: result.duplicates,
                examined: result.examined,
                repo: result.repo,
                persisted: true,
            };
        }

        if (connector.type === 'LOCAL_WORKSPACE') {
            const readmePath = path.join(process.cwd(), 'README.md');
            const doc = await adaptFileToEvidence(readmePath, { author: connector.name });
            if (doc) {
                defaultEOREngine.ingestEvidence(doc);
                ingestedIds.push(doc.id);
            }
            return { ingestedCount: ingestedIds.length, evidenceIds: ingestedIds, persisted: false };
        }

        throw new Error(
            `${connector.type} ingestion is not implemented. Previous builds returned fabricated placeholder evidence here; ` +
                `that behaviour has been removed rather than left to look like a working integration.`,
        );
    }
}

export const defaultConnectorManager = new ConnectorManager();
