/**
 * tests/composite_principal.test.js
 * ----------------------------------
 * ADR-0018. v3 B5 — the acceptance the execution plan names for this item.
 *
 * Covers the narrow scope vocabulary and the rule that `exec:host` is
 * structurally unavailable to a gateway agent (§3), the denial codes (§4), and
 * that a delegation chain is **reached** through the registry (§2 via ADR-0019
 * §7). The signing, expiry, revocation and intersection mechanics themselves live
 * in `tests/agent_manifests.test.js`, driven against real keypairs.
 *
 * This header said "T2/T4 only" for a day and was stale by the end of it. The
 * `describe` names are the current answer; a summary that has to be maintained
 * beside them is a second source of truth for what is covered.
 *
 * ── THE POSITIVE CASE IS HALF THE TEST ──────────────────────────────────────
 *
 * A suite that only proved "the gateway agent was refused" would pass against a
 * build that refused gateway agents everything — which closes the gap by breaking
 * the product, and would have looked like success. So every refusal below is
 * fenced by something that must still work.
 *
 * ── AND ONE LIMIT, STATED RATHER THAN DISCOVERED ────────────────────────────
 *
 * The sandbox ROUTE is asserted structurally rather than by running it. Driving
 * `execute_command` through `runInSandbox` needs Docker or Windows Sandbox on the
 * host, which CI has neither of, and a test that silently skipped when they were
 * absent would report a pass for the case it never ran — §72.5's point exactly.
 * What is asserted instead is that the inbound branch has no path to the host at
 * all: it returns a sandbox result or a refusal, and the absence of a third
 * branch is the property that matters.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `composite-principal-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const {
    AGENT_SCOPE,
    INBOUND_UNGRANTABLE,
    inboundMayHold,
    inboundScopeRequiredFor,
    internalCapabilityFor,
    normaliseAgentScopes,
    describeScopeAdjustments,
    netScopeHost,
} = await import('../src/trust/agentScopes.js');
const executorModule = await import('../tools/executor.js');
const { executeTool, HOST_EXECUTION_TOOLS } = executorModule;
const { formatDenial } = await import('../src/trust/governanceGate.js');
const manifestModule = await import('../src/trust/agentManifest.js');
// The REGISTRY, not tools/executor.js. The native executor runs tools; the
// registry is what calls authorizeAction before it. The first draft of the chain
// tests below used the executor and passed a chain nothing ever read — the same
// class of mistake as the item they were written to prove was fixed.
const { toolRegistry } = await import('../src/gateway/toolRegistry.js');
const { DENIAL, EMITTED_BY_GATE, DENIAL_PRINCIPAL, DENIAL_REMEDY, primaryDenial } =
    await import('../src/trust/denialCodes.js');

describe('exec:host is unavailable, not refusable', () => {
    test('no capability an inbound agent can need ever resolves to exec:host', () => {
        // Driven over every input rather than the interesting one. §3 asks for the
        // ABSENCE of a path, and a test of the execute case alone would pass
        // against a function that answered exec:host for something else later.
        const everyCapability = ['read', 'write', 'execute', 'admin', '', null, undefined, 'EXECUTE'];
        for (const cap of everyCapability) {
            expect(inboundScopeRequiredFor(cap)).not.toBe(AGENT_SCOPE.EXEC_HOST);
        }
        // And the one that matters resolves to the sandbox, not to nothing —
        // otherwise the rule would be enforced by breaking execution entirely.
        expect(inboundScopeRequiredFor('execute')).toBe(AGENT_SCOPE.EXEC_SANDBOX);
    });

    test('a declaration of exec:host is withheld, and reported by name', () => {
        const r = normaliseAgentScopes([AGENT_SCOPE.FS_READ, AGENT_SCOPE.EXEC_HOST]);

        expect(r.scopes).toEqual([AGENT_SCOPE.FS_READ]);
        expect(r.withheld).toEqual([AGENT_SCOPE.EXEC_HOST]);
        // Not an unknown string: the operator wrote something this build
        // understands and deliberately does not grant, and those have different
        // remedies — one is a typo and the other is a rule.
        expect(r.unknown).toEqual([]);

        const said = describeScopeAdjustments('cursor', r);
        expect(said).toMatch(/never granted/i);
        expect(said).toMatch(/ADR-0018/);
    });

    test('the withheld set is data, and exec:host is in it', () => {
        expect(INBOUND_UNGRANTABLE).toContain(AGENT_SCOPE.EXEC_HOST);
        expect(inboundMayHold(AGENT_SCOPE.EXEC_HOST)).toBe(false);
        // The fence: everything else remains holdable, or the rule is "refuse
        // agents" wearing the name of a narrower one.
        expect(inboundMayHold(AGENT_SCOPE.EXEC_SANDBOX)).toBe(true);
        expect(inboundMayHold(AGENT_SCOPE.FS_READ)).toBe(true);
        expect(inboundMayHold(AGENT_SCOPE.FS_WRITE_WORKSPACE)).toBe(true);
    });
});

describe('what an existing declaration becomes', () => {
    test('a pre-B5 execute narrows to exec:sandbox rather than being refused', () => {
        // Measured on 2026-09-03: cairn-integrate declared BOTH cursor and
        // claude-code exactly like this. Refusing them would have broken the
        // default integration; granting exec:host is what the item exists to stop.
        const r = normaliseAgentScopes(['read', 'write', 'execute']);

        expect(r.scopes).toEqual([
            AGENT_SCOPE.FS_READ,
            AGENT_SCOPE.FS_WRITE_WORKSPACE,
            AGENT_SCOPE.EXEC_SANDBOX,
        ]);
        expect(r.scopes).not.toContain(AGENT_SCOPE.EXEC_HOST);
        expect(r.narrowed.map((n) => n.from)).toEqual(['read', 'write', 'execute']);
    });

    test('the narrowing is disclosed, and says what actually changes', () => {
        const said = describeScopeAdjustments('claude-code', normaliseAgentScopes(['execute']));
        expect(said).toMatch(/runs in a container/i);
    });

    test('a client that only reads is NOT told its commands now run in a container', () => {
        // The regression. The consequence sentence was unconditional, so it
        // appeared beside a read-only client and told an operator something true
        // about a capability that client does not hold. A true statement in the
        // wrong place is the failure `form-hint-warning` exists for.
        const said = describeScopeAdjustments('reader', normaliseAgentScopes(['read']));
        expect(said).toMatch(/fs:read/);
        expect(said).not.toMatch(/container/i);
    });

    test('an unrecognised string is dropped by name, not silently', () => {
        const r = normaliseAgentScopes(['exec', 'read']);
        expect(r.unknown).toEqual(['exec']);
        expect(r.scopes).toEqual([AGENT_SCOPE.FS_READ]);
        expect(describeScopeAdjustments('x', r)).toMatch(/does not recognise/i);
    });
});

describe('one mapping from a scope to CAIRN’s three', () => {
    test('each scope maps, and both execute scopes map to the same capability', () => {
        expect(internalCapabilityFor(AGENT_SCOPE.FS_READ)).toBe('read');
        expect(internalCapabilityFor(AGENT_SCOPE.FS_WRITE_WORKSPACE)).toBe('write');
        // The gate keeps ONE notion of what a tool needs; the distinction between
        // container and host lives in the scope, not in a fourth capability.
        expect(internalCapabilityFor(AGENT_SCOPE.EXEC_SANDBOX)).toBe('execute');
        expect(internalCapabilityFor(AGENT_SCOPE.EXEC_HOST)).toBe('execute');
    });

    test('a network scope grants no capability of its own', () => {
        // It narrows where an existing capability may reach. Mapping it to `read`
        // would silently widen the client's tool surface by declaring a domain.
        expect(internalCapabilityFor('net:http:api.github.com')).toBeNull();
        expect(netScopeHost('net:http:api.github.com')).toBe('api.github.com');
        expect(netScopeHost('fs:read')).toBeNull();
    });
});

describe('§4 — a denial names which principal failed', () => {
    // ── THE PROPERTY IS DISTINGUISHABILITY, NOT PRESENCE ────────────────────
    //
    // A build that returned DENIAL_POLICY for everything would satisfy "there is
    // a code" and satisfy nothing §4 asks for. The remedies are unrelated —
    // grant the human a role, declare a scope for the agent, change corporate
    // policy — so the test that matters is that two different failures produce
    // two different codes.

    test('the vocabulary does not imply controls this build does not have', () => {
        // DELEGATION_DEPTH and AGENT_UNVERIFIED belong to §2 and §5, which are
        // not built. They exist as names so the set is closed; a test holds them
        // out of the emitted list so the vocabulary cannot be read as a claim.
        expect(EMITTED_BY_GATE).not.toContain(DENIAL.DELEGATION_DEPTH);
        expect(EMITTED_BY_GATE).not.toContain(DENIAL.AGENT_UNVERIFIED);
        expect(EMITTED_BY_GATE).toContain(DENIAL.AGENT_SCOPE_WITHHELD);
    });

    test('every code names a principal and a remedy', () => {
        for (const code of Object.values(DENIAL)) {
            expect(DENIAL_PRINCIPAL[code]).toBeTruthy();
            // A code without a remedy is a label. The whole argument for
            // distinct codes is that the fixes differ.
            expect(DENIAL_REMEDY[code]).toBeTruthy();
        }
    });

    test('an undeclared scope and a withheld one are DIFFERENT codes', () => {
        // The pair this build added §4's seventh code for. Declaring more fixes
        // the first and can never fix the second, so an operator sent to edit
        // the register for a withheld scope will add exec:host, watch it be
        // withheld again, and conclude the product is broken.
        expect(DENIAL.AGENT_UNDECLARED_CAPABILITY).not.toBe(DENIAL.AGENT_SCOPE_WITHHELD);
        expect(DENIAL_REMEDY[DENIAL.AGENT_SCOPE_WITHHELD]).toMatch(/nothing to declare/i);
        expect(DENIAL_REMEDY[DENIAL.AGENT_UNDECLARED_CAPABILITY]).toMatch(/declare/i);
    });

    test('the caller is shown the code whose remedy is theirs', () => {
        // An agent told CORPORATE_POLICY when it also failed its own declaration
        // goes to its administrator instead of fixing the manifest it controls.
        const both = [
            { code: DENIAL.CORPORATE_POLICY, principal: 'policy' },
            { code: DENIAL.AGENT_UNDECLARED_CAPABILITY, principal: 'client:x' },
        ];
        expect(primaryDenial(both).code).toBe(DENIAL.AGENT_UNDECLARED_CAPABILITY);

        const withheldToo = [...both, { code: DENIAL.AGENT_SCOPE_WITHHELD, principal: 'client:x' }];
        expect(primaryDenial(withheldToo).code).toBe(DENIAL.AGENT_SCOPE_WITHHELD);

        expect(primaryDenial([])).toBeNull();
    });

    test('a fail-closed denial carries an EMPTY code rather than an invented one', () => {
        // The gate's catch-all refuses before or instead of the checks that
        // produce codes. Naming a principal there would say which one failed
        // when none was consulted — the flattering default with a new subject.
        const failClosed = formatDenial(
            { reasons: ['Governance gate error: boom'], denials: [], denialCode: null, decisionId: null },
            'x',
        );
        expect(failClosed).toMatch(/GOVERNANCE BLOCK/);
        expect(failClosed).not.toMatch(/DENIAL_/);
    });

    test('the refusal reads as prose first and carries the code after it', () => {
        const text = formatDenial(
            {
                reasons: ["Inbound client 'cursor' does not hold the 'exec:sandbox' scope."],
                denials: [
                    {
                        code: DENIAL.AGENT_SCOPE_WITHHELD,
                        principal: 'client:cursor',
                        reason: 'x',
                        remedy: DENIAL_REMEDY[DENIAL.AGENT_SCOPE_WITHHELD],
                    },
                ],
                denialCode: DENIAL.AGENT_SCOPE_WITHHELD,
                decisionId: 'd1',
            },
            'execute_command',
        );

        // The sentence leads. A refusal opening with an identifier reads as a
        // system error and sends a person looking for a bug.
        expect(text.indexOf('does not hold')).toBeLessThan(text.indexOf('DENIAL_'));
        expect(text).toContain('DENIAL_AGENT_SCOPE_WITHHELD (client:cursor)');
        expect(text).toMatch(/nothing to declare/i);
    });

    test('the gateway classifier reads the code, not the wording around it', async () => {
        const { classifyToolResult } = await import('../src/gateway/mcp/inboundResult.js');

        const denial = formatDenial(
            {
                reasons: ['whatever this sentence is later rewritten to say'],
                denials: [{ code: DENIAL.OPERATOR_CLEARANCE, principal: 'operator:ada', remedy: 'r' }],
                denialCode: DENIAL.OPERATOR_CLEARANCE,
                decisionId: null,
            },
            'x',
        );

        // Was DENIAL_POLICY for every gate refusal — true of all of them and
        // useful for none. It now travels on the note the gate leaves, because
        // the adversarial review showed the prose could be forged by tool
        // output (2026-09-04).
        expect(
            classifyToolResult(denial, { refusal: { source: 'gate', code: DENIAL.OPERATOR_CLEARANCE } }),
        ).toEqual({ denied: true, code: DENIAL.OPERATOR_CLEARANCE });

        // And the prose alone no longer establishes a refusal at all.
        expect(classifyToolResult('GOVERNANCE BLOCK: nope.')).toEqual({ denied: false, code: null });
    });
});

describe('the executor refuses the host, and does not refuse everything', () => {
    const CLIENT = { name: 'claude-code', scopes: [AGENT_SCOPE.EXEC_SANDBOX], capabilities: ['execute'] };

    test('every host-reaching tool is named in one place', () => {
        expect(HOST_EXECUTION_TOOLS.has('execute_command')).toBe(true);
        expect(HOST_EXECUTION_TOOLS.has('run_saved_script')).toBe(true);
        expect(HOST_EXECUTION_TOOLS.has('run_daemon_script')).toBe(true);
    });

    test('a gateway agent calling a host tool with no sandboxed route is refused, naming the rule', async () => {
        const out = await executeTool('run_saved_script', { scriptName: 'x.ps1' }, [], null, null, {
            client: CLIENT,
        });

        expect(out).toMatch(/GOVERNANCE BLOCK/);
        expect(out).toMatch(/ADR-0018/);
        // The remedy is named, and it is the right one: this is the absence of a
        // route, not of a permission, and only one of those is the operator's to fix.
        expect(out).toMatch(/no\s+sandboxed route/i);
    });

    test('THE FENCE: the same tool is not refused when the operator asks', async () => {
        // No client — a first-party call. It must reach the ordinary path, which
        // for a script that is not in the vault is its own refusal — a DIFFERENT
        // one. If this ever returns the ADR-0018 message, the rule has stopped
        // being about gateway agents and started being about everybody.
        const out = await executeTool('run_saved_script', { scriptName: 'nope.ps1' }, [], null, null);
        expect(String(out)).not.toMatch(/ADR-0018/);
    });

    test('and a non-executing tool is untouched for a gateway agent', async () => {
        // The second fence. `get_vault_index` is not host execution, so the rule
        // has nothing to say about it and must say nothing.
        const out = await executeTool('get_vault_index', {}, [], null, null, { client: CLIENT });
        expect(String(out)).not.toMatch(/GOVERNANCE BLOCK/);
    });
});

describe('the chain is REACHED, not merely resolvable (ADR-0019 §7.1)', () => {
    // ── WHY THIS BLOCK EXISTS ───────────────────────────────────────────────
    //
    // B5 T5-T7 built manifests, delegation and revocation, and on 2026-09-03
    // NOTHING PASSED AN agentChain — §82's defect, a mechanism with no caller
    // while the documents around it read as though it had one. ADR-0019 §7
    // answered how an identity arrives over the wire; these tests are what stops
    // the answer being written down and not connected.

    const { signAgentManifest, generatePublisherKeypair, _clearManifestCache } = manifestModule;
    const keys = generatePublisherKeypair();

    async function publishAgent(agentId, capabilities, maxDelegationDepth = 2) {
        const dir = path.join(SUITE_VAULT, 'agents', agentId);
        await fs.mkdir(dir, { recursive: true });
        await fs.mkdir(path.join(SUITE_VAULT, 'agents', 'publishers'), { recursive: true });
        await fs.writeFile(
            path.join(SUITE_VAULT, 'agents', 'publishers', 'acme.pem'),
            keys.publicKey,
            'utf8',
        );
        const signed = signAgentManifest(
            { agentId, publisher: 'acme', version: '1.0.0', capabilities, maxDelegationDepth },
            keys.privateKey,
        );
        await fs.writeFile(path.join(dir, 'agent-manifest.json'), JSON.stringify(signed), 'utf8');
        _clearManifestCache();
    }

    // A READ tool, deliberately. An execute tool is stopped by T2's host guard
    // before the gate runs, so a test using one would prove the earlier control
    // rather than this one — which is exactly what the first draft of this test
    // did, and the message it got back is what said so.
    const READER = { name: 'claude-code', scopes: ['fs:read'], capabilities: ['read'], declared: true };

    test('a chain that does not hold the scope refuses, THROUGH the registry', async () => {
        // The manifest grants sandboxed execution and NOT reading, so the
        // intersection drops the one scope this tool needs.
        await publishAgent('exec-only-agent', ['exec:sandbox']);

        const out = await toolRegistry.executeTool('get_vault_index', {}, [], null, null, {
            client: READER,
            agentChain: ['exec-only-agent'],
        });

        expect(String(out)).toMatch(/GOVERNANCE BLOCK/);
        expect(String(out)).toMatch(/does not collectively hold/i);
        expect(String(out)).toMatch(/DENIAL_AGENT_UNDECLARED_CAPABILITY/);
    });

    test('and a chain that DOES hold it is not refused for that reason', async () => {
        // The second fence. Without it, a build that refused every chain would
        // pass the test above and look like the feature working.
        await publishAgent('reader-agent', ['fs:read']);
        const out = await toolRegistry.executeTool('get_vault_index', {}, [], null, null, {
            client: READER,
            agentChain: ['reader-agent'],
        });
        expect(String(out)).not.toMatch(/does not collectively hold/i);
    });

    test('THE FENCE: the same call without a chain is not refused for that reason', async () => {
        // If this also complained about a chain, the assertion above would prove
        // nothing about the chain being consulted.
        const out = await toolRegistry.executeTool('get_vault_index', {}, [], null, null, {
            client: READER,
        });
        expect(String(out)).not.toMatch(/does not collectively hold/i);
    });

    test('the wire carries it, through ONE handler for both transports', async () => {
        // The hops between a socket and the gate. A behavioural test cannot reach
        // them without standing up the HTTP server, and the property is structural
        // anyway: the value has to be READ from the request, HANDED to the shared
        // handler, and passed on from there — a break in any hop is invisible from
        // both ends.
        //
        // Rewritten when C4 extracted `inboundHandler.js`. The first version
        // asserted a line in server.js that the extraction moved, which is a test
        // pinned to a location rather than to a property.
        const server = await fs.readFile(new URL('../src/api/server.js', import.meta.url), 'utf8');
        const handler = await fs.readFile(
            new URL('../src/gateway/mcp/inboundHandler.js', import.meta.url),
            'utf8',
        );
        const registry = await fs.readFile(
            new URL('../src/gateway/toolRegistry.js', import.meta.url),
            'utf8',
        );

        // Both transports read it and hand it to the same function.
        expect(server).toMatch(/callInboundTool\(\{/);
        expect(server.match(/callInboundTool\(\{/g).length).toBeGreaterThanOrEqual(2);
        expect(server).toMatch(/agentChain,/);
        expect(server).toMatch(/x-cairn-agent-chain/);

        // The handler is the only place it is normalised, and the only place the
        // registry is called with it.
        expect(handler).toMatch(/agentChain: Array\.isArray\(agentChain\)/);
        expect(registry).toMatch(/\{ client = null, agentChain = null \} = \{\},/);
        expect(registry).toMatch(/^\s+agentChain,$/m);

        // ADR-0019 §1's actual requirement, scoped to the region it governs:
        // NEITHER inbound route may run a tool itself. server.js has other
        // execution paths for the local UI and those are not what the ADR is
        // about — an assertion over the whole file would have been a bigger
        // claim than the rule, and would fail for the wrong reason.
        const inboundRegion = server.slice(
            server.indexOf("app.post('/api/mcp/inbound/call'"),
            server.indexOf("app.post('/api/policy/simulate'"),
        );
        expect(inboundRegion.length).toBeGreaterThan(500);
        expect(inboundRegion).not.toMatch(/toolRegistry\.executeTool\(/);
        // And both of the region's routes reach the shared handler.
        expect(inboundRegion).toMatch(/callInboundTool\(\{/);
    });
});

describe('§4 — where it ran travels in metadata, not only in words', () => {
    const { consumeSandboxRedirection } = executorModule;

    test('the note clears on read, so it cannot be reported twice', () => {
        // Whatever a previous test left behind is drained first, then the second
        // read must be empty. A note that survived its own consumption would
        // attach to the next call and tell that caller its command was sandboxed
        // when it was not — and that false direction is the reassuring one.
        consumeSandboxRedirection();
        expect(consumeSandboxRedirection()).toBeNull();
    });

    test('a call that was NOT sandboxed carries no execution metadata', async () => {
        // The false-positive fence. A build that always attached the block would
        // pass a test that only checked the sandboxed case.
        const { callInboundTool } = await import('../src/gateway/mcp/inboundHandler.js');
        const out = await callInboundTool({
            clientName: 'nobody-declared-this',
            name: 'get_vault_index',
            args: {},
        });
        expect(out.body._meta?.cairnExecution).toBeUndefined();
    });

    test('the gateway DRAINS the fact rather than reading it out of the sentence', async () => {
        const handler = await fs.readFile(
            new URL('../src/gateway/mcp/inboundHandler.js', import.meta.url),
            'utf8',
        );

        expect(handler).toMatch(/consumeSandboxRedirection\(\)/);

        // The defect this avoids, asserted as an absence: a classifier that reads
        // prose stops recognising it the moment somebody improves the wording,
        // silently — which is what `inboundResult.js` was doing until T3.
        //
        // Comments are stripped first. The header EXPLAINS the prefix it does not
        // match, and an assertion that could not tell an explanation from an
        // implementation would forbid documenting the decision — which is the
        // opposite of what this codebase wants.
        const code = handler.replace(/^[ 	]*(?:\/\/|\*|\/\*).*$/gm, '');
        expect(code).not.toMatch(/SANDBOXED/);
    });

    test('and the note is cleared at ENTRY as well as on read', async () => {
        // Ordering, and it is the half that is easy to omit: draining at exit
        // alone leaves a note from a call nobody drained sitting in the module.
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        const cleared = src.indexOf('consumeSandboxRedirection();');
        const routed = src.indexOf('await hostExecutionForInboundAgent(');

        expect(cleared).toBeGreaterThan(-1);
        expect(routed).toBeGreaterThan(-1);
        expect(cleared).toBeLessThan(routed);
    });

    test('the note records the METHOD, so a client can tell a container from a VM', async () => {
        // §4 exists because returning sandbox output as though it were host
        // output is the defect it documents. "It was sandboxed" is not enough:
        // Docker and Windows Sandbox verify different things, and a client that
        // cannot tell them apart cannot reason about what was established.
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        const note = src.slice(
            src.indexOf('noteSandboxRedirection({'),
            src.indexOf('// The containment is stated'),
        );

        expect(note).toMatch(/ranOnHost: false/);
        expect(note).toMatch(/method: result\.method/);
        expect(note).toMatch(/assuranceTier/);
    });
});

describe('the inbound execute branch has no path to the host', () => {
    test('it returns a sandbox result or a refusal, and nothing else', async () => {
        // Structural, and the header says why: CI has neither Docker nor Windows
        // Sandbox, and a test that skipped when they were absent would report a
        // pass for the case it never ran.
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        const fn = src.slice(
            src.indexOf('async function hostExecutionForInboundAgent'),
            src.indexOf('export async function executeTool'),
        );

        expect(fn).toContain('runInSandbox');
        // The branch this item exists to remove: a fallback to the host when no
        // sandbox is available. A guarantee that lapses when containment is
        // unavailable is a preference, not a guarantee.
        expect(fn).toMatch(/if \(!result\.sandboxed\)/);
        expect(fn).toMatch(/refused rather than run on the/i);
        expect(fn).not.toMatch(/fall\s*back|runOnHost|spawnSync|execSync/i);
    });

    test('it runs BEFORE the approval gate, so a click cannot put an agent on the host', async () => {
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        const inbound = src.indexOf('const inbound = await hostExecutionForInboundAgent');
        const gate = src.indexOf('const gateResult = await enforceDefaultApprovalGate');

        expect(inbound).toBeGreaterThan(-1);
        expect(gate).toBeGreaterThan(-1);
        // approve_always already makes that prompt silent for a command string,
        // which is the measured hole. A structural control that ran second would
        // inherit it.
        expect(inbound).toBeLessThan(gate);
    });
});
