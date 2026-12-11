/**
 * src/security/secretStore.js
 * ----------------------------
 * OS-protected secret storage. Fixes assessment finding H-3.
 *
 * WHAT WAS WRONG
 * `manage_secrets` wrote credentials as cleartext to vault/.env, and
 * config/index.js mirrored API keys into process.env and re-wrote them to a
 * SECOND plaintext .env at ROOT_DIR. So every API key, SMTP password and access
 * token sat unencrypted in at least two places, readable by any process running
 * as the user and trivially collected by anything that got file access — which
 * includes any script the agent itself was persuaded to write.
 *
 * WHAT THIS DOES
 * Windows DPAPI (CryptProtectData, user-scoped) via PowerShell's ProtectedData
 * class — no native module, no new dependency. Ciphertext is bound to the Windows
 * user account: copying the vault to another machine or another user yields
 * undecryptable bytes.
 *
 * HONEST LIMITATION (ADR-0006)
 * DPAPI user scope protects against offline theft of the vault — a stolen laptop,
 * a synced backup, a copied folder. It does NOT protect against malware already
 * running as this user, which can simply ask DPAPI to unprotect the data exactly
 * as CAIRN does. No local-only scheme can defend against that, and claiming
 * otherwise would be the kind of over-statement this remediation exists to remove.
 * The threat model addressed is "secrets at rest are not readable as plain text",
 * which is the bar procurement actually asks about.
 *
 * On non-Windows hosts an explicitly-labelled encrypted-file fallback is used, and
 * `describeProtection()` reports the weaker guarantee rather than implying parity.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { VAULT_DIR } from '../../config/index.js';

const execFileAsync = promisify(execFile);

const STORE_PATH = () => path.join(VAULT_DIR, 'secrets.enc.json');
const LEGACY_ENV = () => path.join(VAULT_DIR, '.env');
const FALLBACK_KEY_PATH = () => path.join(VAULT_DIR, '.secretkey');

export const BACKEND = { DPAPI: 'dpapi-user', FILE: 'aes-256-gcm-file' };

const isWindows = process.platform === 'win32';

// ── Windows DPAPI via PowerShell ─────────────────────────────────────────────
//
// Values are passed through an ENVIRONMENT VARIABLE, not on the command line.
//
// The first version used `powershell.exe -Command <script> <b64>` and read
// `$args[0]`. That never worked: with -Command, PowerShell joins every remaining
// argument onto the command line rather than populating $args, so the base64 blob
// became trailing garbage after a 213-character script — producing the observed
// "At line:1 char:215" and sending every caller to the weaker key-file backend.
//
// The failure was doubly bad because it looked legitimate: the code reported
// "DPAPI unavailable" and fell back exactly as designed, when DPAPI had in fact
// never been attempted. A correct-looking downgrade for a cause that was untrue —
// which is the same class of defect as the fake memory layer and the fabricated
// connector, arriving this time through an error path rather than a success one.
//
// An env var also removes the injection surface: the secret never appears in a
// command line (visible to other processes via the process table) and cannot
// terminate a quoted string.

async function dpapiRun(mode, inputB64) {
    const script =
        '$ErrorActionPreference="Stop";' +
        'Add-Type -AssemblyName System.Security;' +
        '$b=[Convert]::FromBase64String($env:CAIRN_DPAPI_IN);' +
        (mode === 'protect'
            ? '$p=[Security.Cryptography.ProtectedData]::Protect($b,$null,"CurrentUser");'
            : '$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,"CurrentUser");') +
        '[Convert]::ToBase64String($p)';

    const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 10000, env: { ...process.env, CAIRN_DPAPI_IN: inputB64 } },
    );
    return stdout.trim();
}

async function dpapiProtect(plaintext) {
    return dpapiRun('protect', Buffer.from(plaintext, 'utf8').toString('base64'));
}

async function dpapiUnprotect(ciphertextB64) {
    // Unprotect returns base64 as well, decoded here, so a secret containing
    // newlines or non-ASCII survives the round trip through stdout intact.
    const outB64 = await dpapiRun('unprotect', ciphertextB64);
    return Buffer.from(outB64, 'base64').toString('utf8');
}

// ── Portable fallback (AES-256-GCM with a local key file) ────────────────────

async function getFallbackKey() {
    try {
        return Buffer.from(await fs.readFile(FALLBACK_KEY_PATH(), 'utf8'), 'base64');
    } catch {
        const key = crypto.randomBytes(32);
        await fs.mkdir(VAULT_DIR, { recursive: true });
        await fs.writeFile(FALLBACK_KEY_PATH(), key.toString('base64'), { encoding: 'utf8', mode: 0o600 });
        return key;
    }
}

async function fileProtect(plaintext) {
    const key = await getFallbackKey();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

async function fileUnprotect(b64) {
    const key = await getFallbackKey();
    const raw = Buffer.from(b64, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// ── Public API ───────────────────────────────────────────────────────────────

let _backend = null;
let _dpapiFailure = null; // why OS-bound protection was unavailable, if it was

/**
 * Probe once for a working backend. DPAPI is verified by an actual round-trip
 * rather than assumed from `process.platform` — a probe that only checks the OS
 * would report protection that may not actually work.
 *
 * ── WHY THE FAILURE REASON IS CAPTURED ───────────────────────────────────────
 * The first version of this function swallowed the DPAPI error and quietly
 * returned the weaker file backend. That is the exact silent-downgrade pattern
 * this remediation has been removing everywhere else (H-8's fake memory, C-5's
 * fake routing decision) — reintroduced here, in the security module, by me.
 *
 * It showed up in practice: a secret stored on a Windows host landed on the
 * key-file backend and nothing anywhere said why. The user reasonably believed
 * they had OS-bound protection; they had a key sitting next to the ciphertext.
 *
 * The failure reason is now retained and surfaced through describeProtection(),
 * so a downgrade is visible and diagnosable instead of merely quiet.
 */
export async function detectBackend() {
    if (_backend) return _backend;

    if (isWindows) {
        try {
            const probe = await dpapiProtect('cairn-probe');
            if ((await dpapiUnprotect(probe)) === 'cairn-probe') {
                _backend = BACKEND.DPAPI;
                return _backend;
            }
            _dpapiFailure = 'DPAPI round-trip returned unexpected plaintext.';
        } catch (e) {
            _dpapiFailure = (e.stderr || e.message || String(e)).trim().split('\n')[0];
        }
        console.warn(
            `[SECRETS] Windows DPAPI is unavailable, falling back to the weaker key-file backend.\n` +
                ` Reason: ${_dpapiFailure}\n` +
                ` Secrets remain encrypted at rest, but the key sits beside the ciphertext.`,
        );
    } else if (!_dpapiFailure) {
        _dpapiFailure = `Not a Windows host (platform: ${process.platform}); DPAPI does not exist here.`;
    }

    _backend = BACKEND.FILE;
    return _backend;
}

/** Re-probe from scratch — used after fixing a DPAPI problem, and by tests. */
export function resetBackendDetection() {
    _backend = null;
    _dpapiFailure = null;
}

/** Diagnostic: why is OS-bound protection not in use? */
export async function getDpapiFailureReason() {
    await detectBackend();
    return _backend === BACKEND.DPAPI ? null : _dpapiFailure;
}

async function protect(v) {
    return (await detectBackend()) === BACKEND.DPAPI ? dpapiProtect(v) : fileProtect(v);
}
async function unprotect(v) {
    return (await detectBackend()) === BACKEND.DPAPI ? dpapiUnprotect(v) : fileUnprotect(v);
}

async function readStore() {
    try {
        return JSON.parse(await fs.readFile(STORE_PATH(), 'utf8'));
    } catch {
        return { version: 1, backend: null, secrets: {} };
    }
}

async function writeStore(store) {
    await fs.mkdir(VAULT_DIR, { recursive: true });
    await fs.writeFile(STORE_PATH(), JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
}

export async function setSecret(key, value) {
    if (!key || typeof key !== 'string') throw new Error('setSecret requires a key.');
    if (value === undefined || value === null) throw new Error('setSecret requires a value.');

    const store = await readStore();
    store.backend = await detectBackend();
    store.secrets[key] = { ciphertext: await protect(String(value)), updated: new Date().toISOString() };
    await writeStore(store);
    // The stored set changed, so anything cached from it is now stale.
    invalidateRedactionCache();
    return { key, backend: store.backend };
}

export async function getSecret(key) {
    const store = await readStore();
    const entry = store.secrets?.[key];
    if (!entry) return null;
    try {
        return await unprotect(entry.ciphertext);
    } catch (e) {
        // Usually means the vault was moved to another user/machine — DPAPI
        // working exactly as intended. Say that, rather than "secret not found".
        throw new Error(
            `Secret '${key}' could not be decrypted on this machine/account (${e.message}). DPAPI ciphertext is bound to the Windows user that wrote it.`,
        );
    }
}

/** Key names only — never values. Used by settings UIs to show what is configured. */
export async function listSecretKeys() {
    const store = await readStore();
    return Object.entries(store.secrets || {}).map(([key, v]) => ({ key, updated: v.updated }));
}

export async function deleteSecret(key) {
    const store = await readStore();
    if (!store.secrets?.[key]) return false;
    delete store.secrets[key];
    await writeStore(store);
    invalidateRedactionCache();
    return true;
}

/*
 * ── migrateFromEnvFile WAS REMOVED HERE ON 2026-08-22 ───────────────────────
 *
 * It was a SECOND implementation of the credential migration, with no callers,
 * sitting in the module a maintainer would look in first and carrying the more
 * obvious name. The one that actually runs is `migratePlaintextSecrets()` in
 * config/index.js, called once at startup from src/api/server.js.
 *
 * It was not an alternative. It was a hazard:
 *
 *   - it migrated EVERY `key=value` line, not just the credentials, so PORT,
 *     OLLAMA_URL, CLOUD_PROVIDER and CLOUD_MODEL would all have been encrypted;
 *   - it then REPLACED the whole of vault/.env with a two-line marker;
 *   - and `loadSecretsFromStore()` reads back only four keys, so those settings
 *     would have been encrypted, deleted, and never read again.
 *
 * Wiring it — the natural thing for anyone who found it and assumed it was the
 * live path — would have silently cost the operator their Ollama URL and port.
 *
 * Found by `tests/security_guards_are_wired.test.js`, which exists because four
 * defects in four sittings shared the shape "a control that is not on the path
 * that matters". This is the same shape pointed the other way: not an inert
 * control, but an inert HAZARD that looked like the control.
 *
 * Deleted rather than wired, because the live implementation is the correct one.
 */

/** Honest description of the guarantee actually in force on this host. */
export async function describeProtection() {
    const backend = await detectBackend();
    return backend === BACKEND.DPAPI
        ? {
              backend,
              strength: 'os-bound',
              detail: 'Windows DPAPI (CurrentUser). Ciphertext is bound to this Windows account — a copied vault is undecryptable elsewhere. Does NOT protect against malware already running as this user.',
          }
        : {
              backend,
              strength: 'key-file',
              detail: 'AES-256-GCM with a local key file. Weaker than DPAPI: anyone who can read the vault can also read the key beside it.',
              // Never leave a security downgrade unexplained.
              downgradedBecause: _dpapiFailure || 'reason not recorded',
              remediation: isWindows
                  ? 'DPAPI should be available on Windows. Check that powershell.exe is on PATH and that Add-Type/System.Security is permitted, then re-store secrets to upgrade them.'
                  : 'OS-bound protection requires Windows. On this platform the key-file backend is the strongest option available.',
          };
}

// ── Redaction ────────────────────────────────────────────────────────────────

/**
 * Strip secret VALUES from text before it reaches a log, the audit trail, a
 * WebSocket broadcast or a model prompt.
 *
 * The assessment noted secrets could reach model context via vault file listings.
 * Encrypting them at rest does not help if they are then pasted into a prompt, so
 * this closes the egress side of the same problem.
 */
/**
 * Decrypted secret values, cached for the process.
 *
 * ── WHY A CACHE IS NOT OPTIONAL HERE ────────────────────────────────────────
 * `redactSecrets` originally decrypted every secret on every call. On the DPAPI
 * backend one decryption is a `powershell.exe` spawn — tens of milliseconds and a
 * whole process. Three secrets is three spawns, and the intended caller is the
 * audit writer, which runs on essentially every action CAIRN takes.
 *
 * That is why this function had no callers. It was not merely unwired; it was
 * unwireable, and connecting it as written would have produced a redactor so
 * expensive that the first person to profile the product would have removed it.
 * A control that is switched off is worse than one that was never added.
 *
 * ── ON HOLDING PLAINTEXT IN MEMORY ──────────────────────────────────────────
 * This keeps decrypted values in the process for its lifetime. That is not a new
 * exposure: `config/index.js` already decrypts the same values into `process.env`
 * at startup, which is strictly more reachable. The threat DPAPI addresses is
 * secrets at rest, and nothing here is written down.
 */
let _redactionCache = null;

/**
 * Drop the cache. Called whenever the store changes, so a rotated credential is
 * not still being redacted under its old value while the new one goes through in
 * the clear — which would be the worst of both.
 */
export function invalidateRedactionCache() {
    _redactionCache = null;
}

async function redactionPairs() {
    if (_redactionCache) return _redactionCache;

    const store = await readStore();
    const pairs = [];
    const seen = new Set();

    for (const key of Object.keys(store.secrets || {})) {
        let value;
        try {
            value = await getSecret(key);
        } catch {
            // A value this machine cannot decrypt cannot appear in this machine's
            // logs either, so skipping it removes nothing.
            continue;
        }
        // Six characters is the floor for treating a value as distinctive. Below
        // it a "secret" is as likely to be a substring of ordinary prose, and a
        // redactor that mangles log lines gets switched off.
        if (!value || value.length < 6 || seen.has(value)) continue;
        seen.add(value);
        pairs.push({ key, value });
    }

    // Longest first. `/api/system/set-api-key` writes one value under both
    // GEMINI_API_KEY and CLOUD_API_KEY, and more generally one secret may be a
    // prefix of another — replacing the shorter first would leave the tail of the
    // longer one in the log, which is the failure this ordering prevents.
    pairs.sort((a, b) => b.value.length - a.value.length);

    _redactionCache = pairs;
    return pairs;
}

/**
 * Warm the cache before the first log line is written.
 *
 * Called at startup so the audit writer's first call is not the one that pays for
 * three PowerShell spawns. Safe to call more than once and safe to ignore the
 * result — a failure here means redaction falls back to decrypting on demand,
 * which is slow rather than wrong.
 */
export async function primeRedactionCache() {
    try {
        await redactionPairs();
        return true;
    } catch {
        return false;
    }
}

/**
 * Strip secret VALUES from text before it reaches a log, the audit trail, a
 * WebSocket broadcast or a model prompt.
 *
 * The assessment noted secrets could reach model context via vault file listings.
 * Encrypting them at rest does not help if they are then pasted into a prompt, so
 * this closes the egress side of the same problem.
 *
 * ── WHAT THIS IS NOT FOR ────────────────────────────────────────────────────
 * This is for records that MUST be written — an audit entry cannot be refused, so
 * the only options are "with the secret" or "without it". It is deliberately NOT
 * wired into the cloud egress path: `egressGate.js` DENIES `secret_like` content
 * at every boundary including local, and refusing to send is a stronger answer
 * than sending a redacted copy. Replacing that refusal with a redaction would
 * quietly downgrade a control that currently stops the request outright.
 */
export async function redactSecrets(text) {
    if (!text || typeof text !== 'string') return text;
    let out = text;
    for (const { key, value } of await redactionPairs()) {
        if (out.includes(value)) out = out.split(value).join(`[REDACTED:${key}]`);
    }
    return out;
}
