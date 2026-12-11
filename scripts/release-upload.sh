#!/usr/bin/env bash
# scripts/release-upload.sh — upload a release's assets to a DRAFT GitHub release.
#
# Usage:  bash scripts/release-upload.sh <version> <numeric release id> [dist dir] [log file]
#
# ── WHY THIS EXISTS, AND WHY IT IS CURL ─────────────────────────────────────
#
# `gh release upload` measured 4.3 KB/s on the operator's link while cutting
# 2.10.7; curl to uploads.github.com measured 45 KB/s on the same link, and later
# ~9 MB/s. At gh's rate the three installers are 33 hours, and gh prints nothing
# while it works, so a live upload looked exactly like a hang for four hours.
# HANDOVER §146.4 recorded the script that replaced it and it was never committed
# — which is why this file exists (START HERE item 8, 2026-09-28).
#
# It is deliberately boring:
#   - SEQUENTIAL. Splitting a slow link between two transfers finishes no sooner
#     and gives each more chance to stall.
#   - IDEMPOTENT. An asset already present at the right byte size is skipped; one
#     present at the wrong size is a partial and is deleted and re-sent.
#   - LOUD. Every attempt prints its HTTP status, bytes and seconds.
#   - A DRAFT ONLY. It refuses a release that is already published: the asset
#     list must be complete and verified before anybody can download it.
#
# The token comes from `gh auth token` into a curl config file readable only by
# this user and deleted on exit, so it never appears on a command line or in the
# process table. Run it detached (HANDOVER §146.4): a background job inside an
# agent session dies with the session.
#
# The asset list mirrors docs/RELEASE-CHECKLIST.md Stage 5, which is the source of
# truth; scripts/check-release-assets.js verifies the published result.

set -u

VERSION="${1:?version, e.g. 2.10.9}"
RELEASE_ID="${2:?numeric release id}"
DIST="${3:-dist}"
LOG="${4:-/dev/stdout}"
REPO="cairn-trust-fabric/cairn"

ASSETS=(
    "CAIRN-Trust-Fabric-Setup-${VERSION}.exe"
    "CAIRN-Trust-Fabric-${VERSION}.AppImage"
    "cairn-trust-fabric_${VERSION}_amd64.deb"
    "RELEASE.md"
    "SHA256SUMS.txt"
    "SHA256SUMS.txt.sig"
    "release-pubkey.pem"
    "verify-release.cjs"
    "evaluate.mjs"
)

log() { printf '%s  %s\n' "$(date +%H:%M:%S)" "$*" >> "$LOG"; }

draft=$(gh api "repos/${REPO}/releases/${RELEASE_ID}" --jq '.draft' 2>/dev/null)
if [ "$draft" != "true" ]; then
    log "REFUSED: release ${RELEASE_ID} is not a draft (draft=${draft:-unknown})."
    exit 2
fi

for f in "${ASSETS[@]}"; do
    [ -f "${DIST}/${f}" ] || { log "REFUSED: ${DIST}/${f} is missing. Nothing uploaded."; exit 2; }
done

CFG=$(mktemp)
chmod 600 "$CFG"
trap 'rm -f "$CFG"' EXIT
printf 'header = "Authorization: Bearer %s"\n' "$(gh auth token)" > "$CFG"

log "uploading ${#ASSETS[@]} assets to ${REPO} release ${RELEASE_ID} (${VERSION})"

for f in "${ASSETS[@]}"; do
    size=$(stat -c %s "${DIST}/${f}")
    existing=$(gh api "repos/${REPO}/releases/${RELEASE_ID}/assets?per_page=100" \
        --jq ".[] | select(.name==\"${f}\") | \"\(.id) \(.size)\"")
    if [ -n "$existing" ]; then
        eid=${existing%% *}
        esize=${existing##* }
        if [ "$esize" = "$size" ]; then
            log "skip   ${f}  already present at ${size} bytes"
            continue
        fi
        log "delete ${f}  partial: ${esize} of ${size} bytes"
        gh api -X DELETE "repos/${REPO}/releases/assets/${eid}" >/dev/null
    fi

    ok=0
    for attempt in 1 2 3; do
        result=$(curl --config "$CFG" -sS -X POST \
            -H "Content-Type: application/octet-stream" \
            --data-binary @"${DIST}/${f}" \
            "https://uploads.github.com/repos/${REPO}/releases/${RELEASE_ID}/assets?name=${f}" \
            -o /dev/null -w '%{http_code} %{size_upload} %{time_total}' 2>&1)
        log "put    ${f}  attempt ${attempt}: HTTP ${result}  (expected ${size} bytes)"
        if [ "${result%% *}" = "201" ]; then ok=1; break; fi
        # A failed attempt can leave a partial asset behind; clear it before retrying.
        stale=$(gh api "repos/${REPO}/releases/${RELEASE_ID}/assets?per_page=100" \
            --jq ".[] | select(.name==\"${f}\") | .id")
        [ -n "$stale" ] && gh api -X DELETE "repos/${REPO}/releases/assets/${stale}" >/dev/null
    done
    [ "$ok" = 1 ] || { log "FAILED: ${f} after 3 attempts. Stopping."; exit 1; }
done

log "verifying names and sizes on the draft"
bad=0
for f in "${ASSETS[@]}"; do
    size=$(stat -c %s "${DIST}/${f}")
    got=$(gh api "repos/${REPO}/releases/${RELEASE_ID}/assets?per_page=100" \
        --jq ".[] | select(.name==\"${f}\") | .size")
    if [ "$got" = "$size" ]; then log "ok     ${f}  ${size}"; else log "WRONG  ${f}  local ${size}, draft ${got:-absent}"; bad=1; fi
done
[ "$bad" = 0 ] && log "DONE: all ${#ASSETS[@]} assets present at the right size. Now download them back and verify." || log "INCOMPLETE."
exit "$bad"
