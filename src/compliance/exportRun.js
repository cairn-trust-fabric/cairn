/**
 * src/compliance/exportRun.js
 * ----------------------------
 * One way to produce an evidence bundle, used by every caller.
 *
 * v3 D2 T2, `docs/D2-COLLECTION-PLAN.md`.
 *
 * ── WHY THIS IS EXTRACTED RATHER THAN COPIED ────────────────────────────────
 *
 * `POST /api/compliance/export` was the only way to produce a bundle, and D2
 * adds a second: a schedule. **The bundle an auditor checks and the bundle the
 * estate collects must be the same artefact**, produced the same way, licensed
 * the same way and recorded the same way — so there is one function and the two
 * callers differ only in what they do with the result.
 *
 * This project's name for the alternative is "two routes drift by default":
 * `#processIntentInner` and `#processIntentLocalFirstInner` have disagreed five
 * times, and `npm run check:route-parity` exists because of it. A second export
 * path written by hand would be the sixth.
 *
 * The licence gate lives here for the same reason. `audit.export` is an
 * Enterprise capability, and a schedule that exported what a route would refuse
 * would be a licence bypass with a timer on it.
 */

import fs from 'fs/promises';

/**
 * Produce a signed evidence bundle.
 *
 * @param {object} [options]
 * @param {string|null} [options.from] window start, ISO
 * @param {string|null} [options.to] window end, ISO
 * @param {string} [options.reason] recorded in the signed manifest
 * @param {boolean} [options.sign] sign with the issuer key if one is present
 * @param {boolean} [options.audit] write the export to the audit trail
 */
export async function performEvidenceExport({
    from = null,
    to = null,
    reason = 'Manual export',
    sign = true,
    audit = true,
} = {}) {
    const { requireFeature, issuerPrivateKeyPath } = await import('../licensing/licenseManager.js');
    await requireFeature('audit.export');

    // Absent a key the bundle exports UNSIGNED and says so — better than
    // refusing, and far better than implying provenance it does not have.
    //
    // The path comes from `licenseManager` rather than being computed here. This
    // route used to build it itself, which was a second copy of one decision and
    // ignored the test key-path override — so a suite that redirected the
    // keypair produced unsigned bundles and nothing said so.
    let privateKeyPem = null;
    if (sign) {
        try {
            privateKeyPem = await fs.readFile(issuerPrivateKeyPath(), 'utf8');
        } catch {
            /* export unsigned */
        }
    }

    const { exportEvidenceBundle } = await import('./evidenceBundle.js');
    const result = await exportEvidenceBundle({ from, to, reason, privateKeyPem });

    if (audit) {
        const { logAudit } = await import('../utils/audit.js');
        await logAudit(
            null,
            'COMPASS',
            'COMPLIANCE_EXPORT',
            `Evidence bundle exported (${result.manifest.counts.decisions} decisions, chain ${result.integrity.ledgerChainValid ? 'valid' : 'BROKEN'}).`,
            { dir: result.dir, reason, signed: result.signed },
            'COMPASS',
        );
    }

    return result;
}
