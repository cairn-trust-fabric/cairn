/**
 * tests/hub_attribution_limit.test.js
 * -----------------------------------
 * The limitation this pins is not a bug to be fixed here. It is a property of the
 * headless hub deployment that must not be forgotten, because forgetting it turns
 * an honest product into a dishonest one without anybody editing a claim.
 *
 * ── THE LIMITATION ──────────────────────────────────────────────────────────
 *
 * `src/server-entry.js` ships a "Standalone Server (Browser Client Hub)" mode,
 * documented in `docs/DEPLOY-CONTAINER.md` as serving browser clients across an
 * enterprise network. In that mode:
 *
 *   1. `resolveIdentity()` reads `os.userInfo()` — the SERVER PROCESS's user —
 *      and caches it for the life of the process.
 *   2. Every remote client authenticates with one shared `SESSION_TOKEN`.
 *
 * So the ledger's `actor` is the same value for every user of that hub. CAIRN is
 * attributing to a real OS principal; it is the wrong one for everybody except
 * whoever started the server.
 *
 * ── WHY A TEST AND NOT JUST A CLAIMS ROW ────────────────────────────────────
 *
 * `docs/CLAIMS.md` carries it. But a register row is prose, and this repository's
 * characteristic defect — recorded eight times — is a rule that lives only in
 * prose. If someone later adds per-request identity and this file starts failing,
 * that is the correct signal: the limitation is gone and the register should be
 * updated in the same commit.
 *
 * **This test failing is good news.** It means SSO (v3 B4) landed.
 */

import os from 'os';
import path from 'path';
import fs from 'fs/promises';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-hub-attr-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

let gate;

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
    gate = await import('../src/trust/governanceGate.js');
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the hub deployment cannot tell its users apart, and says so', () => {
    test('resolveIdentity takes no request context — there is nowhere to put a user', async () => {
        // The signature is the proof. A function that accepts no caller cannot
        // return a different answer per caller, so no amount of care at the call
        // sites could attribute two browser clients differently.
        expect(gate.resolveIdentity.length).toBe(0);
    });

    test('it returns the same principal every time, by construction', async () => {
        const a = await gate.resolveIdentity();
        const b = await gate.resolveIdentity();

        expect(a.username).toBe(b.username);
        // Cached, so even a change of OS user mid-process would not be observed.
        expect(a).toBe(b);
    });

    test('the identity it returns is the PROCESS owner, not a request principal', async () => {
        const identity = await gate.resolveIdentity();
        let osUser = null;
        try {
            osUser = os.userInfo().username;
        } catch {
            /* some CI containers refuse; the assertion below is then skipped */
        }
        if (osUser) expect(identity.username).toBe(osUser);
    });

    test('it never claims to be authenticated', async () => {
        // The one thing that keeps this honest today. The principal is asserted,
        // the record says so, and nothing downstream may present it as verified.
        const identity = await gate.resolveIdentity();
        const { identityIsAuthenticated } = await import('../src/trust/schemas.js').catch(() => ({}));

        if (typeof identityIsAuthenticated === 'function') {
            expect(identityIsAuthenticated(identity.provenance)).toBe(false);
        }
        // Whatever grades exist, none of them may be an identity-provider grade,
        // because no identity provider was consulted.
        const grades = Object.values(identity.provenance || {});
        expect(grades).not.toContain('idp');
        expect(grades).not.toContain('authenticated-sso');
    });
});
