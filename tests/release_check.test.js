/**
 * tests/release_check.test.js
 *
 * The update notifier tells the truth about what it checked, and never invites
 * anyone to download something it could not verify.
 *
 * ── WHY A NOTIFIER AND NOT AN UPDATER ───────────────────────────────────────
 * `docs/RELEASE-CHECKLIST.md` records the decision: an updater running with
 * `verifyUpdateCodeSignature: false` — CAIRN's setting, because there is no
 * code-signing certificate — is a mechanism for silently installing unsigned
 * code. This module reads a signed manifest and returns a result. It has no
 * download path, and a test below asserts it has no download path.
 *
 * ── THE FOUR THINGS THAT GET GOT WRONG ──────────────────────────────────────
 * Written down in the plan before the code was, and each has a test here:
 *   1. Off by default. A new outbound host in a local-first product is opt-in.
 *   2. Offline degrades to SILENCE, never to an error banner.
 *   3. The result states its own provenance — never a blank, never a stale
 *      "up to date" that is actually a failed fetch.
 *   4. A signature that does not verify is a WARNING, not an update prompt.
 */

import crypto from 'node:crypto';
import fs from 'fs/promises';
import {
    checkForUpdate,
    compareVersions,
    verifyManifest,
    keyFingerprint,
    isEnabled,
    UPDATE_STATE,
    RELEASE_PUBLIC_KEY_PEM,
    RELEASE_HOST,
} from '../src/updates/releaseCheck.js';

const ON = { updateCheckEnabled: true };

/** A throwaway Ed25519 pair standing in for the real release key. */
const impostor = crypto.generateKeyPairSync('ed25519');

const MANIFEST = Buffer.from(
    'ece08a403884c00b689f8aa4cad30efad170b99420f4c4b2688c9cd8e8731280  CAIRN-Trust-Fabric-Setup-9.9.9.exe\n',
);

/** Build a fetch stand-in over a URL -> response map. */
function fakeFetch(routes) {
    return async (url) => {
        const hit = routes[url];
        if (hit === undefined) throw new Error(`unexpected URL: ${url}`);
        if (hit instanceof Error) throw hit;
        return {
            ok: hit.ok !== false,
            status: hit.status || 200,
            json: async () => hit.json,
            arrayBuffer: async () => hit.bytes,
        };
    };
}

const API = 'https://api.github.com/repos/cairn-trust-fabric/cairn/releases/latest';
const MANIFEST_URL = 'https://example.invalid/SHA256SUMS.txt';
const SIG_URL = 'https://example.invalid/SHA256SUMS.txt.sig';

function releaseJson(tag) {
    return {
        tag_name: tag,
        html_url: `https://github.com/cairn-trust-fabric/cairn/releases/tag/${tag}`,
        assets: [
            { name: 'SHA256SUMS.txt', browser_download_url: MANIFEST_URL },
            { name: 'SHA256SUMS.txt.sig', browser_download_url: SIG_URL },
        ],
    };
}

/** A feed signed by a given key — the real one cannot be, so tests use a stub. */
function feed(tag, signingKey) {
    const sig = crypto.sign(null, MANIFEST, signingKey);
    return fakeFetch({
        [API]: { json: releaseJson(tag) },
        [MANIFEST_URL]: { bytes: MANIFEST },
        [SIG_URL]: { bytes: sig },
    });
}

describe('compareVersions', () => {
    test('orders numerically, not lexically', () => {
        // The bug every hand-rolled version check ships with once: '2.10.0' sorts
        // below '2.9.0' as a string, so the notifier goes quiet exactly when the
        // tenth patch lands.
        expect(compareVersions('2.10.0', '2.9.0')).toBeGreaterThan(0);
        expect(compareVersions('2.9.0', '2.10.0')).toBeLessThan(0);
        expect(compareVersions('10.0.0', '9.99.99')).toBeGreaterThan(0);
    });

    test('equal versions compare equal, with or without a v prefix', () => {
        expect(compareVersions('2.4.1', '2.4.1')).toBe(0);
        expect(compareVersions('v2.4.1', '2.4.1')).toBe(0);
    });

    test('a pre-release sorts below its own release', () => {
        // The safe direction: it can only ever suppress a notification, never
        // invent one.
        expect(compareVersions('2.5.0-rc1', '2.5.0')).toBeLessThan(0);
        expect(compareVersions('2.5.0', '2.5.0-rc1')).toBeGreaterThan(0);
    });

    test('missing segments are zero rather than NaN', () => {
        // NaN comparisons are all false, so a malformed tag would silently read as
        // "not newer" — the right outcome by accident, which is the kind that stops
        // being right when the code moves.
        expect(compareVersions('3', '2.9.9')).toBeGreaterThan(0);
        expect(compareVersions('2.4', '2.4.0')).toBe(0);
        expect(compareVersions('', '')).toBe(0);
    });
});

describe('the key is the one that signs releases', () => {
    test('the embedded PEM is byte-identical to build/release-pubkey.pem', async () => {
        // The key is embedded because build/ is buildResources and is NOT in
        // electron-builder's files list, so the PEM does not ship inside the app.
        // That duplication is the risk, and this is what stops it drifting.
        const onDisk = await fs.readFile(new URL('../build/release-pubkey.pem', import.meta.url), 'utf8');
        expect(RELEASE_PUBLIC_KEY_PEM.trim()).toBe(onDisk.trim());
    });

    test('the fingerprint matches what verify-release.cjs computes', () => {
        // Same algorithm, so the number a user compares by hand is the number
        // CAIRN shows them. Two verifiers disagreeing about a fingerprint would be
        // worse than one.
        const key = crypto.createPublicKey(RELEASE_PUBLIC_KEY_PEM);
        const expected = crypto
            .createHash('sha256')
            .update(key.export({ type: 'spki', format: 'der' }))
            .digest('hex');
        expect(keyFingerprint()).toBe(expected);
        expect(keyFingerprint()).toMatch(/^[0-9a-f]{64}$/);
    });
});

describe('verifyManifest', () => {
    test('accepts a real signature and rejects one from another key', () => {
        const other = crypto.generateKeyPairSync('ed25519');
        const good = crypto.sign(null, MANIFEST, impostor.privateKey);

        // Verified against the impostor's own public key, proving the round trip
        // works at all — without this the rejection below proves nothing.
        expect(crypto.verify(null, MANIFEST, impostor.publicKey, good)).toBe(true);

        // And against the REAL embedded key it must fail, because the impostor is
        // not CAIRN.
        expect(verifyManifest(MANIFEST, good)).toBe(false);
        expect(verifyManifest(MANIFEST, crypto.sign(null, MANIFEST, other.privateKey))).toBe(false);
    });

    test('a tampered manifest fails even with a genuine signature', () => {
        const sig = crypto.sign(null, MANIFEST, impostor.privateKey);
        const tampered = Buffer.from(MANIFEST.toString().replace('ece0', 'dead'));
        expect(crypto.verify(null, tampered, impostor.publicKey, sig)).toBe(false);
    });

    test('malformed bytes are unverified rather than thrown', () => {
        expect(verifyManifest(MANIFEST, Buffer.from('not a signature'))).toBe(false);
        expect(verifyManifest(Buffer.alloc(0), Buffer.alloc(0))).toBe(false);
    });
});

describe('checkForUpdate', () => {
    test('makes NO request at all when disabled, which is the default', async () => {
        let called = false;
        const spy = async () => {
            called = true;
            throw new Error('should never be reached');
        };

        const r = await checkForUpdate({ fetchImpl: spy, settings: {}, currentVersion: '2.4.1' });
        expect(called).toBe(false);
        expect(r.state).toBe(UPDATE_STATE.DISABLED);
        expect(isEnabled({})).toBe(false);
        expect(isEnabled({ updateCheckEnabled: 'yes' })).toBe(false); // strict, not truthy
    });

    // The real private key has never been in this repository, so a genuinely
    // signed fixture cannot be built. `publicKeyPem` is injected here — and a
    // test below proves no file under src/ ever passes it — so the `available`
    // branch, the one that tells a person to go and download something, is
    // exercised for real rather than left to inspection.
    const AS_CAIRN = { releasePublicKeyPem: impostor.publicKey.export({ type: 'spki', format: 'pem' }) };

    test('reports a newer signed release as available, with the link', async () => {
        const r = await checkForUpdate({
            fetchImpl: feed('2.9.9', impostor.privateKey),
            settings: ON,
            currentVersion: '2.4.1',
            ...AS_CAIRN,
        });
        expect(r.state).toBe(UPDATE_STATE.AVAILABLE);
        expect(r.latestVersion).toBe('2.9.9');
        expect(r.releaseUrl).toContain('/releases/tag/2.9.9');
        expect(r.fingerprint).toMatch(/^[0-9a-f]{64}$/);
        // It must still tell the operator that CAIRN will not install it for them.
        expect(r.reason).toMatch(/will not download or install/i);
    });

    test('the same release under the REAL key is unverified, not available', async () => {
        // The control for the test above. Without it, `available` could be
        // reached by a notifier that never verified anything.
        const r = await checkForUpdate({
            fetchImpl: feed('2.9.9', impostor.privateKey),
            settings: ON,
            currentVersion: '2.4.1',
        });
        expect(r.state).toBe(UPDATE_STATE.UNVERIFIED);
        expect(r.releaseUrl).toBeNull();
    });

    test('the current version is reported as current, and still verified', async () => {
        const r = await checkForUpdate({
            fetchImpl: feed('2.4.1', impostor.privateKey),
            settings: ON,
            currentVersion: '2.4.1',
            ...AS_CAIRN,
        });
        expect(r.state).toBe(UPDATE_STATE.CURRENT);
        expect(r.releaseUrl).toBeNull();
        // Verification is NOT skipped when there is nothing to report. A notifier
        // that only verified on the interesting path would verify nothing on most
        // runs, and would not notice the day the key changed.
        expect(r.fingerprint).toMatch(/^[0-9a-f]{64}$/);
        // And it says so. Found in the live pass: `current` returned a null reason,
        // which is indistinguishable — to anything reading the API — from a result
        // that never got as far as forming one.
        expect(r.reason).toMatch(/newest published release/);
    });

    test('an OLDER published release does not produce a notification', async () => {
        // A rollback, or a machine running an unreleased build. Reporting "update
        // available" for a lower version is the classic off-by-one in this check.
        const r = await checkForUpdate({
            fetchImpl: feed('2.0.0', impostor.privateKey),
            settings: ON,
            currentVersion: '2.4.1',
            ...AS_CAIRN,
        });
        expect(r.state).toBe(UPDATE_STATE.CURRENT);
        expect(r.releaseUrl).toBeNull();
    });

    test('an unreachable feed is silence, not an error to act on', async () => {
        const r = await checkForUpdate({
            fetchImpl: fakeFetch({ [API]: new Error('ENOTFOUND') }),
            settings: ON,
            currentVersion: '2.4.1',
        });
        expect(r.state).toBe(UPDATE_STATE.UNREACHABLE);
        expect(r.reason).toMatch(/Could not reach/);
        // Crucially NOT reported as current. A failed fetch rendered as "up to
        // date" is the stale-green failure the plan named.
        expect(r.state).not.toBe(UPDATE_STATE.CURRENT);
        expect(r.latestVersion).toBeNull();
    });

    test('an HTTP error is unreachable, not a silent pass', async () => {
        const r = await checkForUpdate({
            fetchImpl: fakeFetch({ [API]: { ok: false, status: 503, json: null } }),
            settings: ON,
            currentVersion: '2.4.1',
        });
        expect(r.state).toBe(UPDATE_STATE.UNREACHABLE);
        expect(r.reason).toContain('503');
    });

    test('a release with no signed manifest is unverified, never available', async () => {
        // The checklist calls those attachments mandatory. Their absence means the
        // release cannot be verified, which is not the same as it being forged.
        const r = await checkForUpdate({
            fetchImpl: fakeFetch({ [API]: { json: { tag_name: '9.9.9', assets: [] } } }),
            settings: ON,
            currentVersion: '2.4.1',
        });
        expect(r.state).toBe(UPDATE_STATE.UNVERIFIED);
        expect(r.releaseUrl).toBeNull();
    });

    test('an unverified result never carries a download link', async () => {
        // The failure mode this guards: "an update is available, but we could not
        // verify it" sends people to the download page, which is precisely where
        // they must not go.
        for (const fetchImpl of [
            feed('9.9.9', impostor.privateKey),
            fakeFetch({ [API]: { json: { tag_name: '9.9.9', assets: [] } } }),
        ]) {
            const r = await checkForUpdate({ fetchImpl, settings: ON, currentVersion: '2.4.1' });
            expect(r.state).toBe(UPDATE_STATE.UNVERIFIED);
            expect(r.releaseUrl).toBeNull();
        }
    });

    test('every result states when it was checked and what it means', async () => {
        // Provenance, per §1. Never a blank.
        for (const [settings, fetchImpl] of [
            [{}, async () => ({})],
            [ON, fakeFetch({ [API]: new Error('offline') })],
            [ON, feed('9.9.9', impostor.privateKey)],
            [ON, feed('2.4.1', impostor.privateKey)],
        ]) {
            const r = await checkForUpdate({ fetchImpl, settings, currentVersion: '2.4.1' });
            expect(r.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
            expect(r.currentVersion).toBe('2.4.1');
            expect(typeof r.reason).toBe('string');
            expect(r.reason.length).toBeGreaterThan(10);
            expect(Object.values(UPDATE_STATE)).toContain(r.state);
        }
    });

    test('a feed naming no version is unreachable rather than a comparison against undefined', async () => {
        const r = await checkForUpdate({
            fetchImpl: fakeFetch({ [API]: { json: { assets: [] } } }),
            settings: ON,
            currentVersion: '2.4.1',
        });
        expect(r.state).toBe(UPDATE_STATE.UNREACHABLE);
    });
});

describe('it cannot download or install anything', () => {
    test('the module contains no write, no spawn and no installer path', async () => {
        // Structural, and stated as such. The decision being protected is that this
        // NEVER grows a download path — so the assertion is about what the file may
        // contain, which no behavioural test can express.
        const src = await fs.readFile(new URL('../src/updates/releaseCheck.js', import.meta.url), 'utf8');
        for (const forbidden of [
            'child_process',
            'spawn(',
            'execFile(',
            'writeFile',
            'createWriteStream',
            'electron-updater',
            'autoUpdater',
        ]) {
            expect(src).not.toContain(forbidden);
        }
    });

    test('no file under src/ passes its own public key', async () => {
        // This is what makes `publicKeyPem` a test seam rather than a hole in the
        // trust root. If a caller ever supplies a key — worse, a fetched one —
        // verification becomes circular and this fails.
        const dir = new URL('../src/', import.meta.url);
        const walk = async (u) => {
            const out = [];
            for (const e of await fs.readdir(u, { withFileTypes: true })) {
                const child = new URL(e.name + (e.isDirectory() ? '/' : ''), u);
                if (e.isDirectory()) out.push(...(await walk(child)));
                else if (e.name.endsWith('.js')) out.push(child);
            }
            return out;
        };
        for (const file of await walk(dir)) {
            const src = await fs.readFile(file, 'utf8');
            if (file.pathname.endsWith('releaseCheck.js')) continue;
            expect(src).not.toMatch(/releasePublicKeyPem\s*:/);
        }
    });

    test('exactly one host is named, and it is the release API', async () => {
        const src = await fs.readFile(new URL('../src/updates/releaseCheck.js', import.meta.url), 'utf8');
        const hosts = [...src.matchAll(/https:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1]);
        for (const h of new Set(hosts)) {
            expect([RELEASE_HOST, 'github.com']).toContain(h);
        }
    });
});

describe('updateSettings — the consent that gates the request', () => {
    let mod;

    beforeAll(async () => {
        mod = await import('../src/updates/updateSettings.js');
    });

    beforeEach(async () => {
        // Start from "never configured" each time.
        const { VAULT_DIR } = await import('../config/index.js');
        await fs.rm(`${VAULT_DIR}/update_settings.json`, { force: true }).catch(() => {});
    });

    test('an unconfigured install is OFF', async () => {
        const s = await mod.readUpdateSettings();
        expect(s.updateCheckEnabled).toBe(false);
        expect(mod.DEFAULT_SETTINGS.updateCheckEnabled).toBe(false);
    });

    test('a corrupt settings file reads as OFF, not as consent', async () => {
        // The direction matters. A parse failure that defaulted to ON would make a
        // local-first product phone home because a JSON file was truncated.
        const { VAULT_DIR } = await import('../config/index.js');
        await fs.writeFile(`${VAULT_DIR}/update_settings.json`, '{ not json', 'utf8');
        expect((await mod.readUpdateSettings()).updateCheckEnabled).toBe(false);
    });

    test('only a real boolean true switches it on', async () => {
        const { VAULT_DIR } = await import('../config/index.js');
        // The shape a hand-edited config often has.
        await fs.writeFile(`${VAULT_DIR}/update_settings.json`, '{"updateCheckEnabled":"true"}', 'utf8');
        expect((await mod.readUpdateSettings()).updateCheckEnabled).toBe(false);

        await fs.writeFile(`${VAULT_DIR}/update_settings.json`, '{"updateCheckEnabled":1}', 'utf8');
        expect((await mod.readUpdateSettings()).updateCheckEnabled).toBe(false);
    });

    test('consent is recorded with a timestamp, and round-trips', async () => {
        const next = await mod.setUpdateCheckEnabled(true);
        expect(next.updateCheckEnabled).toBe(true);
        expect(next.consentRecordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect((await mod.readUpdateSettings()).updateCheckEnabled).toBe(true);
    });

    test('setUpdateCheckEnabled refuses anything that is not a boolean', async () => {
        // A truthy string arriving from a request body must not be read as consent.
        for (const bad of ['true', 1, null, undefined, {}]) {
            await expect(mod.setUpdateCheckEnabled(bad)).rejects.toThrow(/boolean/);
        }
    });

    test('withdrawing consent discards the cached result', async () => {
        await mod.setUpdateCheckEnabled(true);
        await mod.recordLastResult({ state: 'current', latestVersion: '2.4.1' });
        expect((await mod.readUpdateSettings()).lastResult).not.toBeNull();

        const off = await mod.setUpdateCheckEnabled(false);
        // A stale result rendering after permission was withdrawn reads as the
        // check still running.
        expect(off.lastResult).toBeNull();
        expect((await mod.readUpdateSettings()).lastResult).toBeNull();
    });

    test('a result cannot be cached while the check is disabled', async () => {
        await mod.setUpdateCheckEnabled(false);
        await mod.recordLastResult({ state: 'available', latestVersion: '9.9.9' });
        // Caching one would be recording a request that should not have happened.
        expect((await mod.readUpdateSettings()).lastResult).toBeNull();
    });
});
