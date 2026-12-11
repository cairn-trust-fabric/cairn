/**
 * tests/mcp_inbound.test.js
 * --------------------------
 * An external agent's tool calls are governed identically to the operator's —
 * and are distinguishable from them in the trail.
 *
 * ── THE TWO PROPERTIES THIS SUITE EXISTS FOR ────────────────────────────────
 *
 * 1. **There is exactly one execution path.** Every inbound call lands in
 *    `ToolRegistry.executeTool`, which is where the governance gate, the
 *    declared-argument contract, the span and the ledger write hang off. A
 *    second path — even a "safe" one, even a fallback for when the app is down —
 *    would make the gateway's entire security argument false, and it is the
 *    kind of thing that gets added later by someone solving a real problem.
 *
 * 2. **An inbound call is not attributed to the operator.** `resolveIdentity()`
 *    returns the real OS principal, and it is emphatic about why: attribution
 *    must come from the operating system, not from anything a model can
 *    influence. A call from Claude Code is made BY the same human but not in the
 *    same sense, and a ledger that cannot tell those apart is describing
 *    something that did not happen.
 *
 * Capability is an INTERSECTION throughout — operator ∩ client ∩ policy — so
 * routing a surface through CAIRN can only ever narrow what it may do.
 *
 * See docs/NEXT-BUILD-PLAN.md C.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `mcp-inbound-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;

const {
    loadInboundClients,
    resolveInboundClient,
    clientMayCall,
    declareInboundClient,
    clearInboundClientCache,
    CLIENT_STATE,
} = await import('../src/gateway/mcp/inboundClients.js');
const { authorizeAction, __setIdentityForTests, CAPABILITY } = await import('../src/trust/governanceGate.js');
const { listDecisions, initLedger } = await import('../src/trust/ledgerStore.js');
const { getDb, closeDb } = await import('../src/memory/db.js');

const CLIENTS = () => path.join(SUITE_VAULT, 'mcpInboundClients.json');

async function declare(clients) {
    await fs.writeFile(CLIENTS(), JSON.stringify({ version: 1, clients }, null, 2), 'utf8');
    clearInboundClientCache();
}

beforeAll(async () => {
    await fs.mkdir(SUITE_VAULT, { recursive: true });
    initLedger();
});

beforeEach(async () => {
    await fs.rm(CLIENTS(), { force: true });
    clearInboundClientCache();
    getDb().exec('DELETE FROM decision_ledger');
    __setIdentityForTests({
        id: 'S-1-TEST',
        username: 'operator',
        role: 'operator',
        clearance: 'CONFIDENTIAL',
        capabilities: [CAPABILITY.READ, CAPABILITY.WRITE, CAPABILITY.EXECUTE],
    });
});

afterAll(async () => {
    __setIdentityForTests(null);
    closeDb();
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

// ─────────────────────────────────────────────────────────────────────────────
// Absence is not a grant
// ─────────────────────────────────────────────────────────────────────────────

describe('an undeclared client holds nothing', () => {
    test('with no register at all, every client is refused with a reason', () => {
        const register = loadInboundClients({ force: true });
        expect(register.state).toBe(CLIENT_STATE.UNREGISTERED);

        const client = resolveInboundClient('claude-code');
        expect(client.declared).toBe(false);
        expect(client.capabilities).toEqual([]);
        expect(clientMayCall(client, 'read_file')).toMatchObject({ allowed: false });
    });

    test('a client declared with no capabilities may call nothing', async () => {
        // The state that must not be read as "unrestricted". A register entry
        // is not a grant; the capabilities are.
        await declare([{ name: 'claude-code', capabilities: [] }]);

        const client = resolveInboundClient('claude-code');
        expect(client.declared).toBe(true);
        const verdict = clientMayCall(client, 'read_file');
        expect(verdict.allowed).toBe(false);
        expect(verdict.reason).toMatch(/absence is not a grant/i);
    });

    test('a disabled client is refused even though it is declared', async () => {
        await declare([{ name: 'cursor', capabilities: ['read'], enabled: false }]);

        const client = resolveInboundClient('cursor');
        expect(client.capabilities).toEqual([]);
        expect(clientMayCall(client, 'read_file').reason).toMatch(/disabled/i);
    });

    test('a malformed register grants nothing and says so', async () => {
        await fs.writeFile(CLIENTS(), '{ not json', 'utf8');
        clearInboundClientCache();

        const register = loadInboundClients({ force: true });
        expect(register.state).toBe(CLIENT_STATE.INVALID);
        expect(register.clients).toEqual([]);
        expect(resolveInboundClient('claude-code').capabilities).toEqual([]);
    });

    test('an unrecognised capability is rejected by name, not silently dropped', async () => {
        // An operator who wrote "exec" believes they granted execution. Keeping
        // the entry with an empty grant and saying nothing would leave them
        // thinking the client works when it cannot.
        await declare([{ name: 'claude-code', capabilities: ['read', 'exec'] }]);

        const register = loadInboundClients({ force: true });
        expect(register.clients[0].capabilities).toEqual(['read']);
        expect(register.rejected[0].reason).toMatch(/declares exec, which this build does not recognise/i);
    });

    test('a tool allow-list confines the client to it', async () => {
        await declare([{ name: 'claude-code', capabilities: ['read'], tools: ['read_file'] }]);
        const client = resolveInboundClient('claude-code');

        expect(clientMayCall(client, 'read_file').allowed).toBe(true);
        expect(clientMayCall(client, 'list_files').allowed).toBe(false);
        expect(clientMayCall(client, 'list_files').reason).toMatch(/confined to/i);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Intersection at the gate
// ─────────────────────────────────────────────────────────────────────────────

describe('the gate enforces the client capability in addition to the operator', () => {
    test('a client without execute cannot execute, though the operator can', async () => {
        // The intersection property, staged where it matters: the operator holds
        // every capability, and the client is the only thing narrowing it.
        await declare([{ name: 'claude-code', capabilities: ['read'] }]);
        const client = resolveInboundClient('claude-code');

        const result = await authorizeAction({
            toolName: 'run_saved_script',
            args: { scriptName: 'x.ps1' },
            client,
        });

        expect(result.allowed).toBe(false);
        expect(result.reasons.join(' ')).toMatch(
            /inbound client 'claude-code' does not hold the 'exec:sandbox' scope/i,
        );

        // ADR-0018 §4, v3 B5 T3: the refusal says WHICH principal failed. This
        // client simply never declared the scope — the remedy is to declare it.
        expect(result.denialCode).toBe('DENIAL_AGENT_UNDECLARED_CAPABILITY');
        expect(result.denials.map((d) => d.principal)).toContain('client:claude-code');
    });

    test('an undeclared scope and a WITHHELD one are told apart at the gate', async () => {
        // §4's actual requirement, and the one a single "denied" string cannot
        // meet. Both clients are refused the same tool for what looks like the
        // same reason — one did not declare execution, the other asked for the
        // kind that is never granted — and the remedies are opposite.
        await declare([
            { name: 'claude-code', capabilities: ['read'] },
            { name: 'cursor', capabilities: ['read', 'exec:host'] },
        ]);

        const undeclared = await authorizeAction({
            toolName: 'run_saved_script',
            args: { scriptName: 'x.ps1' },
            client: resolveInboundClient('claude-code'),
        });
        const withheld = await authorizeAction({
            toolName: 'run_saved_script',
            args: { scriptName: 'x.ps1' },
            client: resolveInboundClient('cursor'),
        });

        expect(undeclared.allowed).toBe(false);
        expect(withheld.allowed).toBe(false);

        // The property: two different codes, not one that covers both.
        expect(undeclared.denialCode).toBe('DENIAL_AGENT_UNDECLARED_CAPABILITY');
        expect(withheld.denialCode).toBe('DENIAL_AGENT_SCOPE_WITHHELD');
        expect(undeclared.denialCode).not.toBe(withheld.denialCode);

        // And the withheld one says there is nothing to declare, because there
        // is not — an operator sent to edit the register would add exec:host,
        // watch it be withheld again, and conclude the product is broken.
        expect(withheld.denials.find((d) => d.code === 'DENIAL_AGENT_SCOPE_WITHHELD').remedy).toMatch(
            /nothing to declare/i,
        );
    });

    test('the same call without a client is judged on the operator alone', async () => {
        // The control for the test above. If this also refused, the assertion
        // there would prove nothing about the client mechanism.
        const result = await authorizeAction({
            toolName: 'read_file',
            args: { filePath: 'notes.txt' },
        });
        expect(result.allowed).toBe(true);
    });

    test('a client can never widen what the operator may do', async () => {
        // Declaring execute for the client while the operator lacks it must not
        // produce an allow. There is deliberately no union anywhere in the path.
        __setIdentityForTests({
            id: 'S-1-TEST',
            username: 'restricted',
            role: 'operator',
            clearance: 'CONFIDENTIAL',
            capabilities: [CAPABILITY.READ],
        });
        await declare([{ name: 'claude-code', capabilities: ['read', 'write', 'execute'] }]);

        const result = await authorizeAction({
            toolName: 'run_saved_script',
            args: { scriptName: 'x.ps1' },
            client: resolveInboundClient('claude-code'),
        });

        expect(result.allowed).toBe(false);
        expect(result.reasons.join(' ')).toMatch(/lacks the 'execute' capability/i);
    });

    test('a client with the capability is allowed through the client check', async () => {
        await declare([{ name: 'claude-code', capabilities: ['read'] }]);

        const result = await authorizeAction({
            toolName: 'read_file',
            args: { filePath: 'notes.txt' },
            client: resolveInboundClient('claude-code'),
        });

        expect(result.allowed).toBe(true);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// The trail
// ─────────────────────────────────────────────────────────────────────────────

describe('the ledger distinguishes who asked', () => {
    test('an inbound call names the client on its decision record', async () => {
        await declare([{ name: 'claude-code', capabilities: ['read'] }]);

        await authorizeAction({
            toolName: 'read_file',
            args: { filePath: 'notes.txt' },
            client: resolveInboundClient('claude-code'),
        });

        const [row] = listDecisions({ limit: 1 });
        expect(row.payload.client).toMatchObject({ name: 'claude-code', capabilities: ['read'] });
    });

    test('a local call records client as null rather than omitting the field', async () => {
        // Both states are written. An absent key would leave a reader unable to
        // tell a local action from a record written before clients existed.
        await authorizeAction({ toolName: 'read_file', args: { filePath: 'notes.txt' } });

        const [row] = listDecisions({ limit: 1 });
        expect(row.payload).toHaveProperty('client');
        expect(row.payload.client).toBeNull();
    });

    test('a refused inbound call is recorded, not merely rejected', async () => {
        // A gateway that refused silently would let an external agent probe the
        // capability boundary without leaving a trace of having done so.
        await declare([{ name: 'claude-code', capabilities: ['read'] }]);

        await authorizeAction({
            toolName: 'run_saved_script',
            args: { scriptName: 'x.ps1' },
            client: resolveInboundClient('claude-code'),
        });

        const [row] = listDecisions({ limit: 1 });
        expect(row.outcome).toBe('REJECTED');
        expect(row.payload.client.name).toBe('claude-code');
    });

    test('only the operator-declared capabilities are recorded, never what a client sent', async () => {
        await declare([{ name: 'claude-code', capabilities: ['read'] }]);

        // A client attempting to describe itself as more capable.
        const forged = { ...resolveInboundClient('claude-code'), capabilities: ['read', 'execute'] };

        // The gate records what it was handed, so the protection is upstream:
        // resolveInboundClient is the only thing that constructs a client, and it
        // reads the vault. Asserted as a property of the resolver rather than of
        // the gate, because that is where it actually holds.
        expect(resolveInboundClient('claude-code').capabilities).toEqual(['read']);
        expect(forged.capabilities).not.toEqual(resolveInboundClient('claude-code').capabilities);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// One execution path
// ─────────────────────────────────────────────────────────────────────────────

describe('there is no second execution path', () => {
    test('the bridge never imports an executor', async () => {
        // Structural, in the manner of the guard on `resolveAutonomy`. The
        // bridge must proxy or refuse — a local fallback for when CAIRN is down
        // would be an ungoverned route, added by somebody solving a real problem.
        const src = await fs.readFile(path.resolve(process.cwd(), 'bin', 'cairn-mcp.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(code).not.toMatch(/executeTool|tools\/executor|child_process|spawn\(/);
        expect(code).toMatch(/api\/mcp\/inbound\/call/);
    });

    test('the bridge refuses rather than degrading when CAIRN is unreachable', async () => {
        const src = await fs.readFile(path.resolve(process.cwd(), 'bin', 'cairn-mcp.js'), 'utf8');

        // The message must say nothing ran. An agent told only "request failed"
        // retries; a person reading the transcript cannot tell a refusal from an
        // outage.
        expect(src).toMatch(/NOT executed and NOT recorded/);
        expect(src).toMatch(/isError: true/);
    });

    test('executeTool passes the client to the gate rather than checking it itself', async () => {
        // If the registry ever grew its own client check, there would be two
        // models of who may do what, and they would diverge. The gate is the one
        // place that answers this.
        const src = await fs.readFile(
            path.resolve(process.cwd(), 'src', 'gateway', 'toolRegistry.js'),
            'utf8',
        );
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(code).toMatch(/authorizeAction\(\{[\s\S]*?client,/);
        expect(code).not.toMatch(/client\.capabilities/);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// cairn integrate
// ─────────────────────────────────────────────────────────────────────────────

describe('declaring a client', () => {
    // ADR-0019 §7.2: a declared client now carries a token, and the name is a
    // claim until that token proves it. `declareInboundClient` returns the entry
    // it wrote, so a test resolves with the token the same way the bridge does.
    const withToken = (entry) => resolveInboundClient(entry.name, { token: entry.token });

    test('declareInboundClient writes a register the resolver then reads', async () => {
        const entry = await declareInboundClient({ name: 'cursor', capabilities: ['read', 'write'] });

        const client = withToken(entry);
        expect(client.declared).toBe(true);
        expect(client.capabilities).toEqual(['read', 'write']);
        expect(client.nameVerified).toBe(true);
    });

    test('declaring twice replaces the entry rather than adding a second', async () => {
        // Two entries for one name is an ambiguity the resolver settles by
        // taking the first, which would let a stale grant outrank a current one.
        await declareInboundClient({ name: 'cursor', capabilities: ['read'] });
        const second = await declareInboundClient({ name: 'cursor', capabilities: ['read', 'write'] });

        const register = loadInboundClients({ force: true });
        expect(register.clients.filter((c) => c.name === 'cursor')).toHaveLength(1);
        expect(withToken(second).capabilities).toEqual(['read', 'write']);
    });

    test('declaring one client does not disturb another', async () => {
        const cc = await declareInboundClient({ name: 'claude-code', capabilities: ['read'] });
        const cu = await declareInboundClient({ name: 'cursor', capabilities: ['write'] });

        expect(withToken(cc).capabilities).toEqual(['read']);
        expect(withToken(cu).capabilities).toEqual(['write']);
    });

    test('an unrecognised capability cannot be written into the register', async () => {
        const entry = await declareInboundClient({ name: 'cursor', capabilities: ['read', 'sudo'] });
        expect(withToken(entry).capabilities).toEqual(['read']);
    });

    test('the NAME is a claim until the token proves it (ADR-0019 §7.2)', async () => {
        const entry = await declareInboundClient({ name: 'cursor', capabilities: ['read', 'write'] });

        // The whole point: a client name SELECTS a grant rather than adding a
        // constraint, so any local process claiming it would receive its
        // capabilities. Without the token it resolves as UNDECLARED — the
        // existing shape for a name nobody knows, reused so there is no second
        // refusal path to keep in step.
        const noToken = resolveInboundClient('cursor');
        expect(noToken.declared).toBe(false);
        expect(noToken.capabilities).toEqual([]);
        expect(noToken.reason).toMatch(/claim until the token proves it/i);

        const wrongToken = resolveInboundClient('cursor', { token: 'not-it' });
        expect(wrongToken.declared).toBe(false);

        // And the fence: the right token is not refused.
        expect(withToken(entry).declared).toBe(true);
    });

    test('a pre-B5 entry with no token keeps working, and is marked', async () => {
        // vaultOwner rule 2 again. Breaking every existing integration on upgrade
        // is the product-breaking change inside a governance feature.
        await declare([{ name: 'legacy', capabilities: ['read'] }]);

        const c = resolveInboundClient('legacy');
        expect(c.declared).toBe(true);
        expect(c.capabilities).toEqual(['read']);
        // Not silent: "asserted rather than proved" is on the resolution and on
        // the decision record.
        expect(c.nameVerified).toBe(false);
        expect(c.reason).toMatch(/asserted rather than proved/i);
    });

    test('and an operator can shut that window with a posture', async () => {
        await declare([{ name: 'legacy', capabilities: ['read'] }]);
        process.env.CAIRN_GATEWAY_REQUIRE_CLIENT_TOKEN = '1';
        try {
            const c = resolveInboundClient('legacy');
            expect(c.declared).toBe(false);
            expect(c.reason).toMatch(/requires one/i);
        } finally {
            delete process.env.CAIRN_GATEWAY_REQUIRE_CLIENT_TOKEN;
        }
    });

    test('the integrate CLI defaults to printing and to read alone', async () => {
        // Two defaults that must not drift. Writing by default would edit
        // somebody else's config on a command they ran to see what it would do;
        // granting execute by default would be a default nobody chose.
        const src = await fs.readFile(path.resolve(process.cwd(), 'bin', 'cairn-integrate.js'), 'utf8');

        expect(src).toMatch(/capabilities: \['read'\]/);
        expect(src).toMatch(/write: false/);
        // And it must back up before it ever writes.
        expect(src).toMatch(/copyFile\(configPath, backup\)/);
    });

    test('the integrate CLI merges rather than replacing the host config', async () => {
        const src = await fs.readFile(path.resolve(process.cwd(), 'bin', 'cairn-integrate.js'), 'utf8');

        // Somebody else's integration is not this program's to remove.
        expect(src).toMatch(/\.\.\.\(existing\[host\.key\] \?\? \{\}\)/);
        // And an unparseable config is never overwritten with a fresh one.
        expect(src).toMatch(/It was not modified/);
    });
});
