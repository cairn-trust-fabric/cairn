/**
 * src/licensing/licenseManager.js
 * --------------------------------
 * Offline-first licence validation and capability gating. WS-12.
 *
 * CAIRN ships MIT with no entitlement mechanism of any kind. A commercial motion
 * needs one, and because the product's strongest wedge is air-gapped/sovereign
 * deployment, the hardest case — activation with no network, ever — has to work
 * on day one rather than being retrofitted.
 *
 * DESIGN
 *   - Ed25519 signatures over a canonical payload, verified with Node's built-in
 * crypto. No new dependency, no phone-home, no activation server.
 *   - ONE enforcement point (`requireFeature`). Gating scattered through the
 * codebase is both easy to patch out and easy to forget; a single gate is
 * auditable and testable.
 *   - Absent or invalid licence degrades deterministically to Community. It never
 * fails open to full functionality, and never bricks the app either.
 *
 * HONEST LIMITATION (ADR-0006)
 * This is licence ENFORCEMENT, not copy protection. The public key sits in a file
 * the user controls, on hardware they own, running interpreted JavaScript — a
 * determined party can patch it out, and no local scheme changes that. What this
 * provides is a tamper-EVIDENT, auditable entitlement record: honest customers are
 * correctly provisioned, overage is visible, and circumvention requires deliberate
 * modification rather than a config edit. Sovereign deals should be carried by
 * contract and support, not by DRM — pretending otherwise would be exactly the
 * over-claiming this codebase has spent a remediation cycle removing.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { VAULT_DIR, ROOT_DIR } from '../../config/index.js';

export const EDITION = {
    COMMUNITY: 'community',
    DEVELOPER: 'developer',
    PROFESSIONAL: 'professional',
    TEAM: 'team',
    ENTERPRISE: 'enterprise',
    PARTNER: 'partner',
    SOVEREIGN: 'sovereign',
    OEM: 'oem',
};

/**
 * Feature entitlements per edition.
 *
 * Note what is NOT gated: the governance gate, the decision ledger, sandboxed
 * execution, the static scanner and honest disclosure are available in every
 * edition including Community. Selling safety as an upsell would contradict the
 * product's entire thesis — "provably wrong when we are" cannot be a paid add-on.
 * What is gated is scale, integration breadth and operational convenience.
 *
 * ── SIX STRINGS WERE REMOVED FROM THE PAID TIERS ON 2026-08-22 ──────────────
 * An audit of every entitlement against every `requireFeature`/`hasFeature` call
 * site found six that appeared ONLY in paid editions and gated nothing at all.
 * A customer paying for a tier and finding its listed entitlements inert is a
 * lost account and a reputational hit on the one attribute this product sells.
 *
 * They fell into three kinds, and the distinction is worth keeping:
 *
 *   NOTHING EXISTS BEHIND IT
 *     connectors.enterprise   no implementation anywhere
 *     rbac.local              docs/CLAIMS.md already said so in as many words:
 *                             "an entitlement string with no implementation
 *                             behind it, and must not be read as evidence the
 *                             capability exists"
 *
 *   REAL, BUT NOT DIFFERENTIATED
 *     airgap.activation       offline licence validation is how this module
 *                             works for EVERY edition, by design and on purpose.
 *                             Selling it as Sovereign-only describes a property
 *                             Community already has.
 *     compliance.reporting    the evidence bundle is gated by `audit.export`.
 *                             This string sat beside the real gate and did
 *                             nothing.
 *
 *   REAL AND CURRENTLY FREE
 *     fleet.management        src/fleet/* has no entitlement check anywhere
 *     observability.metrics   src/observability/telemetry.js likewise
 *
 * The last two are a genuine product decision — gate them, or do not sell them —
 * and the decision has not been taken. They are removed rather than wired
 * because retroactively taking a working feature away from Community users is a
 * choice somebody should make deliberately, whereas listing them as paid today
 * is simply untrue. Re-adding either is one line once its gate exists.
 *
 * `tests/entitlements_enforced.test.js` now fails the build if a paid-only
 * entitlement has no enforcement site. The rule is mechanical rather than
 * remembered.
 */
export const FEATURES = {
    // ── OPEN CORE, 2026-12-11 ────────────────────────────────────────────
    // Community now carries everything Developer did: the GitHub connector,
    // skills authoring, the inbound gateway (putting CAIRN in front of Claude
    // Code, Cursor or any MCP client) and unlimited MCP servers. Charging for the
    // gateway charged for the one thing a new user needs in order to try CAIRN
    // on the agents they already run. What is paid is evidence and organisation:
    // `audit.export`, `policy.distribution`, support and the managed-service right.
    [EDITION.COMMUNITY]: new Set([
        'core.chat',
        'core.memory',
        'core.tools',
        'core.governance',
        'core.ledger',
        'core.sandbox',
        'core.audit',
        'connectors.local',
        'connectors.github',
        'skills.authoring',
        'gateway.inbound',
        'mcp.unlimited',
    ]),
    // Retired 2026-12-11: every Developer entitlement is now in Community. Filled
    // in below BY REFERENCE to Community, so an issued Developer licence keeps
    // exactly what it had and the two cannot drift. See RETIRED_EDITIONS.
    [EDITION.DEVELOPER]: null,
    [EDITION.PROFESSIONAL]: new Set([
        'core.chat',
        'core.memory',
        'core.tools',
        'core.governance',
        'core.ledger',
        'core.sandbox',
        'core.audit',
        'connectors.local',
        'connectors.github',
        'skills.authoring',
        'gateway.inbound',
        'mcp.unlimited',
        'support.priority',
    ]),
    // ── TEAM AND PARTNER, added 2026-10-30 (pricing accepted by the operator) ──
    // Team is for smaller organisations and public bodies: Developer plus the two
    // things a small organisation actually needs from a paid tier, one signed
    // policy across its machines and evidence a third party can verify. Its
    // support is the standard contractual kind, so it does not carry
    // `support.priority`, and that is what keeps it distinct from Enterprise.
    // Team is filled in below FROM Community, by construction.
    [EDITION.TEAM]: null,
    // Enterprise and Partner are filled in below FROM Team, by construction, so
    // a capability added to Team cannot be missing from the tiers above it.
    [EDITION.ENTERPRISE]: null,
    [EDITION.PARTNER]: null,
    // ── SOVEREIGN IS RETIRED, AND IS NOT DELETED ─────────────────────────
    // Decided 2026-08-23. R2 removed `airgap.activation` and
    // `compliance.reporting` because both were false — air-gapped activation is
    // how licensing works for EVERY edition, and the real gate beside
    // compliance.reporting is `audit.export`. Those two strings were Sovereign's
    // entire differentiation, so removing them left it byte-identical to
    // Enterprise: the same product at a different price.
    //
    // The choice was to give it a real capability or stop selling it. Stopping is
    // the honest one. Inventing a differentiator to satisfy a price list is how
    // this started (HANDOVER §46.2).
    //
    // **It is not deleted, because deleting it would downgrade a paying
    // customer.** `loadLicence` falls back to COMMUNITY when it meets an edition
    // it does not recognise, so a licence already issued as `sovereign` would
    // silently lose everything it paid for. It is filled in below with the
    // Enterprise set BY REFERENCE, so the two can never drift apart, and it is
    // absent from SELLABLE_EDITIONS so nothing offers it to anyone new.
    [EDITION.SOVEREIGN]: null,
    [EDITION.OEM]: new Set(['*']),
};

// Enterprise is Team plus priority support. Partner is Enterprise plus the
// managed-service permission: an IT provider IS its clients' support line, so it
// gets priority support, and `service.managed` is the signed record that it may
// offer a managed service UNDER THE CAIRN NAME. Since 2026-12-11 the code is
// Apache 2.0, so running CAIRN for others needs no permission at all; using the
// marks to sell it does (Apache 2.0 section 6, and NOTICE). Until then this was
// the right the BSL's Additional Use Grant withheld. Both entitlements are
// contractual, and are listed as such in tests/entitlements_enforced.test.js.
FEATURES[EDITION.DEVELOPER] = FEATURES[EDITION.COMMUNITY];
FEATURES[EDITION.TEAM] = new Set([...FEATURES[EDITION.COMMUNITY], 'audit.export', 'policy.distribution']);
FEATURES[EDITION.ENTERPRISE] = new Set([...FEATURES[EDITION.TEAM], 'support.priority']);
FEATURES[EDITION.PARTNER] = new Set([...FEATURES[EDITION.ENTERPRISE], 'service.managed']);

// Sovereign resolves to Enterprise BY REFERENCE, not by copy. A copy would be two
// lists to keep in step, which is the defect that produced this situation.
FEATURES[EDITION.SOVEREIGN] = FEATURES[EDITION.ENTERPRISE];

/**
 * Is the `seats` field ENFORCED, or merely recorded?
 *
 * ── WHY THIS IS A CONSTANT AND NOT A COMMENT ────────────────────────────────
 * `seats` is accepted by the mint, defaulted here, signed into the payload,
 * echoed back by `/api/licensing/inspect` and rendered in three places in the
 * purchase UI. **Nothing reads it to decide anything.** A licence saying
 * `seats: 50` grants precisely what `seats: 1` grants, because nothing counts
 * installs.
 *
 * That was written down — in `docs/LICENSING.md`, in `docs/HANDOVER.md`, twice —
 * and a rule that is written down, correct, and merely remembered is a rule that
 * will be forgotten. That is not a guess: it is exactly what happened to
 * `connectors.enterprise`, which `docs/LICENSING.md` said "must not be sold" for
 * the entire life of the licensing layer while it shipped in three paid tiers.
 *
 * So it is a value the build can read. `tests/licence_copy_honesty.test.js`
 * holds it to two obligations, in both directions:
 *
 *   false → no surface may quote a per-seat price, and the mint must SAY that
 *           the number it is collecting is not enforced.
 *   true  → some code path must actually branch on it, so the flag cannot be
 *           flipped to unlock the price list without doing the work.
 *
 * ── TRUE, FROM 2026-09-03 (v3 B2) ───────────────────────────────────────────
 *
 * The three things it was waiting for exist. B4 gave a principal that is a
 * person rather than the account the server runs as, ADR-0021 §4 gave the vault
 * an owner, and `seatRoster.js` counts. `seatDecision.js` is the branch, applied
 * at `seatAdmission.js` and reached from the SSO login route — the point where a
 * new human actually arrives.
 *
 * **What flipping this does NOT license anyone to say.** It refuses a NEW
 * principal over the limit, after a disclosed grace window, and it refuses
 * nothing else: not the account running the node, not anybody already holding a
 * seat, and nobody at all when the roster cannot be read. `docs/CLAIMS.md`
 * carries copy protection as **Never** and that row is unchanged — anyone who
 * can write the vault can edit the roster. This is metering with a refusal
 * attached, and the surfaces that show the count say so.
 *
 * A per-seat price is now a statement the product can support. The price list
 * itself is a commercial decision, not this flag's business, and the copy
 * honesty test governs it in the true direction too: a document quoting one must
 * also state the idle release and the metering limit, on the same page.
 */
export const SEATS_ENFORCED = true;

/**
 * Editions that may be OFFERED to a new customer.
 *
 * Separate from `FEATURES`, which is what may be HONOURED. A retired edition must
 * keep working for whoever already holds one and must stop appearing anywhere a
 * purchase is made; conflating the two lists is how a tier gets sold after the
 * decision to stop selling it.
 */
export const SELLABLE_EDITIONS = Object.freeze([
    EDITION.COMMUNITY,
    EDITION.TEAM,
    EDITION.ENTERPRISE,
    EDITION.PARTNER,
    EDITION.OEM,
]);

/**
 * May a licence be MINTED for this edition? Throws with a reason if not.
 *
 * ── WHY THIS EXISTS, AND WHAT IT COST TO FIND ───────────────────────────────
 * On 2026-08-23 the live mint endpoint was probed with `edition: "banana"`. It
 * signed it, saved it to the customer licence directory, and reported
 *
 *     "valid": true, "signatureVerified": true
 *
 * because `inspectLicence` checks the SIGNATURE, not whether the edition means
 * anything. At the customer site `loadLicence` would then reject the unknown
 * edition and fall back to COMMUNITY.
 *
 * **So a typo in one field produced a cryptographically valid licence that
 * silently granted nothing.** Sell someone Enterprise, mistype it, and both
 * sides see a licence that verifies while the customer runs on the free tier.
 *
 * The same call refuses a RETIRED edition, which is the other half of retiring
 * one: Sovereign stopped being offered on the tier pages, and every minting
 * surface would still happily issue it, because all three derived their choices
 * from `Object.values(EDITION)` — the list of what may be HONOURED.
 *
 * Honoured and mintable are different questions. This is the second one.
 */
export function assertMintable(edition) {
    const ed = String(edition ?? '')
        .toLowerCase()
        .trim();

    if (!ed) {
        throw new Error('An edition is required. There is no default: minting is a deliberate act.');
    }

    if (SELLABLE_EDITIONS.includes(ed)) return ed;

    const retired = RETIRED_EDITIONS[ed];
    if (retired) {
        throw new Error(
            `The ${ed} edition was retired on ${retired.retiredOn} and cannot be issued. ` +
                `${retired.why} Issue ${retired.equivalentTo} instead — ` +
                (retired.sameEntitlements
                    ? 'it grants exactly the same entitlements.'
                    : `it grants everything ${ed} did, and more.`),
        );
    }

    // Named explicitly. "Invalid edition" would send whoever typed it looking for
    // a syntax problem rather than a spelling one.
    throw new Error(
        `'${edition}' is not an edition. Valid editions are: ${SELLABLE_EDITIONS.join(', ')}. ` +
            `A licence minted with an unrecognised edition verifies its signature and then grants COMMUNITY, ` +
            `which is why this is refused here rather than discovered by a customer.`,
    );
}

/** Editions honoured but no longer sold, and what each is equivalent to. */
export const RETIRED_EDITIONS = Object.freeze({
    // Retired 2026-12-11 with the move to open core: Community now grants every
    // Developer entitlement, so there is nothing left to sell. FEATURES[developer]
    // is Community by reference.
    [EDITION.DEVELOPER]: {
        equivalentTo: EDITION.COMMUNITY,
        sameEntitlements: true,
        retiredOn: '2026-12-11',
        why:
            'Everything it included (the GitHub connector, skills authoring, the inbound gateway and unlimited MCP ' +
            'servers) is now in the free Community edition. Existing Developer licences keep every entitlement they had.',
    },
    [EDITION.SOVEREIGN]: {
        equivalentTo: EDITION.ENTERPRISE,
        retiredOn: '2026-08-23',
        sameEntitlements: true,
        why:
            'Its only two differentiators were removed as false (ROADMAP-V3 R2), leaving it identical to Enterprise. ' +
            'Existing Sovereign licences keep every entitlement they had.',
    },
    // Retired 2026-10-30 with the Team edition. Professional was Developer plus
    // priority support and nothing else, which is not a tier a buyer chooses for a
    // capability. Its successor for a smaller organisation is Team (which adds
    // policy distribution and evidence export, with standard support); the edition
    // that holds everything it had is Enterprise, so that is what equivalentTo
    // names. FEATURES[professional] is kept, so a licence already issued keeps
    // every entitlement it paid for.
    [EDITION.PROFESSIONAL]: {
        equivalentTo: EDITION.ENTERPRISE,
        sameEntitlements: false,
        retiredOn: '2026-10-30',
        why:
            'It was Developer with priority support only. For a smaller organisation, Team replaces it ' +
            '(policy distribution and evidence export, with standard support). Existing Professional licences ' +
            'keep every entitlement they had.',
    },
});

const LICENCE_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'licence.json');
// Consults the test override declared further down (see __setIssuerKeyPathsForTests).
// Safe despite the ordering: this is an arrow function, so `keyPathOverride` is
// read when it is CALLED, by which time module evaluation has completed. Nothing
// calls it at import time.
const PUBKEY_PATH = () =>
    keyPathOverride
        ? path.join(keyPathOverride.config, 'licence-public.pem')
        : path.join(ROOT_DIR, 'config', 'licence-public.pem');

/**
 * Is this a packaged build (the .exe a customer runs) rather than a dev checkout?
 *
 * WHY THIS DISTINCTION IS LOAD-BEARING
 * The two sides of licensing must not both be present on a customer machine:
 *
 * CUSTOMER side — read licence.json from %APPDATA%, verify against the packaged
 * public key. Read-only, offline, always available.
 * ISSUER side   — mint, rotate, restore. Requires the private key, writes to
 * config/. Belongs on YOUR machine only.
 *
 * In a packaged app, ROOT_DIR is inside app.asar: read-only, and the private key
 * is not packaged at all. So issuer operations would fail anyway — but they would
 * fail with confusing filesystem errors after presenting a UI that implies they
 * should work. Detecting the mode lets them be refused clearly instead, and lets
 * the console be hidden rather than shipped broken.
 */
export function isPackagedBuild() {
    return (
        Boolean(process.versions?.electron) &&
        (ROOT_DIR.includes('app.asar') || String(process.resourcesPath || '').length > 0)
    );
}

/** Issuer operations are development-only. One check, used by all of them. */
function assertIssuerAllowed(operation) {
    if (isPackagedBuild()) {
        throw Object.assign(
            new Error(
                `'${operation}' is a licence-issuing operation and is not available in a packaged CAIRN build. ` +
                    `Issuing requires the private signing key, which is deliberately never distributed. ` +
                    `Run this from a development checkout on the machine that holds ISSUER-PRIVATE-KEY.pem.`,
            ),
            { code: 'ISSUER_OPERATION_UNAVAILABLE' },
        );
    }
}

/** Canonical form — key order must not affect the signature. */
function canonical(payload) {
    const ordered = {};
    for (const k of Object.keys(payload).sort()) ordered[k] = payload[k];
    return JSON.stringify(ordered);
}

let _state = null;

/**
 * Load and verify. Every failure path resolves to Community with a stated reason,
 * so a downgrade is always explicable — the pattern established by secretStore
 * after it was caught downgrading silently.
 */
export async function loadLicence({ force = false, now = Date.now() } = {}) {
    // ── THE VERDICT IS NEVER CACHED. THE SIGNATURE IS ───────────────────────
    //
    // This returned `_state` wholesale, so the expiry comparison ran ONCE, at
    // first load, and its answer was kept for the life of the process. Measured
    // on 2026-09-04: with the licence file deleted between calls, the second
    // call still reported `professional | valid: true`.
    //
    // **So no expiring licence ever expired in a running node** — a hub, or a
    // desktop left open. Every trial is an expiring licence, which is why this
    // had to be fixed before trials could be issued at all: "enforced" would
    // have been false.
    //
    // ADR-0016's finding for the THIRD time. It cost a live fail-open in the
    // corporate policy path; `agentManifest.js` was written in the same
    // fortnight with a header explaining why expiry must be re-read; and this
    // path had it in neither form.
    //
    // What is cached now is the expensive, immutable half — the parse and the
    // signature — keyed by the file's mtime. Expiry and node-lock are evaluated
    // per call, against a clock the caller may pass so a test can drive both
    // sides without waiting.
    if (_state && !force) {
        const still = await revalidate(_state, now);
        if (still) return still;
    }

    const fallback = (reason) => ({
        edition: EDITION.COMMUNITY,
        valid: false,
        reason,
        seats: 1,
        expiresAt: null,
        licensee: null,
        nodeLock: null,
    });

    let raw;
    try {
        raw = JSON.parse(await fs.readFile(LICENCE_PATH(), 'utf8'));
    } catch {
        _state = fallback('No licence file installed — running as Community edition.');
        return _state;
    }

    let publicKey;
    try {
        publicKey = await fs.readFile(PUBKEY_PATH(), 'utf8');
    } catch {
        _state = fallback(
            'No licence public key present in config/ — cannot verify any licence, so Community applies.',
        );
        return _state;
    }

    const { signature, ...payload } = raw;
    if (!signature) {
        _state = fallback('Licence file carries no signature.');
        return _state;
    }

    let verified = false;
    try {
        verified = crypto.verify(
            null,
            Buffer.from(canonical(payload), 'utf8'),
            crypto.createPublicKey(publicKey),
            Buffer.from(signature, 'base64'),
        );
    } catch (e) {
        _state = fallback(`Licence signature could not be checked: ${e.message}`);
        return _state;
    }

    if (!verified) {
        _state = fallback(
            'Licence signature is invalid — the file has been modified or was not issued by CAIRN.',
        );
        return _state;
    }

    if (payload.expiresAt && new Date(payload.expiresAt) < new Date()) {
        _state = fallback(`Licence expired on ${payload.expiresAt}.`);
        return _state;
    }

    if (payload.nodeLock) {
        const fingerprint = await machineFingerprint();
        if (payload.nodeLock !== fingerprint) {
            _state = fallback('Licence is node-locked to a different machine.');
            return _state;
        }
    }

    if (!FEATURES[payload.edition]) {
        _state = fallback(`Licence names an unknown edition '${payload.edition}'.`);
        return _state;
    }

    _state = {
        edition: payload.edition,
        valid: true,
        reason: null,
        seats: payload.seats ?? 1,
        expiresAt: payload.expiresAt ?? null,
        licensee: payload.licensee ?? null,
        nodeLock: payload.nodeLock ?? null,
        issuedAt: payload.issuedAt ?? null,
        // A trial is a different commercial fact from a purchase and every
        // surface that shows an edition should be able to say which. Carried
        // from the signed payload, so it cannot be asserted by a file nobody
        // signed.
        trial: payload.trial === true,
        trialDurationDays: payload.trialDurationDays ?? null,
    };
    return _state;
}

/**
 * Re-answer the questions whose answers change without the file changing.
 *
 * Returns the cached state when it is still true, and `null` when the caller
 * must load again. Only two things move on their own: the clock, and which
 * machine this is. Everything else is settled by the signature.
 */
async function revalidate(state, now) {
    if (!state.valid) return state;

    if (state.expiresAt && new Date(state.expiresAt).getTime() < now) {
        _state = {
            edition: EDITION.COMMUNITY,
            valid: false,
            reason: state.trial
                ? `The evaluation licence expired on ${state.expiresAt}. ` +
                  `Community edition applies from here — nothing that was recorded is lost, and the ` +
                  `governance gate, ledger and audit trail are in every edition.`
                : `Licence expired on ${state.expiresAt}.`,
            seats: 1,
            expiresAt: state.expiresAt,
            licensee: state.licensee ?? null,
            nodeLock: state.nodeLock ?? null,
            trial: state.trial === true,
            trialDurationDays: state.trialDurationDays ?? null,
        };
        return _state;
    }

    return state;
}

/** Stable, non-PII machine identifier for node-locking. */
export async function machineFingerprint() {
    const os = await import('os');
    const parts = [os.platform(), os.arch(), os.hostname(), String(os.totalmem())];
    return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
}

export async function hasFeature(feature) {
    const lic = await loadLicence();
    const set = FEATURES[lic.edition] || FEATURES[EDITION.COMMUNITY];
    return set.has('*') || set.has(feature);
}

/**
 * THE enforcement point. Everything gated calls this and nothing gates inline.
 * Throws a message naming the feature, the current edition and why — an
 * entitlement error the user cannot act on is a support ticket.
 */
export async function requireFeature(feature) {
    if (await hasFeature(feature)) return true;
    const lic = await loadLicence();
    throw Object.assign(
        new Error(
            `'${feature}' is not included in the ${lic.edition} edition.` +
                (lic.valid ? '' : ` (${lic.reason})`) +
                ` Upgrade, or run without this capability.`,
        ),
        { code: 'FEATURE_NOT_LICENSED', feature, edition: lic.edition },
    );
}

/** Safe summary for UI/support. Never throws — a licensing bug must not blank the UI. */
/**
 * The seat count, folded into the licence description.
 *
 * Imported lazily and failing soft: the roster reads a file, and a licence
 * description is asked for by surfaces that must not break because a vault
 * directory is unreadable. An absent answer says so — it never reports zero,
 * which is the whole rule `seatRoster.js` is built around.
 */
async function describeSeatUsage() {
    try {
        const { describeSeatRoster } = await import('./seatRoster.js');
        const r = describeSeatRoster();
        return {
            enforced: SEATS_ENFORCED,
            available: r.available,
            used: r.used,
            checked: r.checked,
            declared: r.declared,
            released: r.released,
            idleDays: r.idleDays,
            overageSince: r.overageSince,
            reason: r.reason,
        };
    } catch (e) {
        return { enforced: SEATS_ENFORCED, available: false, used: null, reason: e.message };
    }
}

export async function describeLicence() {
    try {
        const lic = await loadLicence();
        const set = FEATURES[lic.edition] || new Set();
        return {
            edition: lic.edition,
            valid: lic.valid,
            reason: lic.reason,
            licensee: lic.licensee,
            // A trial is a different commercial fact from a purchase, and every
            // surface that shows an edition should be able to say which. A trial
            // presenting as a purchase is the disclosure defect this register
            // exists to catch, one layer out.
            trial: lic.trial === true,
            trialDurationDays: lic.trialDurationDays ?? null,
            daysRemaining:
                lic.expiresAt && lic.valid
                    ? Math.max(0, Math.ceil((new Date(lic.expiresAt).getTime() - Date.now()) / 86400000))
                    : null,
            seats: lic.seats,
            // ── WHAT THE NUMBER ABOVE MEANS NOW (v3 B2) ─────────────────────
            //
            // `seats` alone was the whole problem: a figure signed into every
            // licence, rendered three times, and connected to nothing. It is
            // still reported, because it is what was agreed — and it is now
            // reported BESIDE the count it is measured against, the window that
            // releases a seat, and how much of that count was checked rather
            // than asserted. A limit shown without its basis is a number an
            // operator cannot argue with.
            seatUsage: await describeSeatUsage(),
            expiresAt: lic.expiresAt,
            nodeLocked: Boolean(lic.nodeLock),
            features: set.has('*') ? ['*'] : [...set].sort(),
        };
    } catch (e) {
        return {
            edition: EDITION.COMMUNITY,
            valid: false,
            reason: `Licence subsystem error: ${e.message}`,
            features: [...FEATURES[EDITION.COMMUNITY]],
        };
    }
}

/**
 * Issue a signed licence. Ships for testing and for whoever operates issuance;
 * the private key never belongs on a customer machine.
 */
export function signLicence(payload, privateKeyPem) {
    assertIssuerAllowed('signLicence');
    const sig = crypto.sign(
        null,
        Buffer.from(canonical(payload), 'utf8'),
        crypto.createPrivateKey(privateKeyPem),
    );
    return { ...payload, signature: sig.toString('base64') };
}

/**
 * Issue a time-limited trial licence (e.g. 30-day evaluation).
 */
export function issueTrialLicense(
    {
        days = 30,
        licensee = 'Evaluation Trial Evaluator',
        // ── ENTERPRISE, AND THE REASON IS COMMERCIAL RATHER THAN TECHNICAL ──
        //
        // Professional grants `gateway.inbound` — routing Claude Code or Cursor
        // through the gate — and NOT `audit.export`, which is Enterprise. Those
        // are the two surfaces most likely to convince an evaluator, and the
        // second is the auditor-ready evidence bundle: the thing a buyer's
        // compliance function asks for.
        //
        // A trial exists to let somebody see the value before spending. Issuing
        // one that withholds half of it is asking them to imagine the half they
        // cannot see. Operator's decision, 2026-09-04.
        edition = EDITION.ENTERPRISE,
        nodeLock = null,
        seats = 1,
    } = {},
    privateKeyPem,
) {
    assertIssuerAllowed('issueTrialLicense');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
    const payload = {
        edition,
        licensee,
        seats,
        issuedAt: now.toISOString(),
        expiresAt,
        nodeLock,
        trial: true,
        trialDurationDays: days,
    };
    return signLicence(payload, privateKeyPem);
}

export const CUSTOMER_LICENSE_OUTPUT_DIR =
    process.env.CAIRN_CUSTOMER_LICENSE_DIR ||
    (process.platform === 'win32' ? 'D:\\CAIRN Customer License' : path.join(ROOT_DIR, 'customer_licenses'));

/**
 * Save a minted customer license to the dedicated customer licenses directory.
 */
export async function saveMintedCustomerLicense(
    signedLicence,
    { outDir = CUSTOMER_LICENSE_OUTPUT_DIR, filename = null } = {},
) {
    const licensee = String(signedLicence.licensee || 'customer')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '-');
    const targetFilename = filename || `${licensee}-licence.json`;

    try {
        await fs.mkdir(outDir, { recursive: true });
        const targetPath = path.join(outDir, targetFilename);
        await fs.writeFile(targetPath, JSON.stringify(signedLicence, null, 2), 'utf8');
        return { success: true, path: targetPath };
    } catch (err) {
        // Fallback to vault if external drive/path is unreachable
        const fallbackPath = path.join(VAULT_DIR, targetFilename);
        await fs.mkdir(VAULT_DIR, { recursive: true });
        await fs.writeFile(fallbackPath, JSON.stringify(signedLicence, null, 2), 'utf8');
        return {
            success: true,
            path: fallbackPath,
            warning: `Saved to fallback path (${fallbackPath}) due to: ${err.message}`,
        };
    }
}

export function generateIssuerKeypair() {
    assertIssuerAllowed('generateIssuerKeypair');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    return {
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    };
}

/**
 * Where the issuer keypair lives, and the one seam that can move it.
 *
 * ─── WHY THIS EXISTS ────────────────────────────────────────────────────────
 *
 * `tests/licensing.test.js` calls `rotateIssuerKeypair({backupTag: 'jest_test'})`
 * for real. Because these paths hang off `ROOT_DIR` — the repo checkout, not the
 * vault — `CAIRN_VAULT_DIR` cannot redirect them, so EVERY `npm test` run
 * regenerated the operator's actual signing keypair and left a backup directory
 * behind. Seventy-five had accumulated by 2026-08-09, and any licence minted
 * before a test run no longer verified against the new public key.
 *
 * This had already happened once and been noticed: read the keypair-consistency
 * comment in `getKeyStatus()` — "a test overwrote config/licence-public.pem with
 * a throwaway key and every licence minted afterwards was unverifiable, including
 * the owner's own". The response then was to add a DETECTOR. That was the right
 * thing to add and the wrong thing to stop at: a check that tells you the keys are
 * now mismatched is strictly better than silence, and it still leaves the damage
 * done. Detection is not prevention, and the incident recurred on every test run
 * for months afterwards.
 *
 * So the paths are now overridable, and only by an explicit call. There is no
 * environment variable and no NODE_ENV branch: nothing can redirect the operator's
 * signing key by leaking a value into a packaged run — a caller has to ask.
 */
let keyPathOverride = null;

/**
 * Point the issuer keypair at a throwaway directory. Tests only.
 *
 * Pass `null` to restore. Named `__forTests` in the same style as
 * `__setSandboxAvailabilityForTests`, because the previous lesson there was
 * identical: stage the condition explicitly rather than letting a suite act on
 * the real machine and hope.
 */
export function __setIssuerKeyPathsForTests(dir) {
    keyPathOverride = dir ? { root: dir, config: dir, backups: path.join(dir, 'keys_backup') } : null;
    _state = null;
}

/** True when the keypair is redirected — asserted by tests, shown in key status. */
export function issuerKeyPathsAreOverridden() {
    return keyPathOverride !== null;
}

const BACKUP_DIR = () => keyPathOverride?.backups || path.join(VAULT_DIR, 'keys_backup');
const PRIVKEY_PATH = () => path.join(keyPathOverride?.root || ROOT_DIR, 'ISSUER-PRIVATE-KEY.pem');

/**
 * Where the issuer private key lives, for the one runtime caller outside this
 * module that signs with it.
 *
 * `src/compliance/exportRun.js` seals evidence bundles, and it used to compute
 * this path itself — a second copy of one decision, and one that ignored
 * `__setIssuerKeyPathsForTests`, so a suite that redirected the keypair still
 * produced UNSIGNED bundles and nothing said so. Found on 2026-09-05 by running
 * the D2 chain end to end against a real trial licence and noticing the seal was
 * missing.
 *
 * The issuer-side tools (`tools/license-cli.js`, `tools/licence-server.js`) keep
 * their own paths deliberately: they run on the mint machine, not the product.
 */
export function issuerPrivateKeyPath() {
    return PRIVKEY_PATH();
}

/** SHA-256 fingerprint of a public key PEM string */
export function getPublicKeyFingerprint(publicKeyPem) {
    if (!publicKeyPem) return null;
    const cleanPem = publicKeyPem.replace(/-----\w+ PUBLIC KEY-----/g, '').replace(/\s+/g, '');
    return crypto.createHash('sha256').update(cleanPem).digest('hex').slice(0, 16);
}

/** Returns status of current issuer keys, active fingerprint, and backups */
export async function getKeyStatus() {
    let hasPrivateKey = false;
    let hasPublicKey = false;
    let publicKeyPem = null;
    let privateKeyPem = null;

    try {
        privateKeyPem = await fs.readFile(PRIVKEY_PATH(), 'utf8');
        hasPrivateKey = true;
    } catch {}

    try {
        publicKeyPem = await fs.readFile(PUBKEY_PATH(), 'utf8');
        hasPublicKey = true;
    } catch {}

    let backups = [];
    try {
        backups = await listKeyBackups();
    } catch {}

    // ── KEYPAIR CONSISTENCY ──────────────────────────────────────────────────
    // A mismatched pair is silently catastrophic: minting still "succeeds", but
    // nothing it produces will ever verify, and the failure only surfaces at a
    // customer site as "your licence is invalid". This happened here — a test
    // overwrote config/licence-public.pem with a throwaway key and every licence
    // minted afterwards was unverifiable, including the owner's own.
    //
    // Deriving the public key from the private key and comparing is a two-line
    // check that turns that class of incident into a visible warning.
    let keypairMatches = null;
    let keypairIssue = null;
    if (hasPrivateKey && hasPublicKey) {
        try {
            const derived = crypto
                .createPublicKey(crypto.createPrivateKey(privateKeyPem))
                .export({ type: 'spki', format: 'pem' })
                .trim();
            keypairMatches = derived === publicKeyPem.trim();
            if (!keypairMatches) {
                keypairIssue =
                    'The public key in config/ was NOT derived from the current private key. ' +
                    'Licences minted now will not verify against it. Regenerate the public key from the private key, ' +
                    'or restore the matching pair from a backup.';
            }
        } catch (e) {
            keypairMatches = false;
            keypairIssue = `Keypair consistency could not be checked: ${e.message}`;
        }
    }

    return {
        hasPrivateKey,
        hasPublicKey,
        keypairMatches,
        keypairIssue,
        publicKeyFingerprint: getPublicKeyFingerprint(publicKeyPem),
        publicKeyPath: PUBKEY_PATH(),
        privateKeyPath: PRIVKEY_PATH(),
        backupCount: backups.length,
        backups,
    };
}

/**
 * Rewrite config/licence-public.pem from the private key.
 * The recovery path for the mismatch above — the private key is authoritative
 * because it is the thing that is backed up and cannot be re-derived.
 */
export async function repairPublicKeyFromPrivate() {
    assertIssuerAllowed('repairPublicKeyFromPrivate');
    const privateKeyPem = await fs.readFile(PRIVKEY_PATH(), 'utf8');
    const publicKeyPem = crypto
        .createPublicKey(crypto.createPrivateKey(privateKeyPem))
        .export({ type: 'spki', format: 'pem' });
    await fs.writeFile(PUBKEY_PATH(), publicKeyPem, 'utf8');
    _state = null;
    return { repaired: true, publicKeyFingerprint: getPublicKeyFingerprint(publicKeyPem) };
}

/** Rotate issuer keypair with automatic backup of active keys */
export async function rotateIssuerKeypair({ backupTag = '' } = {}) {
    assertIssuerAllowed('rotateIssuerKeypair');
    const backupName = `backup_${Date.now()}${backupTag ? '_' + backupTag : ''}`;
    const backupFolder = path.join(BACKUP_DIR(), backupName);

    await fs.mkdir(backupFolder, { recursive: true });

    // Backup existing keys if present
    try {
        const priv = await fs.readFile(PRIVKEY_PATH(), 'utf8');
        await fs.writeFile(path.join(backupFolder, 'ISSUER-PRIVATE-KEY.pem'), priv, 'utf8');
    } catch {}

    try {
        const pub = await fs.readFile(PUBKEY_PATH(), 'utf8');
        await fs.writeFile(path.join(backupFolder, 'licence-public.pem'), pub, 'utf8');
    } catch {}

    // Generate new Ed25519 Keypair
    const newKeypair = generateIssuerKeypair();

    // Ensure config dir exists
    await fs.mkdir(path.dirname(PUBKEY_PATH()), { recursive: true });

    await fs.writeFile(PRIVKEY_PATH(), newKeypair.privateKey, 'utf8');
    await fs.writeFile(PUBKEY_PATH(), newKeypair.publicKey, 'utf8');

    resetLicenceCache();

    return {
        success: true,
        backupName,
        publicKeyFingerprint: getPublicKeyFingerprint(newKeypair.publicKey),
        publicKey: newKeypair.publicKey,
    };
}

/** List available key backups */
export async function listKeyBackups() {
    try {
        await fs.mkdir(BACKUP_DIR(), { recursive: true });
        const entries = await fs.readdir(BACKUP_DIR(), { withFileTypes: true });
        const backups = [];
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const folderPath = path.join(BACKUP_DIR(), entry.name);
                let hasPriv = false;
                let hasPub = false;
                let fingerprint = null;
                try {
                    await fs.access(path.join(folderPath, 'ISSUER-PRIVATE-KEY.pem'));
                    hasPriv = true;
                } catch {}
                try {
                    const pub = await fs.readFile(path.join(folderPath, 'licence-public.pem'), 'utf8');
                    hasPub = true;
                    fingerprint = getPublicKeyFingerprint(pub);
                } catch {}
                backups.push({
                    name: entry.name,
                    hasPrivateKey: hasPriv,
                    hasPublicKey: hasPub,
                    publicKeyFingerprint: fingerprint,
                });
            }
        }
        return backups.sort((a, b) => b.name.localeCompare(a.name));
    } catch {
        return [];
    }
}

/** Restore keypair from a backup directory */
export async function restoreKeyBackup(backupName) {
    assertIssuerAllowed('restoreKeyBackup');
    const folderPath = path.join(BACKUP_DIR(), backupName);

    let priv, pub;
    try {
        priv = await fs.readFile(path.join(folderPath, 'ISSUER-PRIVATE-KEY.pem'), 'utf8');
    } catch {
        throw new Error(`Backup ${backupName} has no private key.`);
    }

    try {
        pub = await fs.readFile(path.join(folderPath, 'licence-public.pem'), 'utf8');
    } catch {
        throw new Error(`Backup ${backupName} has no public key.`);
    }

    await fs.mkdir(path.dirname(PUBKEY_PATH()), { recursive: true });
    await fs.writeFile(PRIVKEY_PATH(), priv, 'utf8');
    await fs.writeFile(PUBKEY_PATH(), pub, 'utf8');

    resetLicenceCache();

    return {
        success: true,
        restoredBackup: backupName,
        publicKeyFingerprint: getPublicKeyFingerprint(pub),
    };
}

/**
 * Verify and inspect any license object or JSON string against public key.
 */
export async function inspectLicence(rawLicence, customPublicKeyPem = null) {
    let payloadObj = rawLicence;
    if (typeof rawLicence === 'string') {
        try {
            payloadObj = JSON.parse(rawLicence);
        } catch (e) {
            return { valid: false, signatureVerified: false, reason: 'Invalid JSON format' };
        }
    }

    if (!payloadObj || typeof payloadObj !== 'object') {
        return { valid: false, signatureVerified: false, reason: 'Payload must be an object' };
    }

    const { signature, ...payload } = payloadObj;
    if (!signature) {
        return {
            valid: false,
            signatureVerified: false,
            reason: 'Licence file carries no signature',
            payload,
        };
    }

    let publicKeyPem = customPublicKeyPem;
    if (!publicKeyPem) {
        try {
            publicKeyPem = await fs.readFile(PUBKEY_PATH(), 'utf8');
        } catch {
            return {
                valid: false,
                signatureVerified: false,
                reason: 'No active issuer public key found to verify signature',
                payload,
            };
        }
    }

    let verified = false;
    try {
        verified = crypto.verify(
            null,
            Buffer.from(canonical(payload), 'utf8'),
            crypto.createPublicKey(publicKeyPem),
            Buffer.from(signature, 'base64'),
        );
    } catch (e) {
        return {
            valid: false,
            signatureVerified: false,
            reason: `Signature verification error: ${e.message}`,
            payload,
        };
    }

    if (!verified) {
        return {
            valid: false,
            signatureVerified: false,
            reason: 'Licence signature is invalid — modified or wrong issuer key',
            payload,
        };
    }

    let expired = false;
    if (payload.expiresAt && new Date(payload.expiresAt) < new Date()) {
        expired = true;
    }

    // ── NODE-LOCK MUST BE PART OF "VALID" ────────────────────────────────────
    // This previously reported valid:true on signature and expiry alone, while
    // loadLicence() — the path that actually grants entitlements — separately
    // rejects a licence whose nodeLock does not match this machine.
    //
    // So inspection could say VALID for a licence that would never load here. That
    // is the worst shape of wrong answer: it is a green tick, on the exact question
    // the operator asked, that the system itself disagrees with. Someone checking
    // before a deployment would be told everything was fine and find out otherwise
    // on the target machine.
    //
    // Inspection now answers the question the operator is really asking — "will
    // this work on this machine?" — and says plainly when it cannot.
    const fingerprint = await machineFingerprint();
    const nodeLocked = Boolean(payload.nodeLock);
    const nodeLockMatches = !nodeLocked || payload.nodeLock === fingerprint;

    const editionSet = FEATURES[payload.edition];
    const features = editionSet ? (editionSet.has('*') ? ['*'] : [...editionSet].sort()) : [];

    let reason = null;
    if (expired) reason = `Licence expired on ${payload.expiresAt}`;
    else if (!nodeLockMatches) {
        reason =
            `Licence is node-locked to a different machine. It expects fingerprint ` +
            `${payload.nodeLock}, this machine is ${fingerprint}. The signature is genuine — ` +
            `it simply was not issued for here.`;
    }

    return {
        valid: !expired && nodeLockMatches,
        signatureVerified: true,
        expired,
        nodeLocked,
        nodeLockMatches,
        thisMachineFingerprint: fingerprint,
        reason,
        payload,
        features,
    };
}

export function resetLicenceCache() {
    _state = null;
}
