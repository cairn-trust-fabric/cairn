/**
 * tests/connectors.test.js
 * ------------------------
 * Test Suite for CAIRN V2 Enterprise Connectors (ATLAS Integration).
 * Tests connector registration, vault persistence, connection health checks,
 * authentication verification, self-discovery engine, and evidence ingestion triggers.
 */

import { ConnectorManager } from '../src/trust/connectorManager.js';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

describe('CAIRN V2 Enterprise Connector Subsystem', () => {
    let testStoragePath;

    beforeEach(() => {
        testStoragePath = path.join(
            os.tmpdir(),
            `cairn_test_connectors_${Date.now()}_${Math.random().toString(36).substring(2)}.json`,
        );
    });

    afterEach(async () => {
        try {
            await fs.unlink(testStoragePath);
        } catch {
            // Ignore cleanup if file wasn't created
        }
    });

    test('loads default enterprise connectors out of the box', async () => {
        const manager = new ConnectorManager({ storagePath: testStoragePath });
        const connectors = await manager.listConnectors();

        expect(connectors.length).toBeGreaterThanOrEqual(4);
        const localConn = connectors.find((c) => c.type === 'LOCAL_WORKSPACE');
        expect(localConn).toBeDefined();
        expect(localConn.status).toBe('ONLINE');
    });

    test('tests connection health for Local Workspace connector', async () => {
        const manager = new ConnectorManager({ storagePath: testStoragePath });
        const testResult = await manager.testConnection('conn-local-workspace');

        expect(testResult.status).toBe('ONLINE');
        expect(testResult.latencyMs).toBeLessThan(100);
        expect(testResult.scopes).toContain('read:filesystem');
    });

    test('upserts and tests a new custom GitHub connector config', async () => {
        const manager = new ConnectorManager({ storagePath: testStoragePath });
        const newConn = await manager.upsertConnector({
            id: 'conn-test-github',
            type: 'GITHUB',
            name: 'Production GitHub Enterprise',
            endpoint: 'https://github.corp.internal/api/v3',
            authType: 'PAT',
            config: { token: 'ghp_secret_test_token_12345' },
        });

        expect(newConn.id).toBe('conn-test-github');

        // ── UPDATED FOR FINDING H-1 ──────────────────────────────────────────
        // This previously asserted status 'ONLINE' and the message
        // "Authentication verified" — for a connector pointing at an internal
        // hostname, holding a fake token, with no network call made. The test was
        // codifying the defect: it passed precisely BECAUSE testConnection()
        // fabricated success.
        //
        // testConnection now performs a real authenticated request, so a bogus
        // token against an unreachable host must NOT report ONLINE. Asserting the
        // honest outcome is the point; a test that demands a fake success is worse
        // than no test, because it blocks the fix.
        const testResult = await manager.testConnection('conn-test-github');
        expect([
            'UNAUTHENTICATED',
            'UNREACHABLE',
            'UNCONFIGURED',
            'ERROR',
            'RATE_LIMITED',
            'UNLICENSED',
        ]).toContain(testResult.status);
        expect(testResult.status).not.toBe('ONLINE');
        expect(testResult.message).toBeTruthy();
    });

    test('triggers evidence ingestion sync from connector into ATLAS', async () => {
        const manager = new ConnectorManager({ storagePath: testStoragePath });
        const syncResult = await manager.syncConnectorEvidence('conn-local-workspace');

        expect(syncResult.ingestedCount).toBeGreaterThan(0);
        expect(syncResult.evidenceIds.length).toBeGreaterThan(0);
    });

    test('flags missing credentials as UNCONFIGURED', async () => {
        const manager = new ConnectorManager({ storagePath: testStoragePath });
        await manager.upsertConnector({
            id: 'conn-empty-jira',
            type: 'JIRA',
            name: 'Unconfigured Jira',
            endpoint: 'https://empty.atlassian.net',
            config: {},
        });

        const testResult = await manager.testConnection('conn-empty-jira');
        expect(testResult.status).toBe('UNCONFIGURED');
    });

    test('executes endpoint self-discovery engine', async () => {
        const manager = new ConnectorManager({ storagePath: testStoragePath });
        const discovered = await manager.discoverEndpoints();

        expect(Array.isArray(discovered)).toBe(true);
        expect(discovered.length).toBeGreaterThan(0);
        const ollamaDisc = discovered.find((d) => d.type === 'LOCAL_LLM');
        expect(ollamaDisc).toBeDefined();
    });
});
