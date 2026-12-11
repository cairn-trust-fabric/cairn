/**
 * scripts/diagnose-cloud.js
 * --------------------------
 * Trace an API key from where it was stored to where routing actually reads it.
 *
 * WHY A TRACE RATHER THAN A CHECK
 * "The key was entered but cloud routing is not active" can break at six separate
 * points, and every one of them looks identical from the chat window: replies just
 * come back from a local model. A boolean "is the key configured?" answers none of
 * them — the useful question is *which link in the chain is broken*, because the
 * remedy differs completely between "the encrypted store cannot be read on this
 * machine" and "the key is present but Google rejects it".
 *
 * Each step below prints what it found, so the first FAIL is the actual fault and
 * everything after it is consequence.
 *
 * Reads only. It never writes a key, and it prints no more than the last four
 * characters of one.
 */

import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const mask = (k) => (k ? `…${String(k).slice(-4)} (${String(k).length} chars)` : '(none)');
const exists = async (p) => {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
};
let firstFailure = null;
const step = (n, ok, detail) => {
    if (!ok && !firstFailure) firstFailure = n;
    console.log(`  ${ok ? 'OK  ' : 'FAIL'}  ${n}`);
    if (detail) console.log(`        ${detail}`);
};

/**
 * Which vault is the INSTALLED app using?
 *
 * Running this script from the repo makes config resolve the repo's own vault, so
 * the first version of this trace reported cleanly on a vault the packaged app
 * never touches — a confident answer to the wrong question. The installed app
 * stores everything under %APPDATA%\cairn-trust-fabric, so that is checked first
 * and by default.
 */
function packagedVaultDir() {
    const appData = process.env.APPDATA || process.env.XDG_CONFIG_HOME;
    return appData ? path.join(appData, 'cairn-trust-fabric', 'vault') : null;
}

async function main() {
    console.log('\n=== CLOUD KEY TRACE ===\n');

    // An explicit argument wins; otherwise prefer the packaged vault, because a
    // problem reported from the installed app is a problem in the installed vault.
    const packaged = packagedVaultDir();
    const chosen =
        process.argv[2] ||
        (packaged && (await exists(packaged)) ? packaged : null) ||
        process.env.CAIRN_VAULT_DIR ||
        null;

    if (chosen) process.env.CAIRN_VAULT_DIR = chosen;

    const cfg = await import(`file://${path.join(ROOT, 'config/index.js')}`);
    console.log(`  Vault inspected: ${cfg.VAULT_DIR}`);
    if (packaged && cfg.VAULT_DIR !== packaged) {
        console.log(`  NOTE: the installed app uses ${packaged}`);
        console.log(`        Re-run with that path to diagnose the packaged app:`);
        console.log(`        node scripts/diagnose-cloud.js "${packaged}"`);
    }
    console.log('');

    // 2. Is there a plaintext key left in vault/.env? Not required, but its
    //    presence or absence tells us whether migration ran.
    let envHasKey = false;
    try {
        const envText = await fs.readFile(path.join(cfg.VAULT_DIR, '.env'), 'utf8');
        envHasKey = /^(CLOUD_API_KEY|GEMINI_API_KEY)=.+$/m.test(envText);
        step(
            'vault/.env readable',
            true,
            envHasKey
                ? 'Contains a plaintext key. Migration has not run, or it failed and left the key behind.'
                : 'No plaintext key, which is expected once migration has run.',
        );
    } catch (e) {
        step('vault/.env readable', false, `${e.code}: ${e.message}`);
    }

    // 3. Can the encrypted store be READ on this machine? This is the step that
    //    fails when DPAPI cannot decrypt what a different context wrote.
    let stored = null;
    try {
        const { getSecret, describeProtection, listSecretKeys } = await import(
            `file://${path.join(ROOT, 'src/security/secretStore.js')}`
        );
        const prot = await describeProtection();
        console.log(`  Secret store backend: ${prot.backend}${prot.reason ? ` (${prot.reason})` : ''}`);
        const keys = await listSecretKeys().catch(() => []);
        console.log(`  Keys in store: ${keys.length ? keys.map((k) => k.key || k).join(', ') : '(none)'}`);

        // getSecret THROWS when a value exists but cannot be decrypted here, which
        // is a completely different fault from "nothing was stored". Distinguish
        // them: one means setup never ran, the other means the vault was written by
        // a different Windows account and DPAPI is refusing — as designed.
        const tryGet = async (name) => {
            try {
                return { value: await getSecret(name), error: null };
            } catch (e) {
                return { value: null, error: e.message };
            }
        };
        const cloud = await tryGet('CLOUD_API_KEY');
        const gemini = cloud.value ? { value: null, error: null } : await tryGet('GEMINI_API_KEY');
        stored = cloud.value || gemini.value;
        const decryptError = cloud.error || gemini.error;
        if (!stored && decryptError) {
            step('encrypted store decrypts on this machine', false, decryptError);
        }
        step(
            'key present in the encrypted store',
            Boolean(stored),
            stored
                ? `Found ${mask(stored)}`
                : 'Nothing stored under CLOUD_API_KEY or GEMINI_API_KEY. Setup either never wrote it, or wrote it to a different vault.',
        );
    } catch (e) {
        step('encrypted store readable', false, `${e.message}`);
    }

    // 4. Does the startup loader actually populate the live config? This is the
    //    step server.js runs in a fire-and-forget IIFE at boot.
    let loaded = null;
    try {
        const res = await cfg.loadSecretsFromStore();
        loaded = cfg.CLOUD_API_KEY;
        step(
            'loadSecretsFromStore() populates CLOUD_API_KEY',
            Boolean(res.cloudKeyPresent && loaded),
            loaded
                ? `Live config now holds ${mask(loaded)}`
                : 'Loader ran but the live config is still empty.',
        );
    } catch (e) {
        step('loadSecretsFromStore() runs', false, e.message);
    }

    // 5. Does the provider accept it? A key can be present everywhere and still be
    //    revoked, restricted to the wrong API, or over quota.
    if (loaded) {
        try {
            const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${loaded}`, {
                signal: AbortSignal.timeout(8000),
            });
            if (res.ok) {
                const data = await res.json();
                step(
                    'Google accepts the key',
                    true,
                    `${(data.models || []).length} models visible. Configured model: ${cfg.CLOUD_MODEL}`,
                );
                // EXACT match only.
                //
                // This previously accepted `n.startsWith(configured)`, so a
                // configured "gemini-2.0-flash" was reported present because
                // "gemini-2.0-flash-001" exists. The name is passed to the API
                // verbatim, so a prefix match proves nothing — and the false
                // all-clear it produced is what sent this diagnosis down a
                // storage-and-permissions path while the model name was the fault.
                const usable = (data.models || [])
                    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
                    .map((m) => String(m.name).replace('models/', ''));
                const configured = String(cfg.CLOUD_MODEL || '');
                const exact = usable.includes(configured);

                step(
                    `configured model "${configured}" exists exactly and supports generateContent`,
                    exact,
                    exact
                        ? ''
                        : `NOT an exact match. Names are sent verbatim, so a near-miss fails every request.\n` +
                              `        Close names: ${
                                  usable
                                      .filter((n) =>
                                          n.startsWith(configured.split('-').slice(0, 3).join('-')),
                                      )
                                      .slice(0, 8)
                                      .join(', ') || '(none)'
                              }\n` +
                              `        All usable models for this key:\n        ${usable.join(', ')}`,
                );
            } else {
                const body = await res.text().catch(() => '');
                step('Google accepts the key', false, `HTTP ${res.status}. ${body.slice(0, 200)}`);
            }

            // The listing endpoint is not the one routing uses. A model can appear
            // in ListModels and still reject generateContent — which is exactly the
            // fault that let this trace report all-green while every reply came
            // from a local model. Exercise the real endpoint.
            try {
                const gen = await fetch(
                    `https://generativelanguage.googleapis.com/v1beta/models/${cfg.CLOUD_MODEL}:generateContent?key=${loaded}`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ contents: [{ parts: [{ text: 'ping' }] }] }),
                        signal: AbortSignal.timeout(15000),
                    },
                );
                if (gen.ok) {
                    step(
                        `generateContent works on "${cfg.CLOUD_MODEL}"`,
                        true,
                        'Cloud routing will function.',
                    );
                } else {
                    const b = await gen.text().catch(() => '');
                    step(
                        `generateContent works on "${cfg.CLOUD_MODEL}"`,
                        false,
                        `HTTP ${gen.status}. ${b.slice(0, 240)}\n        A model can be listed and still refuse this call — set a current model under Settings → Cloud.`,
                    );
                }
            } catch (e) {
                step(`generateContent reachable`, false, e.message);
            }
        } catch (e) {
            step('Google reachable', false, `${e.message} — network, proxy or firewall.`);
        }
    }

    console.log('');
    if (!firstFailure) {
        console.log('  Every link holds. If routing is still local, the failure is at request time —');
        console.log('  check the chat for a "cloud unavailable" status line, which reports the reason.\n');
    } else {
        console.log(`  First broken link: ${firstFailure}`);
        console.log('  Fix that one; the steps after it are consequences, not separate faults.\n');
    }
}

main().catch((e) => {
    console.error(`[DIAGNOSE] ${e.message}`);
    process.exit(1);
});
