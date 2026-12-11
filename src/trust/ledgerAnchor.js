/**
 * src/trust/ledgerAnchor.js
 * --------------------------
 * Turn "our ledger says so" into "a third party timestamped it".
 *
 * ADR-0020 §5, ROADMAP-V3 R4. The ADR designed an `anchor` column and shipped
 * without one, recording why: anchoring was not implemented, so the column would
 * have been an empty promise in the schema. This is the implementation.
 *
 * ── WHAT PROBLEM THIS ACTUALLY SOLVES ───────────────────────────────────────
 * ADR-0020 §5 states the gap plainly: **every timestamp in the ledger comes from
 * `new Date()` on a host whose clock an administrator can change.** The chain
 * proves ORDER — row N was written before row N+1 — and proves nothing about
 * wall-clock time. For evidence handed to a regulator, *when* is part of the
 * claim, and CAIRN's answer has been "the host said so".
 *
 * An RFC 3161 token from a timestamp authority says: at this moment, by our
 * clock, this hash already existed. It does not make the ledger tamper-PROOF.
 * It raises the floor on retroactive forgery: an attacker with host access and
 * the ledger key can still rewrite history and re-sign the checkpoints that bless
 * it, but they cannot make a TSA have said so last March.
 *
 * ── THE LINE THIS MODULE DOES NOT CROSS ─────────────────────────────────────
 * **CAIRN does not verify the token. It obtains it, binds it to a checkpoint hash
 * and stores it verbatim.** That is deliberate and it is the whole point.
 *
 * Verifying an RFC 3161 token properly means validating a CMS SignedData
 * structure and an X.509 chain up to a trust anchor the VERIFIER chose. A
 * verification CAIRN performs against a trust store CAIRN ships is worth nothing
 * to an auditor — it is the same party asserting and checking. The value is that
 * a third party can run
 *
 *     openssl ts -verify -data <checkpoint hash file> -in <token> -CAfile <their roots>
 *
 * without trusting CAIRN or its operator at all. Storing the bytes and telling
 * them how is the product; checking it ourselves would be theatre.
 *
 * What IS checked here is the one thing that can be checked without a trust
 * decision: the TSA's own status field. A rejection stored as an anchor would be
 * the failure class this whole repository exists to catch, so a response that is
 * not `granted` or `grantedWithMods` is never written.
 *
 * ── OUTBOUND, THEREFORE OPT-IN AND GATED ────────────────────────────────────
 * ROADMAP-V3 R4: "An attestation feature that quietly phones a timestamp
 * authority would contradict the posture it exists to strengthen."
 *
 *   - There is NO default authority. Unconfigured means disabled, not
 *     "disabled but with a URL ready to go".
 *   - Every request passes `checkEgress`, like any other outbound payload.
 *   - Nothing happens on the decision path. Anchoring is a separate call over
 *     checkpoints that already exist, so a timestamp authority being slow or
 *     unreachable can never delay a governance decision or block an append.
 *
 * ── WHAT LEAVES THE MACHINE ─────────────────────────────────────────────────
 * A SHA-256 hash and a random nonce. Nothing else — not the decisions, not the
 * payloads, not the operator's identity. That is a property of RFC 3161 rather
 * than a promise made here: a `TimeStampReq` has nowhere to put anything else.
 * `describeAnchoring()` says so to the operator before they consent.
 */

import { createHash, randomBytes } from 'node:crypto';

/** RFC 3161 PKIStatus. Only the first two mean a token was issued. */
export const PKI_STATUS = {
    GRANTED: 0,
    GRANTED_WITH_MODS: 1,
    REJECTION: 2,
    WAITING: 3,
    REVOCATION_WARNING: 4,
    REVOCATION_NOTIFICATION: 5,
};

const STATUS_NAME = Object.fromEntries(Object.entries(PKI_STATUS).map(([k, v]) => [v, k]));

/** What a caller may see in `anchor.type`. */
export const ANCHOR_TYPE = { RFC3161: 'rfc3161' };

// ── DER ──────────────────────────────────────────────────────────────────────
//
// Hand-rolled, and the choice is deliberate. A TimeStampReq is four nested
// structures and about eighty bytes; pulling in an ASN.1 library to write it
// would add a dependency to a security path in a project that audits its
// dependency tree by hand (SECURITY.md). Parsing arbitrary ASN.1 would be a
// different question entirely — and this module does not do that. See
// `readResponseStatus`, which reads exactly two fields and refuses everything it
// does not understand.

/** DER length octets for `n` bytes of content. */
function derLength(n) {
    if (n < 0x80) return Buffer.from([n]);
    const bytes = [];
    let v = n;
    while (v > 0) {
        bytes.unshift(v & 0xff);
        v >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTLV(tag, content) {
    return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const derSequence = (...parts) => derTLV(0x30, Buffer.concat(parts));
const derOctetString = (buf) => derTLV(0x04, buf);
const derNull = () => Buffer.from([0x05, 0x00]);
const derBoolean = (v) => Buffer.from([0x01, 0x01, v ? 0xff : 0x00]);

/** DER INTEGER. Minimal encoding, with the leading zero the standard requires. */
function derInteger(value) {
    let buf = typeof value === 'bigint' || typeof value === 'number' ? null : Buffer.from(value);

    if (buf === null) {
        const n = BigInt(value);
        if (n === 0n) return Buffer.from([0x02, 0x01, 0x00]);
        let hex = n.toString(16);
        if (hex.length % 2) hex = '0' + hex;
        buf = Buffer.from(hex, 'hex');
    }

    // Strip leading zeros, then re-add one if the top bit would read as negative.
    let i = 0;
    while (i < buf.length - 1 && buf[i] === 0x00 && !(buf[i + 1] & 0x80)) i++;
    buf = buf.subarray(i);
    if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);

    return derTLV(0x02, buf);
}

/** id-sha256 = 2.16.840.1.101.3.4.2.1, pre-encoded because it is the only one used. */
const OID_SHA256 = Buffer.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01]);

/**
 * An RFC 3161 `TimeStampReq` over a SHA-256 digest.
 *
 *     TimeStampReq ::= SEQUENCE {
 *       version        INTEGER { v1(1) },
 *       messageImprint MessageImprint,
 *       reqPolicy      TSAPolicyId OPTIONAL,
 *       nonce          INTEGER OPTIONAL,
 *       certReq        BOOLEAN DEFAULT FALSE,
 *       extensions     [0] IMPLICIT Extensions OPTIONAL }
 *
 * `certReq` is TRUE: the token then carries the TSA's certificate, so the auditor
 * can verify it against their own roots without first having to find out which
 * certificate signed it. An anchor that requires a scavenger hunt to check is not
 * evidence anyone will check.
 */
export function buildTimeStampRequest(digestHex, { nonce = null, certReq = true } = {}) {
    if (!/^[0-9a-f]{64}$/i.test(String(digestHex))) {
        throw new Error('[Anchor] a SHA-256 digest must be 64 hex characters.');
    }
    const digest = Buffer.from(digestHex, 'hex');
    const nonceBuf = nonce ?? randomBytes(8);

    const messageImprint = derSequence(derSequence(OID_SHA256, derNull()), derOctetString(digest));

    return {
        der: derSequence(derInteger(1), messageImprint, derInteger(nonceBuf), derBoolean(certReq)),
        nonce: Buffer.from(nonceBuf).toString('hex'),
    };
}

/**
 * The TSA's verdict, and nothing else.
 *
 *     TimeStampResp ::= SEQUENCE {
 *       status         PKIStatusInfo,
 *       timeStampToken TimeStampToken OPTIONAL }
 *     PKIStatusInfo ::= SEQUENCE { status INTEGER, ... }
 *
 * Two nested SEQUENCEs and one INTEGER. Anything that does not have that shape is
 * reported as unreadable rather than guessed at — a response this module cannot
 * parse is not a response it may store.
 */
export function readResponseStatus(der) {
    const fail = (why) => ({ ok: false, status: null, statusName: null, reason: why });

    if (!Buffer.isBuffer(der) || der.length < 6) return fail('response is too short to be DER');
    if (der[0] !== 0x30) return fail('response is not a DER SEQUENCE');

    // Skip the outer SEQUENCE header.
    let i = 1;
    const skipLength = () => {
        if (der[i] < 0x80) return void i++;
        const n = der[i] & 0x7f;
        i += 1 + n;
    };
    skipLength();

    // PKIStatusInfo is the first element and is itself a SEQUENCE.
    if (der[i] !== 0x30) return fail('first element of the response is not PKIStatusInfo');
    i++;
    skipLength();

    // Its first element is the status INTEGER.
    if (der[i] !== 0x02) return fail('PKIStatusInfo does not begin with an INTEGER status');
    i++;
    const len = der[i];
    if (len === undefined || len > 4) return fail('status integer has an implausible length');
    i++;

    let status = 0;
    for (let k = 0; k < len; k++) status = (status << 8) | der[i + k];

    return {
        ok: status === PKI_STATUS.GRANTED || status === PKI_STATUS.GRANTED_WITH_MODS,
        status,
        statusName: STATUS_NAME[status] ?? `UNKNOWN(${status})`,
        reason: null,
    };
}

/**
 * Ask a timestamp authority to attest that `digestHex` existed now.
 *
 * Returns the anchor envelope to store, or throws. It never partially succeeds:
 * a response that is not `granted` produces no anchor at all, because an anchor
 * recording a refusal would read as an attestation to anyone scanning the column.
 */
export async function requestTimestamp(digestHex, { url, timeoutMs = 15000, fetchImpl = fetch } = {}) {
    if (!url) throw new Error('[Anchor] no timestamp authority is configured.');

    const { der, nonce } = buildTimeStampRequest(digestHex);

    const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/timestamp-query',
            // Named so a TSA operator reading their logs knows what this is.
            'User-Agent': 'CAIRN-Trust-Fabric-ledger-anchor',
        },
        body: der,
        signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
        throw new Error(`[Anchor] timestamp authority returned HTTP ${res.status}.`);
    }

    const body = Buffer.from(await res.arrayBuffer());
    const verdict = readResponseStatus(body);

    if (!verdict.ok) {
        throw new Error(
            verdict.reason
                ? `[Anchor] unreadable response from the timestamp authority: ${verdict.reason}.`
                : `[Anchor] timestamp authority did not grant the request (${verdict.statusName}).`,
        );
    }

    return {
        type: ANCHOR_TYPE.RFC3161,
        // The authority, so an auditor knows whose clock this is.
        authority: url,
        // The hash that was attested. Recorded so a reader can check the anchor
        // is bound to THIS checkpoint without decoding the token.
        messageImprint: String(digestHex).toLowerCase(),
        hashAlgorithm: 'sha256',
        nonce,
        // Verbatim. Re-encoding evidence is how evidence stops being evidence.
        token: body.toString('base64'),
        tokenSha256: createHash('sha256').update(body).digest('hex'),
        // CAIRN's clock, labelled as CAIRN's clock. The trustworthy time is inside
        // the token, and reading it requires the verification this module does not
        // perform.
        obtainedAtHostClock: new Date().toISOString(),
        // Said in the record itself, so it travels with the evidence rather than
        // living only in a document nobody exports.
        verifiedByCairn: false,
        verifyWith:
            'openssl ts -verify -digest <ledger_checkpoints.hash> -in <token.tsr> -CAfile <your trusted roots>',
    };
}

/**
 * What the operator is consenting to, before they consent.
 *
 * The update notifier established this shape: name the host that would be
 * contacted, and what would be sent, on the surface where permission is given
 * rather than in a document.
 */
export function describeAnchoring({ enabled = false, authority = null } = {}) {
    return {
        enabled: Boolean(enabled && authority),
        authority: authority || null,
        // Not a promise about behaviour — a property of the request format.
        sends: 'A SHA-256 hash of a ledger checkpoint, and a random nonce. Nothing else.',
        doesNotSend:
            'No decisions, no payloads, no file paths, no identity. An RFC 3161 request has no field for them.',
        verified: false,
        verifiedNote:
            'CAIRN stores the token and does not validate it. Validation belongs to the auditor, against roots they chose — a check CAIRN performed against roots CAIRN shipped would be the same party asserting and checking.',
        strengthens: 'Wall-clock time. The chain already proves order; it never proved when.',
        doesNotStrengthen:
            'Tamper-evidence. The ledger remains tamper-EVIDENT, not tamper-proof, exactly as before.',
    };
}
