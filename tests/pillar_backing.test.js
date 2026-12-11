/**
 * tests/pillar_backing.test.js
 * -----------------------------
 * Acceptance suite for cloud model assignment to pillars (ADR-0010 §0 and §1).
 *
 * TWO OPPOSING FAILURES ARE BEING GUARDED, and both matter:
 *
 *   1. Making cloud awkward. ADR-0010 §0 is explicit that cloud execution is not
 *      disfavoured. On constrained hardware it may be the only way a pillar
 *      clears its capability floor, and a design that quietly discouraged it
 *      would substitute the author's preference for the system's own evidence.
 *      So: six of seven pillars must be freely assignable to cloud.
 *
 *   2. Letting the control plane drift off-machine. The CAIRN gate must fail
 *      closed with no network. That is a property, not a taste, and it is what
 *      makes an unrestricted cloud choice safe to offer elsewhere — the assurance
 *      floor does not move when the operator picks cloud.
 *
 * The pin is enforced in code and at the API, not merely hidden in the UI. A
 * restriction enforced by not rendering an option is a restriction until someone
 * posts the field directly.
 *
 * Runs fully offline.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    parseCloudBacking,
    formatCloudBacking,
    validateBacking,
    resolveBacking,
    cloudEligibility,
    PILLARS,
    PINNED_LOCAL,
} from '../src/fleet/pillarBacking.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the wire format survives readers that do not understand it', () => {
    test('a cloud backing parses into provider and model', () => {
        expect(parseCloudBacking('cloud:gemini:gemini-2.5-pro')).toEqual({
            provider: 'gemini',
            model: 'gemini-2.5-pro',
        });
    });

    test('a local model name is not mistaken for a cloud backing', () => {
        // The important negative. `qwen2.5-coder:14b` contains colons too, and a
        // sloppy split would turn a local model into a phantom cloud provider.
        expect(parseCloudBacking('qwen2.5-coder:14b')).toBeNull();
        expect(parseCloudBacking('nomic-embed-text')).toBeNull();
    });

    test('malformed values are rejected rather than half-parsed', () => {
        expect(parseCloudBacking('cloud:gemini')).toBeNull();
        expect(parseCloudBacking('cloud::model')).toBeNull();
        expect(parseCloudBacking('cloud:gemini:')).toBeNull();
        expect(parseCloudBacking(null)).toBeNull();
    });

    test('format and parse round-trip, normalising the provider', () => {
        const round = parseCloudBacking(formatCloudBacking('Gemini', 'gemini-2.5-pro'));
        expect(round.provider).toBe('gemini');
        expect(round.model).toBe('gemini-2.5-pro');
    });
});

describe('cloud is freely available where the trust plane permits it', () => {
    // ── CORRECTED 2026-08-31: IT WAS FIVE, NOT SIX ──────────────────────────
    // This said six and listed `crucible` among them. It was describing what the
    // code did, not what had been decided — and ADR-0010 §1 decided the opposite in
    // as many words:
    //
    //     "Three components are pinned local unconditionally and are not
    //      configurable to cloud: the CAIRN gate ... the ledger ... ALL
    //      VERIFICATION. Canary-probed syntax checks, sandbox execution,
    //      acceptance criteria — these are observations about this machine and
    //      must run on it. A frontier model's claim that its code works is a
    //      claim, graded like any other."
    //
    // pillarBacking.js's own header repeated that rule and added "this is enforced
    // here rather than documented, because a rule that lives only in an ADR is a
    // rule until someone is in a hurry" — above a PINNED_LOCAL holding one key.
    // So the rule lived only in prose, in the file whose purpose is to stop rules
    // living only in prose, and this test held the gap open.
    //
    // It matters more now than when it was written: with frontier models offered
    // for the pillars, one provider could back FORGE and CRUCIBLE at once — writing
    // the code and then certifying that its own code ran.
    test('five of the seven pillars may be cloud-backed', () => {
        const eligible = cloudEligibility().filter((e) => e.eligible);
        expect(eligible).toHaveLength(5);
        expect(PILLARS).toHaveLength(7);
    });

    test.each(['path', 'beacon', 'compass', 'atlas', 'forge'])('%s accepts a cloud backing', (role) => {
        expect(validateBacking(role, 'cloud:gemini:gemini-2.5-pro').ok).toBe(true);
    });

    // INVARIANT: ADR-0010-1-verification-not-cloud
    // Verification is pinned local unconditionally. This clause was violated once
    test('CRUCIBLE does NOT — verification is an observation, not an opinion', () => {
        const r = validateBacking('crucible', 'cloud:gemini:gemini-2.5-pro');
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/WATCHED|observ/i);
    });

    test('a cloud-backed pillar resolves with its provider and boundary', () => {
        const r = resolveBacking('forge', { overrides: { forge: 'cloud:gemini:gemini-2.5-pro' } });
        expect(r.kind).toBe('cloud');
        expect(r.provider).toBe('gemini');
        expect(r.boundary).toBe('cloud');
        expect(r.basis).toBe('override');
    });
});

describe('the control plane stays on this machine', () => {
    test('the CAIRN gate cannot be assigned to cloud', () => {
        const r = validateBacking('cairn', 'cloud:gemini:gemini-2.5-pro');
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/fail closed/i);
    });

    test('a forbidden assignment already in config falls back to local and says why', () => {
        // A hand-edited file or an older build. Honouring it would move the gate
        // off-machine; silently blanking it would leave the operator believing a
        // setting took effect.
        const r = resolveBacking(
            'cairn',
            { overrides: { cairn: 'cloud:gemini:gemini-2.5-pro' } },
            { localFallback: 'llama3.2:1b' },
        );
        expect(r.kind).toBe('local');
        expect(r.model).toBe('llama3.2:1b');
        expect(r.basis).toBe('override-rejected');
        expect(r.warnings.length).toBeGreaterThan(0);
    });

    test('the pin is stated with a reason, so the UI never invents one', () => {
        expect(PINNED_LOCAL.cairn).toMatch(/sub-30ms|fail closed/i);
    });

    test('the API enforces the pin, not only the UI', async () => {
        // A restriction enforced by not rendering an option is a restriction until
        // someone posts the field directly.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/api/server.js'), 'utf8');
        const route = src.slice(src.indexOf("app.post('/api/settings/fleet-overrides'"));
        const body = route.slice(0, route.indexOf('\napp.'));
        expect(body).toMatch(/validateBacking/);
        expect(body).toMatch(/rejected/);
    });
});

describe("CAIRN cannot be pointed at a model that isn't on this machine", () => {
    /*
     * ── FOUND LIVE, VERIFYING ADR-0022'S HOST-PIN PREFERENCE FIX ────────────
     *
     * A running install had `overrides.cairn: "qwen3.5:122b"` — a model that
     * lives only on a declared LAN accelerator. `validateBacking`'s existing
     * "is this installed" check passed it, because "installed" meant "known to
     * the fleet on ANY declared host" from the moment ADR-0022 let the fleet
     * enumerate more than one — the trust gate must fail closed with no
     * network and has a sub-30ms budget (ADR-0010 §1), and this let it be
     * pointed at a host reachable only over one.
     *
     * `localModels` is `null` by every caller before this fix and is the
     * fifth independent place in this codebase found measuring "is this here"
     * against the wrong host this session — after `getBestModelForCapability`,
     * `/api/system/health`, the harness's `isHardwareFeasible`, and
     * `applyFleetState`'s VRAM budget.
     */
    test('a model known to the fleet but not resident here is refused for CAIRN', () => {
        const r = validateBacking('cairn', 'qwen3.5:122b', {
            installedModels: ['qwen3.5:122b', 'llama3.2:1b'],
            localModels: ['llama3.2:1b'],
        });
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/not on this machine/i);
    });

    test('the same model IS accepted once it is actually on this machine', () => {
        const r = validateBacking('cairn', 'llama3.2:1b', {
            installedModels: ['qwen3.5:122b', 'llama3.2:1b'],
            localModels: ['llama3.2:1b'],
        });
        expect(r.ok).toBe(true);
    });

    test('every other pillar may still be assigned a model on another host', () => {
        // The control: this is additive to CAIRN specifically. ADR-0022 exists
        // precisely so FORGE/CRUCIBLE/etc. can be declared onto an accelerator,
        // and `localModels` must not become a second, wider filter.
        const r = validateBacking('forge', 'qwen3.5:122b', {
            installedModels: ['qwen3.5:122b'],
            localModels: [],
        });
        expect(r.ok).toBe(true);
    });

    test('omitting localModels entirely (every pre-fix caller) does not newly refuse anything', () => {
        const r = validateBacking('cairn', 'qwen3.5:122b', {
            installedModels: ['qwen3.5:122b'],
        });
        expect(r.ok).toBe(true);
    });

    test('the write path that actually produced the live defect now validates at all', async () => {
        // apply-upgrade's "accept" branch wrote `config.overrides[role]`
        // directly, with no call to validateBacking whatsoever — not even the
        // pre-existing "is this installed" check every other write path had.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/api/server.js'), 'utf8');
        const route = src.slice(src.indexOf("app.post('/api/fleet/apply-upgrade'"));
        const acceptBranch = route.slice(route.indexOf("action === 'accept'"), route.indexOf('} else if'));
        expect(acceptBranch).toMatch(/validateBacking/);
        expect(acceptBranch).toMatch(/localModels/);
    });
});

describe('choosing cloud is disclosed, not just permitted', () => {
    test('verification is always stated as staying local', () => {
        const r = resolveBacking('forge', { overrides: { forge: 'cloud:gemini:x' } });
        // The reassurance that makes the choice safe to make on merit: the
        // assurance floor does not move.
        expect(r.warnings.some((w) => /Verification stays on this machine/i.test(w))).toBe(true);
    });

    test('hot-path pillars warn about per-turn cost', () => {
        const hot = resolveBacking('path', { overrides: { path: 'cloud:gemini:x' } });
        const cold = resolveBacking('forge', { overrides: { forge: 'cloud:gemini:x' } });

        expect(hot.warnings.some((w) => /every single turn/i.test(w))).toBe(true);
        expect(cold.warnings.some((w) => /every single turn/i.test(w))).toBe(false);
    });
});

describe('local assignment is unchanged by any of this', () => {
    test('a local override still resolves as an override', () => {
        const r = resolveBacking('beacon', { overrides: { beacon: 'gemma2:9b' } });
        expect(r.kind).toBe('local');
        expect(r.model).toBe('gemma2:9b');
        expect(r.basis).toBe('override');
    });

    test('no override falls through to auto-selection', () => {
        const r = resolveBacking('atlas', {}, { localFallback: 'nomic-embed-text' });
        expect(r.basis).toBe('auto');
        expect(r.model).toBe('nomic-embed-text');
        expect(r.kind).toBe('local');
    });
});
