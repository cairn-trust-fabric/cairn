/**
 * tests/cairn_v2_trust_plane.test.js
 * -----------------------------------
 * Comprehensive End-to-End Test Suite for CAIRN V2: Enterprise Trust Operating System.
 * Tests all 4 Phases:
 *   Phase 1: Canonical Entities & Dynamic Trust Engine
 *   Phase 2: Evidence Adapters & Evidence-Oriented Retrieval (EOR) Engine
 *   Phase 3: Immutable Decision Ledger & Reasoner API (/reason)
 *   Phase 4: Executable Policy Engine (COMPASS) & Zero-Trust Identity Filter
 */

import {
    createCanonicalEvidence,
    createTrustScore,
    createDecisionRecord,
    createIdentityContext,
} from '../src/trust/schemas.js';
import { TrustEngine } from '../src/trust/trustEngine.js';
import { EOREngine } from '../src/trust/eorEngine.js';
import { adaptGitCommitToEvidence } from '../src/trust/adapters/gitAdapter.js';
import { adaptJiraTicketToEvidence } from '../src/trust/adapters/jiraAdapter.js';
import { DecisionLedger } from '../src/trust/decisionLedger.js';
import { PolicyEngine } from '../src/trust/policyEngine.js';
import { IdentityEngine } from '../src/trust/identityEngine.js';

describe('CAIRN V2 Enterprise Trust Operating System Suite', () => {
    // ── PHASE 1: Canonical Entities & Trust Engine ────────────────────────────
    describe('Phase 1: Canonical Entities & Dynamic Trust Engine', () => {
        test('creates valid canonical evidence with SHA-256 hash integrity', () => {
            const raw = {
                source: 'github',
                author: 'alex',
                content: 'ADR-0017: Migrate to Azure Landing Zone with Terraform',
            };
            const result = createCanonicalEvidence(raw);
            expect(result.valid).toBe(true);
            expect(result.evidence.hash).toHaveLength(64);
            expect(result.evidence.source).toBe('github');
        });

        test('calculates multi-factor trust score correctly', () => {
            const trustEngine = new TrustEngine();
            const evidence = createCanonicalEvidence({
                source: 'github',
                content: 'Verified Terraform Landing Zone Module',
            }).evidence;

            const score = trustEngine.evaluateEntityTrust(evidence);
            expect(score.verified).toBe(true);
            expect(score.score).toBeGreaterThanOrEqual(0.8);
            expect(score.percentage).toBeGreaterThanOrEqual(80);
        });
    });

    // ── PHASE 2: Evidence Adapters & EOR Engine ───────────────────────────────
    describe('Phase 2: Evidence Adapters & Evidence-Oriented Retrieval (EOR)', () => {
        test('adapts Git commits and Jira tickets into normalized Evidence', () => {
            const gitEvidence = adaptGitCommitToEvidence({
                hash: 'a1b2c3d',
                author: 'platform-team',
                message: 'feat: add Azure Firewall Terraform module',
            });
            expect(gitEvidence.id).toContain('ev-git-a1b2c3d');

            const jiraEvidence = adaptJiraTicketToEvidence({
                key: 'PROJ-101',
                summary: 'Approve Cloud Infrastructure Migration',
                status: 'APPROVED',
            });
            expect(jiraEvidence.id).toContain('ev-jira-PROJ-101');
        });

        test('performs Evidence-Oriented Retrieval and ranks by trust & relevance', () => {
            const eor = new EOREngine();
            const ev1 = createCanonicalEvidence({
                source: 'github',
                content: 'Azure Firewall Terraform module configuration',
            }).evidence;
            const ev2 = createCanonicalEvidence({
                source: 'jira',
                content: 'Project Phoenix security sign-off',
            }).evidence;

            eor.ingestEvidence(ev1);
            eor.ingestEvidence(ev2);

            const retrieved = eor.retrieveGroundedContext('Azure Firewall');
            expect(retrieved.length).toBeGreaterThan(0);
            expect(retrieved[0].evidence.content).toContain('Azure Firewall');
            expect(retrieved[0].trustScore.verified).toBe(true);
        });
    });

    // ── PHASE 3: Decision Ledger & Reasoner Engine ───────────────────────────
    describe('Phase 3: Immutable Decision Ledger & Provenance', () => {
        test('logs decisions to immutable decision ledger with SHA-256 hash', () => {
            const ledger = new DecisionLedger();
            const record = ledger.recordDecision({
                decision: 'Migrate core gateway to Azure Subscription North',
                reasoning: 'Grounded in ADR-0017 evidence and approved Jira PROJ-101',
                evidenceIds: ['ev-git-a1b2c3d', 'ev-jira-PROJ-101'],
                trustScore: 0.95,
            });

            expect(record.id).toContain('dec-');
            expect(record.hash).toHaveLength(64);
            expect(record.outcome).toBe('PENDING');

            const fetched = ledger.getDecision(record.id);
            expect(fetched.decision).toContain('Migrate core gateway');
        });
    });

    // ── PHASE 4: Policy Engine & Zero-Trust Identity ─────────────────────────
    describe('Phase 4: Policy Engine & Zero-Trust Identity', () => {
        test('evaluates compliance rules via PolicyEngine', () => {
            const policyEngine = new PolicyEngine();
            const safeResult = policyEngine.evaluatePolicyCompliance({ cmd: 'node app.js', trustScore: 0.9 });
            expect(safeResult.compliant).toBe(true);

            const riskyResult = policyEngine.evaluatePolicyCompliance({ cmd: 'format C:' });
            expect(riskyResult.compliant).toBe(false);
            expect(riskyResult.violations[0]).toContain('Policy Breach');
        });

        test('enforces Zero-Trust identity clearance filters', () => {
            const identityEngine = new IdentityEngine();
            const userInternal = createIdentityContext({ username: 'alice', clearance: 'INTERNAL' });
            const userSecret = createIdentityContext({ username: 'bob', clearance: 'SECRET' });

            const secretEvidence = createCanonicalEvidence({
                source: 'vault',
                classification: 'SECRET',
                content: 'Top secret architectural decision',
            }).evidence;

            expect(identityEngine.canAccessEvidence(userInternal, secretEvidence)).toBe(false);
            expect(identityEngine.canAccessEvidence(userSecret, secretEvidence)).toBe(true);
        });
    });

    // ── PHASE 5: Live Terminal Trust Trace, Egress Gate & 7-Pillar Integration ─
    describe('Phase 5: Live Terminal Trust Trace & Egress Governance', () => {
        test('evaluates 7-Pillar contracts with live [TRUST] trace logging', async () => {
            const { validatePillarContract, logPillarContractAudit } =
                await import('../src/contracts/pillarContracts.js');

            const atlasVal = validatePillarContract('atlas', {
                query: 'test_query',
                vectorMatches: {},
                memoryFacts: {},
            });
            expect(atlasVal.valid).toBe(true);

            const compassVal = validatePillarContract('compass', {
                reasoningChain: 'test chain',
                governancePassed: true,
            });
            expect(compassVal.valid).toBe(true);

            const beaconVal = validatePillarContract('beacon', {
                message: 'hello user',
                status: 'delivered',
            });
            expect(beaconVal.valid).toBe(true);

            const auditEntry = await logPillarContractAudit(
                'trace-test-123',
                'ATLAS',
                { query: 'test_query' },
                atlasVal,
                'hybrid-memory',
            );
            expect(auditEntry.pillar).toBe('ATLAS');
            expect(auditEntry.contractCompliant).toBe(true);
        });

        test('evaluates CAIRN pre-execution cloud data egress gate payload', async () => {
            const { validatePillarContract } = await import('../src/contracts/pillarContracts.js');
            const egressPayload = { toolName: 'cloud_data_egress', approved: true, riskLevel: 'LOW_RISK' };
            const validation = validatePillarContract('cairn', egressPayload);
            expect(validation.valid).toBe(true);
        });
    });
});
