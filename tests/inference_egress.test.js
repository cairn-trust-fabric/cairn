/**
 * tests/inference_egress.test.js
 * -------------------------------
 * ADR-0022 §4. Inference to another host passes the egress gate.
 *
 * ── THE GAP THIS CLOSES ─────────────────────────────────────────────────────
 *
 * Inference was the only egress path in CAIRN that never met the gate. The cloud
 * adapter has checked since it existed; local inference was exempt because it was
 * genuinely local. Making the host configurable removed that exemption, and
 * nobody moved the check — so conversation could cross a network with no record
 * that it had.
 *
 * ── TWO PROPERTIES, PULLING IN OPPOSITE DIRECTIONS ──────────────────────────
 *
 * 1. **A remote generation IS recorded.** That is the audit trail a distributed
 *    deployment needs, and `secret_like` — denied at every boundary including
 *    this machine — now actually stops a credential in a conversation from
 *    crossing a network.
 *
 * 2. **A local generation is NOT.** Loopback inference is not egress, and
 *    recording it would inflate the ledger with non-events — the mistake CAIRN
 *    made when opening the Trust tab wrote to the record the tab was reporting
 *    on. The count of DATA_EGRESS records is proportional to how often data
 *    actually LEFT, not to how busy the node was.
 *
 * Asserting only the first would pass against a gate that recorded everything.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `inf-egress-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { checkEgress } = await import('../src/trust/egressGate.js');
const { listDecisions, initLedger } = await import('../src/trust/ledgerStore.js');
const { endpointForUrl, clearInferenceEndpointCache } = await import('../src/fleet/inferenceEndpoint.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');
const LOCAL = 'http://127.0.0.1:11434';
const SPARK = 'http://10.0.0.5:11434';

beforeAll(async () => {
    initLedger();
    await fs.writeFile(
        REGISTRY,
        JSON.stringify({
            endpoints: [
                { id: 'local', url: LOCAL, boundary: 'local', label: 'This machine' },
                { id: 'spark', url: SPARK, boundary: 'lan', label: 'Spark' },
            ],
            default: 'local',
        }),
        'utf8',
    );
    clearInferenceEndpointCache();
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

const egressCount = () => listDecisions({ limit: 500 }).filter((d) => d.decision === 'DATA_EGRESS').length;

describe('a base URL resolves back to its declared endpoint', () => {
    test('the boundary travels with it, which is what the gate needs', () => {
        expect(endpointForUrl(SPARK)?.boundary).toBe('lan');
        expect(endpointForUrl(LOCAL)?.boundary).toBe('local');
    });

    test('a trailing slash does not defeat the lookup', () => {
        expect(endpointForUrl(SPARK + '/')?.id).toBe('spark');
    });

    test('an undeclared host resolves to nothing rather than to a guess', () => {
        // The caller then has no boundary, and must not invent one.
        expect(endpointForUrl('http://10.9.9.9:11434')).toBeNull();
    });
});

describe('conversation to a private host is permitted and recorded', () => {
    test('a lan endpoint denies nothing that local permits', async () => {
        // The point of ADR-0010 §2/§8: declaring an accelerator must not produce
        // new refusals, or operators will simply not declare it.
        const r = await checkEgress({
            payload: 'summarise this file for me',
            endpointId: 'spark',
            boundary: 'lan',
            pillar: 'forge',
            purpose: 'generation',
        });
        expect(r.allowed).toBe(true);
        expect(r.tags).toContain('conversation');
    });

    test('it leaves a DATA_EGRESS record naming the endpoint and boundary', async () => {
        const before = egressCount();
        await checkEgress({
            payload: 'a second turn',
            endpointId: 'spark',
            boundary: 'lan',
            pillar: 'forge',
            purpose: 'generation',
        });
        expect(egressCount()).toBe(before + 1);
        const rec = listDecisions({ limit: 20 }).find((d) => d.decision === 'DATA_EGRESS');
        expect(rec.payload.endpointId).toBe('spark');
        expect(rec.payload.boundary).toBe('lan');
        expect(rec.outcome).toBe('PERMITTED');
    });
});

describe('a credential does not cross the network, even to your own rack', () => {
    test('secret_like is denied at lan, as it is everywhere', async () => {
        // Denied at EVERY boundary including local. It becomes materially valuable
        // the moment the destination is another machine.
        const r = await checkEgress({
            payload:
                'store this:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----',
            endpointId: 'spark',
            boundary: 'lan',
            pillar: 'forge',
            purpose: 'generation',
        });
        expect(r.allowed).not.toBe(true);
        expect(r.tags).toContain('secret_like');
    });

    test('the refusal is recorded as DENIED, not merely absent', async () => {
        const before = egressCount();
        await checkEgress({
            payload: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
            endpointId: 'spark',
            boundary: 'lan',
            pillar: 'forge',
            purpose: 'generation',
        });
        expect(egressCount()).toBe(before + 1);
        expect(listDecisions({ limit: 5 }).find((d) => d.decision === 'DATA_EGRESS').outcome).toBe('DENIED');
    });

    test('`allowed` must be compared to true — ask is truthy', async () => {
        // The second-order trap the gate's own docs name: a lazy `if (allowed)`
        // approves everything needing consent.
        const r = await checkEgress({
            payload: 'ordinary text',
            endpointId: 'spark',
            boundary: 'lan',
            pillar: 'forge',
            purpose: 'generation',
        });
        expect(typeof r.allowed === 'boolean' || r.allowed === 'ask').toBe(true);
    });
});

describe('the gate is actually WIRED IN, not merely correct', () => {
    // ── WHY THIS TEST EXISTS ────────────────────────────────────────────────
    //
    // Every test above calls `checkEgress` directly, so they prove the gate
    // works — and a mutation that DELETED the call from `runLocalModel` passed
    // all of them. That is standing lesson 4 exactly: a guard proves the property
    // it was pointed at, and nothing about whether anything reaches it.
    //
    // So this one drives the real inference entry point and asserts a credential
    // never leaves. If the call is removed, `runLocalModel` reaches the stubbed
    // fetch and resolves instead of throwing.
    // Built by joining rather than written with escapes: a literal newline inside
    // a single-quoted JS string is a syntax error, and this file has already been
    // broken once that way.
    const KEYBLOCK = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAK', '-----END RSA PRIVATE KEY-----'].join(
        String.fromCharCode(10),
    );

    const realFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    test('runLocalModel refuses to send a credential to a remote host', async () => {
        const { setModelIndex, clearInferenceEndpointCache: clearEp } =
            await import('../src/fleet/inferenceEndpoint.js');
        const fleet = await import('../src/fleet/index.js');
        clearEp();
        setModelIndex({ 'big:35b': ['spark'] });

        let reached = false;
        globalThis.fetch = async (input) => {
            const url = String(input?.url || input);
            if (url.includes('/api/chat') || url.includes('/api/generate')) reached = true;
            return { ok: true, body: null, json: async () => ({ message: { content: 'ok' } }) };
        };

        await expect(
            fleet.runLocalModel(
                'big:35b',
                [{ role: 'user', content: KEYBLOCK }],
                '',
                null,
                null,
                null,
                false,
                null,
                { num_predict: 4 },
            ),
        ).rejects.toThrow(/Refused to send/i);

        // The load-bearing half: it did not merely throw, it never sent.
        expect(reached).toBe(false);
    }, 30000);

    test('an ASK verdict does not send either — `allowed` is not a boolean', async () => {
        // ── WHY THIS NEEDS A CUSTOM POLICY ──────────────────────────────────
        //
        // The default policy has empty `ask` lists, so `checkEgress` never
        // returns 'ask' and a mutation replacing `!== true` with `!allowed`
        // passed every other test here. The guard was defensive against a
        // verdict nothing could produce — which is a guard nobody had checked.
        //
        // An operator CAN write an `ask` rule, so this writes one. 'ask' is
        // truthy, and treating it as permission is the second-order trap the
        // egress gate's own documentation names.
        const { clearPolicyCache } = await import('../src/trust/egressGate.js').then((m) => ({
            clearPolicyCache: m.clearPolicyCache || (() => {}),
        }));
        await fs.writeFile(
            path.join(SUITE_VAULT, 'egress_policy.json'),
            JSON.stringify({
                asOf: '2026-08-24',
                boundaries: {
                    local: { allow: ['conversation'], ask: [], deny: ['secret_like'] },
                    lan: { allow: [], ask: ['conversation'], deny: ['secret_like'] },
                    cloud: { allow: [], ask: [], deny: ['secret_like'] },
                },
            }),
            'utf8',
        );
        clearPolicyCache();

        const verdict = await checkEgress({
            payload: 'ordinary conversation',
            endpointId: 'spark',
            boundary: 'lan',
            pillar: 'forge',
            purpose: 'generation',
        });
        // If this is not 'ask', the fixture stopped exercising what it claims to.
        expect(verdict.allowed).toBe('ask');
        expect(verdict.allowed).toBeTruthy();

        const { setModelIndex, clearInferenceEndpointCache: clearEp } =
            await import('../src/fleet/inferenceEndpoint.js');
        const fleet = await import('../src/fleet/index.js');
        clearEp();
        setModelIndex({ 'big:35b': ['spark'] });

        let reached = false;
        globalThis.fetch = async (input) => {
            const url = String(input?.url || input);
            if (url.includes('/api/chat') || url.includes('/api/generate')) reached = true;
            return { ok: true, body: null, json: async () => ({ message: { content: 'ok' } }) };
        };

        await expect(
            fleet.runLocalModel(
                'big:35b',
                [{ role: 'user', content: 'hello' }],
                '',
                null,
                null,
                null,
                false,
                null,
                {
                    num_predict: 4,
                },
            ),
        ).rejects.toThrow(/Refused to send/i);
        expect(reached).toBe(false);

        await fs.rm(path.join(SUITE_VAULT, 'egress_policy.json'), { force: true });
        clearPolicyCache();
    }, 30000);
});

describe('an unusable policy fails closed', () => {
    test('a boundary the policy does not describe refuses rather than permits', async () => {
        const r = await checkEgress({
            payload: 'anything',
            endpointId: 'spark',
            boundary: 'not-a-boundary',
            pillar: 'forge',
            purpose: 'generation',
        });
        expect(r.allowed).not.toBe(true);
    });
});

describe('the egress record names the pillar that sent, not every role the model holds', () => {
    // ── FOUND LIVE, 2026-09-30 ──────────────────────────────────────────────
    //
    // The memory compiler called `runLocalModel` with `pillar: 'compass'`.
    // Placement honoured it ("compass ran on DGX Spark"), but the egress check
    // took `MODEL_REGISTRY[model].role` instead — the model's roles joined — so
    // all three DATA_EGRESS rows went into the hash chain as
    // `actor: "beacon, compass, forge, crucible"`: four pillars named for a
    // disclosure one pillar made. The gate writes `actor` and `actorSubject`
    // from exactly this value, so the fix is observable only in the ledger.
    //
    // The model is staged with FOUR roles on purpose. With no role at all the
    // old code wrote 'inference', and a test on such a model could not tell the
    // caller's pillar from any other single name.
    const MODEL = 'multi-role:35b';
    const ROLES = ['beacon', 'compass', 'forge', 'crucible'];
    const realFetch = globalThis.fetch;

    beforeAll(async () => {
        const { MODEL_REGISTRY } = await import('../config/index.js');
        MODEL_REGISTRY[MODEL] = { size: '20GB', role: ROLES.join(', ') };
    });
    afterAll(async () => {
        const { MODEL_REGISTRY } = await import('../config/index.js');
        delete MODEL_REGISTRY[MODEL];
    });
    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    // Drives the real entry point to the Spark with nothing reachable: every
    // fetch is answered locally, so no host is contacted. The record is written
    // before generation is attempted, and this returns that record.
    async function egressRecordFor(options) {
        const { setModelIndex, clearInferenceEndpointCache: clearEp } =
            await import('../src/fleet/inferenceEndpoint.js');
        const fleet = await import('../src/fleet/index.js');
        clearEp();
        setModelIndex({ [MODEL]: ['spark'] });
        // Generation itself is answered 503: that path clears the inactivity
        // timer, where an `ok` response with no stream body leaves it running
        // past the end of the suite.
        globalThis.fetch = async (input) => {
            const url = String(input?.url || input);
            if (url.includes('/api/chat') || url.includes('/api/generate')) {
                return { ok: false, status: 503, text: async () => 'stub: nothing was sent' };
            }
            return { ok: true, body: null, json: async () => ({}) };
        };

        const before = egressCount();
        await fleet
            .runLocalModel(
                MODEL,
                [{ role: 'user', content: 'compile these episodes' }],
                '',
                null,
                null,
                null,
                false,
                null,
                { num_predict: 4, ...options },
            )
            .catch(() => {});
        // Exactly one: the call reached the gate, once, for this turn.
        expect(egressCount()).toBe(before + 1);
        const rec = listDecisions({ limit: 20 }).find((d) => d.decision === 'DATA_EGRESS');
        expect(rec.payload.endpointId).toBe('spark');
        expect(rec.payload.purpose).toBe('generation');
        return rec;
    }

    test("the caller's pillar is the actor, in the column and in the hashed payload", async () => {
        const rec = await egressRecordFor({ pillar: 'compass' });
        expect(rec.actor).toBe('compass');
        expect(rec.payload.pillar).toBe('compass');
        expect(rec.payload.actorSubject.kind).toBe('pillar');
        expect(rec.payload.actorSubject.pillars).toEqual(['compass']);
    }, 30000);

    test('the caller is believed even when it is not the first of the roles', async () => {
        // `pillarForRouting` would pick 'beacon' here, so this fails against a
        // fix that ignored the caller and only stopped the join.
        const rec = await egressRecordFor({ pillar: 'crucible' });
        expect(rec.actor).toBe('crucible');
    }, 30000);

    test('with no pillar given, one pillar is named — the one placement used — never the join', async () => {
        const { pillarForRouting } = await import('../src/fleet/index.js');
        const rec = await egressRecordFor({});
        expect(rec.actor).toBe(pillarForRouting(MODEL));
        expect(ROLES).toContain(rec.actor);
        expect(rec.payload.actorSubject.kind).toBe('pillar');
        expect(rec.payload.actorSubject.pillars).toHaveLength(1);
    }, 30000);
});
