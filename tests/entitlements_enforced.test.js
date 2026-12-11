/**
 * tests/entitlements_enforced.test.js
 *
 * Never sell a tier the code does not separate.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * An audit on 2026-08-22 compared every string in `FEATURES` against every
 * `requireFeature` / `hasFeature` call site. **Six entitlements appeared only in
 * paid editions and gated nothing at all**, two of them for the whole life of the
 * licensing layer:
 *
 *   connectors.enterprise   nothing implements it
 *   rbac.local              nothing implements it, and docs/CLAIMS.md said so
 *   airgap.activation       true of every edition, by design
 *   compliance.reporting    the real gate is audit.export, beside it
 *   fleet.management        src/fleet/* has no entitlement check
 *   observability.metrics   src/observability/telemetry.js likewise
 *
 * A customer paying for a tier and finding its listed entitlements inert is a
 * lost account plus a reputational hit on the one attribute this product sells.
 * The rule existed in `docs/LICENSING.md` and in the project's own guidance; it
 * was remembered rather than enforced, and it was not remembered.
 *
 * ── WHAT THIS ASSERTS ───────────────────────────────────────────────────────
 * Anything a customer pays to unlock must be separated by the code. Entitlements
 * that also appear in Community are exempt by construction: they describe the
 * free floor, so there is nothing to gate and no promise to break.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { FEATURES } from '../src/licensing/licenseManager.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEARCH_ROOTS = ['src', 'tools', 'bin', 'config'];

/**
 * Paid-only entitlements that legitimately have no code gate, and why.
 *
 * Keep this list short and make every entry earn its place. An entitlement here
 * is one a customer is paying for that the code does not enforce — which is
 * exactly the thing this file exists to prevent, permitted only where the
 * obligation genuinely is not technical.
 */
const NON_CODE_ENTITLEMENTS = {
    'support.priority':
        'A support response-time commitment. Contractual, not technical -- there is no code path that could enforce it, and inventing one would be theatre.',
    'service.managed':
        'Permission to offer CAIRN to third parties as a managed service under the CAIRN name. The code is Apache 2.0 (2026-12-11), so running it for others needs no permission; the marks do. A licence term, carried in the signed licence so a partner can show it holds the permission; nothing in the product could or should behave differently for it (Partner edition, 2026-10-30).',
};

/**
 * Editions whose entitlement sets are allowed to be identical, and why.
 *
 * FINDING (2026-08-22): removing the six inert strings left Enterprise and
 * Sovereign with the SAME set. Sovereign's entire differentiation was
 * `airgap.activation` and `compliance.reporting`, and both were false --
 * air-gapped activation is how licensing works for every edition, and the
 * evidence bundle is gated by `audit.export`.
 *
 * This is a PRICING decision and not a code one, so it is recorded rather than
 * failed: blocking the build until somebody invents a differentiator would
 * invite inventing one. Sovereign needs a real capability or it needs to stop
 * being a separate tier.
 */
const IDENTICAL_TIERS_PERMITTED = {
    'enterprise|sovereign':
        'FINDING (2026-08-22): Sovereign has no entitlement Enterprise lacks, because the two that differentiated it gated nothing. Give it a real capability or retire the tier.',
};

let corpus;

beforeAll(async () => {
    const files = [];
    async function walk(d) {
        let entries;
        try {
            entries = await fs.readdir(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) {
                if (e.name !== 'node_modules') await walk(p);
            } else if (/\.(js|mjs|cjs)$/.test(e.name)) files.push(p);
        }
    }
    for (const r of SEARCH_ROOTS) await walk(path.join(ROOT, r));

    corpus = new Map();
    for (const f of files) {
        if (f.includes('licenseManager.js')) continue; // declares them; does not gate them
        corpus.set(f, await fs.readFile(f, 'utf8'));
    }
});

/** Every entitlement in any edition, excluding the OEM wildcard. */
function allFeatures() {
    const out = new Set();
    for (const set of Object.values(FEATURES)) for (const f of set) if (f !== '*') out.add(f);
    return [...out].sort();
}

/** Those NOT in Community — the ones a customer pays to unlock. */
function paidOnlyFeatures() {
    const free = FEATURES.community;
    return allFeatures().filter((f) => !free.has(f));
}

function isEnforced(feature) {
    const esc = feature.replace(/\./g, '\\.');
    const re = new RegExp('(requireFeature|hasFeature)\\(\\s*[\'"`]' + esc + '[\'"`]');
    for (const body of corpus.values()) if (re.test(body)) return true;
    return false;
}

describe('every paid entitlement is separated by the code', () => {
    test('the corpus is real, so a pass is not an artefact of searching nothing', () => {
        expect(corpus.size).toBeGreaterThan(100);
        expect(paidOnlyFeatures().length).toBeGreaterThan(3);
    });

    test('no paid-only entitlement is unenforced', () => {
        const unenforced = paidOnlyFeatures().filter((f) => !isEnforced(f) && !(f in NON_CODE_ENTITLEMENTS));
        expect(unenforced).toEqual([]);
    });

    test('the six removed strings have not come back', () => {
        // Named individually. A loop over the table would pass again if somebody
        // reintroduced one, because the table is what it reads.
        const all = allFeatures();
        for (const gone of [
            'connectors.enterprise',
            'rbac.local',
            'airgap.activation',
            'compliance.reporting',
            'fleet.management',
            'observability.metrics',
        ]) {
            expect(all).not.toContain(gone);
        }
    });

    test('a Community entitlement needs no gate, and that is not a loophole', () => {
        // The free floor is descriptive. If someone moves a core.* string out of
        // Community to sell it, it stops being exempt and the assertion above
        // starts applying to it -- which is the behaviour we want.
        for (const f of FEATURES.community) {
            expect(paidOnlyFeatures()).not.toContain(f);
        }
    });

    test('every non-code exemption gives a reason', () => {
        for (const [feature, why] of Object.entries(NON_CODE_ENTITLEMENTS)) {
            expect(typeof why).toBe('string');
            expect(why.length).toBeGreaterThan(40);
            // It must actually be sold, or the exemption is stale.
            expect(allFeatures()).toContain(feature);
        }
    });
});

describe('the tiers are actually different from each other', () => {
    // Retired editions (developer, professional, sovereign) are checked below
    // against the edition that replaces them, not placed on the path a new
    // customer climbs.
    const ORDER = ['community', 'team', 'enterprise', 'partner'];

    test('each tier is a superset of the one below it', () => {
        // A customer upgrading must never lose something. Monotonicity is what
        // makes an upgrade path safe to describe.
        for (let i = 1; i < ORDER.length; i++) {
            const lower = FEATURES[ORDER[i - 1]];
            const higher = FEATURES[ORDER[i]];
            const lost = [...lower].filter((f) => !higher.has(f));
            expect({ tier: ORDER[i], lost }).toEqual({ tier: ORDER[i], lost: [] });
        }
    });

    test('no two tiers are identical unless recorded as a known pricing finding', () => {
        const same = [];
        for (let i = 1; i < ORDER.length; i++) {
            const a = ORDER[i - 1];
            const b = ORDER[i];
            const setA = [...FEATURES[a]].sort().join(',');
            const setB = [...FEATURES[b]].sort().join(',');
            if (setA === setB && !(`${a}|${b}` in IDENTICAL_TIERS_PERMITTED)) same.push(`${a}|${b}`);
        }
        expect(same).toEqual([]);
    });

    test('a retired edition is replaced by one that keeps everything it granted', async () => {
        // Retiring must never cost a holder anything: the edition named as its
        // successor has to hold every entitlement the retired one did, and the
        // "exactly the same" wording is used only where that is literally true.
        const { RETIRED_EDITIONS } = await import('../src/licensing/licenseManager.js');
        for (const [ed, r] of Object.entries(RETIRED_EDITIONS)) {
            const lost = [...FEATURES[ed]].filter((f) => !FEATURES[r.equivalentTo].has(f));
            expect({ ed, lost }).toEqual({ ed, lost: [] });
            const same =
                [...FEATURES[ed]].sort().join(',') === [...FEATURES[r.equivalentTo]].sort().join(',');
            expect({ ed, sameEntitlements: r.sameEntitlements }).toEqual({ ed, sameEntitlements: same });
        }
    });

    test('a recorded identical-tier finding is still marked as a finding', () => {
        // Downgrading it to an ordinary exemption without giving Sovereign a real
        // capability would quietly make a pricing problem permanent.
        for (const why of Object.values(IDENTICAL_TIERS_PERMITTED)) {
            expect(why).toMatch(/^FINDING/);
        }
    });
});
