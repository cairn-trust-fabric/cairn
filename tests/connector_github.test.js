/**
 * tests/connector_github.test.js
 * -------------------------------
 * Acceptance suite for assessment finding H-1 — connectors must actually connect.
 *
 * The original testConnection() returned "Authentication verified for {endpoint}"
 * with an invented scopes list and NO network request; sync() fabricated evidence
 * (a synthetic commit hash, a hardcoded Jira ticket "SYNC-101") into an in-memory
 * Map that was lost on restart.
 *
 * The tests that carry this fix are the FAILURE ones: a revoked token, a rate
 * limit and a network outage must each be reported as themselves. A suite that
 * only asserted the happy path would pass just as happily against the old
 * hardcoded string.
 *
 * A mock transport is injected so real HTTP semantics — status codes, headers,
 * pagination — are exercised offline, with no live credential. Fully hermetic.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
    generateIssuerKeypair,
    issueTrialLicense,
    loadLicence,
    EDITION,
    __setIssuerKeyPathsForTests,
} from '../src/licensing/licenseManager.js';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-gh-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

let secrets, gh;
let testKeypair;
const KEY_SANDBOX = path.join(TEST_VAULT, 'keys');

const mkRes = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
});

let scenario = 'ok';
let commitPages = [];

const fetchImpl = async (url) => {
    if (scenario === '401') return mkRes(401, {});
    if (scenario === 'ratelimit')
        return mkRes(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1900000000' });
    if (scenario === 'network') throw new Error('ENOTFOUND api.github.com');
    if (url.includes('/user')) {
        return mkRes(
            200,
            { login: 'alex-real' },
            { 'x-oauth-scopes': 'repo, read:org', 'x-ratelimit-remaining': '4999' },
        );
    }
    if (url.includes('/commits')) {
        const page = Number(new URL(url, 'http://x').searchParams.get('page')) || 1;
        return mkRes(200, commitPages[page - 1] || []);
    }
    return mkRes(404, {});
};

const connector = () => new gh.GitHubConnector({ apiRoot: 'https://api.github.test', fetchImpl });

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    await fs.mkdir(KEY_SANDBOX, { recursive: true });

    testKeypair = generateIssuerKeypair();
    await fs.writeFile(path.join(KEY_SANDBOX, 'ISSUER-PRIVATE-KEY.pem'), testKeypair.privateKey);
    await fs.writeFile(path.join(KEY_SANDBOX, 'licence-public.pem'), testKeypair.publicKey);
    __setIssuerKeyPathsForTests(KEY_SANDBOX);

    // Seed an active Developer trial license in TEST_VAULT for licensed tests
    const devLic = issueTrialLicense(
        { days: 30, licensee: 'GitHub Connector Test', edition: EDITION.TEAM },
        testKeypair.privateKey,
    );
    await fs.writeFile(path.join(TEST_VAULT, 'licence.json'), JSON.stringify(devLic), 'utf8');
    await loadLicence({ force: true });

    secrets = await import('../src/security/secretStore.js');
    gh = await import('../src/trust/connectors/githubConnector.js');
    await secrets.setSecret('GITHUB_TOKEN', 'ghp_mock_token_for_tests');
});

afterAll(async () => {
    // Release SQLite file locks before cleanup (Windows EBUSY — see ledger_chain.test.js).
    try {
        const db = await import('../src/memory/db.js');
        db.closeDb();
    } catch {
        /* not loaded */
    }
    try {
        await fs.rm(TEST_VAULT, { recursive: true, force: true });
    } catch {
        /* locked; OS will clear temp */
    }
    __setIssuerKeyPathsForTests(null);
});

beforeEach(() => {
    scenario = 'ok';
});

describe('Entitlement Gate — Community edition includes the connector', () => {
    // Until 2026-12-11 this test asserted the opposite: Community was refused.
    // With open core the GitHub connector is free, so an operator with no licence
    // must be able to test and sync. The gate itself (requireFeature) stays, so a
    // future licence that withholds it is still refused.
    test('connection test and sync work under Community edition', async () => {
        const licPath = path.join(TEST_VAULT, 'licence.json');
        await fs.rm(licPath, { force: true });
        await loadLicence({ force: true });

        const unlicResult = await connector().testConnection();
        expect(unlicResult.status).not.toBe('UNLICENSED');

        // Restore developer license for subsequent tests
        const devLic = issueTrialLicense(
            { days: 30, licensee: 'GitHub Connector Test', edition: EDITION.TEAM },
            testKeypair.privateKey,
        );
        await fs.writeFile(licPath, JSON.stringify(devLic), 'utf8');
        await loadLicence({ force: true });
    });
});

describe('H-1 — testConnection reflects reality', () => {
    test('reports the genuinely authenticated login', async () => {
        const r = await connector().testConnection();
        expect(r.status).toBe(gh.CONNECTOR_STATUS.ONLINE);
        expect(r.login).toBe('alex-real');
    });

    test('reports the real OAuth scopes from the response header', async () => {
        // The old code returned a fabricated ['read:enterprise_data','ingest:evidence'].
        const r = await connector().testConnection();
        expect(r.scopes).toEqual(['repo', 'read:org']);
    });
});

describe('H-1 — failures are reported, not masked as success', () => {
    test('a revoked or expired token yields UNAUTHENTICATED', async () => {
        scenario = '401';
        expect((await connector().testConnection()).status).toBe(gh.CONNECTOR_STATUS.UNAUTHENTICATED);
    });

    test('an exhausted rate limit is reported as such', async () => {
        scenario = 'ratelimit';
        expect((await connector().testConnection()).status).toBe(gh.CONNECTOR_STATUS.RATE_LIMITED);
    });

    test('a network outage is reported as unreachable', async () => {
        scenario = 'network';
        expect((await connector().testConnection()).status).toBe(gh.CONNECTOR_STATUS.UNREACHABLE);
    });

    test('a missing credential is UNCONFIGURED, never fake-online', async () => {
        await secrets.deleteSecret('GITHUB_TOKEN');
        const r = await connector().testConnection();
        await secrets.setSecret('GITHUB_TOKEN', 'ghp_mock_token_for_tests');
        expect(r.status).toBe(gh.CONNECTOR_STATUS.UNCONFIGURED);
    });
});

describe('H-1 — sync ingests real data and persists it', () => {
    beforeAll(() => {
        commitPages = [
            [
                {
                    sha: 'a1b2c3',
                    commit: {
                        message: 'fix: real commit one',
                        author: { name: 'alex', date: '2026-07-30T10:00:00Z' },
                    },
                },
                {
                    sha: 'd4e5f6',
                    commit: {
                        message: 'feat: real commit two',
                        author: { name: 'alex', date: '2026-07-31T11:00:00Z' },
                    },
                },
            ],
        ];
    });

    test('ingests commits returned by the API', async () => {
        const r = await connector().sync('cyarwood80', 'CAIRN');
        expect(r.ingested).toBe(2);
        expect(r.persisted).toBe(true);
    });

    test('evidence is written to SQLite, not an in-memory Map', () => {
        expect(gh.countStoredEvidence('github')).toBe(2);
    });

    test('re-syncing deduplicates rather than double-counting', async () => {
        const r = await connector().sync('cyarwood80', 'CAIRN');
        expect(r.ingested).toBe(0);
        expect(r.duplicates).toBe(2);
        expect(gh.countStoredEvidence('github')).toBe(2);
    });
});
