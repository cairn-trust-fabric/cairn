/**
 * src/trust/anchorSettings.js
 * ----------------------------
 * Consent, and the orchestration that is not allowed to happen without it.
 *
 * ADR-0020 §5, ROADMAP-V3 R4. The mechanism lives in `ledgerAnchor.js`; this is
 * the part that decides whether it may run at all.
 *
 * ── UNCONFIGURED MEANS OFF, NOT "OFF FOR NOW" ───────────────────────────────
 * There is **no default timestamp authority**. Shipping one would mean shipping a
 * URL that a future `enabled: true` — a bug, a bad merge, an operator clicking
 * through — turns into an outbound request to a party nobody chose. Two
 * independent things must both be true before anything leaves: an authority the
 * operator typed, and consent the operator gave.
 *
 * This follows `src/updates/updateSettings.js`, which established the shape for
 * the only other outbound feature in the product.
 *
 * ── AND IT STILL GOES THROUGH THE GATE ──────────────────────────────────────
 * Consent is not a bypass. Every request is classified by `checkEgress` like any
 * other payload, because "the operator agreed to timestamping" is not the same
 * statement as "this particular payload may leave" — and the gate is the thing
 * that knows the difference.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { VAULT_DIR } from '../../config/index.js';

const SETTINGS_PATH = () => path.join(VAULT_DIR, 'anchor_settings.json');

/** Off, and pointed at nothing. Both halves are load-bearing. */
export const DEFAULT_SETTINGS = Object.freeze({
    anchoringEnabled: false,
    authority: null,
    lastResult: null,
});

export async function readAnchorSettings() {
    try {
        const raw = await fs.readFile(SETTINGS_PATH(), 'utf8');
        const parsed = JSON.parse(raw);
        return {
            ...DEFAULT_SETTINGS,
            ...parsed,
            // Normalised on the way out, not trusted from disk. A file edited by
            // hand into `"anchoringEnabled": "yes"` must not read as consent.
            anchoringEnabled: parsed.anchoringEnabled === true,
            authority: typeof parsed.authority === 'string' && parsed.authority ? parsed.authority : null,
        };
    } catch {
        // Missing or unreadable settings are NOT consent.
        return { ...DEFAULT_SETTINGS };
    }
}

async function write(settings) {
    await fs.mkdir(VAULT_DIR, { recursive: true });
    await fs.writeFile(SETTINGS_PATH(), JSON.stringify(settings, null, 2) + '\n', 'utf8');
    return settings;
}

/**
 * Record the operator's decision.
 *
 * Enabling without an authority is refused rather than stored, because a stored
 * `enabled: true` with no URL is a switch waiting for someone to fill in the
 * blank — and the next person to do so would not be the one who consented.
 */
export async function setAnchoring({ enabled, authority }) {
    if (typeof enabled !== 'boolean') {
        throw new Error('[Anchor] enabled must be true or false.');
    }

    const current = await readAnchorSettings();
    const nextAuthority = authority === undefined ? current.authority : authority;

    if (enabled) {
        if (!nextAuthority || typeof nextAuthority !== 'string') {
            throw new Error(
                '[Anchor] anchoring cannot be enabled without a timestamp authority URL. There is no default.',
            );
        }
        let parsed;
        try {
            parsed = new URL(nextAuthority);
        } catch {
            throw new Error(`[Anchor] "${nextAuthority}" is not a URL.`);
        }
        if (parsed.protocol !== 'https:') {
            // A plaintext TSA is a party in the middle away from being no TSA. The
            // token is signed, so tampering would be detectable at verification
            // time -- but the request would be readable, and the hash of a
            // checkpoint is not something to broadcast for no reason.
            throw new Error('[Anchor] a timestamp authority must be https.');
        }
    }

    return write({
        ...current,
        anchoringEnabled: enabled,
        authority: nextAuthority || null,
    });
}

/** Record the outcome of the last attempt, successful or not. */
export async function recordAnchorResult(result) {
    const current = await readAnchorSettings();
    return write({ ...current, lastResult: { ...result, at: new Date().toISOString() } });
}

/**
 * Anchor checkpoints that have none.
 *
 * Deliberately NOT on the append path. A timestamp authority being slow or
 * unreachable must never delay a governance decision, so this runs on demand or
 * on a schedule, over checkpoints that already exist.
 *
 * @returns a report, always. It does not throw on a failed anchor: one authority
 *          being down is not a reason to abandon the ones that succeeded, and a
 *          caller needs to know which is which.
 */
export async function anchorPendingCheckpoints({ limit = 10, fetchImpl } = {}) {
    const settings = await readAnchorSettings();

    if (!settings.anchoringEnabled || !settings.authority) {
        return {
            ran: false,
            reason: settings.authority
                ? 'Anchoring is disabled. No request was made.'
                : 'No timestamp authority is configured, so anchoring is off. No request was made.',
            anchored: 0,
            failed: 0,
            results: [],
        };
    }

    const { unanchoredCheckpoints, setCheckpointAnchor } = await import('./ledgerStore.js');
    const { requestTimestamp } = await import('./ledgerAnchor.js');
    const { checkEgress } = await import('./egressGate.js');
    const { logAudit } = await import('../utils/audit.js');

    const pending = unanchoredCheckpoints({ limit });
    const results = [];
    let anchored = 0;
    let failed = 0;

    for (const cp of pending) {
        // ── THE GATE, PER REQUEST ───────────────────────────────────────────
        // Consent is not a bypass. The payload is a hex digest and the classifier
        // sees it as one; asking anyway is what keeps the posture honest, and it
        // means an operator policy that denies all cloud egress denies this too
        // without anyone having to remember this feature exists.
        const egress = await checkEgress({
            payload: cp.hash,
            boundary: 'cloud',
            pillar: 'ledger',
            purpose: 'attestation',
            hints: { includesVaultIndex: false, includesVaultContext: false, includesMemory: false },
        });

        // `allowed` is deliberately not a boolean -- 'ask' is truthy. Branch on
        // the exact value, as egressGate.js's own comment instructs.
        if (egress.allowed !== true) {
            failed++;
            results.push({
                seq: cp.seq,
                ok: false,
                error: `Egress gate did not permit the request (${egress.allowed === 'ask' ? 'needs consent' : 'denied'}): ${egress.reason}`,
            });
            continue;
        }

        try {
            const anchor = await requestTimestamp(cp.hash, {
                url: settings.authority,
                ...(fetchImpl ? { fetchImpl } : {}),
            });
            setCheckpointAnchor(cp.seq, anchor);
            anchored++;
            results.push({ seq: cp.seq, ok: true, authority: anchor.authority });

            await logAudit(
                null,
                'CAIRN',
                'LEDGER_ANCHOR_OBTAINED',
                `Checkpoint ${cp.seq} was timestamped by ${anchor.authority}. CAIRN stored the token and did not validate it.`,
                { seq: cp.seq, authority: anchor.authority, tokenSha256: anchor.tokenSha256 },
                'CAIRN',
            );
        } catch (err) {
            failed++;
            results.push({ seq: cp.seq, ok: false, error: err.message });
        }
    }

    const report = {
        ran: true,
        authority: settings.authority,
        considered: pending.length,
        anchored,
        failed,
        results,
    };
    await recordAnchorResult({ anchored, failed, considered: pending.length });
    return report;
}
