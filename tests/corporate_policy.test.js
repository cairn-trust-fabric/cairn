/**
 * tests/corporate_policy.test.js
 * --------------------------------
 * Acceptance suite for Signed Corporate Policy Distribution Engine (Point 3).
 *
 * Exercises:
 * 1. Cryptographic Ed25519 corporate policy signing and verification.
 * 2. Precedence: Valid corporate policy rules block matching actions in governanceGate.
 * 3. Fail-Closed Lockdown: A tampered or corrupted corporate policy locks down execution.
 * 4. Path and command pattern filtering based on enterprise policy rules.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
    generateCorporateKeypair,
    signCorporatePolicy,
    verifyCorporatePolicy,
    loadCorporatePolicy,
    __setCorporateKeyPathsForTests,
} from '../src/trust/policyManager.js';
import { authorizeAction } from '../src/trust/governanceGate.js';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-policy-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

let corpKeypair;
const POLICY_SANDBOX = path.join(TEST_VAULT, 'corporate');

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    await fs.mkdir(POLICY_SANDBOX, { recursive: true });

    corpKeypair = generateCorporateKeypair();
    await fs.writeFile(path.join(POLICY_SANDBOX, 'corporate-policy-public.pem'), corpKeypair.publicKey);
});

afterAll(async () => {
    __setCorporateKeyPathsForTests(null);
    try {
        await fs.rm(TEST_VAULT, { recursive: true, force: true });
    } catch {}
});

describe('Corporate Policy Cryptography & Verification', () => {
    test('signs and verifies a valid corporate policy payload', () => {
        const policyPayload = {
            organization: 'Acme Defense Corp',
            rules: {
                blockedCommands: ['curl\\s+http', 'Invoke-Expression'],
                forbiddenPaths: ['/etc/shadow', 'C:\\Windows\\System32'],
            },
        };

        const signed = signCorporatePolicy(policyPayload, corpKeypair.privateKey);
        expect(signed.signature).toBeTruthy();
        expect(signed.organization).toBe('Acme Defense Corp');

        const verification = verifyCorporatePolicy(signed, corpKeypair.publicKey);
        expect(verification.valid).toBe(true);
        expect(verification.organization).toBe('Acme Defense Corp');
        expect(verification.rules.blockedCommands).toContain('curl\\s+http');
    });

    test('detects tampered payload and fails verification', () => {
        const policyPayload = {
            organization: 'Acme Defense Corp',
            rules: { blockedCommands: ['format'] },
        };
        const signed = signCorporatePolicy(policyPayload, corpKeypair.privateKey);

        // Tamper with rules
        const tampered = { ...signed, rules: { blockedCommands: [] } };
        const verification = verifyCorporatePolicy(tampered, corpKeypair.publicKey);

        expect(verification.valid).toBe(false);
        expect(verification.reason).toContain('signature is invalid');
    });
});

describe('Governance Gate Enforcement with Active Corporate Policy', () => {
    const policyPath = path.join(POLICY_SANDBOX, 'corporate_policy.json');
    const pubKeyPath = path.join(POLICY_SANDBOX, 'corporate-policy-public.pem');

    beforeEach(async () => {
        __setCorporateKeyPathsForTests({
            policy: policyPath,
            pubkey: pubKeyPath,
        });
    });

    afterEach(async () => {
        await fs.rm(policyPath, { force: true }).catch(() => {});
    });

    test('enforces corporate blocked commands and blocks matching execution', async () => {
        const policyPayload = {
            organization: 'Sovereign Bank Security',
            rules: {
                blockedCommands: ['nc\\s+-l', 'Invoke-Mimikatz', 'format\\s+[A-Z]:'],
                forbiddenPaths: ['C:\\SensitiveCorpData'],
            },
        };
        const signed = signCorporatePolicy(policyPayload, corpKeypair.privateKey);
        await fs.writeFile(policyPath, JSON.stringify(signed, null, 2), 'utf8');

        // Test blocked command
        const blockedDecision = await authorizeAction({
            toolName: 'execute_command',
            args: { command: 'Invoke-Mimikatz -DumpCreds' },
            traceId: 'test-trace-corp-1',
        });

        expect(blockedDecision.allowed).toBe(false);
        expect(
            blockedDecision.reasons.some((r) =>
                r.includes('[CORPORATE POLICY] Payload matches corporate blocklist'),
            ),
        ).toBe(true);

        // Test blocked forbidden path
        const pathDecision = await authorizeAction({
            toolName: 'read_file',
            args: { filePath: 'C:\\SensitiveCorpData\\keys.txt' },
            traceId: 'test-trace-corp-2',
        });

        expect(pathDecision.allowed).toBe(false);
        expect(
            pathDecision.reasons.some((r) =>
                r.includes('[CORPORATE POLICY] Path matches corporate restricted location'),
            ),
        ).toBe(true);
    });

    test('tampered corporate policy triggers fail-closed lockdown', async () => {
        const policyPayload = {
            organization: 'Strict Enterprise',
            rules: { blockedCommands: ['rm -rf'] },
        };
        const signed = signCorporatePolicy(policyPayload, corpKeypair.privateKey);
        // Tamper with organization
        signed.organization = 'Modified Hacked Corp';
        await fs.writeFile(policyPath, JSON.stringify(signed, null, 2), 'utf8');

        // Even benign read tool should be locked down when policy signature is broken
        const decision = await authorizeAction({
            toolName: 'get_datetime',
            args: {},
            traceId: 'test-trace-lockdown',
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasons.some((r) => r.includes('failing closed into lockdown mode'))).toBe(true);
    });
});
