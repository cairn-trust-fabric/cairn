/**
 * src/gateway/mcp/mcpConfig.js
 * ----------------------------
 * The one place that reads and writes `vault/mcp_servers.json`, and the reason
 * a credential no longer sits in it.
 *
 * ── WHAT WAS WRONG, UP TO 2.10.17 ───────────────────────────────────────────
 * 1. Each MCP server's `env` (where its tokens go) was plain JSON in the vault,
 *    and `GET /api/settings/mcp` returned it verbatim. Infostealer families now
 *    harvest MCP config files by name (Gen Digital, 2026-09).
 * 2. `POST /api/settings/mcp` saved `{ ...process.env, ...env }`, so adding ONE
 *    server with ONE variable wrote CAIRN's ENTIRE environment to the file in
 *    plain text, including credentials CAIRN had decrypted into it at start.
 * 3. Every server was spawned with `{ ...process.env, ...env }`, so every MCP
 *    child process received every decrypted credential CAIRN held.
 *
 * ── WHAT IT DOES NOW ────────────────────────────────────────────────────────
 * - A value in `env` is stored in the encrypted store (`secretStore.js`, DPAPI
 *   or AES-256-GCM) and the file keeps only a reference:
 *       "GITHUB_TOKEN": { "secretRef": "mcp:github:GITHUB_TOKEN" }
 * - References are resolved only at spawn, into THAT child's environment, on top
 *   of the scrubbed environment every other child gets (`childEnv()`), never into
 *   `process.env`.
 * - The API reports names and "set" / "not set", never a value.
 * - A file that still holds plaintext is MIGRATED the first time it is read:
 *   every value moved into the store, the file rewritten with references, and
 *   that reported once. If any value cannot be stored, the file is left exactly
 *   as it was and the failure is reported; nothing is half-migrated.
 * - Machine variables copied in by defect 2 (a value identical to this process's
 *   own, under a name `childEnv()` would pass anyway, like PATH) are dropped
 *   rather than encrypted: the child receives them from `childEnv()`.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../../config/index.js';
import { setSecret, getSecret, deleteSecret, listSecretKeys } from '../../security/secretStore.js';
import { childEnv, isAllowedName } from '../../security/childEnv.js';

export const MCP_CONFIG_FILE = 'mcp_servers.json';

/** The vault file. A function so a test that sets CAIRN_VAULT_DIR is honoured. */
export function mcpConfigPath() {
    return path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, MCP_CONFIG_FILE);
}

/** The store key for one server's variable. */
export function secretRefFor(serverName, envKey) {
    return `mcp:${serverName}:${envKey}`;
}

function isRef(value) {
    return Boolean(value) && typeof value === 'object' && typeof value.secretRef === 'string';
}

/** A value that is not a credential at all: empty, or the shipped placeholder text. */
export function isPlaceholder(value) {
    return typeof value !== 'string' || value.length === 0 || /YOUR_TOKEN|PLACEHOLDER/i.test(value);
}

async function readRaw() {
    try {
        return JSON.parse(await fs.readFile(mcpConfigPath(), 'utf8'));
    } catch (e) {
        if (e.code === 'ENOENT') return { mcpServers: {} };
        throw new Error(`${MCP_CONFIG_FILE} could not be read as JSON (${e.message}).`);
    }
}

/** Write via a temporary file and a rename, so a crash cannot leave half a file. */
async function writeRaw(config) {
    const target = mcpConfigPath();
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, target);
}

// One writer at a time inside this process: two routes saving at once must not
// each read the old file and write over the other.
let chain = Promise.resolve();
function serialised(fn) {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
}

/**
 * Store every plaintext value in `config` and return the rewritten config plus
 * what happened. Writes NOTHING to the config file; the caller does, only when
 * every value was stored.
 */
async function moveValuesIntoStore(config, base = process.env) {
    const moved = [];
    const dropped = [];
    const failed = [];
    const next = JSON.parse(JSON.stringify(config));
    for (const [server, cfg] of Object.entries(next.mcpServers || {})) {
        if (!cfg || typeof cfg.env !== 'object' || cfg.env === null) continue;
        for (const [key, value] of Object.entries(cfg.env)) {
            if (isRef(value) || isPlaceholder(value)) continue;
            if (base[key] === value && isAllowedName(key)) {
                delete cfg.env[key];
                dropped.push(`${server}:${key}`);
                continue;
            }
            const ref = secretRefFor(server, key);
            try {
                await setSecret(ref, value);
                cfg.env[key] = { secretRef: ref };
                moved.push(`${server}:${key}`);
            } catch (e) {
                failed.push({ variable: `${server}:${key}`, reason: e.message });
            }
        }
    }
    return { next, moved, dropped, failed };
}

/**
 * Read the configuration, migrating any plaintext value first.
 *
 * @returns {Promise<{config: object, migration: null | {moved: string[], dropped: string[], failed: object[], written: boolean}}>}
 *   `migration` is null when there was nothing to migrate.
 */
export function loadMcpConfig() {
    return serialised(async () => {
        const config = await readRaw();
        if (!config.mcpServers) config.mcpServers = {};
        const { next, moved, dropped, failed } = await moveValuesIntoStore(config);
        if (!moved.length && !dropped.length && !failed.length) return { config, migration: null };

        if (failed.length) {
            // Nothing is half-migrated: the file is left as it was, the values that
            // DID reach the store stay there harmlessly, and the next start retries.
            console.error(
                `[MCP] ${failed.length} credential(s) in ${MCP_CONFIG_FILE} could not be moved into the ` +
                    `encrypted store, so the file was left unchanged and still holds them in plain text: ` +
                    failed.map((f) => `${f.variable} (${f.reason})`).join('; '),
            );
            return { config, migration: { moved: [], dropped: [], failed, written: false } };
        }

        await writeRaw(next);
        console.log(
            `[MCP] Moved ${moved.length} credential(s) from ${MCP_CONFIG_FILE} into the encrypted store` +
                (dropped.length ? ` and removed ${dropped.length} copied machine variable(s)` : '') +
                `. The file now holds references only.`,
        );
        return { config: next, migration: { moved, dropped, failed: [], written: true } };
    });
}

/**
 * The environment one MCP server is spawned with: the scrubbed environment every
 * child gets, plus that server's own variables, references resolved here and
 * nowhere else.
 *
 * @returns {Promise<{env: object, missing: string[]}>} `missing` names variables
 *   whose secret could not be read; they are left out rather than sent empty.
 */
export async function resolveServerEnv(serverName, envSpec, base = process.env) {
    const env = childEnv(base);
    const missing = [];
    for (const [key, value] of Object.entries(envSpec || {})) {
        if (isRef(value)) {
            let secret = null;
            try {
                secret = await getSecret(value.secretRef);
            } catch {
                secret = null;
            }
            if (secret === null || secret === undefined) missing.push(key);
            else env[key] = String(secret);
        } else if (typeof value === 'string') {
            env[key] = value;
        }
    }
    return { env, missing };
}

/**
 * What the settings API may show: command, args and, per variable, only
 * whether it is set. Never a value, and never a reference's contents.
 */
export async function describeMcpServers() {
    const { config } = await loadMcpConfig();
    const stored = new Set((await listSecretKeys()).map((k) => k.key));
    const out = {};
    for (const [name, cfg] of Object.entries(config.mcpServers || {})) {
        const env = {};
        for (const [key, value] of Object.entries(cfg?.env || {})) {
            env[key] = isRef(value)
                ? stored.has(value.secretRef)
                    ? 'set'
                    : 'not set'
                : isPlaceholder(value)
                  ? 'not set'
                  : 'set';
        }
        out[name] = { command: cfg?.command, args: cfg?.args || [], env };
    }
    return out;
}

/**
 * Add or replace a server. Every variable value goes to the store; the file gets
 * references. `env` is ONLY what the operator typed: nothing from this process.
 */
export async function saveMcpServer(name, { command, args, env = {}, timeoutMs } = {}) {
    const values = Object.entries(env || {}).filter(([, v]) => !isPlaceholder(v));
    const refs = {};
    for (const [key, value] of values) {
        const ref = secretRefFor(name, key);
        await setSecret(ref, String(value));
        refs[key] = { secretRef: ref };
    }
    return serialised(async () => {
        const config = await readRaw();
        if (!config.mcpServers) config.mcpServers = {};
        const entry = { command, args };
        if (Object.keys(refs).length) entry.env = refs;
        if (timeoutMs) entry.timeoutMs = timeoutMs;
        config.mcpServers[name] = entry;
        await writeRaw(config);
        return { stored: Object.keys(refs) };
    });
}

/** Set one variable of an existing server. Returns false if the server does not exist. */
export async function setMcpServerSecret(serverName, envKey, value) {
    const exists = serialised(async () => Boolean((await readRaw()).mcpServers?.[serverName]));
    if (!(await exists)) return false;
    const ref = secretRefFor(serverName, envKey);
    await setSecret(ref, value);
    await serialised(async () => {
        const config = await readRaw();
        const server = config.mcpServers?.[serverName];
        if (!server) return;
        if (!server.env || typeof server.env !== 'object') server.env = {};
        server.env[envKey] = { secretRef: ref };
        await writeRaw(config);
    });
    return true;
}

/** Remove a server and every secret it referenced. Returns false if absent. */
export async function deleteMcpServer(name) {
    const removed = await serialised(async () => {
        const config = await readRaw();
        const server = config.mcpServers?.[name];
        if (!server) return null;
        delete config.mcpServers[name];
        await writeRaw(config);
        return server;
    });
    if (!removed) return false;
    for (const value of Object.values(removed.env || {})) {
        if (isRef(value)) await deleteSecret(value.secretRef).catch(() => {});
    }
    return true;
}
