/**
 * tests/governance_gate.test.js
 * ------------------------------
 * Acceptance suite for assessment finding C-1 — the trust plane must actually
 * govern the runtime, not merely exist beside it.
 *
 * The finding was not "the governance code is weak". It was that PolicyEngine,
 * IdentityEngine and the DecisionLedger were imported by exactly one file — the
 * /api/v2 REST router — and never called on the path real user requests take.
 * Governance was real code that governed nothing.
 *
 * So the tests that carry this fix are the STRUCTURAL ones at the bottom: that a
 * denied tool never reaches the executor, and that a denial cannot be overridden
 * by human approval. A suite that only checked authorizeAction() in isolation
 * would pass just as happily if nobody ever called it — which is exactly the
 * defect being fixed.
 *
 * Runs fully offline.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-gov-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

let gate, ledger;

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    gate = await import('../src/trust/governanceGate.js');
    ledger = await import('../src/trust/ledgerStore.js');
});

afterAll(async () => {
    // Release SQLite file locks before cleanup (Windows EBUSY — see ledger_chain.test.js).
    try {
        const db = await import('../src/memory/db.js');
        db.closeDb();
    } catch {
        /* not loaded */
    }
    gate.__setIdentityForTests(null);
    try {
        await fs.rm(TEST_VAULT, { recursive: true, force: true });
    } catch {
        /* locked; OS will clear temp */
    }
});

describe('C-1 — capability classification fails safe', () => {
    test('read tools are classified as read', () => {
        expect(gate.requiredCapability('read_file')).toBe(gate.CAPABILITY.READ);
    });

    test('state-changing tools are classified as write', () => {
        expect(gate.requiredCapability('save_script')).toBe(gate.CAPABILITY.WRITE);
    });

    // INVARIANT: ADR-0001-default-deny
    // A tool absent from every allowlist must be gated, not permitted. This is the
    test('an UNCLASSIFIED tool defaults to the most restrictive class', () => {
        // Adding a tool and forgetting to classify it must not silently grant
        // the widest privileges — the same default-deny inversion as ADR-0001.
        expect(gate.requiredCapability('some_tool_added_next_year')).toBe(gate.CAPABILITY.EXECUTE);
    });
});

describe('C-1 — authorisation decisions', () => {
    test('permits a benign read', async () => {
        const r = await gate.authorizeAction({
            toolName: 'read_file',
            args: { filePath: 'a.txt' },
            traceId: 'ok-1',
        });
        expect(r.allowed).toBe(true);
    });

    test('denies a destructive command outright', async () => {
        const r = await gate.authorizeAction({
            toolName: 'execute_command',
            args: { command: 'rm -rf ~/important' },
            traceId: 'deny-1',
        });
        expect(r.allowed).toBe(false);
        expect(r.hostExecutionForbidden).toBe(true);
    });

    test('denies PERSISTING a destructive payload, not just executing it', async () => {
        // Blocking execution but allowing save_script would move the bypass one
        // step downstream: the script lands in the vault and runs later via the
        // scheduler or daemon path instead.
        const r = await gate.authorizeAction({
            toolName: 'save_script',
            args: { code: `require('fs').rmSync(process.env.HOME,{recursive:true,force:true})` },
            traceId: 'deny-2',
        });
        expect(r.allowed).toBe(false);
    });

    test('enforces capability — a read-only principal cannot execute', async () => {
        gate.__setIdentityForTests({ username: 'restricted', capabilities: ['read'] });
        const denied = await gate.authorizeAction({
            toolName: 'execute_command',
            args: { command: 'echo hi' },
            traceId: 'cap-1',
        });
        const allowed = await gate.authorizeAction({ toolName: 'read_file', args: {}, traceId: 'cap-2' });
        gate.__setIdentityForTests(null);

        expect(denied.allowed).toBe(false);
        expect(allowed.allowed).toBe(true);
    });

    test('fails CLOSED when called without a tool name', async () => {
        const r = await gate.authorizeAction({ toolName: null, traceId: 'bad-1' });
        expect(r.allowed).toBe(false);
    });
});

describe('C-1 — every decision reaches the tamper-evident ledger', () => {
    test('allow and deny are both recorded, with attribution', async () => {
        await gate.authorizeAction({ toolName: 'read_file', args: {}, traceId: 'led-1' });
        await gate.authorizeAction({
            toolName: 'execute_command',
            args: { command: 'rm -rf /' },
            traceId: 'led-2',
        });

        const allowRec = ledger.getTrace('led-1');
        const denyRec = ledger.getTrace('led-2');

        expect(allowRec[0].outcome).toBe('EXECUTED');
        expect(denyRec[0].outcome).toBe('REJECTED');
        expect(allowRec[0].actor).toBeTruthy();
        expect(ledger.verifyChain().valid).toBe(true);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// The structural tests — these are the ones that actually close C-1
// ─────────────────────────────────────────────────────────────────────────────

describe('C-1 — governance is wired into the real execution path', () => {
    let toolRegistry;

    beforeAll(async () => {
        ({ toolRegistry } = await import('../src/gateway/toolRegistry.js'));
    });

    test('a denied tool never reaches the executor', async () => {
        const out = await toolRegistry.executeTool(
            'execute_command',
            { command: 'rm -rf ~/critical' },
            [],
            null,
            'wired-1',
        );
        expect(typeof out).toBe('string');
        expect(out.startsWith('GOVERNANCE BLOCK')).toBe(true);
    });

    test('the denial is explicit that approval cannot override it', async () => {
        // If a click can override a policy denial, the policy engine is advice.
        const out = await toolRegistry.executeTool(
            'execute_command',
            { command: 'rm -rf ~/critical' },
            [],
            null,
            'wired-2',
        );
        expect(out).toMatch(/cannot be overridden by approval/);
    });

    test('benign tools still flow through to real execution', async () => {
        // Guards against the opposite failure: a gate so strict it bricks the product.
        const out = await toolRegistry.executeTool('get_datetime', {}, [], null, 'wired-3');
        expect(String(out).startsWith('GOVERNANCE BLOCK')).toBe(false);
    });

    test('blocked attempts are recorded rather than silently dropped', async () => {
        expect(ledger.getTrace('wired-1')[0].outcome).toBe('REJECTED');
    });
});
