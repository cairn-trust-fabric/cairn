/**
 * tests/audit_read_purity.test.js
 * --------------------------------
 * Reading the audit trail must not write to it, and a contract check that
 * cannot pass is not a check.
 *
 * ── THE TWO DEFECTS, BOTH FOUND 2026-08-21 ──────────────────────────────────
 *
 * **1. The Trust & Audit panel wrote to the ledger it reported on.**
 * `/api/trust/status` obtained its data by calling
 * `toolRegistry.executeTool('cairn_status', ...)`. That is the governance gate,
 * which authorises the call and appends a decision to the hash-chained ledger.
 * So opening the tab added rows to the count the tab was displaying, and the
 * "Ledger records" figure incremented while being read — 39 and 40 on one
 * screen.
 *
 * Measured in the operator's vaults: **7 of 40 ledger records in the installed
 * vault, 17.5%, were the operator opening the audit tab.** An auditor counting
 * decisions was counting their own keystrokes.
 *
 * **2. The orchestrator's FORGE contract check could never pass.** It validated
 * `{ code, language }` against a contract requiring
 * `['code', 'language', 'crucibleResult']`, so every code turn logged "Missing
 * required contract field 'crucibleResult' for pillar [forge]" — beside the
 * verifier's own evaluation of the same contract, which passed. A check that
 * always fails reports a defect that does not exist, and buries the one that
 * would matter.
 *
 * See docs/HANDOVER.md §33.3.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ─────────────────────────────────────────────────────────────────────────────
// A read does not write
// ─────────────────────────────────────────────────────────────────────────────

describe('reading the trust panel does not append to the ledger', () => {
    test('the status endpoint does not execute a tool', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
        const route = src.slice(
            src.indexOf("app.get('/api/trust/status'"),
            src.indexOf("app.get('/api/trust/activity'"),
        );

        expect(route.length).toBeGreaterThan(100);

        // Comments stripped first. The route's own comment names the call it no
        // longer makes — explaining what went wrong is the reason that comment
        // exists, and a guard that cannot tell an explanation from the code it
        // describes would force the explanation to be deleted to stay green.
        const code = route.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        // The gate is the thing that writes the decision. Not calling it is the
        // entire fix; calling it "just for the seam" is what caused the defect.
        expect(code).not.toMatch(/executeTool/);
        expect(code).toMatch(/buildStatusReport/);
    });

    test('the report is obtainable without the tool registry at all', async () => {
        // The property that makes the above possible rather than merely absent.
        // While the report lived inside the `cairn_status` branch of the tool
        // executor, executing a tool was the ONLY way to obtain it.
        const { buildStatusReport } = await import('../src/onboarding/statusReport.js');

        const report = await buildStatusReport('verification');
        expect(typeof report).toBe('string');
        expect(report.length).toBeGreaterThan(20);
    });

    test('an unknown section is named rather than returned blank', async () => {
        // Behaviour preserved through the extraction. An empty string renders as
        // a blank reply, which is indistinguishable from a command that ran and
        // found nothing.
        const { buildStatusReport } = await import('../src/onboarding/statusReport.js');

        const report = await buildStatusReport('not-a-section');
        expect(report).toMatch(/There is no "not-a-section" section/);
        expect(report).toMatch(/verification/);
    });

    test('the status module writes nothing', async () => {
        // Structural, in the manner of the guard on `resolveAutonomy`. If a
        // section is ever added that writes, it belongs behind the gate and not
        // in a module the panel calls directly.
        const src = await fs.readFile(path.join(ROOT, 'src', 'onboarding', 'statusReport.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(code).not.toMatch(/appendDecision|writeFile|appendFile|executeTool/);
    });

    test('the agent path still goes through the gate', async () => {
        // The seam that is kept. `cairn_status` asked for by the MODEL is an
        // agent action and must still be authorised, contract-checked and
        // recorded — only the human opening a tab is exempt, because that was
        // never an agent action.
        const src = await fs.readFile(path.join(ROOT, 'tools', 'executor.js'), 'utf8');

        expect(src).toMatch(/if \(name === 'cairn_status'\)/);
        expect(src).toMatch(/buildStatusReport\(args\.section\)/);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// A contract check that cannot pass
// ─────────────────────────────────────────────────────────────────────────────

describe('the FORGE contract check can actually pass', () => {
    let validatePillarContract;

    beforeAll(async () => {
        ({ validatePillarContract } = await import('../src/contracts/pillarContracts.js'));
    });

    const CRUCIBLE = {
        sandboxed: true,
        method: 'windows_sandbox',
        assuranceTier: 'sandbox_executed',
        ranSuccessfully: true,
    };

    test('the payload the orchestrator used to send always failed', () => {
        // Pinned so the regression is legible: this is not a hypothetical
        // shape, it is what shipped and what wrote a false defect to the audit
        // log on every code turn.
        const result = validatePillarContract('forge', { code: 'Get-Date', language: 'powershell' });

        expect(result.valid).toBe(false);
        expect(result.errors.join(' ')).toMatch(/crucibleResult/);
    });

    test('the payload it sends now passes', () => {
        const result = validatePillarContract('forge', {
            code: 'Get-Date',
            language: 'powershell',
            crucibleResult: CRUCIBLE,
        });

        expect(result.valid).toBe(true);
        expect(result.errors).toEqual([]);
    });

    test('a genuinely absent crucible result still fails', () => {
        // The check keeps its meaning. Making it pass by weakening the contract
        // would have been the wrong repair — the point is that FORGE cannot
        // state its conclusion without knowing what CRUCIBLE concluded.
        const result = validatePillarContract('forge', {
            code: 'Get-Date',
            language: 'powershell',
            crucibleResult: undefined,
        });

        expect(result.valid).toBe(false);
        expect(result.errors.join(' ')).toMatch(/crucibleResult/);
    });

    test('the orchestrator sends the crucible result it already holds', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');

        expect(src).toMatch(/crucibleResult: verification\.crucibleResult/);
        // And the old two-field call is gone.
        expect(src).not.toMatch(
            /validatePillarContract\('forge', \{\s*code: verification\.code,\s*language: lang,\s*\}\)/,
        );
    });

    test('the audit logs the payload that was actually validated', async () => {
        // It logged `{ action, code }` while validating `{ code, language }`, so
        // the recorded `payloadSummary` described neither. A contract audit whose
        // payload differs from the validated one cannot be used to work out why
        // a validation failed, which is its only purpose.
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');

        expect(src).toMatch(
            /logPillarContractAudit\(sessionId, 'FORGE', forgePayload, forgeContract, forgeModel\)/,
        );
        expect(src).not.toMatch(
            /\{ action: routingPlan\.action, code: verification\.code \},\s*forgeContract/,
        );
    });
});
