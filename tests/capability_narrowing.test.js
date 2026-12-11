/**
 * tests/capability_narrowing.test.js
 * -----------------------------------
 * ADR-0021 §4, V2 readiness finding 4. A principal may hold less than the build
 * grants — and never more.
 *
 * ── WHY THIS IS THE FIRST TIME THE GATE'S FIRST CHECK CAN REFUSE ────────────
 *
 * `authorizeAction` opens with `identity.capabilities.includes(capability)`. Until
 * now every principal received the same three capabilities from a build constant,
 * so that check could not refuse anything, ever. It read like an authorisation
 * decision and was a tautology — which is also why ADR-0018's
 * `cap ∈ OperatorCapabilities` term could not bind.
 *
 * ── THE TWO ASSERTIONS THAT MATTER MOST ─────────────────────────────────────
 *
 * 1. **Intersection, never replacement.** A file that REPLACED the capability set
 *    would be a privilege-granting primitive in a directory the gate does not
 *    specially protect. Asked for more than the build grants, the effective set
 *    must not grow. This is driven explicitly rather than left implied.
 *
 * 2. **A control case.** Standing lesson 4: a guard that refuses everything
 *    passes every test that only checks it refuses the wrong thing. So each
 *    narrowing is paired with a proof that what remains still WORKS — a
 *    read-narrowed principal must still be able to read.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `cap-narrow-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { parsePrincipal, clearPrincipalCache, PRINCIPAL_STATE, CAPABILITY_NAMES } =
    await import('../src/trust/principal.js');
const { resolveIdentity, __setIdentityForTests, authorizeAction, CAPABILITY, requiredCapability } =
    await import('../src/trust/governanceGate.js');
const { ATTRIBUTE_SOURCE } = await import('../src/trust/schemas.js');

const PRINCIPAL_FILE = path.join(SUITE_VAULT, 'principal.json');

async function declare(body) {
    await fs.writeFile(PRINCIPAL_FILE, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    clearPrincipalCache();
    __setIdentityForTests(null);
}

async function undeclare() {
    await fs.rm(PRINCIPAL_FILE, { force: true });
    clearPrincipalCache();
    __setIdentityForTests(null);
}

/** A read tool and an execute tool, taken from the gate's own classification. */
const READ_TOOL = 'list_scripts';
const EXECUTE_TOOL = 'execute_command';

beforeEach(undeclare);
afterAll(async () => {
    await undeclare();
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the two capability lists are cross-checked, not derived from each other', () => {
    test('principal.js and governanceGate.js agree on the capability names', () => {
        // Declared twice on purpose, in files authored for different reasons — the
        // same discipline corporate_policy_enforcement.test.js applies to the schema
        // and its registry. A list that imported the other could never disagree, and
        // so could never catch anything.
        expect([...CAPABILITY_NAMES].sort()).toEqual(Object.values(CAPABILITY).sort());
    });

    test('the tools used below really are the classes this file assumes', () => {
        // If the gate ever reclassified these, every assertion here would be
        // measuring something other than what it says.
        expect(requiredCapability(READ_TOOL)).toBe(CAPABILITY.READ);
        expect(requiredCapability(EXECUTE_TOOL)).toBe(CAPABILITY.EXECUTE);
    });
});

describe('with nothing declared, nothing changes', () => {
    test('a principal holds the full built-in set, graded builtin', async () => {
        const id = await resolveIdentity();
        expect(id.capabilities.sort()).toEqual(['execute', 'read', 'write']);
        expect(id.provenance.capabilities).toBe(ATTRIBUTE_SOURCE.BUILTIN);
    });
});

describe('a declaration narrows, and is graded vault', () => {
    test('the effective set is what was declared', async () => {
        await declare({ capabilities: ['read'] });
        const id = await resolveIdentity();
        expect(id.capabilities).toEqual(['read']);
        expect(id.provenance.capabilities).toBe(ATTRIBUTE_SOURCE.VAULT);
    });

    test('capabilities can be narrowed without declaring a role', async () => {
        // The file is not all-or-nothing: each attribute stands alone.
        await declare({ capabilities: ['read', 'write'] });
        const id = await resolveIdentity();
        expect(id.capabilities.sort()).toEqual(['read', 'write']);
        expect(id.provenance.role).toBe(ATTRIBUTE_SOURCE.BUILTIN);
    });

    test('order and case in the file do not matter', async () => {
        await declare({ capabilities: ['EXECUTE', ' Read '] });
        const id = await resolveIdentity();
        expect(id.capabilities).toEqual(['read', 'execute']);
    });
});

describe('the set can only shrink', () => {
    test('the effective set is always a subset of what the build grants', async () => {
        await declare({ capabilities: ['read', 'write', 'execute'] });
        const id = await resolveIdentity();
        const builtIn = Object.values(CAPABILITY);
        expect(id.capabilities.every((c) => builtIn.includes(c))).toBe(true);
        expect(id.capabilities.sort()).toEqual(['execute', 'read', 'write']);
    });

    // ── AN HONEST LIMIT ON WHAT THE TEST ABOVE PROVES ───────────────────────
    //
    // Replacing the intersection with `declaredCaps || BUILT_IN` fails only ONE
    // assertion in this file, and not that one. The reason is worth writing down
    // rather than leaving for somebody to rediscover: the parser's accepted
    // vocabulary is currently IDENTICAL to the set the build grants, so there is
    // no name an operator could write that intersection would remove. The two
    // implementations are indistinguishable today.
    //
    // The intersection is therefore defence for when those two sets diverge, which
    // they will: ADR-0018 introduces narrower scopes than the internal three, and a
    // build that granted fewer than three would make it bite immediately. Asserted
    // as an invariant above so the property is stated even where it cannot yet be
    // observed to fire — and flagged here so nobody reads a green suite as proof
    // that replacement would have been caught.
    test('the parser vocabulary and the granted set are the same today, which is why', () => {
        expect([...CAPABILITY_NAMES].sort()).toEqual(Object.values(CAPABILITY).sort());
    });

    test('an unknown capability name is refused rather than narrowing to nothing', () => {
        // `capabilities: ["exec"]` would intersect to the empty set and read like a
        // grant of execution. Refused at the parser instead.
        const p = parsePrincipal({ capabilities: ['exec'] });
        expect(p.state).toBe(PRINCIPAL_STATE.INVALID);
        expect(p.reason).toContain('read, write, execute');
    });

    test('an empty list is refused, because it would refuse every tool', () => {
        const p = parsePrincipal({ capabilities: [] });
        expect(p.state).toBe(PRINCIPAL_STATE.INVALID);
        expect(p.reason).toMatch(/would refuse every tool/i);
    });

    test('a non-array is refused', () => {
        expect(parsePrincipal({ capabilities: 'read' }).state).toBe(PRINCIPAL_STATE.INVALID);
    });

    test('an INVALID file leaves the full built-in set rather than a partial one', async () => {
        // A file that could not be read must not half-apply. It grades builtin, so a
        // narrowing an operator believes is in force is never silently absent AND
        // never silently partial.
        await declare({ capabilities: ['read', 'exec'] });
        const id = await resolveIdentity();
        expect(id.capabilities.sort()).toEqual(['execute', 'read', 'write']);
        expect(id.provenance.capabilities).toBe(ATTRIBUTE_SOURCE.BUILTIN);
        expect(id.principalState).toBe(PRINCIPAL_STATE.INVALID);
    });
});

describe('the gate now refuses on capability, and says why', () => {
    test('an execute tool is refused for a read-only principal', async () => {
        await declare({ capabilities: ['read'] });
        const result = await authorizeAction({ toolName: EXECUTE_TOOL, args: { command: 'Get-Service' } });
        expect(result.allowed).toBe(false);
        expect(result.reasons.join(' ')).toMatch(/lacks the 'execute' capability/i);
    });

    test('the refusal names the vault file, so the cause is findable', async () => {
        await declare({ capabilities: ['read'] });
        const result = await authorizeAction({ toolName: EXECUTE_TOOL, args: { command: 'Get-Service' } });
        expect(result.reasons.join(' ')).toMatch(/vault\/principal\.json/);
        expect(result.reasons.join(' ')).toMatch(/narrowed to read/i);
    });

    test('an undeclared principal gets no such note, so the note means something', async () => {
        // The narrowing note must not appear on refusals it did not cause.
        const result = await authorizeAction({ toolName: EXECUTE_TOOL, args: { command: 'Get-Service' } });
        expect(result.reasons.join(' ')).not.toMatch(/vault\/principal\.json/);
    });

    // ── THE CONTROL CASE (standing lesson 4) ────────────────────────────────
    //
    // Every assertion above would also pass against a gate that refused
    // EVERYTHING. These prove what remains still works.
    test('CONTROL: a read-narrowed principal can still read', async () => {
        await declare({ capabilities: ['read'] });
        const result = await authorizeAction({ toolName: READ_TOOL, args: {} });
        expect(result.reasons.join(' ')).not.toMatch(/lacks the/i);
    });

    test('CONTROL: an undeclared principal can still execute', async () => {
        const result = await authorizeAction({ toolName: EXECUTE_TOOL, args: { command: 'Get-Service' } });
        expect(result.reasons.join(' ')).not.toMatch(/lacks the/i);
    });

    test('CONTROL: narrowing to read+execute refuses write and permits both others', async () => {
        await declare({ capabilities: ['read', 'execute'] });
        const write = await authorizeAction({ toolName: 'write_file', args: { path: 'x.txt' } });
        const read = await authorizeAction({ toolName: READ_TOOL, args: {} });
        const exec = await authorizeAction({ toolName: EXECUTE_TOOL, args: { command: 'Get-Service' } });
        expect(write.reasons.join(' ')).toMatch(/lacks the 'write' capability/i);
        expect(read.reasons.join(' ')).not.toMatch(/lacks the/i);
        expect(exec.reasons.join(' ')).not.toMatch(/lacks the/i);
    });
});

describe("ADR-0018's operator term can now bind", () => {
    test('two principals on one node can hold different capability sets', async () => {
        // The property the whole finding is about: `cap ∈ OperatorCapabilities` was
        // a tautology because that set was the same constant for everybody.
        await undeclare();
        const full = (await resolveIdentity()).capabilities.slice().sort();
        await declare({ capabilities: ['read'] });
        const narrowed = (await resolveIdentity()).capabilities.slice().sort();
        expect(full).not.toEqual(narrowed);
        expect(narrowed.every((c) => full.includes(c))).toBe(true);
    });
});
