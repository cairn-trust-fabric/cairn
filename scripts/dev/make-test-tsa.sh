#!/usr/bin/env bash
#
# scripts/dev/make-test-tsa.sh
# -----------------------------
# Prove that CAIRN's hand-rolled RFC 3161 request is a real RFC 3161 request, by
# making a real RFC 3161 implementation accept it.
#
# ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
# `src/trust/ledgerAnchor.js` hand-encodes a `TimeStampReq` in DER rather than
# taking an ASN.1 dependency. That is a defensible call for eighty bytes of
# well-specified structure in a project that audits its dependency tree by hand —
# but hand-rolled ASN.1 in a security path deserves suspicion, and "our tests
# say it is correct" is not an answer when our tests were written from the same
# understanding as the encoder.
#
# So the encoder is checked against OpenSSL: OpenSSL parses our bytes, a local TSA
# issues a genuine token from them, and `openssl ts -verify` confirms that token
# against the digest and the CA. Nothing about that depends on CAIRN being right.
#
# ── NO NETWORK ───────────────────────────────────────────────────────────────
# The CA, the TSA and the token are all local. `npm test` must never contact a
# real timestamp authority: it would send a hash off the machine and fail whenever
# somebody else's service is down.
#
#     bash scripts/dev/make-test-tsa.sh [outdir]
#
# Requires OpenSSL with `ts` support (3.x). Verified on OpenSSL 3.2.4.

set -euo pipefail

# Resolved BEFORE the cd below. Doing it after fails, because the script is no
# longer reachable from the working directory it just changed into.
#
# `pwd -W` where it exists: on Git Bash, plain `pwd` yields the MSYS form
# (/c/Users/...) and a Windows Node reads that as relative to C:, producing
# C:\c\Users\... and a module-not-found. Falls back to `pwd` elsewhere.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && { pwd -W 2>/dev/null || pwd; })"

OUT="${1:-$(mktemp -d)}"
mkdir -p "$OUT"
cd "$OUT"

# MSYS_NO_PATHCONV: on Git Bash, `-subj "/CN=..."` is mangled into a Windows path
# before OpenSSL ever sees it. Found the hard way.
export MSYS_NO_PATHCONV=1

echo "==> working in $OUT"

cat > tsa.cnf <<'CNF'
[ req ]
distinguished_name = dn
prompt = no
[ dn ]
CN = CAIRN Local Test TSA
[ v3_tsa ]
basicConstraints = CA:FALSE
keyUsage = nonRepudiation, digitalSignature
extendedKeyUsage = critical, timeStamping
[ tsa ]
default_tsa = tsa_config
[ tsa_config ]
serial = tsa_serial.txt
signer_cert = tsa.crt
certs = ca.crt
signer_key = tsa.key
signer_digest = sha256
default_policy = 1.2.3.4.1
digests = sha256, sha512
accuracy = secs:1
ordering = yes
tsa_name = yes
ess_cert_id_chain = no
ess_cert_id_alg = sha256
CNF

echo 01 > tsa_serial.txt

echo "==> CA"
openssl req -x509 -newkey rsa:2048 -keyout ca.key -out ca.crt -days 2 -nodes \
    -subj "/CN=CAIRN Local Test CA" 2>/dev/null

echo "==> TSA certificate (extendedKeyUsage = critical, timeStamping)"
openssl req -newkey rsa:2048 -keyout tsa.key -out tsa.csr -nodes \
    -subj "/CN=CAIRN Local Test TSA" 2>/dev/null
openssl x509 -req -in tsa.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
    -out tsa.crt -days 2 -extfile tsa.cnf -extensions v3_tsa 2>/dev/null

echo "==> building a TimeStampReq with CAIRN's own encoder"
# The module path goes through pathToFileURL rather than string concatenation, so
# a repository checked out under a path with spaces still imports.
CAIRN_REPO="$REPO" node --input-type=module -e "
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
const mod = pathToFileURL(path.join(process.env.CAIRN_REPO, 'src', 'trust', 'ledgerAnchor.js')).href;
const { buildTimeStampRequest } = await import(mod);
const digest = createHash('sha256').update('checkpoint-hash-under-test').digest('hex');
const { der } = buildTimeStampRequest(digest, { nonce: Buffer.from('0102030405060708','hex') });
writeFileSync('mine.tsq', der);
writeFileSync('digest.txt', digest);
console.log('    digest ' + digest);
"

echo "==> does OpenSSL agree it is a TimeStampReq?"
openssl ts -query -in mine.tsq -text 2>/dev/null | sed 's/^/    /'

echo "==> issuing a genuine token from OUR request"
openssl ts -reply -config tsa.cnf -section tsa_config -queryfile mine.tsq -out token.tsr 2>/dev/null

echo "==> verifying that token against the digest and the CA"
openssl ts -verify -digest "$(cat digest.txt)" -in token.tsr -CAfile ca.crt -untrusted tsa.crt 2>&1 |
    grep -i verification | sed 's/^/    /'

echo "==> the time the AUTHORITY asserted (not the host's clock)"
openssl ts -reply -in token.tsr -text 2>/dev/null | grep -iE "^Status:|^Time stamp:" | sed 's/^/    /'

echo
echo "artefacts in $OUT: mine.tsq token.tsr ca.crt tsa.crt digest.txt"
