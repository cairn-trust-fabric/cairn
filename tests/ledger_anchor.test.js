/**
 * tests/ledger_anchor.test.js
 *
 * ADR-0020 §5, ROADMAP-V3 R4 — external attestation of the ledger.
 *
 * ── THE PROPERTY BEING PROTECTED ────────────────────────────────────────────
 * The chain proves ORDER. It has never proved TIME: every timestamp in the ledger
 * comes from `new Date()` on a host whose clock an administrator can change, and
 * ADR-0020 §5 says so in as many words. An RFC 3161 token from a timestamp
 * authority is the only thing in the product that speaks to when.
 *
 * So the tests that matter here are not "anchoring works". They are:
 *
 *   - an anchor is never invented, and never stored unless a TSA GRANTED it;
 *   - an anchor is bound to the checkpoint it attests and cannot be filed
 *     against another;
 *   - an anchor is never silently replaced;
 *   - nothing leaves the machine without BOTH an authority and consent;
 *   - the egress gate can still refuse, consent notwithstanding;
 *   - CAIRN never claims to have verified what it only stored.
 *
 * ── THE DER IS REAL, AND IS PROVEN AGAINST A REAL IMPLEMENTATION ────────────
 * `buildTimeStampRequest` hand-encodes a `TimeStampReq`. Hand-rolled ASN.1 in a
 * security path deserves suspicion, so it is checked against OpenSSL rather than
 * against these tests' idea of correct: `scripts/dev/make-test-tsa.sh` stands up a
 * local CA and TSA, `openssl ts -query -in <ours> -text` parses our bytes, and
 * `openssl ts -reply` issues a genuine token from them which
 * `openssl ts -verify` then confirms.
 *
 * That was run on 2026-08-22 and its output is recorded in HANDOVER §52. The
 * token it produced is kept at `tests/fixtures/rfc3161-token.json`, so
 * `readResponseStatus` is exercised against a REAL RFC 3161 response and not only
 * against the synthetic ones these tests construct.
 *
 * ── NO NETWORK ──────────────────────────────────────────────────────────────
 * Every test injects `fetchImpl`. A suite that reached a real timestamp authority
 * would be a suite that fails when someone else's service is down, and would send
 * a hash off the machine on `npm test`.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-anchor-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(TEST_VAULT, 'ledger-key.pem');

await fs.mkdir(TEST_VAULT, { recursive: true });

const { buildTimeStampRequest, readResponseStatus, requestTimestamp, describeAnchoring, PKI_STATUS } =
    await import('../src/trust/ledgerAnchor.js');

const {
    appendDecision,
    writeCheckpoint,
    setCheckpointAnchor,
    getCheckpointAnchor,
    unanchoredCheckpoints,
    anchorCoverage,
    verifyChain,
    getLatestCheckpoint,
} = await import('../src/trust/ledgerStore.js');

const { setAnchoring, readAnchorSettings, anchorPendingCheckpoints } =
    await import('../src/trust/anchorSettings.js');

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A DER TimeStampResp carrying `status`, enough for the shallow status parse. */
function fakeResponse(status, extra = 64) {
    const inner = Buffer.from([0x30, 0x03, 0x02, 0x01, status]); // PKIStatusInfo
    const filler = Buffer.alloc(extra, 0x41);
    const content = Buffer.concat([inner, filler]);
    return Buffer.concat([Buffer.from([0x30, 0x81, content.length]), content]);
}

function fetchReturning(body, { ok = true, status = 200 } = {}) {
    return async () => ({
        ok,
        status,
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    });
}

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('the request is a real RFC 3161 TimeStampReq', () => {
    const digest = 'a'.repeat(64);

    test('it encodes version, imprint, nonce and certReq', () => {
        const { der, nonce } = buildTimeStampRequest(digest, {
            nonce: Buffer.from('0102030405060708', 'hex'),
        });

        expect(der[0]).toBe(0x30); // SEQUENCE
        expect(nonce).toBe('0102030405060708');
        // The digest must appear verbatim inside the message imprint.
        expect(der.includes(Buffer.from(digest, 'hex'))).toBe(true);
        // certReq TRUE, so the token carries the TSA certificate.
        expect(der.includes(Buffer.from([0x01, 0x01, 0xff]))).toBe(true);
    });

    test('the nonce is random when not supplied', () => {
        const a = buildTimeStampRequest(digest).nonce;
        const b = buildTimeStampRequest(digest).nonce;
        expect(a).not.toBe(b);
    });

    test('it refuses anything that is not a SHA-256 digest', () => {
        // A request built over the wrong thing would produce a token attesting
        // the wrong thing, and it would still verify.
        expect(() => buildTimeStampRequest('nope')).toThrow(/64 hex/);
        expect(() => buildTimeStampRequest('a'.repeat(63))).toThrow(/64 hex/);
    });
});

describe('a response is only an anchor if the authority granted it', () => {
    test.each([
        ['GRANTED', PKI_STATUS.GRANTED, true],
        ['GRANTED_WITH_MODS', PKI_STATUS.GRANTED_WITH_MODS, true],
        ['REJECTION', PKI_STATUS.REJECTION, false],
        ['WAITING', PKI_STATUS.WAITING, false],
        ['REVOCATION_WARNING', PKI_STATUS.REVOCATION_WARNING, false],
    ])('%s -> ok=%s', (_name, status, expected) => {
        expect(readResponseStatus(fakeResponse(status)).ok).toBe(expected);
    });

    test('a rejection is never stored as an anchor', async () => {
        // The failure this guards is specific: a refusal sitting in the `anchor`
        // column reads as an attestation to anyone scanning the table.
        await expect(
            requestTimestamp('b'.repeat(64), {
                url: 'https://tsa.example/tsr',
                fetchImpl: fetchReturning(fakeResponse(PKI_STATUS.REJECTION)),
            }),
        ).rejects.toThrow(/did not grant/i);
    });

    test('an unreadable response is refused, not guessed at', async () => {
        await expect(
            requestTimestamp('b'.repeat(64), {
                url: 'https://tsa.example/tsr',
                fetchImpl: fetchReturning(Buffer.from('not der at all')),
            }),
        ).rejects.toThrow(/unreadable|did not grant/i);
    });

    test('an HTTP error is refused', async () => {
        await expect(
            requestTimestamp('b'.repeat(64), {
                url: 'https://tsa.example/tsr',
                fetchImpl: fetchReturning(Buffer.alloc(8), { ok: false, status: 502 }),
            }),
        ).rejects.toThrow(/HTTP 502/);
    });

    test('a granted response yields an envelope that names what it attests', async () => {
        const digest = 'c'.repeat(64);
        const anchor = await requestTimestamp(digest, {
            url: 'https://tsa.example/tsr',
            fetchImpl: fetchReturning(fakeResponse(PKI_STATUS.GRANTED)),
        });

        expect(anchor.type).toBe('rfc3161');
        expect(anchor.messageImprint).toBe(digest);
        expect(anchor.authority).toBe('https://tsa.example/tsr');
        expect(anchor.tokenSha256).toMatch(SHA256_HEX);
        expect(typeof anchor.token).toBe('string');

        // The claim CAIRN must never make.
        expect(anchor.verifiedByCairn).toBe(false);
        expect(anchor.verifyWith).toMatch(/openssl ts -verify/);
        // The host clock is labelled as the host clock.
        expect(anchor).toHaveProperty('obtainedAtHostClock');
        expect(anchor).not.toHaveProperty('timestamp');
    });
});

describe('the parser is exercised against a genuine token, not only synthetic ones', () => {
    // Synthetic responses test what this file believes a response looks like. This
    // one tests what OpenSSL actually emitted, from a request this repository
    // encoded -- the only check in the suite that neither half of CAIRN wrote.
    test('a real OpenSSL-issued RFC 3161 response reads as GRANTED', async () => {
        const raw = await fs.readFile(new URL('./fixtures/rfc3161-token.json', import.meta.url), 'utf8');
        const fixture = JSON.parse(raw);
        const der = Buffer.from(fixture.tokenBase64, 'base64');

        expect(der.length).toBeGreaterThan(1000); // a real token carries a certificate
        const verdict = readResponseStatus(der);

        expect(verdict.status).toBe(fixture.expectedStatus);
        expect(verdict.statusName).toBe(fixture.expectedStatusName);
        expect(verdict.ok).toBe(true);
    });

    test('the fixture attests the digest our own encoder built', async () => {
        // Binds the fixture to the encoder: if buildTimeStampRequest changes what
        // it hashes, this stops matching and the fixture must be regenerated
        // rather than quietly diverging from the code it was made to check.
        const { createHash } = await import('node:crypto');
        const raw = await fs.readFile(new URL('./fixtures/rfc3161-token.json', import.meta.url), 'utf8');
        const fixture = JSON.parse(raw);

        const expected = createHash('sha256').update('checkpoint-hash-under-test').digest('hex');
        expect(fixture.digest).toBe(expected);

        // And the request our encoder builds over it still contains it verbatim.
        const { der } = buildTimeStampRequest(fixture.digest);
        expect(der.includes(Buffer.from(fixture.digest, 'hex'))).toBe(true);
    });
});

describe('an anchor is bound to its checkpoint', () => {
    let seq;

    beforeAll(() => {
        for (let i = 0; i < 5; i++) {
            appendDecision({ decision: `ANCHOR ${i}`, outcome: 'EXECUTED', reasoning: 'anchor suite' });
        }
        expect(verifyChain({ mode: 'full' }).valid).toBe(true);
        writeCheckpoint({ verifiedUpToHere: true });
        seq = getLatestCheckpoint().seq;
    });

    test('an anchor naming a different hash is refused', () => {
        // Otherwise an anchor for checkpoint 1 could be filed against checkpoint
        // 2, and the column would say "attested" about the wrong bytes.
        expect(() => setCheckpointAnchor(seq, { type: 'rfc3161', messageImprint: 'd'.repeat(64) })).toThrow(
            /does not attest/i,
        );
    });

    test('a matching anchor is stored and reads back', () => {
        const cp = getLatestCheckpoint();
        setCheckpointAnchor(seq, {
            type: 'rfc3161',
            messageImprint: cp.hash,
            authority: 'https://tsa.example/tsr',
            token: 'AAAA',
            verifiedByCairn: false,
        });

        const read = getCheckpointAnchor(seq);
        expect(read.messageImprint).toBe(cp.hash);
        expect(read.verifiedByCairn).toBe(false);
    });

    test('an existing anchor is never replaced', () => {
        const cp = getLatestCheckpoint();
        expect(() =>
            setCheckpointAnchor(seq, {
                type: 'rfc3161',
                messageImprint: cp.hash,
                token: 'DIFFERENT',
            }),
        ).toThrow(/already anchored/i);
    });

    test('the anchor is outside the checkpoint signature, and the chain still verifies', () => {
        // The anchor arrives after the hash exists, so it cannot be inside it.
        // What must NOT happen is the chain noticing and reporting tampering.
        expect(verifyChain({ mode: 'full' }).valid).toBe(true);
    });

    test('coverage is reported as a fraction, never as a boolean', () => {
        const c = anchorCoverage();
        expect(c.checkpoints).toBeGreaterThan(0);
        expect(c.anchored).toBeGreaterThan(0);
        expect(c).not.toHaveProperty('anchored', true);
        expect(c.unanchored).toBe(c.checkpoints - c.anchored);
        // "stored", not "verified".
        expect(c).toHaveProperty('stored');
        expect(c).not.toHaveProperty('verified');
    });
});

describe('nothing leaves without both an authority and consent', () => {
    test('the default is off, with no authority', async () => {
        const s = await readAnchorSettings();
        expect(s.anchoringEnabled).toBe(false);
        expect(s.authority).toBeNull();
    });

    test('enabling without an authority is refused', async () => {
        // A stored `enabled: true` with a blank URL is a switch waiting for
        // somebody who did not consent to fill in the blank.
        await expect(setAnchoring({ enabled: true })).rejects.toThrow(/without a timestamp authority/i);
    });

    test('a plaintext authority is refused', async () => {
        await expect(setAnchoring({ enabled: true, authority: 'http://tsa.example/tsr' })).rejects.toThrow(
            /https/i,
        );
    });

    test('a non-URL is refused', async () => {
        await expect(setAnchoring({ enabled: true, authority: 'tsa.example' })).rejects.toThrow(/not a URL/i);
    });

    test('disabled means no request is made at all', async () => {
        let called = false;
        const report = await anchorPendingCheckpoints({
            fetchImpl: async () => {
                called = true;
                throw new Error('should never be reached');
            },
        });
        expect(report.ran).toBe(false);
        expect(called).toBe(false);
        expect(report.reason).toMatch(/no timestamp authority|disabled/i);
    });

    test('settings on disk that are not exactly true do not read as consent', async () => {
        const p = path.join(TEST_VAULT, 'anchor_settings.json');
        await fs.writeFile(
            p,
            JSON.stringify({ anchoringEnabled: 'yes', authority: 'https://tsa.example/tsr' }),
            'utf8',
        );
        const s = await readAnchorSettings();
        expect(s.anchoringEnabled).toBe(false);
        await fs.rm(p, { force: true });
    });
});

describe('consent is not a bypass: the egress gate still decides', () => {
    // The header of this file claims this property, so it is asserted rather than
    // asserted-in-prose. The distinction matters: "the operator agreed to
    // timestamping" and "this particular payload may leave" are different
    // statements, and only the gate knows the second one.
    const POLICY = path.join(TEST_VAULT, 'egress_policy.json');

    // An UNANCHORED checkpoint must exist or these tests pass vacuously: with
    // nothing pending, the loop never runs and `called` stays false for the wrong
    // reason. `expect(considered)` below makes that impossible to reintroduce.
    beforeAll(() => {
        for (let i = 0; i < 5; i++) {
            appendDecision({ decision: `EGRESS ${i}`, outcome: 'EXECUTED', reasoning: 'egress suite' });
        }
        writeCheckpoint({ verifiedUpToHere: true });
        expect(unanchoredCheckpoints().length).toBeGreaterThan(0);
    });

    afterEach(async () => {
        await fs.rm(POLICY, { force: true });
    });

    test('a policy that denies the cloud boundary stops the request', async () => {
        await setAnchoring({ enabled: true, authority: 'https://tsa.example/tsr' });

        // Nothing may leave for the cloud, whatever it is tagged.
        await fs.writeFile(
            POLICY,
            JSON.stringify({
                asOf: '2026-08-22',
                boundaries: {
                    local: { allow: [], ask: [], deny: [] },
                    lan: { allow: [], ask: [], deny: [] },
                    cloud: { allow: [], ask: [], deny: ['conversation', 'secret_like'] },
                },
            }),
            'utf8',
        );

        let called = false;
        const report = await anchorPendingCheckpoints({
            fetchImpl: async () => {
                called = true;
                throw new Error('the gate should have stopped this');
            },
        });

        expect(report.ran).toBe(true);
        // Not vacuous: there was something to send.
        expect(report.considered).toBeGreaterThan(0);
        // The decisive assertion: consent was given, and nothing left anyway.
        expect(called).toBe(false);
        expect(report.anchored).toBe(0);
        expect(report.failed).toBeGreaterThan(0);
        expect(report.results.some((r) => /egress gate/i.test(r.error || ''))).toBe(true);
    });

    test('an unreadable policy fails closed rather than open', async () => {
        await setAnchoring({ enabled: true, authority: 'https://tsa.example/tsr' });
        await fs.writeFile(POLICY, 'this is not json', 'utf8');

        let called = false;
        const report = await anchorPendingCheckpoints({
            fetchImpl: async () => {
                called = true;
                throw new Error('should not be reached');
            },
        });
        expect(report.considered).toBeGreaterThan(0);

        // An unreadable policy is not an open policy -- egressGate.js's own rule.
        // If this ever flips, a corrupt file becomes permission to send.
        expect(called).toBe(false);
    });
});

describe('what the operator is told before consenting', () => {
    test('it names the authority, what is sent, and what is not verified', () => {
        const d = describeAnchoring({ enabled: true, authority: 'https://tsa.example/tsr' });
        expect(d.enabled).toBe(true);
        expect(d.authority).toBe('https://tsa.example/tsr');
        expect(d.sends).toMatch(/SHA-256 hash/i);
        expect(d.doesNotSend).toMatch(/no decisions/i);
        expect(d.verified).toBe(false);
        expect(d.doesNotStrengthen).toMatch(/tamper-EVIDENT, not tamper-proof/i);
    });

    test('an authority without consent is not enabled', () => {
        expect(describeAnchoring({ enabled: false, authority: 'https://tsa.example/tsr' }).enabled).toBe(
            false,
        );
    });

    test('consent without an authority is not enabled', () => {
        expect(describeAnchoring({ enabled: true, authority: null }).enabled).toBe(false);
    });
});
