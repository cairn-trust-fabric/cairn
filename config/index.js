import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import fsSync from 'fs';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * THE single vault resolver. See ADR-0012.
 *
 * One of only two places permitted to compute a vault location from first
 * principles — the other is `getVaultDir()` in src/desktop/main.js, which runs
 * before this module loads and sets CAIRN_VAULT_DIR for everything downstream.
 * Everything else imports the exported `VAULT_DIR`.
 *
 * The rule exists because the repo vault and the packaged vault are the same
 * directory in development and different directories in production, so code that
 * rebuilds the path works on the author's machine and is silently wrong for every
 * operator. It has been found five times in four files.
 * `tests/vault_path_discipline.test.js` now fails on a sixth.
 */
function resolveVaultDir() {
    if (process.env.CAIRN_VAULT_DIR) return process.env.CAIRN_VAULT_DIR;
    if (process.versions?.electron || __dirname.includes('app.asar')) {
        const appData =
            process.env.APPDATA ||
            (process.platform === 'darwin'
                ? path.join(process.env.HOME || '', 'Library', 'Application Support')
                : path.join(process.env.HOME || '', '.config'));
        const standardPath = path.join(appData, 'cairn-trust-fabric', 'vault');
        const legacyPath = path.join(appData, 'CAIRN Trust Fabric', 'vault');
        if (fsSync.existsSync(standardPath)) return standardPath;
        if (fsSync.existsSync(legacyPath)) return legacyPath;
        return standardPath;
    }
    return path.join(ROOT_DIR, 'vault');
}

export const VAULT_DIR = resolveVaultDir();
process.env.CAIRN_VAULT_DIR = VAULT_DIR;

// Load environment configuration from both root and AppData vault .env files
dotenv.config();
dotenv.config({ path: path.join(VAULT_DIR, '.env') });

export const PORT = process.env.PORT || 3000;

/**
 * The interface the HTTP control plane binds to. **Loopback by default.**
 *
 * ── WHY THIS DEFAULT CHANGED (2026-09-16) ───────────────────────────────────
 * `app.listen(PORT)` with no host binds `0.0.0.0` — every interface. Combined
 * with an auth guard that trusted a `Host: localhost` header, that made the
 * control plane an unauthenticated host RCE for anyone who could reach the port
 * (`POST /api/settings/mcp` spawns an arbitrary command). The guard no longer
 * trusts the header — it trusts the socket peer address — but a control plane
 * that need not be on the network should not be on the network, so the bind is
 * loopback unless an operator deliberately widens it.
 *
 * `0.0.0.0` (or a specific LAN address) is a supported, explicit choice — the
 * Docker image sets it, because a container that binds loopback publishes
 * nothing. When it is not loopback, `server-entry` logs that the control plane
 * is network-reachable and that every non-loopback request needs the session
 * token, which is the state the guard already enforces.
 */
export const BIND_HOST = process.env.CAIRN_BIND_HOST || '127.0.0.1';
export const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
export let CLOUD_PROVIDER = process.env.CLOUD_PROVIDER || 'gemini';
export let CLOUD_API_KEY = process.env.CLOUD_API_KEY || process.env.GEMINI_API_KEY;
/**
 * Default cloud model.
 *
 * `gemini-1.5-flash` was the default and has since been withdrawn from the v1beta
 * generateContent endpoint. The result was a 404 on every routing call, surfaced to
 * the user as "the cloud provider could not be reached" — which is wrong in a way
 * that costs hours: the provider WAS reached, the key WAS valid, and the trace of
 * key storage and permissions came back entirely green. Nothing pointed at the
 * model name.
 *
 * A hardcoded model default is a dated assumption. When this needs changing again,
 * change it HERE — the other call sites now reference this constant rather than
 * carrying their own copies, which is how nine of them drifted out of date at once.
 */
/**
 * The cloud model used when the operator has named none.
 *
 * ── A PINNED VERSION NUMBER ROTS, AND THIS ONE DID ───────────────────────
 *
 * This was `gemini-1.5-flash` from the day it was written until 2026-09-01, by
 * which point the provider had **retired that model**. Checked against the live
 * models endpoint on that date with the operator's own key: 50 models available,
 * `gemini-1.5-flash` not among them.
 *
 * Every caller below reads `CLOUD_MODEL || DEFAULT_CLOUD_MODEL`, so any install
 * that had not explicitly set `CLOUD_MODEL` was calling a model that no longer
 * exists — and the failure surfaced as whatever each call site does when a cloud
 * call throws, which in the SOTA assessor is a silent fall back to the built-in
 * list labelled "Live search unavailable".
 *
 * `-latest` is an alias the provider moves forward. That is the point: a default
 * naming a specific version is a dated fact written into a constant, and this
 * codebase's standing lesson about those is that nothing ever goes back to check
 * them.
 */
export const DEFAULT_CLOUD_MODEL = 'gemini-flash-latest';
export let CLOUD_MODEL = process.env.CLOUD_MODEL || DEFAULT_CLOUD_MODEL;

// ── Email (SMTP) ──────────────────────────────────────────────────────────────
export let SMTP_HOST = process.env.SMTP_HOST || null;
export let SMTP_PORT = process.env.SMTP_PORT || '587';
export let SMTP_USER = process.env.SMTP_USER || null;
export let SMTP_PASS = process.env.SMTP_PASS || null;
export let SMTP_FROM = process.env.SMTP_FROM || null;

// ── SocialGPT MCP ────────────────────────────────────────────────────────────
export let SOCIALGPT_MCP_URL = process.env.SOCIALGPT_MCP_URL || 'https://mcp.gpt.social/mcp';
export let SOCIALGPT_API_KEY = process.env.SOCIALGPT_API_KEY || null;

/**
 * Keys that are CREDENTIALS and must never be written as plaintext.
 *
 * H-3 moved `manage_secrets` onto the encrypted store but left these settings
 * paths writing straight to vault/.env — so the single most valuable credential
 * in the product, the cloud API key, was still sitting in cleartext. An
 * incomplete fix that covers the tool a user rarely calls and misses the one the
 * setup wizard always calls is barely a fix at all.
 */
const SECRET_ENV_KEYS = new Set([
    'CLOUD_API_KEY',
    'GEMINI_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'SMTP_PASS',
    'SOCIALGPT_API_KEY',
    'GITHUB_TOKEN',
]);

/** Read a credential: encrypted store first, then env (covers not-yet-migrated). */
export async function readSecret(key) {
    try {
        const { getSecret } = await import('../src/security/secretStore.js');
        const v = await getSecret(key);
        if (v) return v;
    } catch {
        /* store unavailable — fall through */
    }
    return process.env[key] || null;
}

/**
 * Move any plaintext credentials out of vault/.env into the encrypted store,
 * then scrub them from the file. Called once at startup.
 *
 * Migration matters more than the write path: a user who configured a key before
 * this change still has it in cleartext, and fixing only new writes would leave
 * every existing install exposed while reporting that secrets are protected.
 */
export async function migratePlaintextSecrets() {
    const envPath = path.join(VAULT_DIR, '.env');
    let content;
    try {
        content = await fs.readFile(envPath, 'utf8');
    } catch {
        return { migrated: 0 };
    }

    const { setSecret, describeProtection } = await import('../src/security/secretStore.js');
    const kept = [];
    const moved = [];

    for (const line of content.split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) {
            kept.push(line);
            continue;
        }
        const eq = t.indexOf('=');
        if (eq <= 0) {
            kept.push(line);
            continue;
        }

        const key = t.slice(0, eq).trim();
        const value = t.slice(eq + 1).trim();

        if (SECRET_ENV_KEYS.has(key) && value && !/^(YOUR_|PLACEHOLDER)/i.test(value)) {
            await setSecret(key, value);
            process.env[key] = value; // keep the running process working
            moved.push(key);
        } else {
            kept.push(line);
        }
    }

    if (moved.length) {
        kept.push(
            `# ${moved.length} credential(s) moved to the encrypted store on ${new Date().toISOString()}.`,
        );
        await fs.writeFile(envPath, kept.join('\n').trim() + '\n', 'utf8');
        const prot = await describeProtection();
        console.log(
            `[CONFIG] Migrated ${moved.join(', ')} to encrypted storage (${prot.backend}); plaintext removed from vault/.env`,
        );
    }
    return { migrated: moved.length, keys: moved };
}

/** Populate the in-memory config from the encrypted store at startup. */
export async function loadSecretsFromStore() {
    for (const key of ['CLOUD_API_KEY', 'GEMINI_API_KEY', 'SMTP_PASS', 'SOCIALGPT_API_KEY']) {
        const v = await readSecret(key);
        if (v) process.env[key] = v;
    }
    CLOUD_API_KEY = process.env.CLOUD_API_KEY || process.env.GEMINI_API_KEY || CLOUD_API_KEY;
    SMTP_PASS = process.env.SMTP_PASS || SMTP_PASS;
    SOCIALGPT_API_KEY = process.env.SOCIALGPT_API_KEY || SOCIALGPT_API_KEY;
    return { cloudKeyPresent: Boolean(CLOUD_API_KEY) };
}

/**
 * Write settings, diverting credentials to the encrypted store.
 *
 * RETURNS A RESULT, DOES NOT JUST SUCCEED
 * The previous version refused to write a failed secret as plaintext — correct —
 * and then returned the plain-file write's `true` regardless. So a credential
 * could fail to store and every caller was told the write succeeded. The comment
 * described exactly the failure the code then committed one line later: the
 * refusal was honest, the return value was not.
 *
 * That is how an API key can be entered, validated against Google, reported as
 * saved, and be absent from the vault afterwards with nothing anywhere saying so.
 *
 * @returns {{ok:boolean, stored:string[], failed:Array<{key:string,reason:string}>}}
 */
async function writeEnvToVault(envEntries) {
    const plain = {};
    const stored = [];
    const failed = [];

    for (const [k, v] of Object.entries(envEntries || {})) {
        if (v === undefined || v === null || v === '') continue;
        if (SECRET_ENV_KEYS.has(k)) {
            try {
                const { setSecret, getSecret } = await import('../src/security/secretStore.js');
                await setSecret(k, String(v));

                // Read it back. Storage that cannot be retrieved is not storage,
                // and on Windows the write can succeed under one account while the
                // read fails under another — which is exactly the case a
                // write-only check would miss.
                const readBack = await getSecret(k);
                if (readBack !== String(v)) {
                    throw new Error('value did not survive a read-back from the store');
                }

                process.env[k] = String(v);
                stored.push(k);
                continue;
            } catch (e) {
                console.error(
                    `[CONFIG] Could not store ${k} securely: ${e.message}. NOT writing it as plaintext.`,
                );
                failed.push({ key: k, reason: e.message });
                continue;
            }
        }
        plain[k] = v;
    }

    const plainOk = await _writeEnvToVaultPlain(plain);
    return { ok: plainOk && failed.length === 0, stored, failed };
}

async function _writeEnvToVaultPlain(envEntries) {
    try {
        await fs.mkdir(VAULT_DIR, { recursive: true });
        const envPath = path.join(VAULT_DIR, '.env');
        let envContent = '';
        try {
            envContent = await fs.readFile(envPath, 'utf8');
        } catch (e) {}

        const entryKeys = Object.keys(envEntries);
        let lines = envContent.split('\n').filter((l) => {
            const trimmed = l.trim();
            if (!trimmed) return false;
            return !entryKeys.some((k) => trimmed.startsWith(`${k}=`));
        });

        for (const [k, v] of Object.entries(envEntries)) {
            if (v !== undefined && v !== null) {
                lines.push(`${k}=${v}`);
            }
        }

        const newContent = lines.join('\n') + '\n';
        await fs.writeFile(envPath, newContent, 'utf8');

        // Optional write attempt to ROOT_DIR/.env for dev mode
        try {
            const rootEnvPath = path.join(ROOT_DIR, '.env');
            if (rootEnvPath !== envPath) {
                await fs.writeFile(rootEnvPath, newContent, 'utf8');
            }
        } catch {}

        return true;
    } catch (err) {
        console.error('[CONFIG] Failed to write settings to vault .env:', err);
        return false;
    }
}

export async function updateSocialGptSettings(apiKey) {
    if (apiKey !== undefined) {
        SOCIALGPT_API_KEY = apiKey;
        process.env.SOCIALGPT_API_KEY = apiKey;
    }
    return await writeEnvToVault({ SOCIALGPT_API_KEY });
}

export async function updateCloudSettings(newProvider, newKey, newModel) {
    if (newProvider) {
        CLOUD_PROVIDER = newProvider;
        process.env.CLOUD_PROVIDER = newProvider;
    }
    if (newKey) {
        CLOUD_API_KEY = newKey;
        process.env.CLOUD_API_KEY = newKey;
        process.env.GEMINI_API_KEY = newKey;
    }
    if (newModel) {
        CLOUD_MODEL = newModel;
        process.env.CLOUD_MODEL = newModel;
    }

    return await writeEnvToVault({
        CLOUD_PROVIDER,
        CLOUD_API_KEY,
        GEMINI_API_KEY: CLOUD_API_KEY,
        CLOUD_MODEL,
    });
}

export async function updateSmtpSettings(host, port, user, pass, from) {
    if (host !== undefined) {
        SMTP_HOST = host;
        process.env.SMTP_HOST = host;
    }
    if (port !== undefined) {
        SMTP_PORT = port;
        process.env.SMTP_PORT = port;
    }
    if (user !== undefined) {
        SMTP_USER = user;
        process.env.SMTP_USER = user;
    }
    if (pass !== undefined) {
        SMTP_PASS = pass;
        process.env.SMTP_PASS = pass;
    }
    if (from !== undefined) {
        SMTP_FROM = from;
        process.env.SMTP_FROM = from;
    }

    return await writeEnvToVault({
        SMTP_HOST,
        SMTP_PORT,
        SMTP_USER,
        SMTP_PASS,
        SMTP_FROM,
    });
}

export const COLD_THRESHOLD_MS = 5 * 60 * 1000;
export const LARGE_MODELS = new Set(['qwen2.5:32b', 'gemma4:26b']);

export const modelWarmth = {};

export const METRICS = {
    sessionTokensLocal: 0,
    sessionTokensPublic: 0,
    historicTokensLocal: 0,
    historicTokensPublic: 0,
    models: {},
};

export async function loadMetrics() {
    try {
        const data = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'metrics.json'), 'utf8'));
        METRICS.historicTokensLocal = data.historicTokensLocal || 0;
        METRICS.historicTokensPublic = data.historicTokensPublic || 0;
        if (data.models) METRICS.models = data.models;
    } catch {}
}

async function saveMetrics() {
    try {
        await fs.mkdir(VAULT_DIR, { recursive: true });
        await fs.writeFile(
            path.join(VAULT_DIR, 'metrics.json'),
            JSON.stringify(
                {
                    historicTokensLocal: METRICS.historicTokensLocal,
                    historicTokensPublic: METRICS.historicTokensPublic,
                    models: METRICS.models,
                },
                null,
                2,
            ),
            'utf8',
        );
    } catch {}
}

export function updatePublicTokens(count) {
    METRICS.sessionTokensPublic += count;
    METRICS.historicTokensPublic += count;
    saveMetrics();
}

export function updateLocalTokens(modelName, count) {
    METRICS.sessionTokensLocal += count;
    METRICS.historicTokensLocal += count;
    if (!METRICS.models[modelName]) METRICS.models[modelName] = { runs: 0, tokens: 0 };
    METRICS.models[modelName].runs++;
    METRICS.models[modelName].tokens += count;
    saveMetrics();
}
export let MODEL_REGISTRY = {};
export let systemHardwareProfile = null;

export function setSystemHardwareProfile(profile) {
    systemHardwareProfile = profile;
}

// Platform Branding: Hardcoded platform identity across the stack
export const BASELINE_MODEL = process.env.CAIRN_BASELINE_MODEL || 'llama3.2:1b';
export let AGENT_NAME = 'CAIRN Trust Fabric';
export let OWNER_NAME = 'User';

/**
 * Runtime tunables read from `vault/tunables.json`.
 *
 * `MAX_TURNS` was removed on 2026-08-16. It capped the agent loop at a fixed turn
 * count, which could not distinguish an agent stuck after two turns from one
 * genuinely working through ten — and it was silently overwritten to 3 by
 * `tests/ratchet.js`, whose sweep writes candidates into the live vault and whose
 * restore was not in a `finally`. Every agent loop ran at three turns until the
 * defect was found by reading the file.
 *
 * Termination is now decided by `src/agents/progressBudget.js` from observed
 * progress. Do not reintroduce a turn cap here: `tests/progress_budget_wiring.test.js`
 * fails if `TUNABLES.MAX_TURNS` is read anywhere under `src/`.
 */
export let TUNABLES = {
    PILLAR_TIME_BUDGET_MS: 90_000,
};

try {
    const rawTunables = await fs.readFile(path.join(VAULT_DIR, 'tunables.json'), 'utf8');
    TUNABLES = { ...TUNABLES, ...JSON.parse(rawTunables) };
} catch (e) {
    // If it doesn't exist, create default
    fs.mkdir(VAULT_DIR, { recursive: true })
        .then(() => {
            fs.writeFile(
                path.join(VAULT_DIR, 'tunables.json'),
                JSON.stringify(TUNABLES, null, 2),
                'utf8',
            ).catch(() => {});
        })
        .catch(() => {});
}

try {
    const raw = await fs.readFile(path.join(VAULT_DIR, 'agent_config.json'), 'utf8');
    const cfg = JSON.parse(raw);
    if (cfg.ownerName) OWNER_NAME = cfg.ownerName;
} catch (e) {}

export function setAgentName(_name) {
    // Branding is fixed to CAIRN Trust Fabric — enterprise product, no user personalisation.
    AGENT_NAME = 'CAIRN Trust Fabric';
}

export function setOwnerName(name) {
    if (!name || typeof name !== 'string') return;
    const cleanName = name.trim();
    if (!cleanName || cleanName === 'User' || cleanName === 'Enterprise Operator') return;
    OWNER_NAME = cleanName;
    fs.mkdir(VAULT_DIR, { recursive: true })
        .then(async () => {
            let cfg = {};
            try {
                const raw = await fs.readFile(path.join(VAULT_DIR, 'agent_config.json'), 'utf8');
                cfg = JSON.parse(raw);
            } catch (e) {}
            cfg.ownerName = cleanName;
            await fs.writeFile(
                path.join(VAULT_DIR, 'agent_config.json'),
                JSON.stringify(cfg, null, 2),
                'utf8',
            );
        })
        .catch(() => {});
}

export function setModelRegistry(registry) {
    MODEL_REGISTRY = registry;
}

/**
 * Warmth is a property of a MODEL ON A HOST, not of a model.
 *
 * It was keyed by model name alone, which was true while inference could only
 * happen here. ADR-0022 made the host a runtime resolution, and a model resident
 * in an accelerator's VRAM then read as "warm" when the next turn was about to
 * load it from cold on this machine — and the other way round. Both directions
 * report a load that did not happen, which is the §1 shape.
 *
 * The key is composite for that reason, and `endpointId` defaults to `local`
 * rather than being optional-and-ignored: an unlabelled warmth record would
 * silently mean whichever host asked last.
 */
export function warmthKey(modelName, endpointId = 'local') {
    return `${endpointId || 'local'}::${modelName}`;
}

export function isModelCold(modelName, endpointId = 'local') {
    const last = modelWarmth[warmthKey(modelName, endpointId)] || 0;
    return Date.now() - last > COLD_THRESHOLD_MS;
}

export function markModelWarm(modelName, endpointId = 'local') {
    modelWarmth[warmthKey(modelName, endpointId)] = Date.now();
    console.log(`[WARMTH] Marked ${modelName} as warm on ${endpointId || 'local'}.`);
}
