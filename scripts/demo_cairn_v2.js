/**
 * scripts/demo_cairn_v2.js
 * ------------------------
 * Out-of-the-Box Setup & Interactive Demonstration Script for CAIRN V2.
 * Ingests local Git repository history, local workspace markdown documents, and simulated Jira tickets,
 * calculates Trust Scores, executes Evidence-Oriented Retrieval (EOR), and records an immutable decision.
 */

import path from 'path';
import { execSync } from 'child_process';
import { defaultEOREngine } from '../src/trust/eorEngine.js';
import { defaultTrustEngine } from '../src/trust/trustEngine.js';
import { defaultDecisionLedger } from '../src/trust/decisionLedger.js';
import { defaultPolicyEngine } from '../src/trust/policyEngine.js';
import { defaultIdentityEngine } from '../src/trust/identityEngine.js';
import { adaptGitCommitToEvidence } from '../src/trust/adapters/gitAdapter.js';
import { adaptJiraTicketToEvidence } from '../src/trust/adapters/jiraAdapter.js';
import { adaptFileToEvidence } from '../src/trust/adapters/workspaceAdapter.js';

console.log(`\n=================================================================`);
console.log(` CAIRN V2 ENTERPRISE TRUST OPERATING SYSTEM - DEMO & TEST`);
console.log(`=================================================================\n`);

async function runDemo() {
    // 1. Ingest Local Git Repository Commits
    console.log(`[1/5] Ingesting Local Git Repository Commits...`);
    try {
        const gitLog = execSync('git log -n 3 --pretty=format:"%h|%an|%ad|%s"', { encoding: 'utf8' });
        const lines = gitLog.split('\n').filter(Boolean);
        for (const line of lines) {
            const [hash, author, date, message] = line.split('|');
            const gitEvidence = adaptGitCommitToEvidence({ hash, author, date, message });
            const score = defaultEOREngine.ingestEvidence(gitEvidence);
            console.log(
                `  [OK] Ingested Git Commit [${hash}] - Trust Score: ${score.score * 100}% (${score.verified ? 'VERIFIED' : 'UNVERIFIED'})`,
            );
        }
    } catch (e) {
        console.log(`  [INFO] Local git command unavailable, using fallback git commit evidence.`);
        const fallbackGit = adaptGitCommitToEvidence({
            hash: 'e2e2a11',
            author: 'alex',
            message: 'feat: initialize CAIRN V2 trust layer core',
        });
        defaultEOREngine.ingestEvidence(fallbackGit);
    }

    // 2. Ingest Local Workspace Documents
    console.log(`\n[2/5] Ingesting Local Workspace Architecture Documents...`);
    const docPaths = [
        path.join(process.cwd(), 'docs', 'ATLAS_KNOWLEDGE_STRATEGY.md'),
        path.join(process.cwd(), 'docs', 'user', 'CAIRN_V2_ENTERPRISE_USER_MANUAL.md'),
        path.join(process.cwd(), 'README.md'),
    ];

    for (const docPath of docPaths) {
        const docEvidence = await adaptFileToEvidence(docPath, { author: 'Enterprise Architect' });
        if (docEvidence) {
            const score = defaultEOREngine.ingestEvidence(docEvidence);
            console.log(
                `  [OK] Ingested Document [${path.basename(docPath)}] - SHA-256: ${docEvidence.hash.substring(0, 12)}... Trust Score: ${score.score * 100}%`,
            );
        }
    }

    // 3. Ingest Simulated Jira Ticket (For multi-source evidence demonstration)
    console.log(`\n[3/5] Ingesting Enterprise Jira Ticket & ADR...`);
    const jiraEvidence = adaptJiraTicketToEvidence({
        key: 'CAIRN-2026',
        summary: 'Authorize CAIRN V2 Trust Operating System Deployment',
        status: 'APPROVED',
        assignee: 'Enterprise Architecture Board',
    });
    const jiraScore = defaultEOREngine.ingestEvidence(jiraEvidence);
    console.log(
        `  [OK] Ingested Jira Ticket [CAIRN-2026] - Status: APPROVED, Trust Score: ${jiraScore.score * 100}%`,
    );

    // 4. Perform Evidence-Oriented Retrieval (EOR)
    const query = 'What architecture and security policies govern CAIRN deployment?';
    console.log(`\n[4/5] Executing Evidence-Oriented Retrieval (EOR) for Query: "${query}"...`);
    const retrieved = defaultEOREngine.retrieveGroundedContext(query, { minTrustScore: 0.5, limit: 5 });

    console.log(`\n-----------------------------------------------------------------`);
    console.log(` GROUNDED EVIDENCE PROVENANCE CHAIN (${retrieved.length} Verified Evidence Items)`);
    console.log(`-----------------------------------------------------------------`);
    for (const { evidence, trustScore, eorScore } of retrieved) {
        console.log(`- ID:            ${evidence.id}`);
        console.log(` Source:        ${evidence.source.toUpperCase()} (Author: ${evidence.author})`);
        console.log(
            ` Trust Score:   ${trustScore.score * 100}% (Freshness: ${Math.round(trustScore.freshness * 100)}%)`,
        );
        console.log(` SHA-256 Hash:   ${evidence.hash}`);
        console.log(` EOR Composite: ${eorScore}`);
        console.log(` Snippet:       ${evidence.content.substring(0, 120).replace(/\n/g, ' ')}...`);
        console.log(``);
    }

    // 5. Evaluate Policy & Commit to Immutable Decision Ledger (ARCHIVE)
    console.log(`[5/5] Evaluating Policy Engine (COMPASS) & Logging Decision (ARCHIVE)...`);
    const policyResult = defaultPolicyEngine.evaluatePolicyCompliance({
        trustScore: jiraScore.score,
        cmd: 'deploy_trust_plane',
    });
    console.log(` Policy Compliance Passed: ${policyResult.compliant ? 'PASSED' : 'FAILED'}`);

    const decisionRecord = defaultDecisionLedger.recordDecision({
        decision: `Authorize deployment of CAIRN V2 Trust Plane`,
        reasoning: `Grounded in ${retrieved.length} evidence records (Git, Workspace docs, Jira CAIRN-2026). Policy compliance verified.`,
        evidenceIds: retrieved.map((r) => r.evidence.id),
        trustScore: jiraScore.score,
        outcome: policyResult.compliant ? 'EXECUTED' : 'REJECTED',
    });

    console.log(`  [OK] Decision Ledger ID: ${decisionRecord.id}`);
    console.log(`  [OK] Decision Hash:       ${decisionRecord.hash}`);
    console.log(`  [OK] Status:              ${decisionRecord.outcome}`);

    console.log(`\n=================================================================`);
    console.log(` CAIRN V2 OUT-OF-THE-BOX TEST COMPLETED SUCCESSFULLY`);
    console.log(
        ` User Manual: file:///${path.join(process.cwd(), 'docs', 'user', 'CAIRN_V2_ENTERPRISE_USER_MANUAL.md').replace(/\\/g, '/')}`,
    );
    console.log(`=================================================================\n`);
}

runDemo().catch((err) => {
    console.error(`[Demo Error]`, err);
});
