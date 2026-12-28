import express from 'express';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import cors from 'cors';
import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import crypto from 'crypto';
import { WebSocketServer } from 'ws';
import multer from 'multer';
import { extractText } from 'unpdf';
import { buildIdentity, displayVersion, VERSION } from '../version.js';
import { registerOpenAiCompat } from './openaiCompat.js';
import { ensurePortAvailable, describeListenError } from './portGuard.js';
import { isLoopbackPeer } from './loopback.js';
import {
    PORT,
    BIND_HOST,
    ROOT_DIR,
    VAULT_DIR,
    AGENT_NAME,
    OWNER_NAME,
    BASELINE_MODEL,
    DEFAULT_CLOUD_MODEL,
} from '../../config/index.js';

const app = express();
/**
 * The origins the app's own UI is served from.
 *
 * Declared once and used by BOTH the CORS layer and the cross-site check below.
 * They answer different questions — CORS decides whether a browser may READ a
 * response, the check below decides whether the request RUNS AT ALL — and two
 * separately maintained lists would eventually disagree about which is which.
 *
 * ── DERIVED FROM THE PORT ACTUALLY LISTENED ON ──────────────────────────────
 * This was hardcoded to `:3000`. That is correct on a default install and wrong
 * the moment it is not — and because the cross-site check REFUSES unrecognised
 * origins rather than merely declining to share the response, a hardcoded port
 * turns "the app is on a different port" into "the whole UI is broken".
 *
 * Caught by a live pass on 2026-08-21, immediately after the check was added:
 * the page was served on 3114, sent `Origin: http://127.0.0.1:3114`, and its own
 * `POST /api/conversations/new` came back 403. Every curl probe had passed,
 * because curl sends no Origin at all — the exact class of defect §14 says a
 * running screen finds and a suite does not.
 */
const ALLOWED_ORIGINS = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://[::1]:${PORT}`];

app.use(cors({ origin: ALLOWED_ORIGINS }));
app.use(express.json({ limit: '50mb' }));
app.use(
    express.static(path.join(ROOT_DIR, 'public'), {
        etag: false,
        maxAge: 0,
        setHeaders: (res) => {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        },
    }),
);

const SESSION_TOKEN = crypto.randomBytes(32).toString('hex');
await fs.mkdir(VAULT_DIR, { recursive: true });
await fs.writeFile(path.join(VAULT_DIR, 'session_token.txt'), SESSION_TOKEN, 'utf8');

// ── FILE LOGGING ────────────────────────────────────────────────────────────
// A packaged Windows .exe is a GUI-subsystem app with no attached console, so
// every console.log/warn/error — including the whole [TRUST] pillar trace — is
// invisible once CAIRN is installed rather than run via `npm start`. That
// makes the observability work useless in exactly the environment where it
// matters most. Tee everything to vault/cairn.log so a packaged run is always
// diagnosable after the fact.
try {
    const { createWriteStream, existsSync, statSync, renameSync, unlinkSync } = await import('fs');
    const logPath = path.join(VAULT_DIR, 'cairn.log');

    // Rotate at 10 MB, keeping ONE previous file. Unlike the audit trail — where
    // deletion destroys evidence and rotation must retain everything — a
    // diagnostic log has a short useful life: you want the current session and
    // the one before it. Keeping every log forever would be the opposite mistake,
    // filling a user's disk to preserve output nobody will read.
    try {
        if (existsSync(logPath) && statSync(logPath).size > 10 * 1024 * 1024) {
            const prev = `${logPath}.1`;
            if (existsSync(prev)) unlinkSync(prev);
            renameSync(logPath, prev);
        }
    } catch {
        /* rotation failure must not prevent logging */
    }

    const logStream = createWriteStream(logPath, { flags: 'a' });
    const stamp = () => new Date().toISOString();
    const tee =
        (level, original) =>
        (...args) => {
            try {
                const line = args
                    .map((a) =>
                        typeof a === 'string'
                            ? a
                            : (() => {
                                  try {
                                      return JSON.stringify(a);
                                  } catch {
                                      return String(a);
                                  }
                              })(),
                    )
                    .join(' ');
                logStream.write(`[${stamp()}] [${level}] ${line}\n`);
            } catch {
                /* logging must never break the app */
            }
            original(...args);
        };
    console.log = tee('INFO', console.log.bind(console));
    console.warn = tee('WARN', console.warn.bind(console));
    console.error = tee('ERROR', console.error.bind(console));
    console.log(`[BOOT] File logging active → ${path.join(VAULT_DIR, 'cairn.log')}`);
} catch (e) {
    console.error('[BOOT] Could not initialise file logging:', e.message);
}

app.get('/api/health', (req, res) => {
    res.status(200).json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        // Was a hardcoded '2.0.0' string, which is why this endpoint went on
        // reporting 2.0.0 across every change made after that release. The version
        // now has exactly one source; scripts/check-version.js fails the build if
        // a second literal appears anywhere under src/.
        ...buildIdentity(),
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// API GUARD — mounted HERE, before every /api route, deliberately.
//
// ── WHY IT MOVED ────────────────────────────────────────────────────────────
// This block used to sit ~500 lines further down, after the setup wizard routes,
// which were described as "no auth required ... reachable on a fresh install
// where no API key has been set yet". That reasoning conflated two different
// secrets: SESSION_TOKEN is generated per process by this file, not the
// operator's cloud API key, and it is not required from localhost at all. So the
// setup routes gained nothing from being early — `/api/setup/hardware`,
// `/api/setup/pull-model`, `/api/setup/complete` and `/api/setup/relaunch` were
// simply reachable from the network without a token.
//
// Everything registered above this point is the CORS/body/static layer plus
// `/api/health`, which is exempt anyway, so moving the guard up costs nothing.
//
// ── AND WHY THERE IS NOW A CROSS-SITE CHECK ─────────────────────────────────
// The token rule alone does not stop a browser. `isLocalhost` is true for a
// request a WEB PAGE makes to 127.0.0.1, and CORS does not help: it governs
// whether the browser may READ the response, never whether the request runs.
//
// Measured 2026-08-21 against a live server, before this change:
//
//   POST /api/conversations/new   Origin: https://evil.example   -> 200
//   GET  /api/setup/status        Origin: https://evil.example   -> 200
//
// A simple request — text/plain, no preflight — executed. So any page the
// operator visited could drive this API blind: unable to read the answers, fully
// able to cause the actions. That is worse than the "local processes can call
// it" framing, because it needs no local foothold at all.
//
// The check is deliberately shaped around what a BROWSER guarantees. Browsers
// always send `Origin` on cross-origin requests and `Sec-Fetch-Site` on all of
// them; non-browser clients — the Electron shell, curl, the MCP bridge, an
// OpenAI-compatible client — send neither and are unaffected. Absence is
// therefore treated as "not a browser", which is the only reading that does not
// break every legitimate programmatic caller.
app.use((req, res, next) => {
    if (req.path === '/api/health') return next();
    if (!req.path.startsWith('/api/') && !req.path.startsWith('/v1/') && !req.path.startsWith('/openai/')) {
        return next();
    }

    // ── 1. Cross-site rejection ─────────────────────────────────────────────
    const origin = req.headers.origin;
    const fetchSite = req.headers['sec-fetch-site'];

    if (fetchSite === 'cross-site') {
        return res.status(403).json({
            error: 'Cross-site request refused. CAIRN is a local application and does not accept requests initiated by other websites.',
        });
    }
    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
        return res.status(403).json({
            error: `Cross-origin request from "${origin}" refused. CAIRN is a local application and does not accept requests initiated by other websites.`,
        });
    }

    // ── 2. Session token ────────────────────────────────────────────────────
    // Loopback is trusted; anything else needs the token. **Locality is decided
    // from the socket peer only** (see `isLoopbackPeer`) — never from
    // `req.hostname`, which is the `Host:` header and is attacker-controlled. The
    // old version trusted that header, which turned the token boundary into a
    // one-header bypass. `docs/HANDOVER.md` records the remaining question of
    // whether loopback itself should be trusted; that is a UX decision and is
    // separate from this fix, which is that a REMOTE caller is now always subject
    // to the token whatever it puts in its headers.
    const token =
        req.headers['authorization']?.split(' ')[1] || req.query.auth || req.headers['x-jarvis-auth'];
    const isLocalhost = isLoopbackPeer(req.socket?.remoteAddress || req.ip || '');

    if (!isLocalhost && (!token || token !== SESSION_TOKEN)) {
        return res.status(401).json({ error: 'Unauthorized: Invalid or missing session token' });
    }

    next();
});

// ── FIRST-RUN SETUP WIZARD ROUTES ────────────────────────────────────────────
// These no longer sit outside the guard above; see its header for why the
// "no auth required on a fresh install" reasoning did not hold.

let _activePull = null; // tracks the currently running ollama pull process

app.get('/api/setup/status', async (req, res) => {
    try {
        const configPath = path.join(VAULT_DIR, 'agent_config.json');
        const fleetPath = path.join(VAULT_DIR, 'fleet_config.json');
        let configured = false;
        const hasApiKey = !!(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
        try {
            const raw = await fs.readFile(configPath, 'utf8');
            const cfg = JSON.parse(raw);
            if (cfg.onboardingComplete) {
                await fs.access(fleetPath);
                configured = true;
            }
        } catch {}
        res.json({ configured, hasApiKey });
    } catch (e) {
        res.json({ configured: false, hasApiKey: false });
    }
});

app.post('/api/setup/hardware', async (req, res) => {
    try {
        const { getHardwareProfile } = await import('../hardware/index.js');
        const [profileRes, prereqRes, modelsRes] = await Promise.allSettled([
            getHardwareProfile(),
            checkPrerequisites(),
            fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) })
                .then((r) => (r.ok ? r.json() : { models: [] }))
                .then((d) => (d.models || []).map((m) => m.name))
                .catch(() => []),
        ]);
        res.json({
            profile:
                profileRes.status === 'fulfilled'
                    ? profileRes.value
                    : { cpuBrand: 'Unknown', ramGB: 8, vramGB: 0, effectiveMemoryGB: 8, tier: 'C' },
            prereqs: prereqRes.status === 'fulfilled' ? prereqRes.value : {},
            installedModels: modelsRes.status === 'fulfilled' ? modelsRes.value : [],
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/setup/negotiate-fleet', async (req, res) => {
    try {
        const { geminiKey, goal, profile, installedModels, feedback } = req.body;
        const effectiveGoal = feedback
            ? `${goal || 'All-Rounder'}. User feedback on previous suggestion: ${feedback}`
            : goal || 'All-Rounder';

        let fleet;
        if (geminiKey && geminiKey.trim()) {
            try {
                const { negotiateFleetWithGemini } = await import('../setup/index.js');
                fleet = await negotiateFleetWithGemini(
                    geminiKey,
                    profile,
                    installedModels || [],
                    effectiveGoal,
                    'CAIRN Trust Fabric',
                    true,
                );
            } catch (err) {
                console.warn('[Setup] Gemini fleet negotiation failed, using static fallback:', err.message);
                const { getStaticFallbackFleet } = await import('../setup/index.js');
                fleet = getStaticFallbackFleet(profile || { tier: 'C' });
            }
        } else {
            const { getStaticFallbackFleet } = await import('../setup/index.js');
            fleet = getStaticFallbackFleet(profile || { tier: 'C' });
        }
        res.json({ fleet });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * Stream an Ollama pull, aggregating per-layer progress into whole-download
 * progress. THE single download implementation, shared by first-run setup and
 * the Model Library.
 *
 * Ollama reports `completed`/`total` for the blob it is currently fetching, not
 * for the model, so a multi-layer download drives that ratio 0→100 once per
 * layer. Layers are tracked by digest and summed. The denominator grows as new
 * layers are announced — honest, being what is known so far, and the reason the
 * figure is a byte count rather than an ETA.
 *
 * `completed` is legitimately 0 on a layer that has only just been announced, so
 * presence is tested rather than truthiness; the earlier `evt.total &&
 * evt.completed` discarded the event that establishes a layer's size.
 */
async function streamOllamaPull(modelName, { onProgress = () => {}, onDone = () => {} } = {}) {
    let targetTag = null;
    try {
        const { normalizeOllamaTag } = await import('../fleet/harness.js');
        const resolved = normalizeOllamaTag(modelName);
        if (!resolved.ok) {
            // Refuse rather than pulling a guess: a substituted family is a
            // multi-gigabyte download of the wrong model reported as the right one.
            onDone({ ok: false, error: resolved.reason, targetTag: null });
            return;
        }
        targetTag = resolved.tag;
        onProgress({
            percent: 0,
            completedBytes: 0,
            totalBytes: 0,
            transferred: null,
            status: `Starting download (${targetTag})...`,
        });

        const response = await fetch(`${OLLAMA_URL}/api/pull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: targetTag, stream: true }),
            signal: AbortSignal.timeout(1800000),
        });
        if (!response.ok) throw new Error(`Ollama pull failed: HTTP ${response.status}`);

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const layers = new Map();
        let buffer = '';

        const fmtBytes = (n) => {
            if (!Number.isFinite(n) || n <= 0) return null;
            const gb = n / 1e9;
            return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`;
        };

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
                if (!line.trim()) continue;
                try {
                    const evt = JSON.parse(line);
                    if (evt.digest && typeof evt.total === 'number') {
                        layers.set(evt.digest, {
                            completed: typeof evt.completed === 'number' ? evt.completed : 0,
                            total: evt.total,
                        });
                    }
                    let completedBytes = 0;
                    let totalBytes = 0;
                    for (const l of layers.values()) {
                        completedBytes += l.completed;
                        totalBytes += l.total;
                    }
                    const percent = totalBytes
                        ? Math.min(100, Math.round((completedBytes / totalBytes) * 100))
                        : 0;
                    const doneB = fmtBytes(completedBytes);
                    const allB = fmtBytes(totalBytes);
                    onProgress({
                        percent,
                        completedBytes,
                        totalBytes,
                        transferred: doneB && allB ? `${doneB} of ${allB}` : null,
                        status: evt.status || 'Downloading...',
                    });
                } catch {
                    /* malformed JSON line */
                }
            }
        }

        // The stream ending is not proof the model is there — it can end because
        // the download finished, because Ollama gave up, or because the
        // connection dropped after the last chunk. The registry is asked.
        await refreshModels();
        const installed = Object.keys(MODEL_REGISTRY || {});
        if (!installed.includes(targetTag)) {
            throw new Error(`The download stream ended, but '${targetTag}' is not in Ollama's local models.`);
        }
        onDone({ ok: true, error: null, targetTag, installed });
    } catch (e) {
        onDone({ ok: false, error: e.message, targetTag });
    }
}

app.post('/api/setup/pull-model', async (req, res) => {
    const { model } = req.body;
    // Validate model name to prevent command injection
    if (!model || typeof model !== 'string' || !/^[a-zA-Z0-9._:/-]+$/.test(model)) {
        return res.status(400).json({ error: 'Invalid model name' });
    }
    if (_activePull && _activePull.running) {
        return res.status(409).json({ error: 'A pull is already in progress', current: _activePull.model });
    }

    _activePull = {
        model,
        running: true,
        logs: [],
        complete: false,
        error: null,
        startedAt: Date.now(),
        percent: 0,
        completedBytes: 0,
        totalBytes: 0,
        transferred: null,
    };

    // ── ONE DOWNLOAD IMPLEMENTATION, NOT TWO ────────────────────────────────
    // This ran `exec('ollama pull ' + model)` — a shell command line built by
    // interpolation, safe only because of the regex guard above. Handover §4 is
    // explicit that CRUCIBLE takes argv and never a command line, for exactly
    // this reason: safety by validation is safety until someone widens the
    // validation. It also inherited `exec`'s 1MB stdout buffer, which a long
    // pull's progress output can exceed — killing the child mid-download — and a
    // hard 45-minute timeout that a 30GB model on a slow line will pass.
    //
    // It now shares `streamOllamaPull` with /api/fleet/pull-model. There is no
    // shell at all: the Ollama REST API is streamed directly, which also gives
    // this path the layer-aggregated byte counts ADR-0017 built for the other
    // one. Two implementations of one decision is the drift this codebase keeps
    // paying for — the four PowerShell spawn sites in §1 being the canonical
    // case, where a fix landed on one route and the identical defect sat in its
    // sibling past a green test run. That is precisely what happened here: the
    // fleet path was fixed in 2.2.0 and this one was not looked at.
    streamOllamaPull(model, {
        onProgress: ({ percent, completedBytes, totalBytes, transferred, status }) => {
            if (!_activePull) return;
            Object.assign(_activePull, { percent, completedBytes, totalBytes, transferred });
            // The wizard renders a log tail, so progress is still expressed as a
            // line — but built from measured bytes rather than scraped from CLI
            // output carrying carriage returns and ANSI escapes.
            const line = transferred ? `${status} — ${transferred} (${percent}%)` : status;
            if (line && _activePull.logs[_activePull.logs.length - 1] !== line) {
                _activePull.logs.push(line);
            }
        },
        onDone: ({ ok, error }) => {
            if (!_activePull) return;
            _activePull.running = false;
            _activePull.complete = true;
            _activePull.error = ok ? null : error;
            if (ok) _activePull.percent = 100;
        },
    });

    res.json({ started: true, model });
});

app.get('/api/setup/pull-status', (req, res) => {
    if (!_activePull)
        return res.json({ running: false, complete: false, logs: [], error: null, model: null });
    // Return only the last 8 log lines to keep payloads small
    const recentLogs = _activePull.logs.slice(-8).filter((l) => l);
    res.json({
        model: _activePull.model,
        running: _activePull.running,
        complete: _activePull.complete,
        error: _activePull.error,
        logs: recentLogs,
    });
});

app.post('/api/setup/complete', async (req, res) => {
    try {
        const { geminiKey, fleet, operatorName, cloudModel: selectedModel } = req.body;

        // Set key in process.env immediately — this session may still
        // be alive for 1.5s after the relaunch call, and SOTA queries
        // the live process.env rather than re-reading the vault .env.
        if (geminiKey && geminiKey.trim()) {
            process.env.GEMINI_API_KEY = geminiKey.trim();
            process.env.CLOUD_API_KEY = geminiKey.trim();
        }

        // Write agent config — branding is enterprise-fixed
        const agentConfig = {
            agentName: 'CAIRN Trust Fabric',
            // Addressing someone by a job title is worse than not addressing them
            // at all — it signals a template. Fall back to their OS username
            // rather than a placeholder if they skip the field.
            ownerName: (operatorName || '').trim() || (os.userInfo?.().username ?? 'Operator'),
            onboardingComplete: true,
            onboardedAt: new Date().toISOString(),
        };
        await fs.writeFile(
            path.join(VAULT_DIR, 'agent_config.json'),
            JSON.stringify(agentConfig, null, 2),
            'utf8',
        );

        // Write fleet config with benchmark stubs so setup completes without triggering a full re-benchmark on boot.
        //
        // Written UNCONDITIONALLY. This was previously guarded by `if (fleet)`, which
        // meant a request without a fleet wrote agent_config.json, returned
        // `{success:true}`, and left fleet_config.json absent. Boot then calls
        // isAppConfigured(), which requires BOTH files, finds one missing, and shows
        // the wizard again — the setup loop. Half-written state that reports success
        // is worse than a clean failure, because nothing surfaces the cause.
        const fleetList = Array.isArray(fleet) && fleet.length ? fleet : null;
        const fleetConfig = {};
        if (fleetList) {
            fleetList.forEach((f) => {
                if (!f || !f.role || !f.model) return;
                fleetConfig[f.role] = {
                    model: f.model,
                    benchmarks: { tps: 25.0, total: 1, passed: 1 },
                };
            });
        }
        if (Object.keys(fleetConfig).length === 0) {
            // No usable fleet was supplied. Fall back to the baseline model, which is
            // guaranteed present, rather than writing an empty file that would leave
            // every pillar unrouted.
            for (const role of ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible']) {
                fleetConfig[role] = {
                    model: BASELINE_MODEL,
                    benchmarks: { tps: 25.0, total: 1, passed: 1 },
                };
            }
            console.warn(
                `[SETUP] No fleet supplied by the wizard — falling back to baseline '${BASELINE_MODEL}' for all roles so onboarding can complete.`,
            );
        }
        await fs.writeFile(
            path.join(VAULT_DIR, 'fleet_config.json'),
            JSON.stringify(fleetConfig, null, 2),
            'utf8',
        );

        // Persist the cloud API key — awaited before responding so a fast relaunch
        // does not race the write.
        //
        // The result is CHECKED. A key can be typed, validated against Google, and
        // still fail to reach the encrypted store; before this, that produced a
        // completed setup, a working-looking app, and no cloud routing, with the
        // only clue buried in a console line the user never sees. Reporting it here
        // is the difference between a five-minute fix and an afternoon.
        let keyWarning = null;
        if (geminiKey && geminiKey.trim()) {
            // The wizard's live selection wins. It was chosen from what THIS key can
            // actually reach and confirmed with a real request, which the shipped
            // constant cannot be — that constant is only a last resort for the
            // offline and skip-key paths.
            const written = await updateCloudSettings(
                'gemini',
                geminiKey.trim(),
                selectedModel || CLOUD_MODEL || DEFAULT_CLOUD_MODEL,
            );
            if (written && written.ok === false) {
                const detail = (written.failed || []).map((f) => `${f.key}: ${f.reason}`).join('; ');
                keyWarning =
                    `Your API key could not be saved to the encrypted store (${detail}). ` +
                    `Setup is otherwise complete and CAIRN will run on local models, but cloud ` +
                    `routing and planning will be unavailable until the key is re-entered under ` +
                    `Settings → Cloud.`;
                console.error(`[SETUP] ${keyWarning}`);
                // Two-argument shim: (actionName: string, payload: object).
                // This was `logAudit({ type: 'SETUP_KEY_NOT_STORED', … })` — a
                // SINGLE object. The shim requires a string first argument, so it
                // did not fire: `decision` fell through to the literal
                // 'System Action', `metadata` to `{}`, and every field the caller
                // passed was discarded. The call succeeded, a record was written,
                // and it contained none of the information it was made with.
                logAudit('SETUP_KEY_NOT_STORED', {
                    category: 'system',
                    rationale: `The cloud API key could not be written to the encrypted store: ${detail}`,
                    detail,
                });
            }
        }

        // Wipe fleet_assessor_state.json so the 7-day SOTA gate is bypassed
        // on first launch after setup — the assessment always runs fresh.
        try {
            await fs.rm(path.join(VAULT_DIR, 'fleet_assessor_state.json'), { force: true });
        } catch {}

        // Re-running guided setup starts the guidance over. The operator has
        // just reconfigured the fleet — possibly on new hardware, possibly with
        // different models — so the starter chips and the outstanding-step
        // prompts come back. Leaving them dismissed would give a freshly
        // configured install the interface of a long-used one, with no way to
        // recover the guidance short of editing a file in the vault.
        //
        // This is the same reasoning as the fleet_assessor_state wipe directly
        // above: setup completing means the previous conclusions are stale.
        try {
            const { resetFirstRunGuidance } = await import('../onboarding/firstRunGuide.js');
            await resetFirstRunGuidance();
        } catch (e) {
            console.warn('[SETUP] Could not reset first-run guidance:', e.message);
        }

        // Verify what boot will actually check, rather than trusting that the writes
        // landed. isAppConfigured() in the desktop main process requires BOTH files,
        // with onboardingComplete true. If this endpoint reports success and that
        // check later disagrees, the user gets an infinite setup loop with no error
        // anywhere — so the two conditions are asserted here, at the only point where
        // the cause is still visible.
        const verification = await verifyOnboardingPersisted();
        if (!verification.ok) {
            console.error(`[SETUP] Onboarding did not persist: ${verification.reason}`);
            return res.status(500).json({
                error: `Setup could not be saved: ${verification.reason}`,
                configured: false,
            });
        }

        // ── FIRST RUN IS A GOVERNED DECISION, AND IT IS NOW RECORDED ────────
        // Setup chooses which model backs each pillar and whether a cloud key
        // exists — the second of which determines what leaves this machine. They
        // are the most consequential decisions in the product's life, and until
        // now they happened entirely outside the tamper-evident ledger. The
        // evidence bundle and verifyChain() cover `decision_ledger`; an auditor
        // asking "when was cloud routing enabled" had nothing to read.
        //
        // The key itself is NEVER recorded — only whether one is present, which
        // is the fact that matters for egress and the only one an auditor needs.
        const cloudEnabled = Boolean(geminiKey && geminiKey.trim());
        try {
            const { appendDecision } = await import('../trust/ledgerStore.js');
            appendDecision({
                actor: agentConfig.ownerName,
                decision: 'SETUP_COMPLETE',
                outcome: 'EXECUTED',
                reasoning:
                    `First-run setup completed. ${Object.keys(fleetConfig).length} pillar role(s) assigned. ` +
                    `Cloud routing ${cloudEnabled ? 'ENABLED' : 'not configured'}${keyWarning ? ' (key could not be stored)' : ''}.`,
                payload: {
                    setup: {
                        pillars: Object.fromEntries(
                            Object.entries(fleetConfig).map(([role, v]) => [role, v.model]),
                        ),
                        fleetSuppliedByWizard: Boolean(fleetList),
                        cloudRoutingEnabled: cloudEnabled,
                        cloudProvider: cloudEnabled ? 'gemini' : null,
                        cloudModel: cloudEnabled ? selectedModel || CLOUD_MODEL || DEFAULT_CLOUD_MODEL : null,
                        cloudKeyStored: cloudEnabled ? !keyWarning : null,
                        operatorNameSet: Boolean((operatorName || '').trim()),
                    },
                },
            });
        } catch (e) {
            // A ledger failure must not fail a completed setup — the writes have
            // already landed and verified. Recorded loudly instead, because a
            // setup that is not in the ledger is a gap an auditor should see
            // named rather than infer from an absence.
            console.error('[SETUP] Could not record setup in the decision ledger:', e.message);
        }

        logAudit('SETUP_COMPLETE', {
            category: 'system',
            rationale: `First-run setup completed for ${agentConfig.ownerName}. Cloud routing ${cloudEnabled ? 'enabled' : 'not configured'}.`,
            pillars: Object.keys(fleetConfig),
            cloudRoutingEnabled: cloudEnabled,
        });
        // keyWarning is surfaced rather than swallowed: setup DID complete, so this
        // is a warning and not a failure, but the operator needs to know before
        // they wonder why every reply is coming from a 1B local model.
        res.json({ success: true, configured: true, keyWarning });
    } catch (e) {
        res.status(500).json({ error: e.message, configured: false });
    }
});

/**
 * Re-read the two files boot depends on and confirm they say what boot needs.
 * Deliberately reads from disk rather than reusing the in-memory objects — the
 * question is whether the WRITE succeeded, and an in-memory check cannot answer it.
 */
async function verifyOnboardingPersisted() {
    try {
        const cfg = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'agent_config.json'), 'utf8'));
        if (!cfg.onboardingComplete) {
            return { ok: false, reason: 'agent_config.json was written without onboardingComplete.' };
        }
    } catch (e) {
        return { ok: false, reason: `agent_config.json is not readable (${e.message}).` };
    }
    try {
        const fleetCfg = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'fleet_config.json'), 'utf8'));
        if (!fleetCfg || Object.keys(fleetCfg).length === 0) {
            return { ok: false, reason: 'fleet_config.json is empty, so no pillar has a model.' };
        }
    } catch (e) {
        return { ok: false, reason: `fleet_config.json is not readable (${e.message}).` };
    }
    return { ok: true, reason: null };
}

/**
 * Lets the wizard ask whether onboarding is genuinely complete before it offers to
 * relaunch. Without this the UI can only report what it *believes* happened.
 */
app.get('/api/setup/status', async (req, res) => {
    const v = await verifyOnboardingPersisted();
    res.json({ configured: v.ok, reason: v.reason });
});

app.post('/api/setup/relaunch', (req, res) => {
    res.json({ relaunching: true });
    // 1500ms gives writeEnvToVault() (multiple async fs ops) time to settle
    // before the process exits. 800ms was too tight on slower disks.
    setTimeout(() => process.emit('jarvis-relaunch'), 1500);
});

// ─────────────────────────────────────────────────────────────────────────────

// The session-token middleware that stood here has MOVED UP, to just before the
// setup wizard routes — see the API GUARD block for why, and for the cross-site
// check that now travels with it. It is not duplicated here: two copies of an
// authorisation rule is the drift pattern this codebase keeps finding, and an
// auth check is the worst possible place for the second copy to disagree.
//
// `/openai/` remains covered. It is an inference endpoint, and leaving it
// outside the only auth check in the process would make it reachable from the
// network without a token the moment the port is exposed.

import { defaultConnectorManager } from '../trust/connectorManager.js';
import { Orchestrator, invalidateVaultContextCache } from '../orchestrator/index.js';
import { addRagMemory } from '../memory/rag.js';
import { getCoreMemory, startSleepCycle } from '../memory/index.js';
import { toolRegistry, getWhitelist } from '../gateway/toolRegistry.js';
import {
    describeMcpServers,
    saveMcpServer,
    deleteMcpServer,
    setMcpServerSecret,
} from '../gateway/mcp/mcpConfig.js';
import { resolveApproval } from '../api/approvals.js';
import {
    CLOUD_PROVIDER,
    CLOUD_API_KEY,
    updateCloudSettings,
    CLOUD_MODEL,
    updateSmtpSettings,
    SMTP_HOST,
    SMTP_PORT,
    SMTP_USER,
    SMTP_PASS,
    SMTP_FROM,
} from '../../config/index.js';
import {
    listDaemons,
    killDaemon,
    killAllDaemons,
    startDaemon,
    setDaemonBroadcaster,
    initPersistentDaemons,
    purgeDaemonsForScript,
} from '../daemon/manager.js';
import {
    refreshModels,
    applyFleetState,
    effectiveModelRegistry,
    getBestModelForCapability,
    preWarmModels,
    runLocalModel,
    initOutcomeRouting,
    getRoutingReport,
    getLastOllamaFailure,
    getFleetConfig,
} from '../fleet/index.js';
import { getSessionTrace, logAudit } from '../utils/audit.js';
import { runCapabilityBenchmark } from '../fleet/benchmark.js';
import { OLLAMA_URL } from '../../config/index.js';

import {
    METRICS,
    MODEL_REGISTRY,
    modelWarmth,
    COLD_THRESHOLD_MS,
    loadMetrics,
    systemHardwareProfile,
} from '../../config/index.js';
import { getPcDiagnostics, checkPrerequisites } from '../hardware/system.js';
import { generateSpeechBuffer, initTTS } from '../voice/tts.js';
import { bootstrapScheduler } from '../../tools/scheduler.js';
import { initEventHandlers } from '../events/eventBus.js';
import {
    initProactiveDaemon,
    initLedgerVerification,
    initEvidenceStalenessWatch,
} from '../daemon/proactive.js';
import { openCoverage, closeCoverage, coverageSummary } from '../trust/ledgerCoverage.js';
import { reasonerRouter } from './reasonerRouter.js';
import { licensingRouter } from './licensingRouter.js';

app.use('/api/v2', reasonerRouter);
app.use('/api/licensing', licensingRouter);

// Give daemon manager access to broadcast events
setDaemonBroadcaster((msgObj) => {
    wss.clients.forEach((c) => {
        if (c.readyState === 1) {
            c.send(JSON.stringify(msgObj));
        }
    });
});

// The scheduler fires on a cron timer with no request context, so it has no other
// way to reach the UI. This is an ADDITIONAL surface for alerts, never the primary
// one: the operator will not have the window open, which is the whole reason
// alerts also go to a Windows notification and to vault/alerts.log.
global.__cairnBroadcast = (msgObj) => {
    if (!global.wss) return;
    global.wss.clients.forEach((c) => {
        if (c.readyState === 1) c.send(JSON.stringify(msgObj));
    });
};

const orchestrator = new Orchestrator();

// ── CONVERSATION PERSISTENCE ──────────────────────────────────────────────────
const CONV_DIR = path.join(VAULT_DIR, 'conversations');

async function ensureConvDir() {
    await fs.mkdir(CONV_DIR, { recursive: true });
}

function newConversationId() {
    return `conv_${Date.now()}`;
}

async function saveConversation(conv) {
    await ensureConvDir();
    await fs.writeFile(path.join(CONV_DIR, `${conv.id}.json`), JSON.stringify(conv, null, 2), 'utf8');
}

async function loadConversation(id) {
    try {
        const raw = await fs.readFile(path.join(CONV_DIR, `${id}.json`), 'utf8');
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

async function listConversations() {
    await ensureConvDir();
    const files = await fs.readdir(CONV_DIR);
    const convs = [];
    for (const f of files.filter((f) => f.endsWith('.json')).reverse()) {
        try {
            const raw = await fs.readFile(path.join(CONV_DIR, f), 'utf8');
            const { id, title, createdAt, messages } = JSON.parse(raw);
            if (Array.isArray(messages) && messages.length > 0) {
                convs.push({ id, title, createdAt, messageCount: messages.length });
            }
        } catch {}
    }
    return convs;
}

// Active conversation state
let activeConversation = null;

async function getOrCreateConversation() {
    if (!activeConversation) {
        activeConversation = {
            id: newConversationId(),
            title: 'New Conversation',
            createdAt: new Date().toISOString(),
            messages: [],
        };
    }
    return activeConversation;
}
// ─────────────────────────────────────────────────────────────────────────────

// Minimal API for UI testing
app.get('/api/config', (req, res) => {
    res.json({ agentName: AGENT_NAME });
});

// ── ATLAS CONNECTORS & ONBOARDING API ──
app.get(['/api/connectors', '/api/v2/connectors'], async (req, res) => {
    try {
        const list = await defaultConnectorManager.listConnectors();
        res.json({ connectors: list });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post(['/api/connectors', '/api/v2/connectors'], async (req, res) => {
    try {
        const connector = await defaultConnectorManager.upsertConnector(req.body);
        res.json(connector);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.delete(['/api/connectors/:id', '/api/v2/connectors/:id'], async (req, res) => {
    try {
        const deleted = await defaultConnectorManager.deleteConnector(req.params.id);
        res.json({ success: deleted });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post(['/api/connectors/:id/test', '/api/v2/connectors/:id/test'], async (req, res) => {
    try {
        const result = await defaultConnectorManager.testConnection(req.params.id);
        res.json(result);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.post(['/api/connectors/:id/sync', '/api/v2/connectors/:id/sync'], async (req, res) => {
    try {
        const result = await defaultConnectorManager.syncConnectorEvidence(req.params.id);
        res.json(result);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.post(['/api/connectors/discover', '/api/v2/connectors/discover'], async (req, res) => {
    try {
        const discovered = await defaultConnectorManager.discoverEndpoints();
        res.json({ discovered });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/onboarding/status', async (req, res) => {
    try {
        const configPath = path.join(VAULT_DIR, 'agent_config.json');
        let completed = false;
        try {
            const raw = await fs.readFile(configPath, 'utf8');
            const parsed = JSON.parse(raw);
            completed = Boolean(parsed.onboardingComplete);
        } catch {
            completed = false;
        }

        // Check API key availability
        const hasApiKey = Boolean(
            (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) ||
            (process.env.CLOUD_API_KEY && process.env.CLOUD_API_KEY.trim()),
        );

        // Check Ollama availability and installed models
        let ollamaReady = false;
        let installedModels = [];
        try {
            const ollamaRes = await fetch(`${process.env.OLLAMA_URL || 'http://localhost:11434'}/api/tags`, {
                signal: AbortSignal.timeout(2000),
            });
            if (ollamaRes.ok) {
                const data = await ollamaRes.json();
                installedModels = (data.models || []).map((m) => m.name);
                ollamaReady = true;
            }
        } catch {
            ollamaReady = false;
        }

        res.json({ completed, hasApiKey, ollamaReady, installedModels });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/onboarding/complete', async (req, res) => {
    try {
        const configPath = path.join(VAULT_DIR, 'agent_config.json');
        let existing = {};
        try {
            const raw = await fs.readFile(configPath, 'utf8');
            existing = JSON.parse(raw);
        } catch {
            existing = {};
        }
        existing.onboardingComplete = true;
        existing.onboardedAt = new Date().toISOString();
        await fs.mkdir(VAULT_DIR, { recursive: true });
        await fs.writeFile(configPath, JSON.stringify(existing, null, 2), 'utf8');
        res.json({ success: true, onboardingComplete: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── CONFIG STATUS (for onboarding prereq checks) ──────────────────────────────
app.get('/api/system/config-status', async (req, res) => {
    try {
        const hasApiKey = Boolean(
            (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) ||
            (process.env.CLOUD_API_KEY && process.env.CLOUD_API_KEY.trim()),
        );

        let ollamaReady = false;
        let installedModels = [];
        try {
            const ollamaRes = await fetch(`${process.env.OLLAMA_URL || 'http://localhost:11434'}/api/tags`, {
                signal: AbortSignal.timeout(2000),
            });
            if (ollamaRes.ok) {
                const data = await ollamaRes.json();
                installedModels = (data.models || []).map((m) => m.name);
                ollamaReady = true;
            }
        } catch {
            ollamaReady = false;
        }

        res.json({ hasApiKey, ollamaReady, installedModels });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── API KEY UPDATE (from onboarding wizard) ───────────────────────────────────
app.post('/api/system/set-api-key', async (req, res) => {
    try {
        const { geminiApiKey } = req.body;
        if (!geminiApiKey || typeof geminiApiKey !== 'string') {
            return res.status(400).json({ error: 'geminiApiKey is required' });
        }

        // Persist to vault .env
        const vaultDir = VAULT_DIR;
        const envPath = path.join(vaultDir, '.env');
        let envContent = '';
        try {
            envContent = await fs.readFile(envPath, 'utf8');
        } catch {
            /* new file */
        }
        // Remove any existing GEMINI_API_KEY line
        // The setup wizard is the path that ALWAYS runs on a fresh install, so a
        // plaintext write here exposed the cloud key on every deployment. Route it
        // through the encrypted store and strip any prior plaintext copy.
        const { setSecret } = await import('../security/secretStore.js');
        await setSecret('GEMINI_API_KEY', geminiApiKey.trim());
        await setSecret('CLOUD_API_KEY', geminiApiKey.trim());

        const lines = envContent
            .split('\n')
            .filter((l) => !l.startsWith('GEMINI_API_KEY=') && !l.startsWith('CLOUD_API_KEY='));
        await fs.mkdir(vaultDir, { recursive: true });
        await fs.writeFile(envPath, lines.join('\n').trim() + '\n', 'utf8');

        // Apply to running process immediately
        process.env.GEMINI_API_KEY = geminiApiKey.trim();

        logAudit('API_KEY_CONFIGURED', { source: 'onboarding_wizard', timestamp: new Date().toISOString() });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── CONVERSATION API ──
app.get('/api/conversations', async (req, res) => {
    res.json(await listConversations());
});

app.get('/api/conversations/active', async (req, res) => {
    const conv = await getOrCreateConversation();
    res.json(conv);
});

app.post('/api/conversations/new', async (req, res) => {
    // Save current conversation before creating a new one
    if (activeConversation && activeConversation.messages.length > 0) {
        await saveConversation(activeConversation);
    }
    const currentMessages =
        activeConversation && activeConversation.messages ? [...activeConversation.messages] : [];
    activeConversation = {
        id: newConversationId(),
        title: 'New Conversation',
        createdAt: new Date().toISOString(),
        messages: currentMessages,
    };
    res.json(activeConversation);
});

app.post('/api/conversations/:id/load', async (req, res) => {
    // Save current conversation first
    if (activeConversation && activeConversation.messages.length > 0) {
        await saveConversation(activeConversation);
    }
    const conv = await loadConversation(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    activeConversation = conv;
    res.json(conv);
});

app.delete('/api/conversations/:id', async (req, res) => {
    try {
        await fs.unlink(path.join(CONV_DIR, `${req.params.id}.json`));
        if (activeConversation?.id === req.params.id) activeConversation = null;
        res.json({ success: true });
    } catch {
        res.status(404).json({ error: 'Not found' });
    }
});

app.post('/api/conversations/clear', async (req, res) => {
    try {
        const { range = '1h', applyToAllConvs = true } = req.body || {};
        const now = Date.now();
        let cutoff = 0;

        if (range === '1h') cutoff = now - 3600 * 1000;
        else if (range === '24h') cutoff = now - 24 * 3600 * 1000;
        else if (range === '7d') cutoff = now - 7 * 24 * 3600 * 1000;
        else if (range === 'all') cutoff = 0;

        let clearedCount = 0;
        const currentConv = await getOrCreateConversation();

        // Clear active conversation messages
        const initialLen = currentConv.messages ? currentConv.messages.length : 0;
        if (cutoff === 0) {
            currentConv.messages = [];
        } else if (currentConv.messages) {
            currentConv.messages = currentConv.messages.filter((m) => {
                const mTime = m.timestamp
                    ? new Date(m.timestamp).getTime()
                    : new Date(currentConv.createdAt || now).getTime();
                return mTime < cutoff;
            });
        }
        clearedCount += initialLen - (currentConv.messages ? currentConv.messages.length : 0);
        await saveConversation(currentConv);

        // Apply across saved conversation files if requested
        if (applyToAllConvs) {
            await ensureConvDir();
            const files = await fs.readdir(CONV_DIR);
            for (const f of files.filter((f) => f.endsWith('.json'))) {
                const filePath = path.join(CONV_DIR, f);
                if (cutoff === 0) {
                    if (f !== `${currentConv.id}.json` || currentConv.messages.length === 0) {
                        try {
                            await fs.unlink(filePath);
                        } catch (e) {}
                    }
                } else {
                    try {
                        const raw = await fs.readFile(filePath, 'utf8');
                        const conv = JSON.parse(raw);
                        if (conv && Array.isArray(conv.messages)) {
                            const before = conv.messages.length;
                            conv.messages = conv.messages.filter((m) => {
                                const mTime = m.timestamp
                                    ? new Date(m.timestamp).getTime()
                                    : new Date(conv.createdAt || now).getTime();
                                return mTime < cutoff;
                            });
                            clearedCount += before - conv.messages.length;
                            if (conv.messages.length === 0 && f !== `${currentConv.id}.json`) {
                                try {
                                    await fs.unlink(filePath);
                                } catch (e) {}
                            } else {
                                await fs.writeFile(filePath, JSON.stringify(conv, null, 2), 'utf8');
                            }
                        }
                    } catch (e) {}
                }
            }
        }

        const updatedList = await listConversations();
        res.json({
            success: true,
            range,
            clearedCount,
            activeConversation: currentConv,
            conversations: updatedList,
        });
    } catch (e) {
        console.error('[API] /api/conversations/clear error:', e);
        res.status(500).json({ error: 'Failed to clear chat: ' + e.message });
    }
});

app.get('/api/audit/:sessionId', async (req, res) => {
    try {
        const trace = await getSessionTrace(req.params.sessionId);
        res.json(trace);
    } catch {
        res.json([]);
    }
});

// ── TOOLS API — all registered tools (native + gateway + vault) ──────────────
app.get('/api/tools', (req, res) => {
    const all = toolRegistry.getAllTools();
    res.json(all);
});

// ── SETTINGS API ──────────────
app.get('/api/settings/cloud', (req, res) => {
    res.json({
        apiKey: CLOUD_API_KEY ? '********' : '',
        cloudProvider: CLOUD_PROVIDER || 'gemini',
        cloudModel: CLOUD_MODEL || DEFAULT_CLOUD_MODEL,
    });
});

/**
 * What actually leaves this machine, derived from the live configuration.
 *
 * This replaced a static line of markup reading "All reasoning stays local. Cloud
 * only sees task descriptions.", which was false whenever a key was configured —
 * that is, by default. See src/trust/privacyPosture.js for the argument.
 *
 * Reads fleet_config directly rather than taking the fleet module's in-memory
 * copy, so a hand-edit or an override written by another route is reflected
 * without a restart. An out-of-date privacy statement is the same defect as a
 * wrong one.
 */
/**
 * The command list, served from the same table that handles them.
 *
 * The `/` menu is generated from this, so the list a user is offered and the
 * list that has handlers cannot drift — which is the defect scriptedCommands.js
 * was written about, where the invitation lived in one file and the routing rule
 * in another.
 */
app.get('/api/commands', async (req, res) => {
    const { SLASH_COMMANDS } = await import('../orchestrator/scriptedCommands.js');
    res.json({
        commands: SLASH_COMMANDS.map((c) => ({
            slash: c.slash,
            summary: c.summary,
            client: c.client || null,
        })),
    });
});

/**
 * Read one section of `cairn_status`.
 *
 * ── WHY THIS IS NOT A GENERIC TOOL RUNNER ───────────────────────────────────
 * The first draft of the Trust & Audit panel called a `/api/tools/run` endpoint
 * that took a tool name and arguments. That is a second execution path around
 * the single governance choke point — precisely what ADR-0001 and handover §3
 * forbid — and it would have let anything that can reach this port run any tool
 * without the approval gate ever being consulted.
 *
 * So: one tool, and only sections that are read-only reports. The allow-list is
 * explicit rather than derived, because a section added later should have to be
 * considered here rather than inherited by default.
 */
const TRUST_SECTIONS = new Set([
    'all',
    'licence',
    'pillars',
    'housekeeping',
    // v3 D2: whether this node's evidence is reaching anywhere. Considered
    // deliberately rather than inherited, as the comment above requires.
    'collection',
    // Usability T1: what this machine is missing, and how to get it.
    'prerequisites',
    'privacy',
    'spend',
    'verification',
    'routing',
    'skills',
    'version',
]);

app.get('/api/trust/status', async (req, res) => {
    const section = String(req.query.section || 'all').toLowerCase();
    if (!TRUST_SECTIONS.has(section)) {
        return res.status(400).json({
            error: `"${section}" is not a readable status section.`,
            sections: [...TRUST_SECTIONS],
        });
    }
    try {
        // ── A READ OF THE AUDIT TRAIL MUST NOT WRITE TO IT ──────────────────
        // This called `toolRegistry.executeTool('cairn_status', ...)`, with the
        // note that the seam stayed correct even though the tool is read-only
        // and auto-approved. The seam was correct and the consequence was not:
        // every call went through the governance gate, which authorises the
        // action and appends a decision to the hash-chained ledger.
        //
        // So opening the Trust & Audit tab wrote to the record the tab was
        // reporting on. Measured 2026-08-21 in the operator's own vaults:
        // **7 of 40 ledger records in the installed vault — 17.5% — were the
        // operator opening the audit tab**, and the "Ledger records" figure
        // visibly incremented while being read (39 and 40 on one screen).
        //
        // The gate governs what the AGENT does, and `cairn_status` invoked by
        // the model still goes through it unchanged. A person opening a tab is
        // not an agent action, and routing it through the gate could never have
        // produced a prompt or a denial — it produced a ledger row and an
        // inflated count. `/api/trust/activity` below already reads its data
        // directly for the same reason.
        const { buildStatusReport } = await import('../onboarding/statusReport.js');
        const output = await buildStatusReport(section);
        res.json({ ok: true, section, output: String(output) });
    } catch (e) {
        res.status(500).json({ ok: false, section, error: e.message });
    }
});

/**
 * What the governance gate has actually done, counted from the ledger.
 *
 * ── WHY THIS IS NOT A COMPLIANCE SCORE ──────────────────────────────────────
 * A single score is the obvious thing to build and the wrong thing to build. It
 * aggregates quantities that are not commensurable, it has no denominator that
 * means anything, and the number moves for reasons that have nothing to do with
 * whether the system is behaving — a quiet week and a well-governed week look
 * identical. That is the "policy interception rate" objection and, before it,
 * the `0.5 t/s` one: a figure in the grammar of a measurement, measuring
 * something else.
 *
 * What a regulated buyer actually asks for is evidence against specific
 * controls, so these are counts of recorded facts with the categories intact:
 * how much was refused and how much permitted, how the risk assessment graded
 * the work, and what proportion needed execute rather than read. Nothing here is
 * normalised, weighted or scored.
 *
 * Aggregated in SQL rather than by parsing every payload in JS, so it stays
 * cheap as the ledger grows — the same concern ADR-0020 addressed for
 * verification.
 */
/**
 * Who owns this vault, and is that who is using it? ADR-0021 §4.
 *
 * Read-only and outside the gate, for the reason `/api/trust/status` records: a
 * person opening a panel is not an agent action, and routing it through the gate
 * would write a ledger row for every read of the record it is reporting on.
 */
/**
 * What does the `actor` on this ledger's records mean? ADR-0021 §5.
 *
 * The question an auditor asks first and nobody could answer before 2.6.0: how
 * much of this history predates the identity model? The `actor` column is inside
 * the hash chain and is never rewritten, so its meaning is versioned instead —
 * `payload.cairnBuild`, which every record already carried.
 */
/**
 * Where inference can run, whether it is there, and what it holds. ADR-0022.
 *
 * Probing is the point rather than a detail: an endpoint list without health is
 * a list of places inference MIGHT go, and an operator choosing between them
 * needs to know which one would actually answer. The model inventory travels
 * with it because a reachable endpoint that lacks the assigned model is
 * reachable and useless.
 */
app.get('/api/inference/endpoints', async (req, res) => {
    try {
        const { loadInferenceEndpoints, probeAllEndpoints, describeInferencePlacement } =
            await import('../fleet/inferenceEndpoint.js');
        const { PILLARS, PINNED_LOCAL } = await import('../fleet/pillarBacking.js');
        const reg = loadInferenceEndpoints({ force: req.query.force === 'true' });
        const health =
            req.query.probe === 'false' ? [] : await probeAllEndpoints({ force: req.query.force === 'true' });
        const byId = Object.fromEntries(health.map((h) => [h.id, h]));

        res.json({
            ok: true,
            state: reg.state,
            reason: reg.reason,
            defaultId: reg.defaultId,
            pillars: reg.pillars || {},
            // Entries the registry could not use, surfaced rather than dropped —
            // an operator who declared an endpoint and cannot see it needs the
            // reason, not an absence.
            rejected: reg.rejected || [],
            endpoints: reg.endpoints.map((e) => ({ ...e, health: byId[e.id] ?? null })),
            placement: describeInferencePlacement(),
            // The UI must not have to know which pillars are pinned, or invent a
            // reason for the ones that are.
            pinnedLocal: PINNED_LOCAL,
            allPillars: PILLARS,
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/**
 * Re-probe one endpoint, or all of them, ignoring the cache.
 *
 * A separate route from the listing because "is it back yet" is a question an
 * operator asks repeatedly and a listing is not the place to make them pay for
 * a full refresh.
 */
/**
 * Sweep the local subnets for hosts answering Ollama. ADR-0022 §7.
 *
 * Returns CANDIDATES. It never adds an endpoint: finding a host that speaks
 * Ollama says nothing about whether the operator controls it or intends
 * inference to go there, and auto-adopting would take the boundary decision away
 * from the person ADR-0022 gives it to.
 *
 * POST rather than GET because it is an action with outbound side effects, not a
 * read — and it runs only when a person presses the button.
 */
app.post('/api/inference/discover', async (req, res) => {
    try {
        const { discoverEndpoints } = await import('../fleet/inferenceEndpoint.js');
        const out = await discoverEndpoints({
            port: Number(req.body?.port) || 11434,
            subnets: Array.isArray(req.body?.subnets) && req.body.subnets.length ? req.body.subnets : null,
        });
        res.json({ ok: true, ...out });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/**
 * Check one address the operator typed, before it becomes an endpoint.
 *
 * A typo caught here is a message; the same typo caught after saving is a
 * permanently unreachable entry in the registry.
 */
app.post('/api/inference/verify', async (req, res) => {
    try {
        const { verifyCandidate } = await import('../fleet/inferenceEndpoint.js');
        if (!req.body?.url) return res.status(400).json({ ok: false, error: 'Supply a `url`.' });
        // The key is accepted for the CHECK only and is never written anywhere by
        // this route: verifying a credential and storing one are different acts,
        // and an operator testing a key should not thereby have saved it.
        res.json(await verifyCandidate(req.body.url, { apiKey: req.body.apiKey || null }));
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/inference/probe', async (req, res) => {
    try {
        const { probeEndpoint, probeAllEndpoints } = await import('../fleet/inferenceEndpoint.js');
        const id = req.body?.id || null;
        const result = id
            ? [await probeEndpoint(id, { force: true })]
            : await probeAllEndpoints({ force: true });
        res.json({ ok: true, probed: result });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/**
 * Write the endpoint registry.
 *
 * ── WHY THIS VALIDATES BY RELOADING RATHER THAN BY CHECKING ─────────────────
 *
 * It writes, reloads through the real parser, and reports what that parser made
 * of it. A second validator here would be a second implementation of the same
 * rules, and this codebase has the scar: two copies of one decision drift, and
 * the wrong one is on the path someone reads. If the parser rejects an entry the
 * operator sees exactly the message the loader produced.
 *
 * A registry that ends up unusable is REVERTED. Leaving a node unable to reach
 * any endpoint because a form was submitted with a typo is not a configuration
 * change, it is an outage.
 */
app.post('/api/inference/endpoints', async (req, res) => {
    try {
        const fsp = await import('fs/promises');
        const pathMod = await import('path');
        const { VAULT_DIR } = await import('../../config/index.js');
        const { loadInferenceEndpoints, clearInferenceEndpointCache, clearEndpointProbes } =
            await import('../fleet/inferenceEndpoint.js');
        const { withFileLock } = await import('../utils/fileLock.js');

        const body = req.body || {};
        if (!Array.isArray(body.endpoints)) {
            return res.status(400).json({ ok: false, error: 'Supply an `endpoints` array.' });
        }

        const target = pathMod.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'inferenceEndpoints.json');

        // ── LOCKED: READ-THEN-WRITE-THEN-MAYBE-REVERT, AS ONE STEP ──────────
        //
        // Found live, in this very working tree: two Node processes against the
        // same vault (an operator's own running instance, and a second opened to
        // verify a change) with nothing serialising this route's write against
        // itself. Without the lock, one request's revert can land after a
        // second request's good write and silently erase it — see
        // src/utils/fileLock.js for the exact interleaving and what this does
        // and does not close.
        const result = await withFileLock(target, async () => {
            let previous = null;
            try {
                previous = await fsp.readFile(target, 'utf8');
            } catch {
                /* no registry yet — reverting means removing the file */
            }

            const next = {
                _note: 'Written by CAIRN. Declares where inference may run. See docs/adr/ADR-0022.',
                endpoints: body.endpoints,
                default: body.default ?? 'local',
                pillars: body.pillars ?? {},
            };
            await fsp.writeFile(target, JSON.stringify(next, null, 2), 'utf8');
            clearInferenceEndpointCache();
            clearEndpointProbes();

            const reg = loadInferenceEndpoints({ force: true });
            if (reg.state === 'INVALID') {
                if (previous === null) await fsp.rm(target, { force: true });
                else await fsp.writeFile(target, previous, 'utf8');
                clearInferenceEndpointCache();
                return {
                    ok: false,
                    status: 400,
                    body: { ok: false, error: reg.reason, rejected: reg.rejected, reverted: true },
                };
            }

            return {
                ok: true,
                status: 200,
                body: {
                    ok: true,
                    state: reg.state,
                    reason: reg.reason,
                    defaultId: reg.defaultId,
                    pillars: reg.pillars,
                    // Accepted overall, and these entries still were not. Both are
                    // true and the operator needs both.
                    rejected: reg.rejected,
                },
            };
        });

        res.status(result.status).json(result.body);
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/trust/actor-eras', async (req, res) => {
    try {
        const { listDecisions, initLedger } = await import('../trust/ledgerStore.js');
        const { summariseActorEras, describeActor } = await import('../trust/actorEra.js');
        initLedger();
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 500, 1), 1000);
        const records = listDecisions({ limit });
        res.json({
            ok: true,
            ...summariseActorEras(records),
            // A sample rather than the whole window: the summary is the answer, and
            // returning every record would make this an export wearing a summary's
            // clothes.
            examples: records.slice(0, 5).map((r) => ({ id: r.id, ...describeActor(r) })),
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/trust/vault-owner', async (req, res) => {
    try {
        const { resolveIdentity } = await import('../trust/governanceGate.js');
        const { describeVaultOwnership } = await import('../trust/vaultOwner.js');
        const identity = await resolveIdentity();
        const ownership = describeVaultOwnership(identity);
        res.json({
            ok: true,
            ...ownership,
            openedBy: identity.username,
            // Stated beside the answer rather than left to be inferred. Anyone who
            // can write the vault can rewrite the record, so presenting this as a
            // control would be the over-claim ADR-0021 exists to prevent.
            enforcement:
                'This is attribution, not access control. CAIRN does not refuse a vault owned by ' +
                'another principal, and cannot: the record lives in the directory it describes.',
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/**
 * ADR-0019 §5 — what this ledger can and cannot speak for.
 *
 * Deliberately a separate endpoint from `/api/trust/activity`. Activity counts
 * what happened; this reports the intervals in which CAIRN would not have seen
 * anything happen. Folding a coverage figure into an activity summary would let
 * a reader take the counts as a complete picture, which is the confusion the gap
 * marker exists to remove.
 */
/**
 * ── SSO LOGIN (v3 B4) ────────────────────────────────────────────────────────
 *
 * Binds a VERIFIED identity-provider principal to a session, so that from here on
 * `authorizeAction` attributes this session's actions to the person rather than to
 * the account the server process runs as.
 *
 * CAIRN does not acquire the token. The client obtains it from the provider — the
 * redirect, PKCE and refresh are the host application's business — and presents
 * it here. Building half an authorisation flow inside the gate would be a second
 * way in, which ADR-0019 warns about.
 *
 * The refusal is deliberately specific. "Login failed" sends an operator to check
 * their password; `AUDIENCE_MISMATCH` tells them the token was minted for a
 * different application, which is the thing that is actually wrong.
 */
app.post('/api/auth/sso/login', async (req, res) => {
    try {
        const { token, sessionId } = req.body || {};
        if (!sessionId) return res.status(400).json({ ok: false, error: 'A login requires a sessionId.' });

        const { loadSsoConfig } = await import('../trust/ssoConfig.js');
        const config = await loadSsoConfig();
        if (!config.enabled) {
            return res.status(409).json({
                ok: false,
                code: 'SSO_DISABLED',
                error:
                    config.reason ||
                    'SSO is not configured on this node. Copy examples/sso.example.json to vault/sso.json.',
            });
        }

        const { bindSession, unbindSession } = await import('../trust/ssoSession.js');
        const result = bindSession(sessionId, token, config);
        if (!result.ok) {
            // 401 for a token this node will not accept; the code says which check
            // refused it. Never 500 — a refused login is a working system.
            return res.status(401).json({ ok: false, code: result.code, error: result.reason });
        }

        // ── THE SEAT (v3 B2) ────────────────────────────────────────────────
        //
        // AFTER verification, deliberately. A licence limit must never be able to
        // admit somebody whose token does not check out, and running the seat
        // question first would make the two refusals reorderable — which is how a
        // limit becomes an authentication bypass. The binding is undone if the
        // seat is refused, so a refused login leaves nothing behind.
        //
        // A refusal here is 402, not 401 or 403: nothing is wrong with the
        // credentials and nothing is forbidden to this person. The licence does
        // not cover another one. An operator told "forbidden" goes looking at
        // roles; the code and the reason send them to the licence.
        const { admitPrincipal } = await import('../licensing/seatAdmission.js');
        const seat = await admitPrincipal(result.principal);
        if (!seat.ok) {
            unbindSession(sessionId);
            return res.status(402).json({
                ok: false,
                code: 'SEAT_LIMIT',
                error: seat.decision.reason,
                seatsAllowed: seat.decision.seatsAllowed,
                seatsUsed: seat.decision.seatsUsed,
                graceEndsAt: seat.decision.graceEndsAt,
            });
        }

        res.json({
            ok: true,
            username: result.principal.username,
            role: result.principal.role,
            provider: result.principal.provider,
            expiresAt: result.expiresAt,
            // Stated so a caller cannot present a partial mapping as a full one: a
            // login with no mapped role is a real login that grants no role.
            roleGranted: Boolean(result.principal.role),
            // The seat verdict travels with the successful login too, because the
            // interesting case is the one that succeeded INSIDE a grace window —
            // a client that only reads this on failure never learns the install is
            // over its limit until the day it starts refusing people.
            seat: {
                verdict: seat.decision.verdict,
                seatsAllowed: seat.decision.seatsAllowed,
                seatsUsed: seat.decision.seatsUsed,
                graceEndsAt: seat.decision.graceEndsAt,
            },
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/**
 * Re-read `vault/sso.json` without a restart.
 *
 * The config is cached, deliberately — it is read on the authorisation path. But
 * an operator who has just edited the file and cannot see any effect will assume
 * the file is being ignored, and the next thing they try is usually to disable
 * something. This is the alternative to that, and it reports what the file now
 * says rather than only that it was re-read.
 */
app.post('/api/auth/sso/reload', async (req, res) => {
    try {
        const { clearSsoConfigCache, loadSsoConfig } = await import('../trust/ssoConfig.js');
        clearSsoConfigCache();
        const config = await loadSsoConfig({ force: true });
        res.json({
            ok: true,
            enabled: config.enabled,
            provider: config.provider,
            issuer: config.issuer,
            reason: config.reason,
            // Surfaced, not swallowed. A config that parses but will refuse every
            // login — no keys, for instance — is the case an operator most needs
            // told about, and it is not an error.
            warnings: config.warnings ?? [],
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post('/api/auth/sso/logout', async (req, res) => {
    try {
        const { sessionId } = req.body || {};
        const { unbindSession } = await import('../trust/ssoSession.js');
        res.json({ ok: true, wasBound: unbindSession(sessionId) });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/** Who does this node think this session is, and on what basis? */
app.get('/api/auth/whoami', async (req, res) => {
    try {
        const { resolveIdentity } = await import('../trust/governanceGate.js');
        const { boundSessionCount } = await import('../trust/ssoSession.js');
        const identity = await resolveIdentity({ sessionId: req.query.sessionId || null });
        res.json({
            ok: true,
            username: identity.username,
            // How many people this node currently believes are logged in. On a
            // desktop it is 0 and that is correct; on a hub it is the number the
            // ledger can now tell apart, which is the whole point of §95.
            boundSessions: boundSessionCount(),
            role: identity.role,
            provenance: identity.provenance,
            identityAuthenticated: identity.identityAuthenticated,
            identityBasisChecked: identity.identityBasisChecked,
            // The sentence a reader needs beside the flags, because "authenticated:
            // false" on a working desktop looks like a fault and is not one.
            note: identity.identityAuthenticated
                ? 'An identity provider verified this principal.'
                : 'No identity provider was involved. This principal comes from the operating system and from files the operator governs — which is the honest basis, not a degraded one.',
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/trust/coverage', async (req, res) => {
    try {
        res.json({
            ok: true,
            ...coverageSummary({ from: req.query.from || null, to: req.query.to || null }),
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/**
 * The record itself, across every conversation.
 *
 * Until this existed the console showed the current conversation and a COUNT of
 * the rest, so an install with thousands of records opened on an empty card. The
 * record was complete and nobody could read it without exporting it.
 *
 * Read-only and outside the gate, for the reason `/api/trust/status` gives.
 */
app.get('/api/ledger/records', async (req, res) => {
    try {
        const { browseDecisions } = await import('../trust/ledgerStore.js');
        const { describeEntry } = await import('../trust/describeRecord.js');
        const page = browseDecisions({
            before: req.query.before ?? null,
            limit: req.query.limit,
            show: String(req.query.show || 'all'),
            q: String(req.query.q || '').slice(0, 200),
        });
        res.json({
            ...page,
            records: page.records.map((entry) => ({ position: entry.position, ...describeEntry(entry) })),
        });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

app.get('/api/ledger/records/:id', async (req, res) => {
    try {
        const { getDecision, recordMatchesItsHash } = await import('../trust/ledgerStore.js');
        const record = getDecision(req.params.id);
        if (!record) return res.status(404).json({ error: 'There is no record with that id.' });
        res.json({ record, matchesItsHash: recordMatchesItsHash(record) });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/** What CAIRN Trace has recorded of coding agents that do not run inside CAIRN. */
app.get('/api/agent-traces', async (req, res) => {
    try {
        const { agentTraces } = await import('../trust/agentTraces.js');
        res.json(agentTraces());
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/agent-traces/:session', async (req, res) => {
    try {
        const { agentTraceSession } = await import('../trust/agentTraces.js');
        const found = agentTraceSession(req.params.session);
        if (!found) return res.status(404).json({ error: 'There is no session with that id.' });
        res.json(found);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/trust/activity', async (req, res) => {
    try {
        const { initLedger } = await import('../trust/ledgerStore.js');
        const { getDb } = await import('../memory/db.js');
        initLedger();
        const db = getDb();

        const group = (sql) => {
            try {
                return Object.fromEntries(
                    db
                        .prepare(sql)
                        .all()
                        .map((r) => [r.k, r.n]),
                );
            } catch {
                return null;
            }
        };

        const byOutcome = group('SELECT outcome AS k, COUNT(*) n FROM decision_ledger GROUP BY outcome');
        const byRisk = group(
            `SELECT json_extract(payload,'$.risk') AS k, COUNT(*) n FROM decision_ledger
             WHERE json_valid(payload) AND json_extract(payload,'$.risk') IS NOT NULL GROUP BY k`,
        );
        const byCapability = group(
            `SELECT json_extract(payload,'$.capability') AS k, COUNT(*) n FROM decision_ledger
             WHERE json_valid(payload) AND json_extract(payload,'$.capability') IS NOT NULL GROUP BY k`,
        );

        const sum = (o) => (o ? Object.values(o).reduce((a, b) => a + b, 0) : 0);
        const refused = (byOutcome?.REJECTED || 0) + (byOutcome?.DENIED || 0);

        res.json({
            totalDecisions: sum(byOutcome),
            refused,
            byOutcome,
            byRisk,
            byCapability,
            // Named rather than derived by the client, so every surface agrees on
            // what "high risk" means.
            highRisk: (byRisk?.HIGH || 0) + (byRisk?.CRITICAL || 0),
            // Stated so nobody reads the absence of a score as an oversight.
            note: 'Counts of recorded decisions. Not normalised, weighted or scored.',
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * Which recorded decisions no longer rest on current evidence? (§29 Phase 5)
 *
 * ── THE SHAPE IS THE POINT ──────────────────────────────────────────────────
 * Three populations are returned, never two, and `registryEmpty` travels beside
 * the counts. A surface rendering `stale.length` alone would show "0" on a node
 * where nothing had ever been checked — which is exactly the reassurance this
 * whole mechanism exists to avoid producing.
 *
 * `unassessable` is not an error case. A decision formed before the evidence
 * registry existed is neither stale nor confirmed current, and saying so is the
 * difference between a check and a comfort.
 */
app.get('/api/trust/evidence-staleness', async (req, res) => {
    try {
        const { initLedger } = await import('../trust/ledgerStore.js');
        const { assessStaleness, listEvidence } = await import('../trust/evidenceRegistry.js');
        initLedger();

        const result = assessStaleness({ limit: Number(req.query.limit) || 1000 });

        res.json({
            ...result,
            tracked: listEvidence(),
            // The sentence the card must render when the registry is empty. Kept
            // here rather than in the client so every surface says the same
            // thing, and so a new surface cannot omit it by not knowing.
            note: result.registryEmpty
                ? 'The evidence registry is empty, so nothing was checked. This is the absence of a ' +
                  'result, not a clean one — a decision only becomes checkable once the evidence it ' +
                  'was formed from has been recorded.'
                : 'A stale decision is one whose basis no longer holds. It is not retrospectively ' +
                  'wrong, and nothing here revises it — re-evaluation is an operator decision.',
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── INBOUND MCP GATEWAY ─────────────────────────────────────────────────────
// The surface `bin/cairn-mcp.js` proxies into. It is deliberately thin: every
// call goes through ToolRegistry.executeTool, which is the single chokepoint the
// governance gate, the declared-argument contract, the span and the ledger write
// all hang off. There is no second execution path here and there must never be
// one — the whole security argument is that a tool cannot run without passing
// through that method.
//
// Transport is stdio at the client's end, so this adds no listening socket the
// process did not already have. These routes sit under the existing session-token
// middleware, which allows localhost without a token and requires one otherwise;
// that is exactly the policy a local bridge wants, and no exemption is added.

app.get('/api/mcp/inbound/tools', async (req, res) => {
    try {
        const { hasFeature } = await import('../licensing/licenseManager.js');
        if (!(await hasFeature('gateway.inbound'))) {
            return res.status(403).json({
                error:
                    'The inbound MCP gateway requires the gateway.inbound entitlement. Without it CAIRN ' +
                    'can call out to MCP servers but cannot govern calls coming in.',
            });
        }

        // ── A WRAPPER, NOT A SECOND IMPLEMENTATION (ADR-0019 §1) ─────────
        // Both transports terminate in `inboundHandler.js`. This route translates
        // a query string into its arguments and its result into JSON; it makes no
        // decision of its own, because a decision here would be one the HTTP
        // transport did not take.
        const { listInboundTools } = await import('../gateway/mcp/inboundHandler.js');
        const out = await listInboundTools({
            clientName: req.query.client,
            // A HEADER, and deliberately not `req.query.clientToken`. Accepting
            // it from a URL would keep the hazard alive for any client that
            // still sends it that way, so the acceptance is removed rather than
            // merely deprecated. Adversarial review, 2026-09-04.
            clientToken: req.get('x-cairn-client-token') || null,
        });
        res.status(out.status).json(out.body);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/mcp/inbound/call', async (req, res) => {
    try {
        const { hasFeature } = await import('../licensing/licenseManager.js');
        if (!(await hasFeature('gateway.inbound'))) {
            return res
                .status(403)
                .json({ error: 'The inbound MCP gateway requires the gateway.inbound entitlement.' });
        }

        const { name, args, client: clientName, clientToken, transport, agentChain } = req.body || {};

        // ── A WRAPPER, NOT A SECOND IMPLEMENTATION (ADR-0019 §1) ─────────────
        // The client resolution, the tool allow-list, the rate limit, the egress
        // check and the gate all live in `inboundHandler.js`, once. Writing them
        // again here for the second transport is precisely how the four
        // PowerShell spawn sites happened and how the approval gate acquired the
        // C-4 bypass: each new path had to opt in, and one eventually did not.
        //
        // `agentChain` is a CLAIM (ADR-0019 §7.1), accepted unauthenticated
        // because every term in the effective set is an intersection — naming
        // more agents can only ever REMOVE, so the most permissive thing a caller
        // can do is claim no chain at all.
        const { callInboundTool } = await import('../gateway/mcp/inboundHandler.js');
        const out = await callInboundTool({
            clientName,
            clientToken: clientToken ?? null,
            name,
            args,
            agentChain,
            transport: transport ?? 'stdio',
            broadcast: broadcastToAll,
        });
        res.status(out.status).json(out.body);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * ── MCP OVER HTTP (ADR-0019 §1, v3 C4) ──────────────────────────────────────
 *
 * JSON-RPC 2.0 at `POST /api/mcp`, so a runtime that speaks MCP over a socket can
 * connect by URL instead of spawning `bin/cairn-mcp.js` as a subprocess.
 *
 * ── WHY THIS WAS SEQUENCED LAST, AND WHAT UNBLOCKED IT ──────────────────────
 *
 * The execution plan put C4 after B5 with one sentence: *"stdio inherits the
 * parent process's identity; a loopback bind is not an identity."* A subprocess
 * is spawned BY the host, so the host's configuration is the identity claim. A
 * socket has no such parent — anything on the machine can open it.
 *
 * ADR-0019 §7.2 is what closed that: the client name is proved by a per-client
 * token, so this transport carries exactly the identity stdio does, not a weaker
 * one. Without it this route would have been the second, easier authorisation
 * path the ADR warns becomes the one everybody takes.
 *
 * ── ONE HANDLER, AND THIS ROUTE DECIDES NOTHING ─────────────────────────────
 *
 * Every check lives in `inboundHandler.js` and both transports call it. This is
 * a translation layer: JSON-RPC in, MCP content out. If it ever grows a check of
 * its own, that check does not exist for stdio.
 *
 * ── WHAT IS NOT IMPLEMENTED, STATED RATHER THAN DISCOVERED ──────────────────
 *
 * **No SSE event stream.** MCP's Streamable HTTP permits a plain JSON response
 * and requires `text/event-stream` only when the server pushes — and CAIRN pushes
 * nothing here: a tool call is one request and one result. Opening a stream that
 * never carries an event would be a moving part with no purpose, and the honest
 * shape is to say so rather than ship a stub that looks like streaming.
 *
 * **No session resumption and no `Mcp-Session-Id`.** There is no per-connection
 * state to resume; the client identity is on every call.
 */
app.post('/api/mcp', async (req, res) => {
    const rpc = req.body || {};
    const id = rpc.id ?? null;

    /** A JSON-RPC error, never an HTTP one — ADR-0019 §3's rule at the protocol level. */
    const fail = (code, message) => res.json({ jsonrpc: '2.0', id, error: { code, message } });

    try {
        const { hasFeature } = await import('../licensing/licenseManager.js');
        if (!(await hasFeature('gateway.inbound'))) {
            return fail(-32000, 'The inbound MCP gateway requires the gateway.inbound entitlement.');
        }

        // The identity travels in headers here rather than in the body, because
        // the body is the JSON-RPC envelope and MCP owns its shape. Same values,
        // same resolution, same handler.
        const clientName = req.get('x-cairn-client') || req.query.client || null;
        // No query-string fallback: see the tools route above.
        const clientToken = req.get('x-cairn-client-token') || null;
        const chainHeader = req.get('x-cairn-agent-chain');
        const agentChain = chainHeader
            ? chainHeader
                  .split(',')
                  .map((a) => a.trim())
                  .filter(Boolean)
            : null;

        switch (rpc.method) {
            case 'initialize':
                return res.json({
                    jsonrpc: '2.0',
                    id,
                    result: {
                        protocolVersion: '2024-11-05',
                        capabilities: { tools: {} },
                        serverInfo: { name: 'cairn', version: '1.0.0' },
                    },
                });

            case 'notifications/initialized':
                return res.status(202).end();

            case 'tools/list': {
                const { listInboundTools } = await import('../gateway/mcp/inboundHandler.js');
                const out = await listInboundTools({ clientName, clientToken });
                return res.json({
                    jsonrpc: '2.0',
                    id,
                    result: {
                        tools: (out.body.tools || []).map((t) => ({
                            name: t.name,
                            description: t.description || '',
                            inputSchema: t.parameters || t.inputSchema || { type: 'object', properties: {} },
                        })),
                        // Not part of MCP, and carried anyway: a client that sees
                        // an empty list needs to know whether CAIRN has no tools
                        // or whether it holds none.
                        _meta: { cairn: { client: out.body.client, note: out.body.note } },
                    },
                });
            }

            case 'tools/call': {
                const { callInboundTool } = await import('../gateway/mcp/inboundHandler.js');
                const out = await callInboundTool({
                    clientName,
                    clientToken,
                    name: rpc.params?.name,
                    args: rpc.params?.arguments || {},
                    agentChain,
                    transport: 'http',
                    broadcast: broadcastToAll,
                });

                if (out.status === 403 || out.status === 400) {
                    // A refusal is a RESULT, not a transport error (ADR-0019 §3):
                    // an agent that receives a protocol error learns its request
                    // was malformed, which is a different fact and sends it to
                    // retry the wrong thing.
                    return res.json({
                        jsonrpc: '2.0',
                        id,
                        result: {
                            content: [{ type: 'text', text: out.body.error || 'Refused.' }],
                            isError: true,
                        },
                    });
                }

                const payload = out.body.result;
                const text = typeof payload === 'string' ? payload : JSON.stringify(payload);

                return res.json({
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text }],
                        isError: Boolean(out.body.denied),
                        ...(out.body._meta ? { _meta: out.body._meta } : {}),
                    },
                });
            }

            default:
                return fail(-32601, `Method not found: ${rpc.method}`);
        }
    } catch (e) {
        return fail(-32603, e.message);
    }
});

/**
 * *What breaks if I turn this on?* — replayed against recorded history.
 *
 * ── WHY THE CANDIDATE IS IN THE BODY AND NOT READ FROM THE VAULT ────────────
 * Simulating the policy already in force is a legitimate question, but it must
 * be asked explicitly. A default that quietly simulated the live policy would
 * answer a different question from the one the caller thought they asked.
 *
 * ── AND WHY THE REGISTERS ARE NOT ENTITLEMENT-GATED ─────────────────────────
 * Corporate-policy simulation sits behind `policy.distribution`, beside the
 * distribution engine it belongs to. The protected-target and autonomy
 * simulations do not: both registers ship empty, and this is the thing that
 * makes adopting one safe to try. Putting it behind a licence would make the
 * empty-register problem worse for exactly the operator it exists to help.
 */
app.post('/api/policy/simulate', async (req, res) => {
    try {
        const { simulatePolicy } = await import('../trust/policySimulator.js');
        const { initLedger } = await import('../trust/ledgerStore.js');
        initLedger();

        const candidate = req.body?.candidate ?? null;

        if (candidate?.rules) {
            const { hasFeature } = await import('../licensing/licenseManager.js');
            if (!(await hasFeature('policy.distribution'))) {
                return res.status(403).json({
                    error:
                        'Simulating a corporate policy requires the policy.distribution entitlement. ' +
                        'The protected-target and autonomy simulations are available on every edition — ' +
                        'omit `candidate` to run those.',
                });
            }
        }

        res.json(
            simulatePolicy({
                candidate,
                limit: Number(req.body?.limit) || 1000,
            }),
        );
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * What would adopting this policy DO? Answered before it is adopted.
 *
 * ROADMAP-V3 R6. `/api/policy/simulate` above answers for the policy already in
 * force; on a stock node that is nothing, so it can only ever report that nothing
 * is enforced. This answers for a policy that is NOT installed, which is the
 * question an operator actually has in front of the offer flow.
 *
 * ── THREE WAYS TO ASK ───────────────────────────────────────────────────────
 *   { example: 'protectedTargets' }    preview a worked example this build ships
 *   { register: {...} }                preview an operator's own draft
 *   { samples: [{toolName, args}] }    supply invocations WITH argument values
 *
 * The third matters more than it looks. The ledger records argument NAMES and
 * never VALUES, so a register matching on a hostname or a path cannot be fully
 * evaluated against history. Without samples the answer comes back carrying a
 * caveat and a per-target basis rather than a confident zero.
 *
 * ── NOT ENTITLEMENT-GATED, FOR THE REASON /simulate GIVES ───────────────────
 * Both registers ship empty, and this is the thing that makes adopting one safe
 * to try. Putting it behind a licence would make the empty-register problem worse
 * for exactly the operator it exists to help.
 */
app.post('/api/policy/preview', async (req, res) => {
    try {
        const { previewPolicyBundle } = await import('../trust/policyPreview.js');
        const { initLedger } = await import('../trust/ledgerStore.js');
        initLedger();

        let { register = null, autonomy = null } = req.body || {};
        const { example = null, samples = null, limit } = req.body || {};

        // An example is resolved to its content here rather than by the caller,
        // so a surface cannot preview one thing and adopt another.
        if (example) {
            const { listExampleRegisters } = await import('../onboarding/exampleRegisters.js');
            const listing = await listExampleRegisters();
            const offer = (listing.offers || []).find((o) => o.key === example);

            if (!offer) {
                return res.status(404).json({ error: `No example register named '${example}'.` });
            }
            if (!offer.available || !offer.content) {
                return res.status(409).json({
                    error: `The '${example}' example is not present in this build, so there is nothing to preview.`,
                });
            }
            if (example === 'protectedTargets') register = offer.content;
            if (example === 'autonomyPolicy') autonomy = offer.content;
        }

        if (!register && !autonomy) {
            return res.status(400).json({
                error: 'Supply `register`, `autonomy`, or `example`. There is nothing to preview otherwise.',
            });
        }

        res.json(
            previewPolicyBundle({
                register,
                autonomy,
                samples: Array.isArray(samples) ? samples : null,
                limit: Number(limit) || 500,
            }),
        );
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * The worked examples this build ships for the two operator-declared controls.
 *
 * Returns each example's full content so a surface can show the file BEFORE it
 * is adopted. Asking somebody to accept a governance control they have not read
 * is asking them to trust rather than to decide.
 */
app.get('/api/trust/example-registers', async (req, res) => {
    try {
        const { listExampleRegisters } = await import('../onboarding/exampleRegisters.js');
        res.json(await listExampleRegisters());
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * Copy one example into the vault, on an explicit request.
 *
 * `overwrite` is accepted but never sent by the offer flow: an existing register
 * is the operator's own declaration, and replacing it from a help affordance
 * would discard governance somebody chose. A refusal comes back as 409 with the
 * reason, not as a silent no-op.
 */
app.post('/api/trust/example-registers/:key', async (req, res) => {
    try {
        const { installExampleRegister } = await import('../onboarding/exampleRegisters.js');
        const result = await installExampleRegister(req.params.key, {
            overwrite: req.body?.overwrite === true,
        });

        if (!result.installed) return res.status(409).json(result);

        // The loader caches are dropped by `installExampleRegister` itself, not
        // here. They were dropped here first, and the module did not — so a
        // register installed by anything other than this route was a file on
        // disk that nothing read. One job, one place.

        res.json({
            ...result,
            note:
                'Installed and in force from the next tool call. It is illustrative — edit it to name ' +
                'your own systems, or it declares protection for things that do not exist.',
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/privacy/posture', async (req, res) => {
    try {
        const { derivePrivacyPosture } = await import('../trust/privacyPosture.js');
        let fleetConfig = {};
        try {
            fleetConfig = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'fleet_config.json'), 'utf8'));
        } catch {
            // Absent or unreadable fleet config means no pillar overrides can be
            // established. That is reported as no cloud pillars rather than as an
            // error, because routing egress — the part that does not depend on this
            // file — is still worth stating accurately.
            fleetConfig = {};
        }
        // ADR-0022: where inference RUNS is part of the posture. Without this the
        // panel reports "nothing leaves this machine" while a LAN accelerator
        // answers every turn.
        const { describeInferencePlacement } = await import('../fleet/inferenceEndpoint.js');
        const posture = derivePrivacyPosture({
            cloudKeyPresent: Boolean(CLOUD_API_KEY),
            provider: CLOUD_PROVIDER || 'gemini',
            model: CLOUD_MODEL || DEFAULT_CLOUD_MODEL,
            fleetConfig,
            inference: describeInferencePlacement(),
        });

        // ── WHAT A GENERATED SCRIPT CAN SEE IS A PRIVACY FACT ───────────────
        // Appended here rather than inside derivePrivacyPosture, which is pure and
        // takes only the cloud-routing inputs it is given. This one is a property
        // of the running process, so the route is the place that knows it.
        //
        // `describeChildEnv` was written in the same sitting as the scrub itself
        // and then had nothing rendering it — the exact defect
        // `tests/security_guards_are_wired.test.js` had just been built to catch,
        // committed by the person who built the test. Surfacing it is the fix; the
        // alternative was deleting it, and an operator asking "what can a script
        // CAIRN writes read?" deserves a concrete answer.
        try {
            const { describeChildEnv } = await import('../security/childEnv.js');
            const env = describeChildEnv();
            posture.details = [...(posture.details || []), env.detail];
        } catch {
            // A missing disclosure is not a reason to fail the whole posture. The
            // cloud-routing statement above it is the part that matters most.
        }

        res.json(posture);
    } catch (e) {
        // Never fall back to a reassuring default. A privacy statement that cannot
        // be derived must say so, because the failure direction of a guess here is
        // "we told them nothing leaves" on a machine where things do.
        res.status(500).json({
            error: `The privacy posture could not be established (${e.message}). Treat this as unknown rather than as private.`,
        });
    }
});

app.post('/api/settings/cloud', async (req, res) => {
    const { cloudProvider, apiKey, cloudModel } = req.body;

    // We only strictly require at least one thing to be updated
    if (!cloudProvider && !apiKey && !cloudModel) return res.status(400).json({ error: 'Nothing to update' });

    // Verify BEFORE writing. Enforced here rather than only in the UI so the
    // guarantee holds for any caller — the settings screen is one client, not the
    // boundary. A model that cannot answer generateContent is not a valid setting,
    // and letting it save produces a configuration that looks right and fails on
    // every request.
    if (cloudModel) {
        const check = await verifyCloudModel(
            cloudProvider || CLOUD_PROVIDER || 'gemini',
            apiKey || CLOUD_API_KEY,
            cloudModel,
        );
        if (!check.ok) {
            return res.status(400).json({
                error: check.reason,
                modelRejected: cloudModel,
            });
        }
        if (check.verified === false && check.reason) {
            console.warn(`[SETTINGS] Model '${cloudModel}' saved without confirmation: ${check.reason}`);
        }
    }

    // `result.ok` — not the object itself. These settings writers now return a
    // result rather than a boolean, and an object is always truthy: reading it as
    // one would report every failed save as a success, which is precisely the
    // fault being fixed.
    const result = await updateCloudSettings(cloudProvider, apiKey, cloudModel);
    if (result.ok) {
        orchestrator.invalidateModel();

        wss.clients.forEach((c) => {
            if (c.readyState === 1) {
                c.send(JSON.stringify({ type: 'log', message: 'Cloud API settings updated successfully.' }));
            }
        });

        res.json({ success: true, message: 'Cloud settings updated and applied.' });
    } else {
        const detail = (result.failed || []).map((f) => `${f.key}: ${f.reason}`).join('; ');
        res.status(500).json({
            error: detail
                ? `The key could not be saved to the encrypted store — ${detail}. It has NOT been stored in plaintext, so nothing was saved.`
                : 'Failed to update cloud settings.',
            failed: result.failed || [],
        });
    }
});

app.get('/api/settings/smtp', (req, res) => {
    res.json({
        host: SMTP_HOST || '',
        port: SMTP_PORT || '',
        user: SMTP_USER || '',
        pass: SMTP_PASS || '',
        from: SMTP_FROM || '',
    });
});

app.post('/api/settings/smtp', async (req, res) => {
    const { host, port, user, pass, from } = req.body;

    const result = await updateSmtpSettings(host, port, user, pass, from);
    if (result.ok) {
        wss.clients.forEach((c) => {
            if (c.readyState === 1) {
                c.send(JSON.stringify({ type: 'log', message: 'SMTP settings updated successfully.' }));
            }
        });
        res.json({ success: true, message: 'SMTP settings updated.' });
    } else {
        const detail = (result.failed || []).map((f) => `${f.key}: ${f.reason}`).join('; ');
        res.status(500).json({
            error: detail
                ? `The SMTP password could not be stored — ${detail}.`
                : 'Failed to update SMTP settings.',
        });
    }
});

// ── MCP SERVER SETTINGS (rewritten 2.10.18) ─────────────────────────────────
// Every read and write goes through src/gateway/mcp/mcpConfig.js: a variable's
// value lives in the encrypted store and the file holds a reference. Until
// 2.10.18 GET returned every token verbatim, and POST saved the server's env
// MERGED WITH THIS PROCESS'S ENTIRE ENVIRONMENT, in plain text.
app.get('/api/settings/mcp', async (req, res) => {
    try {
        // Names, command, args, and per variable only "set" / "not set".
        res.json(await describeMcpServers());
    } catch (e) {
        res.status(500).json({ error: 'Could not read MCP servers: ' + e.message });
    }
});

app.post('/api/settings/mcp', async (req, res) => {
    const { name, command, args, env } = req.body;
    if (!name || !command || !args) return res.status(400).json({ error: 'Missing required fields' });

    let parsedArgs = args;
    if (typeof args === 'string') {
        // Very basic argument splitting (not bulletproof for complex quotes, but works for most npx commands)
        parsedArgs =
            args.match(/(?:[^s"']+|"[^"]*"|'[^']*')+/g)?.map((s) => s.replace(/^['"]|['"]$/g, '')) || [];
    }

    let parsedEnv = {};
    if (env) {
        try {
            parsedEnv = typeof env === 'string' ? JSON.parse(env) : env;
        } catch {
            return res.status(400).json({ error: 'Invalid JSON for Environment Variables' });
        }
        if (!parsedEnv || typeof parsedEnv !== 'object' || Array.isArray(parsedEnv)) {
            return res.status(400).json({ error: 'Environment Variables must be a JSON object' });
        }
        // NOT merged with process.env. The server receives the scrubbed
        // environment at spawn (childEnv), plus exactly these.
    }

    try {
        const { stored } = await saveMcpServer(name, { command, args: parsedArgs, env: parsedEnv });
        await toolRegistry.discover();
        res.json({
            success: true,
            message:
                'MCP server added.' +
                (stored.length
                    ? ` ${stored.length} variable(s) stored in the encrypted store, not in the file.`
                    : ''),
        });
    } catch (e) {
        res.status(500).json({ error: 'Failed to update MCP servers: ' + e.message });
    }
});

app.delete('/api/settings/mcp/:name', async (req, res) => {
    try {
        if (await deleteMcpServer(req.params.name)) {
            await toolRegistry.discover();
            res.json({ success: true, message: 'MCP server deleted, with any credentials it held.' });
        } else {
            res.status(404).json({ error: 'Server not found' });
        }
    } catch (e) {
        res.status(500).json({ error: 'Failed to delete MCP server' });
    }
});

/**
 * GET /api/settings/mcp-secret-status
 * Which MCP server variables are set — never a value.
 */
app.get('/api/settings/mcp-secret-status', async (req, res) => {
    try {
        const servers = await describeMcpServers();
        const statuses = {};
        for (const [serverName, server] of Object.entries(servers)) {
            statuses[serverName] = {};
            for (const [key, state] of Object.entries(server.env)) {
                statuses[serverName][key] = { is_set: state === 'set' };
            }
        }
        res.json(statuses);
    } catch {
        res.json({});
    }
});

app.post('/api/audit', async (req, res) => {
    try {
        const { action, connectorId, connectorName, userApproved, timestamp, details } = req.body;
        await logAudit(
            'system_governance',
            'governance',
            action || 'GOVERNANCE_ACTION',
            `User governance action: ${action} for ${connectorName || connectorId || 'system setup'}`,
            {
                connectorId,
                connectorName,
                userApproved,
                details,
                timestamp: timestamp || new Date().toISOString(),
            },
            'COMPASS',
        );
        res.json({ success: true, logged: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/settings/mcp-secret
 * Body: { serverName: string, envKey: string, value: string }
 * Stores the secret in the encrypted store and writes a reference into the named
 * server's env block. Never logs or echoes the value. Returns only { success, is_set }.
 */
app.post('/api/settings/mcp-secret', async (req, res) => {
    const { serverName, envKey, value } = req.body;
    if (!serverName || !envKey || typeof value !== 'string') {
        return res.status(400).json({ error: 'Missing serverName, envKey, or value' });
    }
    if (value.length === 0) {
        return res.status(400).json({ error: 'Token value must not be empty' });
    }
    // Sanity check: reject obviously wrong-looking tokens (e.g. the placeholder text)
    if (value.includes('YOUR_TOKEN') || value.includes('PLACEHOLDER')) {
        return res.status(400).json({ error: 'That looks like a placeholder, not a real token' });
    }

    try {
        if (!(await setMcpServerSecret(serverName, envKey, value))) {
            return res.status(404).json({ error: `Server '${serverName}' not found in mcp_servers.json` });
        }
        // Hot-reload so the new token takes effect immediately without restart
        await toolRegistry.discover();
        // Never log or echo the value
        console.log(`[SECRETS] Stored ${envKey} for MCP server '${serverName}' in the encrypted store.`);
        res.json({ success: true, is_set: true });
    } catch (e) {
        res.status(500).json({ error: 'Failed to save secret: ' + e.message });
    }
});

// ── DAEMON API ──────────────
app.get('/api/daemons', (req, res) => {
    res.json(listDaemons());
});

app.post('/api/daemons/kill', (req, res) => {
    const { id } = req.body;
    if (killDaemon(id)) {
        res.json({ success: true });
    } else {
        res.status(400).json({ error: 'Failed to kill daemon or daemon not found.' });
    }
});

app.get('/api/settings/cloud/models', async (req, res) => {
    const provider = CLOUD_PROVIDER || 'gemini';
    const key = CLOUD_API_KEY;

    // Offline fallback only. The live list below is authoritative whenever a key is
    // present — this exists so the picker is not empty with no network.
    //
    // It previously listed gemini-1.5-flash, which has been withdrawn from
    // generateContent. A fallback list that offers a dead model is worse than an
    // empty one: the user picks it, it saves, and every request 404s. Anything here
    // is a dated assumption by definition, so keep it short and current.
    const defaultModels = {
        gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash'],
        openai: ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo'],
        anthropic: ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-3-5'],
    };
    const fallback = defaultModels[provider] || defaultModels.gemini;

    // `live` tells the UI whether these names were measured against the key or are
    // a shipped guess. The difference matters: a guessed list can contain a model
    // that no longer exists, and the user has no way to tell by looking.
    if (!key || provider !== 'gemini') {
        return res.json({
            models: fallback,
            live: false,
            reason: key ? `Live model listing is only supported for Gemini.` : 'No API key configured yet.',
        });
    }

    try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}`);
        if (!response.ok) throw new Error('API request failed');
        const data = await response.json();

        if (data.models) {
            const useful = data.models
                .filter(
                    (m) =>
                        m.supportedGenerationMethods &&
                        m.supportedGenerationMethods.includes('generateContent'),
                )
                .map((m) => m.name.replace('models/', ''))
                .sort((a, b) => {
                    if (a.includes('pro') && !b.includes('pro')) return -1;
                    if (!a.includes('pro') && b.includes('pro')) return 1;
                    return 0;
                });
            return res.json({ models: useful, live: true, current: CLOUD_MODEL });
        }
        res.json({ models: fallback, live: false, reason: 'The provider returned no model list.' });
    } catch (e) {
        console.error('Failed to query Gemini models:', e.message);
        res.json({ models: fallback, live: false, reason: `Could not reach the provider (${e.message}).` });
    }
});

/**
 * LAYER 2 — prove a model works before it can be saved.
 *
 * Appearing in ListModels is not the same as answering generateContent, which is
 * the call routing actually makes. That gap is exactly what let a dead model sit in
 * the configuration while every diagnostic reported healthy: the key was valid, the
 * model was listed, and nothing exercised the endpoint that mattered.
 *
 * So the save path pings the real endpoint. A model that cannot answer cannot be
 * stored, and the reason is returned rather than discovered later as "the cloud
 * provider could not be reached".
 */
async function verifyCloudModel(provider, key, model) {
    if (!key) return { ok: false, reason: 'No API key is configured.' };
    if (provider && provider !== 'gemini') {
        // Only Gemini has a verification path today. Say so rather than implying
        // the model was checked.
        return { ok: true, verified: false, reason: `Verification is not implemented for ${provider}.` };
    }
    try {
        const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${key}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contents: [{ parts: [{ text: 'ping' }] }] }),
                signal: AbortSignal.timeout(15000),
            },
        );
        if (res.ok) return { ok: true, verified: true, reason: null };

        const body = await res.text().catch(() => '');
        if (
            res.status === 404 ||
            /is not found for API version|not supported for generateContent/i.test(body)
        ) {
            return {
                ok: false,
                verified: true,
                reason: `'${model}' does not exist or no longer supports generateContent. Model names are retired over time; pick a current one from the list.`,
            };
        }
        if (res.status === 401 || res.status === 403) {
            return { ok: false, verified: true, reason: `The API key was rejected (HTTP ${res.status}).` };
        }
        if (res.status === 429) {
            // Quota is not a bad model. Refusing the save here would block a correct
            // configuration for a reason that has nothing to do with it.
            return {
                ok: true,
                verified: false,
                reason: 'Rate limited while verifying, so the model was not confirmed. Saved anyway.',
            };
        }
        return { ok: false, verified: true, reason: `HTTP ${res.status}. ${body.slice(0, 160)}` };
    } catch (e) {
        // Network failure is not evidence against the model.
        return {
            ok: true,
            verified: false,
            reason: `Could not verify (${e.message}). Saved without confirmation.`,
        };
    }
}

/** Check a model without saving it — used by the settings UI on selection. */
app.post('/api/settings/cloud/verify-model', async (req, res) => {
    const { model, provider } = req.body || {};
    if (!model) return res.status(400).json({ error: 'model is required' });
    res.json(await verifyCloudModel(provider || CLOUD_PROVIDER || 'gemini', CLOUD_API_KEY, model));
});

/**
 * Choose the best model this key can actually use.
 *
 * Called during setup right after the key validates — at that moment the model
 * list is already in hand, so asking the operator to pick from fifty names, or
 * shipping a constant that expires, are both avoidable. The choice is returned
 * with its reasoning so it can be shown rather than silently applied.
 */
app.post('/api/settings/cloud/auto-select-model', async (req, res) => {
    try {
        const key = (req.body && req.body.apiKey) || CLOUD_API_KEY;
        const prefer = (req.body && req.body.prefer) || 'flash';
        if (!key) return res.status(400).json({ error: 'No API key available to query.' });

        const listing = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}`, {
            signal: AbortSignal.timeout(10000),
        });
        if (!listing.ok) {
            return res.status(400).json({ error: `Could not list models (HTTP ${listing.status}).` });
        }
        const data = await listing.json();
        const usable = (data.models || [])
            .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
            .map((m) => String(m.name).replace('models/', ''));

        const { selectBestModel } = await import('../utils/modelSelection.js');
        const result = await selectBestModel(
            usable,
            (candidate) => verifyCloudModel('gemini', key, candidate),
            { prefer },
        );

        res.json({ ...result, available: usable });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * What cloud backings the operator may choose, and what to tell them about each.
 *
 * Served from one place so the settings selector and the SOTA panel cannot drift
 * apart on which pillars are eligible — the same drift that left CRUCIBLE out of
 * one of the two ALL_ROLES lists and its dropdown permanently unpopulated.
 *
 * Returns an empty candidate list when no API key is configured. A selector
 * offering cloud models that cannot run is worse than one that offers none.
 */
app.get('/api/settings/cloud-candidates', async (req, res) => {
    try {
        const { cloudEligibility, formatCloudBacking } = await import('../fleet/pillarBacking.js');
        const {
            CLOUD_API_KEY,
            CLOUD_PROVIDER,
            CLOUD_MODEL,
            DEFAULT_CLOUD_MODEL: dflt,
        } = await import('../../config/index.js');

        if (!CLOUD_API_KEY) {
            return res.json({
                configured: false,
                reason: 'No cloud API key is configured, so no cloud model can back a pillar. Add one under Cloud API Configuration.',
                eligibility: cloudEligibility(),
                candidates: [],
            });
        }

        const provider = (CLOUD_PROVIDER || 'gemini').toLowerCase();
        const model = CLOUD_MODEL || dflt;

        // Price the candidate so the choice is made with the cost visible rather
        // than discovered later. Unpriced is reported as unpriced — never as free.
        let priceNote = null;
        try {
            const { costOf, formatCost } = await import('../economics/meter.js');
            const perCall = await costOf(provider, model, { inputTokens: 4000, outputTokens: 1000 });
            priceNote = perCall.measured
                ? `about ${formatCost(perCall)} per typical call (4k in / 1k out)${perCall.rateSource === 'discovered' ? ', using a rate CAIRN retrieved rather than one you set' : ''}`
                : `cost not yet known: ${perCall.reason}`;
        } catch (e) {
            priceNote = `cost not yet known: ${e.message}`;
        }

        res.json({
            configured: true,
            eligibility: cloudEligibility(),
            candidates: [
                {
                    value: formatCloudBacking(provider, model),
                    label: `Cloud — ${provider}:${model}`,
                    provider,
                    model,
                    priceNote,
                },
            ],
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/settings/fleet-overrides', async (req, res) => {
    try {
        const raw = await fs.readFile(path.join(VAULT_DIR, 'fleet_config.json'), 'utf8');
        const config = JSON.parse(raw);
        res.json({ overrides: config.overrides || {} });
    } catch (e) {
        res.json({ overrides: {} });
    }
});

// Pillar roles are the real assignment surface. The three legacy names are kept
// only because older configs and `getBestModelForCapability`'s backward-compatibility
// branch still read them.
const PILLAR_ROLES = ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible'];
const LEGACY_ROLES = ['planner', 'synthesiser', 'chat'];

app.post('/api/settings/fleet-overrides', async (req, res) => {
    // WHAT THIS USED TO DO, AND WHY IT WAS THE WORST KIND OF BUG.
    //
    //     const { planner, synthesiser, chat } = req.body;
    //     config.overrides = { planner, synthesiser, chat };
    //
    // The client sends all ten keys. This read three of them and then REPLACED
    // the whole overrides object, so every pillar assignment — cairn, path,
    // beacon, compass, atlas, forge, crucible — was discarded on save. It then
    // returned `{success: true}`.
    //
    // Two ways that hurt. An operator pinning a model in Settings and pressing
    // Save had their choice silently dropped: the control existed, acknowledged
    // the input, and did nothing. And an override written by
    // /api/fleet/apply-upgrade was destroyed by the next Save, so an accepted
    // SOTA upgrade would quietly revert with no event anywhere marking it.
    //
    // The shape of the fix is the §1 rule: preserve what was not addressed,
    // report exactly what changed, and never let a partial write look total.
    try {
        const filePath = path.join(VAULT_DIR, 'fleet_config.json');
        let config = {};
        try {
            const raw = await fs.readFile(filePath, 'utf8');
            config = JSON.parse(raw);
        } catch {}

        const previous = config.overrides || {};
        const next = { ...previous };
        const changed = [];
        const rejected = [];

        const { validateBacking } = await import('../fleet/pillarBacking.js');

        // What Ollama actually has, so a local assignment naming a model that is
        // not on disk is refused here too — not only on the download path. A
        // pillar pointing at an absent model is a configuration that looks
        // correct in every panel and fails at the moment it is used.
        //
        // `null` when the registry is EMPTY, which SKIPS the check rather than
        // refusing everything: an empty registry means Ollama has not been
        // reached, and that is not evidence a model is missing. Treating it as
        // such would make an Ollama hiccup look like every model having been
        // uninstalled — the same reasoning verifyAndRecoverFleetRoles applies
        // when it preserves overrides on an empty registry.
        //
        // Read from the module-scope import. The first version of this did
        // `await import('../fleet/index.js')`, which does not export
        // MODEL_REGISTRY — it lives in config/index.js and is already imported
        // above. A dynamic import of a missing name does not throw: it yields
        // `undefined`, so the local binding SHADOWED the correct one, the keys
        // came out empty, the check silently skipped, and the guard did nothing
        // while every test passed. Found by running the product and watching an
        // uninstalled model be accepted.
        const registryKeys = Object.keys(MODEL_REGISTRY || {});
        const installedModels = registryKeys.length ? registryKeys : null;
        // Fleet-wide "installed" is not "on this machine" — see the note on
        // `validateBacking`. Only checked for a PINNED_LOCAL role (cairn); every
        // other pillar may legitimately be declared onto a remote host.
        const { endpointsForModel, LOCAL_ENDPOINT_ID } = await import('../fleet/inferenceEndpoint.js');
        const localModels = registryKeys.filter((m) => endpointsForModel(m).includes(LOCAL_ENDPOINT_ID));

        for (const role of [...PILLAR_ROLES, ...LEGACY_ROLES]) {
            // A key the client did not send is UNTOUCHED. Absent and "clear this"
            // are different instructions, and treating the first as the second is
            // how the original bug erased six roles at a time.
            if (!Object.prototype.hasOwnProperty.call(req.body, role)) continue;

            const value = req.body[role] || null;

            // A cloud backing for a pinned pillar is refused HERE, not just hidden
            // in the UI. A restriction enforced only by not rendering an option is
            // a restriction until someone posts the field directly.
            if (value !== null) {
                const { loadCeilings } = await import('../trust/enterpriseCeilings.js');
                const { allowedModelBackings } = await loadCeilings();
                const check = validateBacking(role, value, {
                    installedModels,
                    localModels,
                    allowedModelBackings,
                });
                if (!check.ok) {
                    rejected.push({ role, value, reason: check.reason });
                    continue;
                }
            }

            if ((previous[role] || null) !== value) {
                changed.push({ role, from: previous[role] || null, to: value });
            }
            if (value === null) delete next[role];
            else next[role] = value;
        }

        config.overrides = next;

        await fs.writeFile(filePath, JSON.stringify(config, null, 2), 'utf8');
        await applyFleetState();

        // Rejections are reported, never swallowed. A save that silently dropped
        // one of the operator's choices while returning success is the defect this
        // endpoint already had once.
        res.json({ success: rejected.length === 0, overrides: config.overrides, changed, rejected });
    } catch (e) {
        res.status(500).json({ error: `Failed to update fleet overrides: ${e.message}` });
    }
});
app.get('/api/stats', async (req, res) => {
    try {
        const stats = await getPcDiagnostics();
        res.json({ ...stats, metrics: METRICS, registry: effectiveModelRegistry() });
    } catch {
        res.status(500).json({ error: 'Failed' });
    }
});

/**
 * Which models are resident, where, and since when.
 *
 * ── THE READER THAT DID NOT FOLLOW ITS WRITER ───────────────────────────────
 *
 * `modelWarmth` was re-keyed to `host::model` when a model became able to be
 * resident on more than one machine. Every WRITER was updated and this READER
 * was not, so `modelWarmth[model]` missed every time and the fleet panel showed
 * **every model COLD, "Last used: Never", for ever** — including one that had
 * answered seconds earlier.
 *
 * It is the trap this codebase already names about `ensureOllamaService()`
 * returning an object where a boolean had been: change a shape, grep the call
 * sites, and the one you miss fails silently in the direction that still renders.
 * A panel reporting nothing warm looks like a quiet fleet, not a broken lookup.
 */
app.get('/api/warmth', async (req, res) => {
    const { baseForModel, endpointForUrl, LOCAL_ENDPOINT_ID, getEndpoint } =
        await import('../fleet/inferenceEndpoint.js');
    const { warmthKey } = await import('../../config/index.js');

    const status = {};
    for (const model of Object.keys(MODEL_REGISTRY)) {
        // Warmth is a property of a model ON A HOST, so the question has to name
        // one: the host this model would actually run on next.
        const hostId = endpointForUrl(baseForModel(model))?.id || LOCAL_ENDPOINT_ID;
        const lastUsed = modelWarmth[warmthKey(model, hostId)] || 0;
        status[model] = {
            warm: lastUsed > 0 && Date.now() - lastUsed < COLD_THRESHOLD_MS,
            lastUsed: lastUsed > 0 ? new Date(lastUsed).toISOString() : null,
            // Sent so the panel can stop describing an accelerator's model in
            // terms of this desktop's memory. It had no way to tell them apart.
            host: {
                id: hostId,
                label: getEndpoint(hostId)?.label || hostId,
                isLocal: hostId === LOCAL_ENDPOINT_ID,
            },
            info: effectiveModelRegistry()[model],
        };
    }
    // Always list Kokoro TTS as a persistent, warm engine
    status['Kokoro-82M'] = {
        warm: true,
        lastUsed: new Date().toISOString(),
        host: { id: LOCAL_ENDPOINT_ID, label: 'This machine', isLocal: true },
        info: { role: 'Text-to-Speech (ONNX)', size: '0.1' },
    };
    res.json(status);
});

app.get('/api/scripts', async (req, res) => {
    const scriptsDir = path.join(VAULT_DIR, 'scripts');
    try {
        await fs.access(scriptsDir);

        async function getFiles(dir, prefix = '') {
            let results = [];
            const list = await fs.readdir(dir, { withFileTypes: true });
            for (const file of list) {
                if (file.isDirectory()) {
                    const subResults = await getFiles(
                        path.join(dir, file.name),
                        path.join(prefix, file.name),
                    );
                    results = results.concat(subResults);
                } else if (file.name.endsWith('.ps1') || file.name.endsWith('.js')) {
                    const relPath = path.join(prefix, file.name).replace(/\\/g, '/');
                    results.push(relPath);
                }
            }
            return results;
        }

        const files = await getFiles(scriptsDir);
        let meta = {};
        try {
            meta = JSON.parse(await fs.readFile(path.join(scriptsDir, 'meta.json'), 'utf8'));
        } catch {}
        res.json({
            scripts: files.map((f) => ({
                name: f,
                description: meta[f] || meta[path.basename(f)] || '',
                size: 0,
            })),
        });
    } catch {
        res.json({ scripts: [] });
    }
});

app.post('/api/scripts/delete', async (req, res) => {
    try {
        const { name } = req.body;
        if (!name) return res.status(400).json({ error: 'Script name required' });

        const scriptsDir = path.join(VAULT_DIR, 'scripts');
        const normalizedName = path.normalize(name).replace(/^(\.\.[\/\\])+/, '');
        const targetPath = path.join(scriptsDir, normalizedName);

        if (!targetPath.startsWith(scriptsDir)) {
            return res.status(403).json({ error: 'Invalid path' });
        }

        await fs.unlink(targetPath);

        // ── DELETING A SCRIPT MUST DELETE WHAT POINTS AT IT ──────────────────
        // This route used to unlink the file and stop. Three things outlived it:
        // a daemon still running the deleted script, the persistent registration
        // that restarts it at every launch, and the meta.json description that
        // still describes it.
        //
        // That is how the ghost was made. `monitor_downloads.ps1` was deleted
        // here, its registration stayed in daemons.json, and CAIRN then respawned
        // it against a missing file at every launch for the next 13 days — 41
        // times — each one appearing in the Active Daemons panel as an exited
        // daemon naming a script the vault does not contain.
        //
        // Reported rather than done silently: stopping a background process is a
        // consequence of the delete the operator should be told about.
        // Both spellings. `path.normalize` gives backslashes on Windows while the
        // vault listing, meta.json and the daemon registry all carry the forward
        // slash form the API returned — so matching on one of them alone silently
        // purges nothing for any script inside a subdirectory.
        const posixName = normalizedName.replace(/\\/g, '/');
        const purge = { killed: [], wasRegistered: false };
        for (const variant of new Set([normalizedName, posixName])) {
            const r = await purgeDaemonsForScript(variant).catch(() => null);
            if (r) {
                purge.killed.push(...r.killed);
                purge.wasRegistered = purge.wasRegistered || r.wasRegistered;
            }
        }

        // meta.json is keyed by name and is what the vault list renders from, so
        // an entry left behind is a description of something that is not there.
        // (test_cim_failure.ps1 had been in that state.)
        try {
            const metaPath = path.join(scriptsDir, 'meta.json');
            const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
            let changed = false;
            for (const key of new Set([normalizedName, posixName, path.basename(normalizedName)])) {
                if (key in meta) {
                    delete meta[key];
                    changed = true;
                }
            }
            if (changed) await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
        } catch {
            /* no metadata to prune — the script file is still gone, which is the
               operation that was asked for */
        }

        invalidateVaultContextCache();

        res.json({
            success: true,
            daemonsStopped: purge.killed.length,
            persistentRegistrationRemoved: purge.wasRegistered,
        });
    } catch (err) {
        console.error('Failed to delete script:', err);
        res.status(500).json({ error: `Deletion failed: ${err.message}` });
    }
});

// Legacy history API (reads from active conversation)
app.get('/api/history', async (req, res) => {
    const conv = await getOrCreateConversation();
    res.json(conv.messages);
});

app.delete('/api/history', async (req, res) => {
    if (activeConversation) {
        activeConversation.messages = [];
        activeConversation.title = 'New Conversation';
        await saveConversation(activeConversation);
    }
    res.json({ success: true });
});

// H-7: TTS is a disabled stub (src/voice/tts.js throws unconditionally), but the
// UI offered the control and this endpoint answered 500 "TTS failed" — which
// reads as a transient bug the user might retry, rather than a feature that is
// not present. 501 Not Implemented states the actual situation, and the UI hides
// the control unless CAIRN_ENABLE_TTS is set.
const TTS_ENABLED = String(process.env.CAIRN_ENABLE_TTS || '').toLowerCase() === 'true';

// ── ATLAS: OBSIDIAN-COMPATIBLE VAULT ─────────────────────────────────────────
// vault/Knowledge is an open substrate, not an export. Edits made in Obsidian (or
// any editor) are reindexed live, and [[wikilinks]] become knowledge-graph edges,
// so Obsidian's graph view and CAIRN's entity graph are one dataset.
(async () => {
    try {
        const { startVaultWatcher, reindexVault } = await import('../memory/vaultSync.js');
        const initial = await reindexVault();
        if (initial.files) {
            console.log(
                `[VAULT SYNC] Indexed ${initial.notes}/${initial.files} note(s), ${initial.links} wikilink(s).`,
            );
        }
        if (initial.errors.length) {
            console.warn(
                `[VAULT SYNC] ${initial.errors.length} note(s) could not be indexed:`,
                initial.errors
                    .slice(0, 5)
                    .map((e) => `${e.file}: ${e.error}`)
                    .join(' | '),
            );
        }
        await startVaultWatcher({
            onChange: (evt) =>
                broadcastToAll({
                    type: 'knowledge_updated',
                    file: path.basename(evt.file || ''),
                    event: evt.event,
                    title: evt.title || null,
                }),
        });
    } catch (e) {
        // Non-fatal: knowledge remains readable via the existing write path, but the
        // degradation is stated rather than left for the user to infer from silence.
        console.warn(
            `[VAULT SYNC] Obsidian-compatible sync unavailable: ${e.message}. External edits will NOT be picked up until restart.`,
        );
    }
})();

app.post('/api/knowledge/reindex', async (req, res) => {
    try {
        const { reindexVault } = await import('../memory/vaultSync.js');
        res.json(await reindexVault());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── WS-12 LICENSING ──────────────────────────────────────────────────────────

app.get('/api/licence', async (req, res) => {
    const { describeLicence, FEATURES, EDITION } = await import('../licensing/licenseManager.js');
    const current = await describeLicence();
    res.json({
        ...current,
        // Surfaced so "no licence installed" is diagnosable rather than baffling:
        // the packaged app reads %APPDATA%, the source checkout reads ./vault.
        vaultPath: path.join(VAULT_DIR, 'licence.json'),
        // Editions are cumulative supersets, so the UI can render an upgrade path
        // without hardcoding the ladder client-side.
        editions: Object.values(EDITION).map((e) => ({
            id: e,
            featureCount: FEATURES[e]?.has('*') ? 'all' : (FEATURES[e]?.size ?? 0),
        })),
    });
});

/**
 * Install a licence. Accepts the licence JSON itself — activation is offline by
 * design, so there is nothing to "redeem" against a server.
 *
 * The licence is validated BEFORE it replaces any existing one. Installing a bad
 * file must not be able to downgrade a working install.
 */
/**
 * Inspect a licence WITHOUT installing it.
 *
 * Exists so a licence dropped into the chat can be read back to the operator —
 * edition, expiry, node-lock, what it actually grants — before anything changes.
 * Asking someone to install first and find out afterwards is the wrong order for a
 * file that alters what the product is allowed to do.
 */
app.post('/api/licence/inspect', async (req, res) => {
    try {
        const { licence } = req.body || {};
        if (!licence) return res.status(400).json({ error: 'No licence content supplied.' });

        const { inspectLicence } = await import('../licensing/licenseManager.js');
        const result = await inspectLicence(typeof licence === 'string' ? licence : JSON.stringify(licence));

        const pl = result.payload || {};
        res.json({
            valid: result.valid === true,
            signatureVerified: result.signatureVerified === true,
            expired: result.expired === true,
            nodeLocked: result.nodeLocked === true,
            nodeLockMatches: result.nodeLockMatches !== false,
            thisMachineFingerprint: result.thisMachineFingerprint || null,
            reason: result.reason || null,
            edition: pl.edition || null,
            licensee: pl.licensee || null,
            seats: pl.seats ?? null,
            expiresAt: pl.expiresAt || null,
            features: result.features || [],
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/licence', async (req, res) => {
    try {
        const { licence } = req.body || {};
        if (!licence)
            return res.status(400).json({ error: 'Provide the licence file contents as "licence".' });

        let parsed;
        try {
            parsed = typeof licence === 'string' ? JSON.parse(licence) : licence;
        } catch {
            return res.status(400).json({
                error: 'That is not valid JSON. Paste the entire contents of your licence.json file.',
            });
        }

        const licPath = path.join(VAULT_DIR, 'licence.json');
        const backupPath = path.join(VAULT_DIR, 'licence.previous.json');

        // Preserve whatever is currently working, so a bad install is reversible.
        let previous = null;
        try {
            previous = await fs.readFile(licPath, 'utf8');
        } catch {
            /* none installed */
        }

        await fs.mkdir(VAULT_DIR, { recursive: true });
        await fs.writeFile(licPath, JSON.stringify(parsed, null, 2), 'utf8');

        const { resetLicenceCache, describeLicence } = await import('../licensing/licenseManager.js');
        resetLicenceCache();
        const result = await describeLicence();

        if (!result.valid) {
            // Roll back rather than leaving the user worse off than before.
            if (previous !== null) await fs.writeFile(licPath, previous, 'utf8');
            else await fs.writeFile(licPath, '{}', 'utf8');
            resetLicenceCache();
            const restored = await describeLicence();
            return res.status(400).json({
                error: 'Licence rejected.',
                reason: result.reason,
                restoredTo: restored.edition,
            });
        }

        if (previous !== null) await fs.writeFile(backupPath, previous, 'utf8');
        await logAudit(
            null,
            'CAIRN',
            'LICENCE_INSTALLED',
            `Licence installed: ${result.edition} for ${result.licensee || 'unnamed'}.`,
            { edition: result.edition, licensee: result.licensee, expiresAt: result.expiresAt },
            'CAIRN',
        );

        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Machine fingerprint, for customers requesting a node-locked licence. */
app.get('/api/licence/fingerprint', async (req, res) => {
    const { machineFingerprint } = await import('../licensing/licenseManager.js');
    res.json({ fingerprint: await machineFingerprint() });
});

// ── LICENCE ISSUING CONSOLE (/api/licensing/*) ───────────────────────────────
// Backs public/licensing.html. Distinct from /api/licence/* on purpose:
//   /api/licence/*   — the CUSTOMER side: install and inspect your own licence.
//   /api/licensing/* — the ISSUER side: mint, rotate keys, verify, restore.
// Different audiences and very different blast radius, so they stay separate
// rather than being folded into one ambiguous surface.

/**
 * Issuer-console guard. In a packaged build these endpoints are not merely
 * unavailable — they are not something a customer should ever see. They return
 * 404 rather than 403 so the console does not advertise its own existence in a
 * distributed app.
 */
async function refuseIfPackaged(res) {
    const { isPackagedBuild } = await import('../licensing/licenseManager.js');
    if (isPackagedBuild()) {
        res.status(404).json({ error: 'Not found' });
        return true;
    }
    return false;
}

// ── SIX LICENSING ENDPOINTS USED TO LIVE HERE, AND NONE OF THEM RAN ────────
// /info /fingerprint /generate /verify /rotate-keys /restore-key
//
// `app.use('/api/licensing', licensingRouter)` is registered far earlier in this
// file, so Express matched the ROUTER first and these never executed. Removed
// 2026-08-23.
//
// Proven rather than reasoned about: POSTing to /api/licensing/generate with no
// licensee returned a licence issued to "Acme Corp", which is the ROUTER's
// default. The copy here refuses a missing licensee outright, so it demonstrably
// was not the code answering.
//
// The dead copies were the BETTER implementations -- they validated the licensee
// and called `refuseIfPackaged` -- which is what made this worth finding: anyone
// fixing a licensing bug would reasonably have edited them and watched nothing
// change. Their validation now lives in the router, where it runs.
//
// `repair-public-key` below is NOT in the router, so it is live. Leave it.

/** Recovery for a mismatched keypair — rewrites the public key from the private. */
app.post('/api/licensing/repair-public-key', async (req, res) => {
    try {
        if (await refuseIfPackaged(res)) return;
        const { repairPublicKeyFromPrivate } = await import('../licensing/licenseManager.js');
        const result = await repairPublicKeyFromPrivate();
        await logAudit(
            null,
            'CAIRN',
            'ISSUER_PUBLIC_KEY_REPAIRED',
            'Public key regenerated from the issuer private key after a mismatch.',
            { fingerprint: result.publicKeyFingerprint },
            'CAIRN',
        );
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── CREDENTIAL MIGRATION ─────────────────────────────────────────────────────
// Runs once at startup: moves any plaintext credential out of vault/.env into the
// encrypted store, then loads the store into the running config. Existing installs
// are the point — fixing only new writes would leave every current user's key in
// cleartext while the product reported secrets as protected.
(async () => {
    try {
        const cfg = await import('../../config/index.js');
        const result = await cfg.migratePlaintextSecrets();
        await cfg.loadSecretsFromStore();

        // Warm the redaction cache here, after migration, so the store is at its
        // final contents and the FIRST audit record written by this process is
        // already covered. Deferring it to the first log line would mean paying
        // three PowerShell spawns inside the audit writer — and the audit record
        // most likely to carry a credential is CREDENTIALS_MIGRATED just below.
        const { primeRedactionCache } = await import('../security/secretStore.js');
        await primeRedactionCache();

        if (result.migrated) {
            await logAudit(
                null,
                'CAIRN',
                'CREDENTIALS_MIGRATED',
                `${result.migrated} credential(s) moved from plaintext .env to encrypted storage.`,
                { keys: result.keys },
                'CAIRN',
            );
        }
    } catch (e) {
        console.warn('[CONFIG] Credential migration skipped:', e.message);
    }
})();

// ── SESSION CONTINUITY ───────────────────────────────────────────────────────

/**
 * The opening message, grounded in real prior state.
 * Returns briefing:null when there is genuinely nothing to say — the client must
 * then greet plainly rather than invent continuity.
 */
app.get('/api/session/briefing', async (req, res) => {
    try {
        const { buildSessionBriefing, gatherSessionContext, markSessionSeen } =
            await import('../memory/sessionBriefing.js');
        const { OWNER_NAME } = await import('../../config/index.js');

        const context = await gatherSessionContext();
        const briefing = await buildSessionBriefing({ ownerName: OWNER_NAME });

        // Stamp AFTER reading, so "since last time" is measured against the
        // previous visit rather than this one.
        await markSessionSeen();

        res.json({ briefing, context });
    } catch (err) {
        res.status(500).json({ error: err.message, briefing: null });
    }
});

// ── DATA REMOVAL ─────────────────────────────────────────────────────────────

/**
 * In-app equivalent of the uninstaller's "delete all data" prompt, for users who
 * want a clean slate without reinstalling. Requires an explicit confirmation
 * phrase: a destructive, irreversible action should not be one click away, and a
 * typed confirmation is the cheapest way to make intent unambiguous.
 */
app.post('/api/system/purge-data', async (req, res) => {
    try {
        const { confirm } = req.body || {};
        if (confirm !== 'DELETE ALL CAIRN DATA') {
            return res.status(400).json({
                error: 'Confirmation phrase required.',
                required: 'DELETE ALL CAIRN DATA',
                willDelete: [
                    'Memory and knowledge vault',
                    'Decision ledger and audit history',
                    'Stored secrets',
                    'Connector settings',
                    'Installed extensions',
                    'Licence file',
                ],
            });
        }

        // Close SQLite first — Windows will not unlink open files, and a partial
        // delete leaving a locked memory.db behind is worse than not starting.
        try {
            const db = await import('../memory/db.js');
            db.closeDb();
        } catch {}

        const removed = [];
        const failed = [];
        for (const entry of await fs.readdir(VAULT_DIR)) {
            try {
                await fs.rm(path.join(VAULT_DIR, entry), { recursive: true, force: true });
                removed.push(entry);
            } catch (e) {
                failed.push({ entry, error: e.message });
            }
        }

        res.json({
            purged: true,
            vaultPath: VAULT_DIR,
            removed,
            failed,
            note: failed.length
                ? 'Some items were locked and could not be removed. Close CAIRN and delete the vault folder manually.'
                : 'All CAIRN data removed. Restart to begin from first-run setup.',
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── MARKETPLACE / EXTENSIONS ─────────────────────────────────────────────────

app.get('/api/packages', async (req, res) => {
    try {
        const { listPackages } = await import('../marketplace/packageManifest.js');
        const { verifyAllPackages } = await import('../marketplace/packageInstaller.js');
        const [packages, integrity] = await Promise.all([listPackages(), verifyAllPackages()]);
        // Integrity is returned alongside the list, not on request: a drifted
        // package should be visible the moment you look at the page, not only if
        // someone thinks to press "verify".
        res.json({ packages, integrity });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Inspect a candidate WITHOUT installing. This is what backs the consent prompt —
 * the user sees capabilities, trust level and risk before anything is copied.
 */
app.post('/api/packages/inspect', async (req, res) => {
    try {
        const { sourceDir } = req.body || {};
        if (!sourceDir) return res.status(400).json({ error: 'sourceDir is required' });
        const { inspectPackage } = await import('../marketplace/packageInstaller.js');
        res.json(await inspectPackage(sourceDir));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/packages/install', async (req, res) => {
    try {
        const { requireFeature } = await import('../licensing/licenseManager.js');
        await requireFeature('skills.authoring');

        const { sourceDir, grantCapabilities = null, allowUnsigned = false } = req.body || {};
        if (!sourceDir) return res.status(400).json({ error: 'sourceDir is required' });

        const { installPackage } = await import('../marketplace/packageInstaller.js');
        const result = await installPackage(sourceDir, {
            grantCapabilities,
            allowUnsigned,
            installedBy: 'ui',
            traceId: `pkg-${Date.now()}`,
        });

        // A refused install is a 400, not a 500: it is a decision, not a fault.
        res.status(result.installed ? 200 : 400).json(result);
    } catch (err) {
        if (err.code === 'FEATURE_NOT_LICENSED') {
            return res.status(402).json({ error: err.message, feature: err.feature, edition: err.edition });
        }
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/packages/:name/enabled', async (req, res) => {
    try {
        const { setPackageEnabled } = await import('../marketplace/packageManifest.js');
        const changed = await setPackageEnabled(req.params.name, Boolean(req.body?.enabled));
        if (!changed)
            return res.status(404).json({ error: `Package '${req.params.name}' is not installed.` });
        res.json({ success: true, name: req.params.name, enabled: Boolean(req.body?.enabled) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/packages/:name', async (req, res) => {
    try {
        const { uninstallPackage } = await import('../marketplace/packageInstaller.js');
        const result = await uninstallPackage(req.params.name, { removedBy: 'ui' });
        res.status(result.removed ? 200 : 404).json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── COMPLIANCE EVIDENCE EXPORT ───────────────────────────────────────────────

app.post('/api/compliance/export', async (req, res) => {
    try {
        const { from = null, to = null, reason = 'Manual export', sign = true } = req.body || {};

        // One export path, shared with the schedule (v3 D2 T2). The licence
        // gate, the signing key and the audit record all live inside it: the
        // bundle an auditor checks and the bundle the estate collects must be
        // the same artefact, and a second copy of this would be the sixth time
        // two routes in this codebase drifted.
        const { performEvidenceExport } = await import('../compliance/exportRun.js');
        const result = await performEvidenceExport({ from, to, reason, sign });

        // If a destination is declared, the manual export is delivered too. An
        // operator who exports by hand has not opted out of collection.
        let delivery = null;
        try {
            const { readExportConfig, deliverBundle } = await import('../compliance/scheduledExport.js');
            const config = await readExportConfig();
            if (config.destination) delivery = await deliverBundle(result.dir, config.destination);
        } catch {
            /* delivery is best-effort; the local bundle is the evidence */
        }

        res.json({
            success: true,
            directory: result.dir,
            signed: result.signed,
            counts: result.manifest.counts,
            integrity: result.integrity,
            delivered: delivery ? delivery.delivered : null,
            deliveredTo: delivery && delivery.delivered ? delivery.path : null,
            deliveryProblem: delivery && !delivery.delivered ? delivery.reason : null,
        });
    } catch (err) {
        if (err.code === 'FEATURE_NOT_LICENSED') {
            return res.status(402).json({ error: err.message, feature: err.feature, edition: err.edition });
        }
        res.status(500).json({ error: err.message });
    }
});

// ── Accessibility: Kokoro offline voice acquisition ───────────────────────────
// Inference runs in the renderer (kokoro-js on WebGPU or WASM). The server only
// acquires the weights, because that is the part that touches the network and the
// filesystem and therefore the part that needs authorising and recording.

app.get('/api/voice/kokoro/options', async (req, res) => {
    try {
        const { describeOptions } = await import('../voice/kokoroInstaller.js');
        res.json(await describeOptions());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Serve the kokoro-js web bundle to the renderer.
 *
 * The renderer cannot resolve a bare specifier like import('kokoro-js') — that is a
 * Node resolution rule, and a browser context has no node_modules. Serving the
 * pre-bundled web build over the app's own origin makes it a real URL the renderer
 * can import, and keeps it local rather than reaching for a CDN, which would break
 * air-gapped installs and quietly undo the local-first promise.
 */
app.get('/vendor/kokoro.web.js', async (req, res) => {
    try {
        const { createRequire } = await import('module');
        const require = createRequire(import.meta.url);
        const entry = require.resolve('kokoro-js/dist/kokoro.web.js');
        res.type('application/javascript').sendFile(entry);
    } catch (e) {
        res.status(404).json({ error: `kokoro-js web bundle not found: ${e.message}` });
    }
});

/** Serve installed model files to the renderer. Read-only, confined to the model dir. */
app.get('/api/voice/kokoro/file/*', async (req, res) => {
    try {
        const { MODEL_DIR } = await import('../voice/kokoroInstaller.js');
        const rel = req.params[0] || '';
        const root = MODEL_DIR();
        const abs = path.resolve(root, rel);
        // Confinement check: a traversal here would turn a read-only model route
        // into an arbitrary file read.
        if (!abs.startsWith(path.resolve(root) + path.sep)) {
            return res.status(400).json({ error: 'Path outside the model directory.' });
        }
        try {
            await fs.access(abs);
        } catch {
            return res.status(404).json({ error: 'Not installed.' });
        }
        res.sendFile(abs);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/voice/kokoro/install', async (req, res) => {
    try {
        const { variantId = 'q4', sourceDir = null, allowUnpinned = false } = req.body || {};

        // Network egress plus a filesystem write. It goes through the same gate as
        // any other action rather than being treated as "just a download".
        const { authorizeAction, formatDenial } = await import('../trust/governanceGate.js');
        const authz = await authorizeAction({
            toolName: 'install_voice_model',
            args: { variantId, sourceDir: sourceDir || null, network: !sourceDir },
            broadcastMsg: broadcastToAll,
        });
        if (!authz.allowed) {
            return res.status(403).json({ error: formatDenial(authz) });
        }

        const { installVariant } = await import('../voice/kokoroInstaller.js');
        const result = await installVariant({
            variantId,
            sourceDir,
            allowUnpinned: allowUnpinned === true,
            onProgress: (p) => broadcastToAll({ type: 'voice_install_progress', ...p }),
        });

        try {
            const { appendDecision } = await import('../trust/ledgerStore.js');
            appendDecision({
                decision: 'INSTALL_VOICE_MODEL',
                outcome: result.installed ? 'ALLOWED' : 'DENIED',
                reasoning: result.installed
                    ? `Installed Kokoro ${variantId}${result.integrityVerified ? ' with SHA-256 verification' : ' WITHOUT checksum verification'}.`
                    : `Not installed: ${result.reason}`,
                payload: {
                    variantId,
                    sideloaded: Boolean(sourceDir),
                    integrityVerified: !!result.integrityVerified,
                },
            });
        } catch {}

        res.status(result.installed ? 200 : 400).json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/voice/kokoro/remove', async (req, res) => {
    try {
        const { variantId } = req.body || {};
        const { removeVariant } = await import('../voice/kokoroInstaller.js');
        res.json(await removeVariant(variantId));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Onboarding: measured configuration state and the steps still outstanding ──

app.get('/api/onboarding/state', async (req, res) => {
    try {
        const { gatherConfigState, outstandingSteps } = await import('../onboarding/firstRunGuide.js');
        const config = await gatherConfigState();
        res.json({ config, steps: await outstandingSteps(config) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/onboarding/step-complete', async (req, res) => {
    try {
        const { step, detail } = req.body || {};
        if (!step) return res.status(400).json({ error: 'step is required' });
        const { markStepComplete } = await import('../onboarding/firstRunGuide.js');
        res.json(await markStepComplete(step, detail ?? null));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Starter prompts not yet used. Served from the same table the greeting reads. */
app.get('/api/onboarding/starters', async (req, res) => {
    try {
        const { remainingStarters } = await import('../onboarding/firstRunGuide.js');
        res.json({ starters: await remainingStarters() });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Retire one starter prompt.
 *
 * Called after the message has actually been SENT, not on click. A chip that
 * vanishes on mousedown and then fails to send has removed the suggestion and
 * delivered nothing.
 */
app.post('/api/onboarding/starter-used', async (req, res) => {
    try {
        const { id } = req.body || {};
        if (!id) return res.status(400).json({ error: 'id is required' });
        const { markStarterUsed, remainingStarters } = await import('../onboarding/firstRunGuide.js');
        await markStarterUsed(id);
        res.json({ ok: true, starters: await remainingStarters() });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

/**
 * On-demand housekeeping report. `force` is set because an explicit request
 * deserves an answer even when the answer is that nothing needs attention —
 * the silence rule exists to stop unprompted noise, not to refuse a question.
 */
app.get('/api/onboarding/digest', async (req, res) => {
    try {
        const { buildWeeklyDigest, gatherHousekeeping } = await import('../onboarding/weeklyDigest.js');
        const owner = OWNER_NAME && OWNER_NAME !== 'User' ? OWNER_NAME : null;
        const { findings } = await gatherHousekeeping();
        res.json({ text: await buildWeeklyDigest({ ownerName: owner, force: true }), findings });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Learning: what CAIRN has actually learned, and on what evidence ──────────
// Exposed because a learning system you cannot inspect is one you have to take on
// faith. Both endpoints report provenance, not just conclusions.

app.get('/api/learning/skills', async (req, res) => {
    try {
        const { listInducedSkills } = await import('../learning/skillInduction.js');
        const skills = await listInducedSkills();
        res.json({
            count: skills.length,
            admissionBar:
                'Only contracts verified at deterministic or idempotent grade, with every acceptance criterion met, are inducted.',
            skills: skills.map((s) => ({
                id: s.id,
                name: s.name,
                goal: s.goal,
                grade: s.grade,
                language: s.language,
                timesProven: s.timesProven,
                timesReused: s.timesReused,
                inducedAt: s.inducedAt,
                lastProvenAt: s.lastProvenAt,
                criteria: s.criteria,
            })),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/learning/routing', (req, res) => {
    try {
        const report = getRoutingReport();
        res.json({
            capabilities: report,
            // Each entry carries its own `measures` line, because these scores are
            // NOT all the same kind of measurement: turn_outcome rows say the
            // operator got what they asked for, agent_step rows say the model drove
            // its loop cleanly. The old note called every one of them a "verified
            // contract outcome", which would have relabelled process observations
            // as correctness the moment the second source started recording.
            note:
                Object.keys(report).length === 0
                    ? 'No verified outcomes recorded yet. Model selection is still using name and role heuristics.'
                    : 'Grouped by capability and evidence source. Read each entry\'s "measures" field for what its success rate is a rate of — the sources are not interchangeable. Entries marked untrusted are not yet used for routing.',
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/compliance/bundles', async (req, res) => {
    const { listBundles } = await import('../compliance/evidenceBundle.js');
    res.json(await listBundles());
});

app.post('/api/compliance/verify', async (req, res) => {
    try {
        const { directory } = req.body || {};
        if (!directory) return res.status(400).json({ error: 'directory is required' });
        const { verifyEvidenceBundle } = await import('../compliance/evidenceBundle.js');
        let publicKeyPem = null;
        try {
            publicKeyPem = await fs.readFile(path.join(ROOT_DIR, 'config', 'licence-public.pem'), 'utf8');
        } catch {}
        res.json(await verifyEvidenceBundle(directory, { publicKeyPem }));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── WS-8 OBSERVABILITY ───────────────────────────────────────────────────────

// Prometheus scrape target. Deliberately unauthenticated on localhost only (the
// session-token middleware above already refuses non-local callers), because a
// metrics endpoint that needs a bearer token is a metrics endpoint nobody scrapes.
app.get('/metrics', async (req, res) => {
    const { renderMetrics } = await import('../observability/telemetry.js');
    res.set('Content-Type', 'text/plain; version=0.0.4');
    res.send(await renderMetrics());
});

// The concrete answer to "is every decision explainable": one id in, the full
// ordered narrative out — spans, governance decisions and audit events merged.
app.get('/api/trace/:traceId', async (req, res) => {
    try {
        const { getDecisionChain } = await import('../observability/telemetry.js');
        const chain = await getDecisionChain(req.params.traceId);

        // ── A 404 HERE IS AN ASSERTION, SO IT HAS TO BE EARNED ──────────────
        // "Nothing was recorded under this trace id" is the strongest negative
        // this endpoint can return, and it used to be returned whenever the
        // chain came back empty — including when all three of its sources had
        // FAILED TO READ. An empty answer from a lookup that never ran was
        // presented as a definite finding of absence, in the endpoint that
        // exists to answer "is every decision explainable".
        //
        // 503, not 404: the resource is not known to be absent, the reader is
        // unavailable. A 404 tells an auditor to stop looking.
        if (!chain.allSourcesRead && !chain.complete) {
            return res.status(503).json({
                ...chain,
                message:
                    'This trace could not be read. Nothing is being asserted about whether events exist under this id — ' +
                    'one or more of the three sources (telemetry spans, the governance ledger, the audit log) failed, and ' +
                    'their errors are in `sources`. This is NOT "nothing was recorded".',
            });
        }
        if (!chain.complete) {
            return res.status(404).json({
                ...chain,
                message:
                    'No telemetry, decisions or audit events recorded under this trace id. This is not the same as "nothing happened" — it means nothing was recorded.',
            });
        }
        // Found something, but not from everywhere. The counts go out with the
        // caveat attached rather than as totals.
        if (!chain.allSourcesRead) {
            return res.status(200).json({
                ...chain,
                message:
                    'PARTIAL: every count in this response is a FLOOR, not a total. At least one source could not be ' +
                    'read in full, so the timeline below is missing an unknown number of events. See `sources`.',
            });
        }
        res.json(chain);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/health/detail', async (req, res) => {
    const { getHealthSummary } = await import('../observability/telemetry.js');
    res.json(await getHealthSummary());
});

app.get('/api/features', (req, res) => {
    // Single source of truth for the UI, so a disabled feature cannot be
    // presented as available. Extend this rather than hardcoding flags client-side.
    //
    // `autonomousScripts` was removed 2026-09-21. It reported true whenever
    // CAIRN_ENABLE_AUTONOMOUS_SCRIPTS was set, and the function that flag gated
    // was never called -- so this endpoint presented as available a feature that
    // could not run, which is the one thing the line above says it exists to stop.
    res.json({
        tts: TTS_ENABLED,
    });
});

app.post('/api/tts', async (req, res) => {
    if (!TTS_ENABLED) {
        return res.status(501).json({
            error: 'Not implemented',
            detail: 'Server-side TTS is disabled in this build (src/voice/tts.js is a stub). Set CAIRN_ENABLE_TTS=true only once a real engine is wired in — the flag does not itself provide speech synthesis.',
        });
    }
    try {
        const { text } = req.body;
        if (!text) return res.status(400).json({ error: 'Text required' });

        const buffer = await generateSpeechBuffer(text);
        res.set('Content-Type', 'audio/wav');
        res.send(buffer);
    } catch (err) {
        console.error('TTS Error:', err);
        res.status(500).json({ error: 'TTS failed', detail: err.message });
    }
});

const UPLOADS_DIR = path.join(VAULT_DIR, 'uploads');
const multerUpload = multer({ dest: path.join(VAULT_DIR, 'uploads_temp') });

app.post('/api/upload', multerUpload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

        await fs.mkdir(UPLOADS_DIR, { recursive: true });

        const uploadId = crypto.randomUUID();
        const destFile = path.join(UPLOADS_DIR, `${uploadId}.txt`);
        const originalName = req.file.originalname || 'document';
        const ext = path.extname(originalName).toLowerCase();

        let text = '';
        let pageCount = 1;

        if (ext === '.pdf') {
            const buffer = await fs.readFile(req.file.path);
            const parsed = await extractText(buffer);
            text = parsed.text;
            pageCount = parsed.totalPages || 1;
        } else {
            // Assume text or markdown
            text = await fs.readFile(req.file.path, 'utf8');
        }

        // Clean up temp file
        await fs.unlink(req.file.path).catch(console.error);

        if (!text || text.trim() === '') {
            return res.status(400).json({
                error: 'No readable text found (if this is a scanned PDF, OCR is not currently supported).',
            });
        }

        // Save extracted text to vault
        await fs.writeFile(destFile, text, 'utf8');

        res.json({
            uploadId,
            filename: originalName,
            pageCount,
            charCount: text.length,
        });
    } catch (err) {
        console.error('[Upload Error]', err);
        // Clean up temp file on error
        if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
        res.status(500).json({ error: 'Failed to process file' });
    }
});

app.delete('/api/upload/:id', async (req, res) => {
    try {
        const file = path.join(UPLOADS_DIR, `${req.params.id}.txt`);
        await fs.unlink(file).catch(() => {}); // ignore if already deleted
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Failed to clean up file' });
    }
});

app.post('/v1/chat/completions', async (req, res) => {
    const isSilent = req.body.source === 'gateway';
    let messages = req.body.messages || [];
    let userQuestion = messages[messages.length - 1]?.content || '';
    const userImage = messages[messages.length - 1]?.image || null;
    const uploadId = req.body.uploadId;

    // Inject uploaded document text into context
    if (uploadId) {
        try {
            const docPath = path.join(UPLOADS_DIR, `${uploadId}.txt`);
            const docTextRaw = await fs.readFile(docPath, 'utf8');

            // Smart truncation to avoid blowing up context
            const MAX_DOC_CHARS = 10000; // ~2500 tokens
            let docText = docTextRaw;
            let truncatedNote = '';

            if (docText.length > MAX_DOC_CHARS) {
                docText = docText.substring(0, MAX_DOC_CHARS);
                truncatedNote = `\n\n[Note: Document truncated at ${MAX_DOC_CHARS} characters. If you need details from later in the document, ask me to read a specific section.]`;
            }

            const injectedContent = `[DOCUMENT ATTACHED]\n--- DOCUMENT CONTENT START ---\n${docText}${truncatedNote}\n--- DOCUMENT CONTENT END ---\n\nUser instruction: ${userQuestion || 'Please summarise this document'}`;

            userQuestion = injectedContent;
            // Update the message in the array so it's passed to orchestrator
            messages[messages.length - 1].content = injectedContent;
        } catch (err) {
            console.error('Failed to read attached document:', err);
        }
    }

    let conv;
    if (isSilent) {
        conv = { id: `gateway-${Date.now()}`, messages: [...messages] };
    } else {
        conv = await getOrCreateConversation();

        // Save user message (omitting base64 image from permanent text logs to save space)
        if (userQuestion || userImage) {
            conv.messages.push({ role: 'user', content: userQuestion || '[Image]' });
            // Auto-title from first message
            if (conv.messages.filter((m) => m.role === 'user').length === 1) {
                conv.title =
                    userQuestion.length > 50
                        ? userQuestion.slice(0, 47) + '...'
                        : userQuestion || 'Image Request';
            }
        }
    }

    // Broadcast helper
    const broadcastMsg = (msgObj) => {
        if (isSilent) return;
        const payload = JSON.stringify(msgObj);
        for (const client of wss.clients) {
            if (client.readyState === 1) client.send(payload);
        }
    };

    broadcastMsg({ type: 'status', stage: 'thinking', message: `Orchestrator analysing intent...` });

    try {
        const userMsgCount = conv.messages.filter((m) => m.role === 'user').length;
        let responseData;

        const localTokensStart = METRICS.sessionTokensLocal;
        const cloudTokensStart = METRICS.sessionTokensPublic;

        if (userMsgCount === 1 || userImage) {
            responseData = await orchestrator.processIntent(
                userQuestion,
                conv.messages.slice(0, -1),
                broadcastMsg,
                userImage,
                conv.id,
            );
        } else {
            responseData = await orchestrator.processIntentLocalFirst(
                userQuestion,
                conv.messages.slice(0, -1),
                broadcastMsg,
                conv.id,
            );
        }

        const localTokensUsed = METRICS.sessionTokensLocal - localTokensStart;
        const cloudTokensUsed = METRICS.sessionTokensPublic - cloudTokensStart;

        const responseText = responseData.text || 'No response generated.';
        const modelUsed = responseData.modelUsed || 'hybrid-engine';

        broadcastMsg({ type: 'status', stage: 'done', message: '' });
        broadcastMsg({ type: 'stream_done' });
        res.json({
            id: `chatcmpl-${Date.now()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: modelUsed,
            choices: [{ message: { role: 'assistant', content: responseText } }],
            usage: {
                local: localTokensUsed,
                cloud: cloudTokensUsed,
            },
            // A client command (/new, /clear, /audit, /trust, /help) answers with
            // an action the browser performs rather than with prose. Forwarded
            // here because the orchestrator is where the command table is
            // matched — deciding it a second time in the client would be the
            // two-implementations-of-one-decision pattern again.
            clientAction: responseData.clientAction || null,
            // ── MEASURED, NOT WRITTEN (usability T6) ─────────────────────────
            // The same facts the verification block states in prose, carried as
            // data so the client can render them in a register the model cannot
            // reach. `null` means no verification ran this turn, which is a
            // different fact from one that ran and graded `unverified`.
            verification: responseData.verification || null,
        });

        // Save assistant message and persist
        conv.messages.push({ role: 'assistant', content: responseText });
        if (!isSilent) {
            await saveConversation(conv);
            // Broadcast updated conversation list
            broadcastMsg({ type: 'conv_updated', id: conv.id, title: conv.title });
        }

        addRagMemory(`User: ${userQuestion}\n${AGENT_NAME}: ${responseText}`);
    } catch (e) {
        // ── GUARANTEED UI CLEANUP: always send stream_done so the UI never freezes ──
        broadcastMsg({ type: 'status', stage: 'done', message: '' });
        broadcastMsg({ type: 'stream_done' });

        // ── A TURN THAT FAILED IS STILL A TURN THAT HAPPENED ─────────────────
        // This block wrote nothing to the audit log. Every record a turn would
        // normally leave — the turn contract, the outcome assertion, the ledger
        // entry — is produced at the END of #discloseOutcomes, so a turn that
        // threw anywhere before that point vanished completely: the operator saw
        // "I encountered an error processing that request" in the chat and
        // `vault/audit.jsonl` had no entry for it at all.
        //
        // That is the exact shape of the complaint "there is no audit trail". A
        // trail that records only the turns that went well cannot answer the one
        // question anybody brings to it, which is what happened when something
        // did not. Written FIRST in this handler, before the cloud-fallback
        // attempt below, so the failure is on record even if the recovery itself
        // then throws.
        //
        // `.catch()` rather than `await`: bookkeeping must never be the reason an
        // operator gets no reply at all.
        logAudit(
            conv.id,
            'CAIRN',
            'TURN_FAILED',
            `The turn ended in an unhandled error and produced no answer: ${e.message}`,
            {
                error: e.message,
                // The stack names the module that actually threw. Without it the
                // record says a turn failed and gives nobody a place to look.
                stack: typeof e.stack === 'string' ? e.stack.split('\n').slice(0, 5).join('\n') : null,
                userMessageChars: String(userQuestion || '').length,
            },
            'CAIRN',
        ).catch(() => {});

        let userFacingText = null;
        let modelUsedOnError = 'error';

        // ── TIMEOUT RECOVERY: attempt Gemini cloud fallback on local model timeout ──
        if (e.message && e.message.startsWith('TIMEOUT:')) {
            const parts = e.message.split(':');
            const timedOutModel = parts[1] || 'local model';
            const timeoutSec = parts[2] || '120';

            broadcastMsg({
                type: 'status',
                stage: 'thinking',
                message: `Local model timed out after ${timeoutSec}s. Falling back to Cloud (Gemini)...`,
            });
            console.warn(`[SERVER] Local model ${timedOutModel} timed out. Attempting cloud fallback.`);

            try {
                const fallback = await orchestrator.processIntent(
                    userQuestion,
                    conv.messages.slice(0, -1),
                    broadcastMsg,
                    null,
                );
                userFacingText = fallback.text;
                modelUsedOnError = fallback.modelUsed || 'gemini-cloud-fallback';
                broadcastMsg({ type: 'status', stage: 'done', message: '' });
                broadcastMsg({ type: 'stream_done' });
            } catch (fallbackErr) {
                console.error('[SERVER] Cloud fallback also failed:', fallbackErr.message);
                userFacingText = `I couldn\'t respond right now. The local model (${timedOutModel}) is still loading into GPU memory — this can take 2-3 minutes on first use. Please try again shortly, or check the Model Fleet panel.`;
                modelUsedOnError = 'error';
            }
        } else {
            // Non-timeout error — show a clean message, log the technical detail
            console.error('[SERVER] Response error:', e.message);
            userFacingText = `I encountered an error processing that request. Technical detail: ${e.message}`;
        }

        // Respond with either the fallback answer or the friendly error message
        if (!res.headersSent) {
            res.json({
                id: `chatcmpl-${Date.now()}`,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: modelUsedOnError,
                choices: [{ message: { role: 'assistant', content: userFacingText } }],
            });
        }

        // Persist the error response so the conversation history is complete
        if (userFacingText) {
            conv.messages.push({ role: 'assistant', content: userFacingText });
            await saveConversation(conv).catch(() => {});
        }
    }
});

// ── PLAN PEEK API — used by OpenClaw to get routing info for cold-start warnings ──
app.post('/api/plan', async (req, res) => {
    try {
        const messages = req.body.messages || [];
        const userQuestion = messages[messages.length - 1]?.content || '';
        if (!userQuestion) return res.status(400).json({ error: 'No message content' });

        // Run just the orchestrator routing step (no local model execution)
        // Use a no-op broadcastMsg to capture the routing plan
        let capturedPlan = null;
        const captureBroadcast = (msg) => {
            if (msg?.type === 'status' && msg.stage === 'routing') {
                // Extract model from routing message for cold-start hint
            }
        };

        const { toolRegistry: tr } = await import('../gateway/toolRegistry.js');
        const { native, gateway } = tr.getAllTools();
        const localModel = getBestModelForCapability('reasoning');
        const isLargeModel = ['qwen2.5:32b', 'gemma4:26b'].includes(localModel);

        res.json({
            plan: {
                local_model: localModel,
                needs_tool: false,
                is_large_model: isLargeModel,
            },
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

await loadMetrics();

// Discover all tools before accepting requests
await toolRegistry.discover();

// Restore persisted cron schedules from vault/schedules.json
await bootstrapScheduler();

// Wire up proactive event-driven handlers (C8)
let broadcastToAll = (msgObj) => {
    const payload = JSON.stringify(msgObj);
    if (!global.wss) return; // safeguard if called before wss is init
    for (const client of global.wss.clients) {
        if (client.readyState === 1) client.send(payload);
    }
};
// initEventHandlers deferred until after wss is initialized (a few lines below)

// Outcome-based routing reads verified results from the local DB. Initialised
// once at boot so getRoutedModel() can stay synchronous for its existing callers.
// If it fails, routing silently reverts to the name/role heuristic — degraded, but
// never broken.
initOutcomeRouting().catch(() => {});

// Load the language registry and hand the detector its snapshot.
//
// `detectLanguage` is synchronous and called from a dozen places, so it cannot
// await the registry per call. Until this resolves only built-ins are
// recognised — which is the correct degraded state: the detector and the
// executor then agree about a SMALLER set rather than disagreeing about a larger
// one, and disagreement is the failure mode (§4 Round 4), not incompleteness.
//
// Refusals are logged loudly. A language the operator registered that is not
// active must not look the same as one they never registered.
import('../utils/languageRegistry.js')
    .then(async ({ loadRegistry }) => {
        const { languages, refusals, integrity } = await loadRegistry({ force: true });
        const { primeDetector } = await import('../forge/detectLanguage.js');
        primeDetector(languages);
        const registered = Object.values(languages).filter((l) => l.source === 'registered');
        if (registered.length) {
            console.log(
                `   [CRUCIBLE] ${registered.length} registered runtime(s) active: ${registered.map((l) => l.name).join(', ')} (manifest ${integrity.state})`,
            );
        }
        for (const r of refusals) {
            console.warn(
                `\x1b[33m   [CRUCIBLE] Language "${r.language || 'manifest'}" REFUSED (${r.reason}): ${r.detail}\x1b[0m`,
            );
        }
    })
    .catch((e) => console.error('   [CRUCIBLE] Language registry failed to load:', e.message));

// Scheduled evidence export (v3 D2 T2). Asks whether it is DUE from a timestamp
// in the vault rather than firing on a cron: an in-process cron only fires while
// the process is running, so a desktop that is off at 02:00 would simply never
// export and nothing would say so. `priceWatch` records the same lesson, which
// `fleetAssessor` paid for first.
//
// Fire-and-forget: an unreachable share must never delay boot, and the local
// bundle is written before delivery is attempted, so the node never loses its
// evidence to a network problem.
import('../compliance/scheduledExport.js')
    .then(async ({ runScheduledExport, describeExportSchedule }) => {
        const { performEvidenceExport } = await import('../compliance/exportRun.js');
        const outcome = await runScheduledExport({
            performExport: performEvidenceExport,
            log: async (failure) =>
                logAudit(
                    null,
                    'COMPASS',
                    'COMPLIANCE_EXPORT_FAILED',
                    `Scheduled evidence export failed at the ${failure.stage} stage: ${failure.message}`,
                    failure,
                    'COMPASS',
                ),
        });
        if (outcome.ran) {
            console.log(
                outcome.delivered
                    ? `   [COMPASS] Scheduled evidence export delivered to ${outcome.deliveredTo}`
                    : `   [COMPASS] Scheduled evidence export written locally; delivery did not succeed.`,
            );
        }
        // A collection that has stopped working looks, from the far end, exactly
        // like a node with nothing to report. It is said at boot rather than
        // waiting to be asked.
        const health = await describeExportSchedule();
        if (!health.healthy) {
            console.warn(`\x1b[33m   [COMPASS] ${health.summary}\x1b[0m`);
        }
    })
    .catch((e) => console.error('   [COMPASS] Scheduled evidence export could not run:', e.message));

// Weekly published-price check. Decides for itself whether it is due, from a
// timestamp in the VAULT rather than a module variable — fleetAssessor's weekly
// cadence was broken by exactly that and fired on nearly every restart.
//
// Fire-and-forget: a pricing page being unreachable must never delay boot. It
// proposes only; nothing it finds changes a rate.
import('../economics/priceWatch.js')
    .then(async ({ runWeeklyPriceCheck }) => {
        const outcome = await runWeeklyPriceCheck();
        if (!outcome.ran) return;
        if (outcome.proposals > 0) {
            console.log(
                `   [COMPASS] ${outcome.proposals} published price change(s) awaiting review in Settings.`,
            );
        }
        for (const f of outcome.failedSources || []) {
            // Named, because an unreachable pricing page and a page with no
            // changes must not look the same from here.
            console.warn(
                `\x1b[33m   [COMPASS] Price source "${f.provider}" could not be read: ${f.reason}\x1b[0m`,
            );
        }
    })
    .catch((e) => console.error('   [COMPASS] Weekly price check failed to start:', e.message));

// ── THE ORCHESTRATOR IS NOT PRE-WARMED, AND USED TO SAY IT WAS ─────────────
// This block was a `try` around a single `console.log` that could not throw,
// wrapped in a `catch` that could not run, printing
//
//     [ORCH] Orchestrator model pre-warmed.
//
// directly beneath a comment reading "Pre-warm skipped since we use stateless
// cloud generation now." The comment was correct and the line beside it was not.
//
// Found 2026-08-22 while running the Linux container (ROADMAP-V3 R5a), in the
// same boot log as the fleet pre-warm reporting an absent model as ready. Two
// unrelated code paths, the same defect: a success line on a path that does no
// work. No claim is better than a false one, so there is no longer a line.
// ── AND THEN CHECK THE PINS AGAINST WHAT IT FOUND ──────────────────────────
//
// `refreshModels()` has just enumerated every declared host that answered, so
// the one fact needed to validate the operator's pillar pins is in memory right
// here and was never consulted.
//
// It cost days. Five of seven pillars pinned to models on a host whose forward
// was down, every turn degrading or dying, and the operator's report was "we have
// lost the routing accuracy" — three layers from the cause. The per-turn notice
// (§99) tells them one pillar at a time, after they have already waited for an
// answer. This tells them once, before anything is asked.
(async () => {
    // Bridges FIRST. A bridge opened after the model index is built leaves the
    // fleet believing that endpoint is empty — the exact "the models are not
    // there" report this work started from.
    try {
        const { startDeclaredBridges } = await import('../fleet/sshBridge.js');
        const { loadInferenceEndpoints, bindEndpointToBridge } =
            await import('../fleet/inferenceEndpoint.js');
        await startDeclaredBridges({ loadInferenceEndpoints, bindEndpointToBridge });
    } catch (e) {
        console.warn(`[BRIDGE] no bridges opened: ${e.message}`);
    }
    return refreshModels();
})()
    .then(async () => {
        try {
            const { auditPillarPins, renderPinAudit } = await import('../fleet/pinAudit.js');
            const { endpointsForModel } = await import('../fleet/inferenceEndpoint.js');
            const report = auditPillarPins(getFleetConfig(), {
                // Dispatchable, not "known". The distinction is the whole defect:
                // fleet_config.json keeps benchmark rows for models on hosts that
                // have not answered in days, so every "do we know this" check said
                // yes right up until Ollama returned 404.
                isDispatchable: (m) => endpointsForModel(m).length > 0,
                localFallbackFor: (role) => {
                    try {
                        return getBestModelForCapability(role) || null;
                    } catch {
                        return null;
                    }
                },
            });

            const summary = renderPinAudit(report);
            if (!summary) return;

            for (const line of summary.split('\n')) console.warn(`[FLEET] ${line}`);
            await logAudit(
                'boot',
                'CAIRN',
                'PILLAR_PINS_UNAVAILABLE_AT_BOOT',
                summary.split('\n')[0],
                { unavailable: report.unavailable, stranded: report.stranded },
                'CAIRN',
            );
            // Persistent, not a line that scrolls past: the panel keeps showing it
            // until the pins resolve. Silence is the failure being avoided here,
            // not the fallback itself.
            broadcastToAll({ type: 'pillar_pins_unavailable', report, summary });
        } catch (e) {
            // A boot diagnostic must never take the boot down with it.
            console.warn(`[FLEET] pin audit could not run: ${e.message}`);
        }
    })
    .catch(() => {});

const execAsync = promisify(exec);

// ── THE PORT GUARD ─────────────────────────────────────────────────────────
// This was `freePort()`, twenty lines inline, which killed whatever held the port
// at boot without asking — and on 2026-08-29 ended an operator session that had
// been running for 5.9 hours (§67.5). It now refuses instead, having identified
// what is on the port. `CAIRN_FORCE_PORT=1` restores the old behaviour explicitly.
//
// Moved to its own module because nothing tested it. A guard whose entire purpose
// is to NOT do something destructive is exactly the kind that passes review by
// inspection and fails in the one case nobody tried.
await ensurePortAvailable(PORT);

// ── COVERAGE (ADR-0019 §5) ──────────────────────────────────────────────────
// Opened here, before the port does, because a call can arrive as soon as it is
// open. This ran after the startup model probe until 2026-12-28, and the record
// then said CAIRN was not running at a time when it had already answered calls.
// After the port check, so that a second copy that cannot start writes nothing. It writes the gap
// record for whatever interval preceded this start, so the boundary is in the
// chain BEFORE any decision this run produces — a gap recorded after the first
// decision of the new run would sit in the wrong place in the timeline and imply
// coverage it did not have.
//
// A failure to open coverage must not stop the server. Refusing to start because
// the audit trail could not record its own boundary would take governance
// offline to protect a note about governance being offline.
try {
    const cov = openCoverage();
    if (cov.gap) {
        console.log(
            `   [LEDGER] Coverage gap recorded: ${cov.gap.payload.gapFrom} → ${cov.gap.payload.gapUntil} ` +
                `(${cov.gap.payload.boundary}). CAIRN cannot speak for that interval.`,
        );
    }
} catch (e) {
    console.warn('   [LEDGER] Coverage not opened:', e.message);
}

// Keep track of the TTS initialization promise so we can explicitly await it later
console.log(' Warm-loading Kokoro-82M TTS engine...');
const ttsInitPromise = initTTS();
ttsInitPromise.catch(() => {}); // safety net only — .catch() returns a new derived promise, it does NOT mutate ttsInitPromise itself, so preWarmModels's own await/catch below still sees the real rejection. This just stops Node from ever treating it as a genuinely unhandled rejection if something delays preWarmModels from reaching it.

/**
 * Opening message.
 *
 * Previously a hardcoded string asserting "All 7 Enterprise Pillars are online and
 * operational" regardless of edition or actual fleet state — false on an unlicensed
 * Community install, and the worst possible thing to open with, since it is a claim
 * the operator can immediately disprove.
 *
 * Now assembled from measured state, and it guides the operator through the
 * configuration that actually changes what CAIRN can do: licence activation and the
 * first SOTA assessment. If a weekly housekeeping digest is due, that is delivered
 * instead of repeating the onboarding checklist to someone already set up.
 */
async function generateWelcomeMessage(wsClient) {
    try {
        const owner = OWNER_NAME && OWNER_NAME !== 'User' ? OWNER_NAME : null;
        let text = null;

        // A configured operator gets the digest; a new one gets the guide. Both are
        // suppressed rather than padded when there is nothing genuine to say.
        const { loadOnboardingState, buildFirstRunMessage, markGreeted } =
            await import('../onboarding/firstRunGuide.js');
        const { isDigestDue, buildWeeklyDigest, markDigestDelivered } =
            await import('../onboarding/weeklyDigest.js');

        const onboarding = await loadOnboardingState();
        if (onboarding.greetedAt && (await isDigestDue())) {
            text = await buildWeeklyDigest({ ownerName: owner });
            if (text) await markDigestDelivered();
        }

        if (!text) {
            text = await buildFirstRunMessage({ ownerName: owner });
            await markGreeted();
        }

        if (wsClient && wsClient.readyState === 1 && text) {
            wsClient.send(JSON.stringify({ type: 'welcome_message', text: text.trim() }));
        }
    } catch (err) {
        console.error('[WELCOME] Failed to generate welcome message:', err);
        // Never leave the pane empty on a failure here, but do not invent status
        // either — say only what is certainly true.
        if (wsClient && wsClient.readyState === 1) {
            wsClient.send(
                JSON.stringify({
                    type: 'welcome_message',
                    text: 'CAIRN Trust Fabric is running locally. I could not read the current configuration state, so I am not going to guess at it. Ask me for a status report and I will check again.',
                }),
            );
        }
    }
}

const server = app.listen(PORT, BIND_HOST, async () => {
    const url = `http://localhost:${PORT}`;
    console.log(`\n${AGENT_NAME} Hub running on ${url}`);
    if (!isLoopbackPeer(BIND_HOST) && BIND_HOST !== '::1') {
        console.warn(
            `[SECURITY] Control plane bound to ${BIND_HOST}:${PORT} — reachable from the network. ` +
                `Every non-loopback request requires the session token in ${VAULT_DIR}\\session_token.txt. ` +
                `Bind 127.0.0.1 (unset CAIRN_BIND_HOST) to keep it local-only.`,
        );
    }

    // Auto-start interest tracker daemon.
    //
    // The return value is checked now. This was fire-and-forget against a script
    // that is not in the vault on this machine, so every launch spawned `node`
    // at a path that does not exist and recorded the corpse as an exited daemon.
    // Its absence is not an error worth interrupting startup for — it is optional
    // — but "we tried and it is not there" and "it is running" must not look the
    // same from the log.
    const tracker = startDaemon('interest_tracker.js');
    if (!tracker.started) console.log(`[DAEMON] Interest tracker not started — ${tracker.reason}`);

    // ── THE MEMORY COMPILER'S ONE PRODUCTION CALLER (2.10.15) ───────────────
    //
    // startSleepCycle() was the only route to runMemoryCompiler(), and nothing
    // called it: consolidation into knowledge notes and recency decay had never
    // run in any release (HANDOVER §146.6). It runs the compiler after ten
    // minutes idle, at most every twelve hours, through the fleet's governed
    // model path. tests/memory_compiler.test.js fails if this call goes.
    startSleepCycle();

    // ── WHOSE VAULT IS THIS? (ADR-0021 §4) ─────────────────────────────────
    //
    // Here rather than inside `resolveIdentity()` on purpose. Identity is cached
    // for the process lifetime, so an identity resolved before adoption would
    // carry a stale answer for the rest of the run. Adoption is a startup event
    // and is written once; `describeVaultOwnership()` answers on demand after.
    //
    // The operator is TOLD, in both directions. A silent adoption is
    // indistinguishable from a vault that had always been owned, and a silent
    // mismatch is the case most worth seeing.
    try {
        const { resolveIdentity } = await import('../trust/governanceGate.js');
        const { adoptVault, OWNERSHIP_STATE } = await import('../trust/vaultOwner.js');
        const result = adoptVault(await resolveIdentity());
        if (result.adopted) console.log(`[VAULT] ${result.reason}`);
        else if (result.state === OWNERSHIP_STATE.OWNED_BY_ANOTHER) console.warn(`[VAULT] ${result.reason}`);
        else if (result.state === OWNERSHIP_STATE.UNREADABLE) console.warn(`[VAULT] ${result.reason}`);
    } catch (e) {
        // Startup does not fail over an attribution record.
        console.warn(`[VAULT] Ownership could not be resolved: ${e.message}`);
    }

    // Auto-launch Agent UI in default browser (handled by Electron main.js)
    console.log(`[SYSTEM] ${AGENT_NAME} Server running. Waiting for Desktop App to connect...`);
});

/**
 * The listen outcome, for a caller that has a screen.
 *
 * `null` while listening is still pending or has succeeded. Electron's main
 * process reads it to show a dialog a person can act on instead of the stack
 * trace above.
 */
let listenError = null;
export function getListenError() {
    return listenError;
}

server.on('error', (err) => {
    listenError = { code: err?.code ?? null, port: PORT, message: describeListenError(err, PORT) };
    // Console first, because the headless service has no dialog and this is the
    // only place its operator will see it.
    console.error(`\n[SERVER] ${listenError.message}\n`);
    // Deliberately NOT rethrown and NOT process.exit(). Rethrowing is what
    // produced the dialog; exiting here would kill the Electron process with no
    // window and no explanation, which is the same failure more quietly. The
    // caller decides — see `bootServerOnce`.
});

export function closeServer() {
    console.log('[SERVER CLEANUP] Executing strict server shutdown...');
    // FIRST, before anything can fail. This is the single choke point every
    // clean exit passes through — signals, Electron's before-quit, and the
    // headless entry point all land here — and it is the only chance to name the
    // moment CAIRN stopped. Any later and a throw from a daemon teardown would
    // downgrade a clean shutdown into one indistinguishable from a crash.
    try {
        closeCoverage({ reason: 'clean-shutdown' });
    } catch (e) {
        console.error('[SERVER CLEANUP] Coverage close skipped:', e.message);
    }
    try {
        killAllDaemons();
    } catch (e) {
        console.error('[SERVER CLEANUP] Error killing daemons:', e.message);
    }
    try {
        if (global.wss) global.wss.close();
    } catch (e) {
        console.error('[SERVER CLEANUP] Error closing WebSocket:', e.message);
    }
    try {
        if (server) server.close();
    } catch (e) {
        console.error('[SERVER CLEANUP] Error closing HTTP server:', e.message);
    }
}

process.on('SIGTERM', closeServer);
process.on('SIGINT', closeServer);

const wss = new WebSocketServer({
    server,
    verifyClient: (info, done) => {
        // Same rule as the HTTP guard, and for the same reason: locality is the
        // socket peer, never the `Origin` header (which a non-browser client sets
        // freely, and which carried a stale `:3000` that failed on any other
        // port). A remote WebSocket client needs the token in `?auth=`.
        const remoteIp = info.req.socket?.remoteAddress || '';
        if (isLoopbackPeer(remoteIp)) return done(true);

        const urlParams = new URLSearchParams(info.req.url.split('?')[1]);
        const token = urlParams.get('auth');

        if (token === SESSION_TOKEN) {
            return done(true);
        }

        done(false, 401, 'Unauthorized Token');
    },
});
global.wss = wss;
// ── ATTACHED HERE, AND NOT WHERE THE HANDLER IS WRITTEN ─────────────────────
// It used to be attached 1,600 lines below, after the startup model probe. For
// those seconds a console could connect, be sent an approval prompt and answer
// it, and nobody was listening: the prompt closed, and the call waited five
// minutes to be refused. Found 2026-12-28; `tests/console_answers_at_startup`.
wss.on('connection', onConsoleConnection);

let warmupHistory = [];
let warmupStartState = null;
let warmupLastState = null;
// Where inference resolved to at boot. Kept for the same reason as the warmup
// history: a client that connects after the sequence has run would otherwise
// have no way to learn it, and the panel would sit empty on a working node.
let fleetResolutionState = null;

// Intercept broadcasts to capture warmup sequence for late-connecting clients
const originalBroadcastToAll = broadcastToAll;
broadcastToAll = function (msg) {
    if (msg.type === 'fleet_resolution') fleetResolutionState = msg;
    if (msg.type === 'warmup_progress' || msg.type === 'warmup_complete') {
        if (msg.type === 'warmup_progress' && msg.phase === 'start') {
            warmupHistory = [];
            warmupStartState = msg;
        }
        warmupHistory.push(msg);
        warmupLastState = msg;
    }
    originalBroadcastToAll(msg);
};

// ── BOOT RESOLVES PLACEMENT. IT DOES NOT LOAD MODELS ────────────────────────
//
// This used to pick the two best models by role and load them into VRAM with
// `keep_alive: '24h'`, before anything had been asked of CAIRN.
//
// ── WHY THAT WAS WRONG ONCE INFERENCE COULD LEAVE THIS MACHINE ──────────────
//
// The models were chosen by `getBestModelForCapability()`, which scored them against
// THIS machine's memory, and were loaded onto whatever `baseForModel()` resolved
// — which, before the fix in `inferenceEndpoint.js`, was always this machine.
// So every boot ended with the desktop's models pinned in the desktop's VRAM for
// twenty-four hours, and the first turn then had every reason to use them: they
// were the ones loaded, on the host that was warm. The operator's declared
// accelerator sat idle while CAIRN reported a fleet that was "ready".
//
// **Reported from a live install on 2026-08-24:** *"after restart, CAIRN loads
// the desktop models into ollama and then uses those, it doesn't route to the
// spark."* That is this block.
//
// ── AND WHY LAZY IS THE RIGHT SHAPE, NOT MERELY THE SAFE ONE ────────────────
//
// A pre-warm has to guess two things before the operator has said anything:
// WHICH model, and WHERE. Boot is the moment when it knows least about both.
// After the first turn it has to guess neither — the pillar is known, the
// allocation is resolved, and the host follows from the registry. So the load
// moves to first use, where it is a fact rather than a prediction, and the same
// path covers this machine, a LAN accelerator, and a container that does not
// exist yet, without any of them being special-cased here.
//
// What boot does instead is RESOLVE: enumerate every declared endpoint, index
// which host holds which model, assign the pillar roles, and say so. That is
// work worth doing eagerly, because it is exactly what the first turn needs in
// order not to guess.
//
// The TTS engine is still loaded here. It is not an Ollama model, it has no
// endpoint to resolve, and voice output is unusable until it is up.
try {
    broadcastToAll({
        type: 'warmup_progress',
        phase: 'start',
        total: 1,
        warmed: 0,
        models: [{ name: 'Scanning Fleet...', sizeGB: 0, status: 'loading' }],
    });

    // Enumerates every declared endpoint, publishes the model index that
    // `baseForModel()` routes on, and assigns the pillar roles.
    await refreshModels();

    const { loadInferenceEndpoints, probeAllEndpoints, describeInferencePlacement } =
        await import('../fleet/inferenceEndpoint.js');
    const reg = loadInferenceEndpoints();
    const probes = await probeAllEndpoints().catch(() => []);
    const placement = describeInferencePlacement();

    // Named per host, because "3 endpoints, 1 unreachable" is the summary an
    // operator cannot act on.
    for (const p of probes) {
        const ep = reg.endpoints.find((e) => e.id === p.id);
        console.log(
            p.reachable
                ? `   [FLEET] ${p.id} (${ep?.boundary}) reachable — ${p.models.length} model(s), ${p.latencyMs}ms`
                : `   [FLEET] ${p.id} (${ep?.boundary}) did not answer: ${p.error}`,
        );
    }
    console.log(
        placement.offMachine
            ? `   [FLEET] Inference defaults to ${placement.active.label} (${placement.active.url}) at the ${placement.boundary} boundary. Models load on first use.`
            : `   [FLEET] Inference defaults to this machine. Models load on first use.`,
    );

    // The splash listens for this and shows where inference will run. It is not
    // a warmup event: nothing has been loaded and it must not imply otherwise.
    broadcastToAll({
        type: 'fleet_resolution',
        defaultId: reg.defaultId,
        pillars: reg.pillars || {},
        placement,
        endpoints: reg.endpoints.map((e) => {
            const p = probes.find((h) => h.id === e.id);
            return {
                id: e.id,
                label: e.label,
                boundary: e.boundary,
                reachable: p?.reachable ?? null,
                models: p?.models?.length ?? 0,
                latencyMs: p?.latencyMs ?? null,
                error: p?.error ?? null,
            };
        }),
    });

    const ttsTask = [{ name: 'Kokoro-82M (TTS)', sizeGB: 0.1, promise: ttsInitPromise }];
    console.log(`   [FLEET] Loading Kokoro-82M TTS engine...`);
    preWarmModels([], broadcastToAll, ttsTask).catch((err) =>
        console.error('[FLEET] TTS load error:', err.message),
    );
} catch (e) {
    console.warn('   [FLEET] Fleet resolution skipped:', e.message);
}

// Now that wss exists, initialise proactive event handlers with the live broadcaster
initEventHandlers(broadcastToAll);
initProactiveDaemon(broadcastToAll);
initLedgerVerification();

initEvidenceStalenessWatch();
initPersistentDaemons();

// Fleet lifecycle: trigger 1 (fresh install, full benchmark) or trigger 2
// (app start, cheap staleness check) — decided inside runBootFleetCheck.
// Deliberately fire-and-forget: the server should accept requests
// immediately, not block startup on a benchmark run. See
// src/fleet/lifecycle.js for why there's no background polling interval
// doing this instead.
import('../fleet/lifecycle.js').then(({ runBootFleetCheck }) => {
    runBootFleetCheck(broadcastToAll).catch((e) => console.error('[FLEET] Boot check failed:', e.message));
});

import('../fleet/fleetAssessor.js').then(({ scheduleWeeklyFleetAssessor }) => {
    scheduleWeeklyFleetAssessor(broadcastToAll);
});

app.post('/api/daemon/notify', (req, res) => {
    const { title, message } = req.body;
    if (message) {
        broadcastToAll({ type: 'notification', title: title || 'Daemon Alert', message });
        import('node-notifier')
            .then((notifier) => {
                notifier.default.notify({ title: title || 'Cairn Daemon', message });
            })
            .catch((err) => console.error('[DAEMON] Failed to trigger OS notification', err));
    }
    res.json({ success: true });
});

app.post('/api/strix/run', (req, res) => {
    const strixPath = path.join(ROOT_DIR, 'enterprise', 'strix', 'index.js');
    broadcastToAll({ type: 'strix_status', status: 'running' });
    execFile('node', [strixPath], { timeout: 300000 }, async (err, stdout, stderr) => {
        const reportPath = path.join(VAULT_DIR, 'strix_audit_report.md');
        let report = 'Audit completed, but report could not be read.';
        try {
            await fs.access(reportPath);
            report = await fs.readFile(reportPath, 'utf8');
        } catch {}

        broadcastToAll({
            type: 'strix_status',
            status: 'complete',
            report,
            error: err ? stderr || err.message : null,
        });
    });
    res.json({ success: true, message: 'Strix audit started in background' });
});

app.post('/api/ratchet/run', (req, res) => {
    const ratchetPath = path.join(ROOT_DIR, 'tests', 'ratchet.js');
    broadcastToAll({ type: 'ratchet_status', status: 'running' });
    execFile('node', [ratchetPath], { timeout: 600000 }, async (err, stdout, stderr) => {
        // 10 min timeout
        const proposalPath = path.join(VAULT_DIR, 'ratchet_proposal.json');
        let proposal = 'Ratchet completed, but proposal could not be read.';
        try {
            await fs.access(proposalPath);
            proposal = await fs.readFile(proposalPath, 'utf8');
        } catch {}

        broadcastToAll({
            type: 'ratchet_status',
            status: 'complete',
            proposal,
            error: err ? stderr || err.message : null,
        });
    });
    res.json({ success: true, message: 'Autoresearch Ratchet started in background' });
});

app.get('/api/system/approvals', async (req, res) => {
    res.json(await getWhitelist());
});

app.get('/api/system/prerequisites', async (req, res) => {
    try {
        res.json(await checkPrerequisites());
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── SYSTEM HEALTH & TELEMETRY ────────────────────────────────────────────────
// ── UPDATE NOTIFICATION ──────────────────────────────────────────────────────
//
// A NOTIFIER, not an updater. `docs/RELEASE-CHECKLIST.md` records why there is no
// auto-install and the reason still holds: an updater running with
// `verifyUpdateCodeSignature: false` — CAIRN's setting, because there is no
// code-signing certificate — is a mechanism for silently installing unsigned code.
// Nothing below downloads or executes anything. See src/updates/releaseCheck.js.

/** What the panel renders. Never makes a request — reads the cached result. */
app.get('/api/updates/status', async (req, res) => {
    try {
        const { readUpdateSettings } = await import('../updates/updateSettings.js');
        const { keyFingerprint, RELEASE_HOST } = await import('../updates/releaseCheck.js');
        const s = await readUpdateSettings();
        res.json({
            enabled: s.updateCheckEnabled,
            currentVersion: VERSION,
            lastResult: s.lastResult,
            // Named so the panel can tell the operator exactly which host would be
            // contacted before they consent, rather than after.
            host: RELEASE_HOST,
            signingKeyFingerprint: keyFingerprint(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── LEDGER ANCHORING (ADR-0020 §5, ROADMAP-V3 R4) ────────────────────────────
// The second outbound feature in the product, and it follows the first one's
// shape deliberately: name the host before consent is given, not after.

/** What the panel renders. Never makes a request. */
app.get('/api/ledger/anchor/status', async (req, res) => {
    try {
        const { readAnchorSettings } = await import('../trust/anchorSettings.js');
        const { describeAnchoring } = await import('../trust/ledgerAnchor.js');
        const { anchorCoverage } = await import('../trust/ledgerStore.js');
        const s = await readAnchorSettings();
        res.json({
            ...describeAnchoring({ enabled: s.anchoringEnabled, authority: s.authority }),
            lastResult: s.lastResult,
            coverage: anchorCoverage(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Record consent, and the authority it is consent FOR. */
app.post('/api/ledger/anchor/settings', async (req, res) => {
    try {
        const { enabled, authority } = req.body || {};
        const { setAnchoring } = await import('../trust/anchorSettings.js');
        const next = await setAnchoring({ enabled, authority });

        await logAudit(
            null,
            'CAIRN',
            next.anchoringEnabled ? 'LEDGER_ANCHOR_ENABLED' : 'LEDGER_ANCHOR_DISABLED',
            next.anchoringEnabled
                ? `The operator permitted CAIRN to send checkpoint hashes to ${next.authority} for RFC 3161 timestamping.`
                : 'The operator withdrew permission to contact a timestamp authority.',
            { authority: next.authority },
            'CAIRN',
        );

        res.json({ enabled: next.anchoringEnabled, authority: next.authority });
    } catch (err) {
        // A refusal here is a policy refusal (no authority, not https, not a URL),
        // so it is a 400 and the message is the operator's to act on.
        res.status(400).json({ error: err.message });
    }
});

/** Anchor checkpoints that have none. Explicit: nothing anchors on its own. */
app.post('/api/ledger/anchor/run', async (req, res) => {
    try {
        const { anchorPendingCheckpoints } = await import('../trust/anchorSettings.js');
        res.json(await anchorPendingCheckpoints({ limit: Number(req.body?.limit) || 10 }));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Record consent. The only thing that permits an outbound request. */
app.post('/api/updates/settings', async (req, res) => {
    try {
        const { enabled } = req.body || {};
        if (typeof enabled !== 'boolean') {
            return res.status(400).json({ error: 'enabled must be true or false' });
        }
        const { setUpdateCheckEnabled } = await import('../updates/updateSettings.js');
        const next = await setUpdateCheckEnabled(enabled);
        await logAudit(
            null,
            'CAIRN',
            enabled ? 'UPDATE_CHECK_ENABLED' : 'UPDATE_CHECK_DISABLED',
            enabled
                ? 'The operator permitted CAIRN to contact the release feed to check for a newer version.'
                : 'The operator withdrew permission to contact the release feed.',
            { host: 'api.github.com' },
            'CAIRN',
        );
        res.json({ enabled: next.updateCheckEnabled });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Run a check now. Refuses unless consent was recorded — see checkForUpdate. */
app.post('/api/updates/check', async (req, res) => {
    try {
        const { readUpdateSettings, recordLastResult } = await import('../updates/updateSettings.js');
        const { checkForUpdate } = await import('../updates/releaseCheck.js');
        const settings = await readUpdateSettings();
        // Settings are passed rather than consulted inside, so the gate is visible
        // at the call site and one place decides.
        const result = await checkForUpdate({ settings });
        await recordLastResult(result);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/system/health', async (req, res) => {
    try {
        const diagnostics = await getPcDiagnostics();
        let totalTokens = 0;
        let totalInferences = 0;
        try {
            const raw = await fs.readFile(path.join(VAULT_DIR, 'telemetry.json'), 'utf8');
            const lines = raw.trim().split('\n');
            for (const line of lines) {
                if (!line) continue;
                const data = JSON.parse(line);
                totalTokens += data.tokens || 0;
                totalInferences++;
            }
        } catch {
            /* no telemetry yet */
        }

        const health = {
            models: effectiveModelRegistry(),
            hardware: diagnostics,
            metrics: { tokensGenerated: totalTokens, localInferences: totalInferences },
            issues: [],
        };
        if (!CLOUD_API_KEY)
            health.issues.push(
                'Cloud API key is missing. Cloud orchestration disabled. Add a key in Settings.',
            );
        if (Object.keys(MODEL_REGISTRY).length === 0) {
            // Say what actually happened. "Ensure Ollama is running" is advice
            // aimed at the wrong person when the truth is that CAIRN tried to
            // launch it, from paths it can list, and failed — the operator goes
            // and checks a service that is installed and fine, and learns
            // nothing. `getLastOllamaFailure()` carries the launch reason when
            // there is one, and is null when the fleet is simply empty.
            const ollamaFailure = getLastOllamaFailure();
            health.issues.push(
                ollamaFailure ||
                    'No Ollama models found. Ollama is reachable but reported no installed models — pull a model, or run the fleet assessment for recommendations.',
            );
            // Exposed as its own field, not only inside the issues prose, so the
            // panel can distinguish "could not start Ollama" from "Ollama is up
            // and has nothing installed". Those need different actions.
            health.ollamaFailure = ollamaFailure;
        }

        // ── A DEFERRED BENCHMARK IS DISCLOSED, NOT SILENTLY DEFERRED ───────
        //
        // The boot check no longer starts a benchmark on hardware CAIRN does not
        // own. That is only defensible if the operator can SEE that the
        // measurement is missing and why — a silent skip is what it replaced,
        // and the silent version ran for ever without anybody noticing.
        //
        // Read from `untestedModels()` rather than re-filtering the registry
        // here: two copies of "which models have no data" is how the settings
        // panel and the selector came to disagree about the fleet.
        try {
            const { untestedModels } = await import('../fleet/lifecycle.js');
            const { elsewhere } = untestedModels();
            if (elsewhere.length) {
                health.issues.push(
                    `${elsewhere.length} model(s) have no benchmark data and run on another host (${elsewhere.join(', ')}). ` +
                        `CAIRN does not start that automatically — it loads the model into memory it does not own. ` +
                        `Run the capability benchmark when that host is free.`,
                );
            }
        } catch {
            /* the health report is not worth failing over a lifecycle import */
        }

        if (systemHardwareProfile && systemHardwareProfile.ramGB) {
            // ── ABOUT THIS MACHINE, SO ONLY ABOUT MODELS THIS MACHINE RUNS ──
            //
            // This measured every assigned model against this desktop's RAM,
            // including the ones assigned to an accelerator. The operator saw
            //
            //     Warning: Assigned model qwen3.5:122b (81.4GB) exceeds safe
            //     memory limits (31GB RAM). This causes severe VRAM thrashing…
            //
            // about a model that was never going to touch this machine's memory,
            // on a node whose whole point was that it did not have to. Every
            // clause of it was false, and it appeared on the panel the operator
            // consults to find out whether their fleet is healthy.
            const { baseForModel, endpointForUrl, LOCAL_ENDPOINT_ID } =
                await import('../fleet/inferenceEndpoint.js');
            for (const [name, meta] of Object.entries(MODEL_REGISTRY)) {
                if (meta.role) {
                    // Only warn for assigned models
                    const sizeGB = parseFloat(meta.size) || 0;
                    const runsHere =
                        (endpointForUrl(baseForModel(name, meta.role))?.id || LOCAL_ENDPOINT_ID) ===
                        LOCAL_ENDPOINT_ID;
                    if (runsHere && sizeGB > systemHardwareProfile.ramGB - 2) {
                        health.issues.push(
                            `Warning: Assigned model ${name} (${sizeGB}GB) exceeds safe memory limits (${systemHardwareProfile.ramGB}GB RAM). This causes severe VRAM thrashing and slow token generation.`,
                        );
                    }
                }
            }
        }

        res.json(health);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/system/telemetry', async (req, res) => {
    try {
        const raw = await fs.readFile(path.join(VAULT_DIR, 'telemetry.json'), 'utf8');
        const lines = raw.split('\n').filter((l) => l.trim() !== '');
        const data = lines.map((l) => JSON.parse(l));
        res.json(data);
    } catch {
        res.json([]);
    }
});

let currentBenchmarkAbort = null;

app.post('/api/system/benchmark', async (req, res) => {
    const { onlyModels, rapid } = req.body || {};
    try {
        const { refreshModels } = await import('../fleet/index.js');
        await refreshModels();
    } catch (e) {}

    if (currentBenchmarkAbort) {
        currentBenchmarkAbort.abort();
    }
    currentBenchmarkAbort = new AbortController();

    runCapabilityBenchmark(
        (msgObj) => {
            if (!global.wss) return;
            global.wss.clients.forEach((c) => {
                if (c.readyState === 1) c.send(JSON.stringify(msgObj));
            });
        },
        currentBenchmarkAbort.signal,
        { onlyModels, rapid },
    )
        .finally(() => {
            currentBenchmarkAbort = null;
        })
        .catch((e) => console.error(e));

    res.json({ status: 'started' });
});

app.post('/api/system/benchmark/cancel', (req, res) => {
    if (currentBenchmarkAbort) {
        currentBenchmarkAbort.abort();
        currentBenchmarkAbort = null;
    }
    res.json({ status: 'cancelled' });
});

app.post(['/api/fleet/refresh', '/api/models/refresh'], async (req, res) => {
    try {
        const { refreshModels } = await import('../fleet/index.js');
        await refreshModels();
        const modelCount = Object.keys(MODEL_REGISTRY || {}).length;
        res.json({
            success: true,
            message: `Fleet discovery complete: ${modelCount} models detected.`,
            count: modelCount,
            models: Object.keys(MODEL_REGISTRY || {}),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/fleet/delete-model
 *
 * THIS ROUTE WAS DECLARED TWICE. Express serves the first registration, so the
 * second — which shelled out to `ollama rm` and purged fleet_config.json — never
 * ran. Its doc comment described behaviour the product did not have: deletion
 * left the model in fleet_config, and the only place that said otherwise was
 * unreachable code.
 *
 * The surviving route is this one, plus the purge folded in. Deliberately NOT the
 * other way round: the dead copy interpolated a client-supplied `modelName`
 * straight into a shell command, so keeping it would have traded a documentation
 * bug for a command-injection surface. Ollama's HTTP API takes the name as data.
 *
 * A model holding a role is refused rather than deleted. Removing
 * qwen2.5-coder:14b silently stripped PATH, FORGE and CRUCIBLE, and the operator
 * found out when the next turn picked something else.
 */
app.post('/api/fleet/delete-model', async (req, res) => {
    const { modelName } = req.body;
    if (!modelName || typeof modelName !== 'string') {
        return res.status(400).json({ error: 'modelName is required' });
    }
    try {
        const { refreshModels } = await import('../fleet/index.js');

        // Server-side guard. The UI already hides assigned models, but a UI that
        // hides a destructive option is a convenience, not a control — anything
        // reaching this endpoint by another path gets the same answer.
        //
        // MODEL_REGISTRY is the same object /api/system/health serves as
        // `models`, so this guard and the panel agree by construction rather than
        // by two lookups that could diverge.
        try {
            const entry = MODEL_REGISTRY?.[modelName];
            if (entry?.role && entry.role !== 'unassigned' && entry.role !== 'none') {
                return res.status(409).json({
                    error: `${modelName} is assigned to ${entry.role}. Reassign that role first — deleting it now would leave the role to fall back to whatever the benchmarks pick next, with no record of why it changed.`,
                    assignedTo: entry.role,
                });
            }
        } catch {
            /* registry unavailable: fall through rather than block the delete */
        }

        const response = await fetch(`${OLLAMA_URL}/api/delete`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: modelName }),
        });
        if (!response.ok) {
            throw new Error(`Ollama delete returned HTTP ${response.status}`);
        }

        // Purge from fleet_config.json — the behaviour the dead route documented.
        // Without it a deleted model kept its benchmark entry and could be
        // re-selected as a role's "best" model despite no longer existing.
        try {
            const fleetPath = path.join(VAULT_DIR, 'fleet_config.json');
            const cfg = JSON.parse(await fs.readFile(fleetPath, 'utf8'));
            if (cfg && typeof cfg === 'object' && modelName in cfg) {
                delete cfg[modelName];
                await fs.writeFile(fleetPath, JSON.stringify(cfg, null, 2), 'utf8');
            }
        } catch {
            /* fleet_config may not exist yet — not a reason to fail the delete */
        }

        if (MODEL_REGISTRY && modelName in MODEL_REGISTRY) {
            delete MODEL_REGISTRY[modelName];
        }

        await refreshModels();
        res.json({ success: true, message: `Model ${modelName} deleted` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * GET /api/fleet/superseded
 *
 * Installed models a newer generation of the same model has replaced.
 *
 * Ollama never removes anything, so a fleet quietly accumulates generations —
 * qwen2.5 sitting next to qwen3, several gigabytes each, with nothing anywhere
 * pointing it out. This answers the question; it does not act on the answer.
 * Deletion stays where it already is, behind `/api/fleet/delete-model`, which
 * refuses a model that holds a role.
 *
 * The role each model holds travels with the list, because "you can delete this"
 * and "you can delete this, but it is currently CAIRN's trust gate" are different
 * propositions and the panel must be able to tell them apart. Models holding a
 * role are reported rather than filtered out: omitting them would leave the
 * operator with a superseded model, no proposal, and no explanation of why it was
 * not mentioned.
 */
app.get('/api/fleet/superseded', async (req, res) => {
    try {
        const { findSupersededModels } = await import('../fleet/supersession.js');
        const models = MODEL_REGISTRY || {};

        const rolesByModel = {};
        for (const [name, data] of Object.entries(models)) {
            if (data?.role && data.role !== 'unassigned' && data.role !== 'none') {
                rolesByModel[name] = data.role;
            }
        }

        const superseded = findSupersededModels(Object.keys(models), { rolesByModel });

        // `scanned` so an empty list can be read. Zero superseded out of eleven
        // models is a finding; zero out of zero means the registry has not
        // populated, and without this figure the two render identically.
        res.json({ ok: true, scanned: Object.keys(models).length, superseded });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message, superseded: [] });
    }
});

// Bounded per-role sliding-scale weight preferences. See getBestModelForCapability
// in src/fleet/index.js — values are clamped server-side regardless of
// what's sent here, this is guidance, not an open text field.
app.post('/api/fleet/role-preference', async (req, res) => {
    const { role, speedWeight, accuracyWeight } = req.body;
    if (!role) return res.status(400).json({ error: 'role is required' });
    try {
        const { saveRolePreference, refreshModels } = await import('../fleet/index.js');
        const saved = await saveRolePreference(role, { speedWeight, accuracyWeight });
        await refreshModels(); // re-apply role scoring immediately with the new weights, no restart needed
        res.json({ status: 'saved', role, preference: saved });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/fleet/role-preference', async (req, res) => {
    try {
        const { getRolePreferences } = await import('../fleet/index.js');
        res.json(getRolePreferences());
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * This machine, as the library filters understand it.
 *
 * `hostMeasured` is the point. A missing hardware profile used to become
 * `headroomGB: 8` with no platform tags, which is a real and plausible small
 * machine — so a 128GB host with an unprobed profile was filtered identically to
 * a laptop, and nothing said so. The fallback is kept, because a browsable list
 * beats an error, and it is now labelled.
 */
/**
 * ── ONE DESCRIPTION OF THIS MACHINE, AND IT MOVED OUT OF HERE ───────────────
 * This function used to build the host shape inline. It was the only place that
 * knew how, so it was reachable only by code holding an HTTP request — and the
 * recommendation path in the fleet harness, which needed the same answer, used a
 * single memory figure instead. Two answers to one question, with the weaker one
 * making the recommendations.
 *
 * It now delegates to src/hardware/host.js, which carries the reasoning that was
 * written here: probe on demand rather than assume, keep VRAM and system memory
 * apart, and report an unprobed host as unprobed. The name is kept because the
 * call sites read well with it.
 */
async function describeHostForLibrary() {
    const { describeHost } = await import('../hardware/host.js');
    return describeHost();
}

/**
 * Which host to assess the library against — this machine by default, or a
 * declared endpoint the operator picked via `?endpoint=<id>`.
 *
 * `hostFromEndpoint()` already answers "no hardware declared for this one"
 * with every capacity field null rather than a borrowed or assumed number —
 * `assessVariant()` reads that as unknown fit, so there is no separate
 * not-found branch to write here: an unrecognised id falls through
 * `getEndpoint()` to the registry's own default, the same fallback every
 * other endpoint-aware route in this file already uses.
 */
async function hostForRequest(req) {
    const wanted = typeof req.query.endpoint === 'string' ? req.query.endpoint.trim() : '';
    if (!wanted) return describeHostForLibrary();
    const { getEndpoint, hostFromEndpoint, LOCAL_ENDPOINT_ID } =
        await import('../fleet/inferenceEndpoint.js');
    if (wanted === LOCAL_ENDPOINT_ID) return describeHostForLibrary();
    const ep = getEndpoint(wanted);
    if (ep.id === LOCAL_ENDPOINT_ID) return describeHostForLibrary();
    return hostFromEndpoint(ep);
}

/**
 * Browse the model registry CAIRN installs from, filtered for this machine.
 *
 * Read-only and advisory. It proposes; nothing here installs, on the same rule
 * that makes `acceptProposal` the sole writer of vault/pricing.json.
 *
 * Query: ?capability=tools&role=forge&runnableOnly=1
 */
app.get('/api/fleet/library', async (req, res) => {
    try {
        const { recommendFleet, meetsRole, PILLARS, ROLE_REQUIREMENTS } =
            await import('../fleet/modelAdvisor.js');
        const { scoreModels } = await import('../learning/outcomeRouting.js');
        const { fetchLibraryPage, parseLibraryIndex, LIBRARY_SOURCE } =
            await import('../fleet/modelLibrary.js');

        // ── AN UNPROBED HOST IS NOT AN 8GB HOST ──────────────────────────
        // The first version defaulted to 8GB and an empty platform list when the
        // hardware profile was absent, which happens in the headless server
        // process where getHardwareProfile() has not run. That silently filters a
        // 128GB machine as though it were small, and the answer is
        // indistinguishable from a real measurement. `hostMeasured` travels with
        // it so the panel states which it has.
        //
        // `?endpoint=<id>` assesses against a declared endpoint instead — see
        // hostForRequest() — so the library can answer "what fits on the
        // accelerator" and not only "what fits on this desktop".
        const host = await hostForRequest(req);

        const page = await fetchLibraryPage(LIBRARY_SOURCE.index);
        if (!page.ok) {
            // 502, not 200-with-empty-list. An unreachable registry and a filter
            // that matched nothing are different facts, and only one is worth
            // retrying — returning [] for both is the defect this whole area was
            // rebuilt to remove.
            return res.status(502).json({ ok: false, reason: page.reason, models: [] });
        }
        const parsed = parseLibraryIndex(page.body);
        if (!parsed.ok) return res.status(502).json({ ok: false, reason: parsed.reason, models: [] });

        // This machine's own Tier 2 results, injected so the advisor stays pure.
        // Absent data contributes nothing rather than a default — an unmeasured
        // model is ordered on published facts, not penalised for a run that never
        // happened.
        const measuredFor = (capabilityName) => {
            try {
                const rows = scoreModels(capabilityName);
                const out = {};
                for (const r of rows) {
                    // scoreModels already camelCases and computes `trusted`.
                    // Reading the raw SQL name `success_rate` here rendered
                    // "measured here: NaN% over 4 runs" in the panel — a
                    // measurement-shaped label with no measurement in it, caught
                    // by looking at the running page rather than by a test.
                    out[r.model] = {
                        observations: r.observations,
                        successRate: r.successRate,
                        trusted: r.trusted,
                    };
                }
                return out;
            } catch {
                return {};
            }
        };

        const { capability, role } = req.query;
        let models = parsed.entries;
        if (capability) {
            const wanted = String(capability).split(',').filter(Boolean);
            models = models.filter((m) => wanted.every((c) => (m.capabilities || []).includes(c)));
        }
        if (role && PILLARS.includes(String(role))) {
            models = models.filter((m) => meetsRole(m, String(role)).ok);
            // Annotated only when a role is selected, because "measured for what"
            // is part of the claim. A success rate with no capability attached
            // would be a number the operator cannot act on.
            const cap = ROLE_REQUIREMENTS[String(role)].capability;
            if (cap) {
                const measured = measuredFor(cap);
                models = models.map((m) => ({
                    ...m,
                    measured:
                        measured[m.name] ||
                        Object.entries(measured).find(([k]) => k.split(':')[0] === m.name)?.[1] ||
                        null,
                    measuredCapability: cap,
                }));
            }
        }

        res.json({
            ok: true,
            source: LIBRARY_SOURCE.label,
            sourceUrl: LIBRARY_SOURCE.index,
            host,
            scanned: parsed.entries.length,
            // Stated so a filter returning nothing reads as a filter result
            // rather than as a broken panel.
            filtered: models.length,
            models,
        });
    } catch (e) {
        res.status(500).json({ ok: false, reason: e.message, models: [] });
    }
});

/**
 * Which builds of one model can THIS machine run, and what would it get?
 *
 * Separate request per model deliberately: the index carries no per-build sizes,
 * so this costs one fetch, and doing it for 233 entries to render a list would
 * be absurd. Called when the operator opens a model, which is when the answer
 * matters.
 */
app.get('/api/fleet/library/:model', async (req, res) => {
    try {
        const { resolveModelForHost } = await import('../fleet/modelAdvisor.js');
        const host = await hostForRequest(req);
        const result = await resolveModelForHost(req.params.model, host);
        if (!result.ok) return res.status(502).json(result);
        res.json({ ...result, host });
    } catch (e) {
        res.status(500).json({ ok: false, reason: e.message, variants: [], chosen: null });
    }
});

// Manual, on-demand registry refresh — deliberately the ONLY way (besides
// boot) that refreshModels() runs. See src/fleet/index.js for why this
// replaced a perpetual polling interval.
app.post('/api/fleet/refresh', async (req, res) => {
    try {
        // refreshModels and getLastOllamaFailure are already imported statically
        // at the top of this file; MODEL_REGISTRY comes from config.
        // An EXPLICIT refresh waits longer for Ollama than boot does. Boot is
        // 10 seconds because the app degrades honestly and must stay responsive;
        // here the operator (or a provisioning step) has asked for this
        // specifically, and a cold Ollama start on Windows can outlast ten
        // seconds. Same reasoning as the 90-second bound in sandboxLifecycle.js:
        // unbounded is indistinguishable from hung, too short is
        // indistinguishable from broken.
        await refreshModels({ waitMs: 90_000 });

        // Report the outcome rather than the fact that the call returned.
        // `{status: 'refreshed'}` was true of a refresh that found nothing and of
        // one that loaded nine models, which is the whole §1 problem in two words.
        const failure = getLastOllamaFailure();
        res.json({
            status: failure ? 'unavailable' : 'refreshed',
            models: Object.keys(MODEL_REGISTRY || {}).length,
            ollamaFailure: failure,
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── PUBLISHED PRICE WATCH ─────────────────────────────────────────────────────
//
// Reads the providers' own pricing pages and PROPOSES changes. Nothing here
// writes a rate without the operator accepting it: an automatic price updater is
// a fabrication engine aimed at the number they make financial decisions on, and
// `costOf` reporting a wrong figure confidently is worse than reporting none.

app.get('/api/pricing/proposals', async (req, res) => {
    try {
        const [{ readProposals, shouldCheckNow }, { loadPriceSheet }] = await Promise.all([
            import('../economics/priceWatch.js'),
            import('../economics/meter.js'),
        ]);
        const report = await readProposals();
        const sheet = await loadPriceSheet({ force: true });
        const activeModel = CLOUD_MODEL || DEFAULT_CLOUD_MODEL;
        res.json({
            ...report,
            due: await shouldCheckNow(),
            activeModel,
            sheet,
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/pricing/check', async (req, res) => {
    try {
        const { runWeeklyPriceCheck, readProposals } = await import('../economics/priceWatch.js');
        // `force` because this route IS the operator asking. The weekly cadence
        // decides for itself; a button that silently did nothing because it was
        // not due yet would be a control that looks broken.
        const outcome = await runWeeklyPriceCheck({ force: true });
        res.json({ ...outcome, report: await readProposals() });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/pricing/proposals/accept', async (req, res) => {
    try {
        const { acceptProposal } = await import('../economics/priceWatch.js');
        const { provider, modelId } = req.body || {};
        const result = await acceptProposal({ provider, modelId });
        if (!result.accepted) return res.status(400).json({ error: result.reason });
        await logAudit(
            null,
            'COMPASS',
            'PRICE_RATE_ACCEPTED',
            `Operator accepted a published rate for ${provider}/${modelId}: ${result.rate.inPerMTok} in / ${result.rate.outPerMTok} out per Mtok, from ${result.rate.sourceUrl}.`,
            { provider, modelId, rate: result.rate },
            'COMPASS',
        );
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/pricing/proposals/dismiss', async (req, res) => {
    try {
        const { dismissProposal } = await import('../economics/priceWatch.js');
        const { provider, modelId } = req.body || {};
        res.json(await dismissProposal({ provider, modelId }));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── CLOUD SPEND BUDGETS (ADR-0010 Phase 1) ───────────────────────────────────

app.get('/api/economics/budget', async (req, res) => {
    try {
        const { loadBudgetConfig, calculateSpend } = await import('../economics/budget.js');
        const [config, spend] = await Promise.all([loadBudgetConfig(), calculateSpend()]);
        res.json({ ...config, ...spend });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/economics/budget', async (req, res) => {
    try {
        const { saveBudgetConfig, calculateSpend } = await import('../economics/budget.js');
        const { dailyLimitUSD, monthlyLimitUSD, softAlertThresholdPercent, actionOnExceeded } =
            req.body || {};
        const config = await saveBudgetConfig({
            dailyLimitUSD,
            monthlyLimitUSD,
            softAlertThresholdPercent,
            actionOnExceeded,
        });
        await logAudit(
            null,
            'COMPASS',
            'BUDGET_CONFIG_UPDATED',
            `Operator updated cloud spend limits: daily=$${config.dailyLimitUSD ?? 'none'}, monthly=$${config.monthlyLimitUSD ?? 'none'}, action=${config.actionOnExceeded}`,
            { config },
            'COMPASS',
        );
        const spend = await calculateSpend();
        res.json({ ...config, ...spend });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── LANGUAGE SANDBOXES (ADR-0013) ─────────────────────────────────────────────
//
// Operator-facing registry of execution runtimes. Deliberately NOT reachable
// from any tool: registering a runtime grants an execution primitive, and an
// approval prompt reading "write a JSON config" would not be asking the operator
// the question they are actually being asked.

app.get('/api/sandbox/languages', async (req, res) => {
    try {
        const { loadRegistry } = await import('../utils/languageRegistry.js');
        const { describeVerificationCapability } = await import('../forge/verifier.js');
        const { checkDockerAvailable } = await import('../utils/sandbox.js');
        let wsb = { available: false, reason: 'Probe unavailable on this platform' };
        if (process.platform === 'win32') {
            try {
                const { checkWindowsSandboxAvailable } = await import('../utils/windowsSandbox.js');
                wsb = await checkWindowsSandboxAvailable();
            } catch (err) {
                wsb = { available: false, reason: err.message };
            }
        }
        const dockerUp = await checkDockerAvailable();
        const { refusals, integrity } = await loadRegistry({ force: true });
        // Capability is MEASURED here, not declared. A badge that says "ready"
        // because a language is configured is the "All 7 pillars online" defect.
        const capability = await describeVerificationCapability();
        res.json({
            capability,
            refusals,
            integrity,
            engines: {
                docker: {
                    available: dockerUp,
                    running: dockerUp,
                    reason: dockerUp ? 'Docker daemon online' : 'Docker daemon not running',
                },
                windowsSandbox: {
                    available: wsb.available,
                    engine: 'windows_sandbox',
                    reason: wsb.reason || (wsb.available ? 'Windows Sandbox VM ready' : 'Unavailable'),
                },
            },
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/sandbox/languages', async (req, res) => {
    try {
        const { registerLanguage, loadRegistry } = await import('../utils/languageRegistry.js');
        const { primeDetector } = await import('../forge/detectLanguage.js');
        const { name, ...def } = req.body || {};

        // Validated HERE, not only in the modal. A form that checks its own
        // fields is a convenience; the control has to be on this side of the
        // wire or it is not a control.
        const result = await registerLanguage(name, def, { registeredBy: 'operator (settings)' });
        if (!result.registered)
            return res.status(400).json({ error: 'Registration refused', errors: result.errors });

        const { languages } = await loadRegistry({ force: true });
        primeDetector(languages);
        await logAudit(
            null,
            'CRUCIBLE',
            'LANGUAGE_RUNTIME_REGISTERED',
            `Operator registered execution runtime "${name}" (image ${def.image}). This grants CRUCIBLE a new execution primitive.`,
            { language: name, image: def.image, manifestHash: result.manifestHash },
            'CRUCIBLE',
        );
        res.json({ registered: true, manifestHash: result.manifestHash });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/sandbox/languages/:name', async (req, res) => {
    try {
        const { removeLanguage, loadRegistry } = await import('../utils/languageRegistry.js');
        const { primeDetector } = await import('../forge/detectLanguage.js');
        const result = await removeLanguage(req.params.name, { registeredBy: 'operator (settings)' });
        if (!result.removed) return res.status(400).json({ error: result.errors.join('; ') });

        const { languages } = await loadRegistry({ force: true });
        primeDetector(languages);
        await logAudit(
            null,
            'CRUCIBLE',
            'LANGUAGE_RUNTIME_REMOVED',
            `Operator removed execution runtime "${req.params.name}".`,
            { language: req.params.name },
            'CRUCIBLE',
        );
        res.json({ removed: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * Pull an image, on purpose.
 *
 * This is the ONLY place CAIRN downloads a container, and it exists so that the
 * download is an operator action rather than a surprise in the middle of a
 * verification. `--pull=never` at run time is what makes that true; this route is
 * the other half of it.
 *
 * Reports COMPLETION, not launch. `docker pull` returning is not the same as the
 * image being present, so the image is re-inspected afterwards and the answer
 * comes from that — the same reasoning that stopped `ensure_sandbox_ready` being
 * built on `open_application`, which returned "Successfully launched" the instant
 * a process spawned while Docker's daemon answered 30 to 60 seconds later.
 */
app.post('/api/sandbox/languages/:name/pull', async (req, res) => {
    try {
        const { getLanguage } = await import('../utils/languageRegistry.js');
        const { pullLanguageImage } = await import('../utils/sandbox.js');
        const lang = await getLanguage(req.params.name);
        if (!lang) return res.status(404).json({ error: `No such language: ${req.params.name}` });

        await logAudit(
            null,
            'CRUCIBLE',
            'SANDBOX_IMAGE_PULL_STARTED',
            `Operator requested download of container image ${lang.image} for "${lang.name}". This is a deliberate network operation.`,
            { language: lang.name, image: lang.image },
            'CRUCIBLE',
        );

        const result = await pullLanguageImage(lang.image);
        await logAudit(
            null,
            result.present ? 'CRUCIBLE' : 'CRUCIBLE',
            result.present ? 'SANDBOX_IMAGE_PULL_COMPLETED' : 'SANDBOX_IMAGE_PULL_FAILED',
            result.present
                ? `Image ${lang.image} is now present (digest ${result.digest || 'not reported'}).`
                : `Image ${lang.image} was not present after the pull: ${result.reason}`,
            { language: lang.name, image: lang.image, digest: result.digest },
            'CRUCIBLE',
        );
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── FLEET MODEL MANAGEMENT ────────────────────────────────────────────────────

// NOTE: a second `POST /api/fleet/delete-model` was declared here. Express serves
// the first registration, so it never ran — including the fleet_config purge its
// comment promised. That behaviour now lives in the surviving route above; this
// copy is removed rather than left as a decoy for the next reader.

/**
 * POST /api/fleet/pull-model
 * Body: { modelName: string }
 * Streams `ollama pull` progress via WebSocket broadcasts, then refreshes the fleet.
 * Sends: { type: 'pull_progress', model, status, percent }
 *         { type: 'pull_complete', model, success, error? }
 */
/**
 * Live state for fleet model pulls, keyed by the model name the caller asked for.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * `/api/fleet/pull-model` answers `{success:true}` before the download starts,
 * because progress arrives over the WebSocket. That is a reasonable design and
 * it was being read as "the model is installed" — the client assigned a pillar
 * to a 30GB model milliseconds after clicking, and told the operator it was
 * "installed and assigned". Nothing had downloaded.
 *
 * The response is now explicitly `accepted`, never `success`, and this map is
 * the authoritative answer to "has it finished". `GET /api/fleet/pull-status`
 * serves it so a page refresh mid-download restores the real state rather than
 * showing a card that looks idle while 30GB is moving.
 */
const _fleetPulls = new Map();

function _pullSnapshot() {
    return Object.fromEntries([..._fleetPulls.entries()].map(([k, v]) => [k, { ...v }]));
}

/**
 * Write one pillar override, validated against what is actually installed.
 *
 * ONE writer, shared by the post-download transaction and by
 * `POST /api/settings/fleet-overrides`. Two places writing the same file with
 * their own validation is how this repository has repeatedly ended up with the
 * stricter path being the one nobody takes — see the four PowerShell spawn
 * sites in handover §1.
 */
async function applyPillarOverride(role, model, installedModels) {
    const { validateBacking } = await import('../fleet/pillarBacking.js');
    // `installedModels` is fleet-wide, across every declared host —
    // `localModels` narrows to this machine specifically, the only thing that
    // matters for a `PINNED_LOCAL` role. See the note on `validateBacking`.
    const { endpointsForModel, LOCAL_ENDPOINT_ID } = await import('../fleet/inferenceEndpoint.js');
    const localModels = (installedModels || []).filter((m) =>
        endpointsForModel(m).includes(LOCAL_ENDPOINT_ID),
    );
    const { loadCeilings } = await import('../trust/enterpriseCeilings.js');
    const { allowedModelBackings } = await loadCeilings();
    const check = validateBacking(role, model, { installedModels, localModels, allowedModelBackings });
    if (!check.ok) return { ok: false, role, model, reason: check.reason };

    const filePath = path.join(VAULT_DIR, 'fleet_config.json');
    let config = {};
    try {
        config = JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch {}
    const previous = config.overrides?.[role] || null;
    config.overrides = { ...(config.overrides || {}), [role]: model };
    await fs.writeFile(filePath, JSON.stringify(config, null, 2), 'utf8');
    await applyFleetState();

    return { ok: true, role, model, from: previous };
}

app.get('/api/fleet/pull-status', (req, res) => {
    res.json({ pulls: _pullSnapshot() });
});

/**
 * Pillar overrides that name a model this machine does not have.
 *
 * Read-only, and it exists because fixing the write path repairs nothing that is
 * already written. The panel used to pin a pillar the instant a download was
 * REQUESTED, so a config can hold months of assignments to models that never
 * finished downloading — six of seven on the machine where this was found.
 *
 * Routing falls back to something available and carries on, which is exactly why
 * it goes unnoticed: the settings panel shows the operator's choice, a different
 * model runs, and nothing reconciles the two. This endpoint names the gap. It
 * deliberately does not repair it — silently rewriting an operator's pillar
 * assignments is how the original defect got its reputation.
 */
app.get('/api/fleet/dangling-overrides', async (req, res) => {
    try {
        const installed = Object.keys(MODEL_REGISTRY || {});
        if (installed.length === 0) {
            return res.json({
                checked: false,
                reason: 'Ollama reported no installed models, so nothing could be checked. This is not a statement that the overrides are correct.',
                dangling: [],
            });
        }

        let overrides = {};
        try {
            const raw = await fs.readFile(path.join(VAULT_DIR, 'fleet_config.json'), 'utf8');
            overrides = JSON.parse(raw).overrides || {};
        } catch {
            /* no config yet — no overrides to dangle */
        }

        const dangling = Object.entries(overrides)
            .filter(([, model]) => model && !String(model).startsWith('cloud:') && !installed.includes(model))
            .map(([role, model]) => ({ role, model }));

        res.json({ checked: true, installed, dangling });
    } catch (e) {
        res.status(500).json({ checked: false, error: e.message, dangling: [] });
    }
});

app.post('/api/fleet/pull-model', (req, res) => {
    const { modelName, assignRole = null } = req.body;
    if (!modelName || typeof modelName !== 'string') {
        return res.status(400).json({ error: 'modelName is required' });
    }

    const broadcast = (msg) => {
        if (!global.wss) return;
        const payload = JSON.stringify(msg);
        global.wss.clients.forEach((c) => {
            if (c.readyState === 1) c.send(payload);
        });
    };

    if (_fleetPulls.get(modelName)?.status === 'downloading') {
        return res.status(409).json({
            error: `A download of ${modelName} is already in progress.`,
            accepted: false,
        });
    }

    _fleetPulls.set(modelName, {
        status: 'downloading',
        percent: 0,
        completedBytes: 0,
        totalBytes: 0,
        statusText: 'Starting download...',
        assignRole,
        startedAt: new Date().toISOString(),
        error: null,
        assigned: null,
    });

    // ── ACCEPTED, NOT SUCCEEDED ─────────────────────────────────────────────
    // The field is deliberately not called `success`. This response means the
    // request was taken, and nothing more; the download has not begun. It said
    // `success: true` and a caller read it as completion, which is the §1 shape
    // exactly — a status indistinguishable from the one that means "done".
    res.json({
        accepted: true,
        started: true,
        complete: false,
        model: modelName,
        assignRole,
        message: `Download of ${modelName} has started. It is not installed until pull_complete reports success.`,
    });

    // Shared implementation. This route and /api/setup/pull-model were two
    // separate downloaders with different progress semantics and different
    // failure modes; they are now one function, so a fix to either reaches both.
    streamOllamaPull(modelName, {
        onProgress: (p) => {
            const entry = _fleetPulls.get(modelName);
            if (entry) {
                Object.assign(entry, {
                    percent: p.percent,
                    completedBytes: p.completedBytes,
                    totalBytes: p.totalBytes,
                    statusText: p.status,
                });
            }
            broadcast({
                type: 'pull_progress',
                model: modelName,
                status: p.status,
                percent: p.percent,
                completedBytes: p.completedBytes,
                totalBytes: p.totalBytes,
                transferred: p.transferred,
            });
        },
        onDone: async ({ ok, error, targetTag, installed }) => {
            if (!ok) {
                console.error(`[FLEET] Pull failed for ${modelName}:`, error);
                const entry = _fleetPulls.get(modelName);
                if (entry) Object.assign(entry, { status: 'failed', error, statusText: 'Failed' });
                broadcast({
                    type: 'pull_complete',
                    model: modelName,
                    targetTag,
                    success: false,
                    error,
                    // Stated explicitly rather than left absent. "The download
                    // failed" and "the pillar was changed anyway" are different
                    // facts, and the operator is entitled to the second one.
                    assigned: null,
                });
                return;
            }

            // ── ASSIGNMENT IS THE SERVER'S JOB, NOT THE BROWSER'S ───────────
            // The pillar override used to be applied by the client the instant
            // the POST returned — before any bytes moved. Deferring it to the
            // client's pull_complete handler would fix the ordering and leave a
            // 30-minute transaction coordinated by a browser tab that may be
            // refreshed or closed. The role travels with the pull instead.
            let assigned = null;
            if (assignRole) {
                try {
                    assigned = await applyPillarOverride(assignRole, targetTag, installed);
                } catch (e) {
                    assigned = { ok: false, role: assignRole, model: targetTag, reason: e.message };
                }
            }

            const entry = _fleetPulls.get(modelName);
            if (entry) {
                Object.assign(entry, {
                    status: 'complete',
                    percent: 100,
                    statusText: 'Installed',
                    assigned,
                });
            }

            broadcast({ type: 'pull_complete', model: modelName, targetTag, success: true, assigned });
            console.log(`[FLEET] Successfully pulled model: ${modelName} (${targetTag})`);
        },
    });
});

app.post('/api/fleet/apply-upgrade', async (req, res) => {
    const { role, newModel, oldModel, action } = req.body;
    if (!role || !newModel || !action) {
        return res.status(400).json({ error: 'Missing required fields' });
    }

    try {
        const fleetPath = path.join(VAULT_DIR, 'fleet_config.json');
        let config = {};
        try {
            const raw = await fs.readFile(fleetPath, 'utf8');
            config = JSON.parse(raw);
        } catch (e) {}

        if (!config.overrides) config.overrides = {};

        const { normalizeOllamaTag } = await import('../fleet/harness.js');
        const resolution = normalizeOllamaTag(newModel);
        if (!resolution.ok) {
            // The route this defect travelled: an accepted upgrade used to be
            // coerced onto the nearest known family and written to the overrides,
            // so the operator accepted one model and a different one was pinned,
            // with the API reporting success. Refusing keeps the pillar on what it
            // had, which is a state the operator can see and reason about.
            return res.status(400).json({
                error: resolution.reason,
                role,
                requested: newModel,
                applied: false,
            });
        }
        const resolvedNewTag = resolution.tag;

        if (action === 'accept') {
            // ── THE PATH THAT ACTUALLY PUT CAIRN ON A REMOTE MODEL ───────────
            //
            // This wrote `config.overrides[role]` unconditionally — no call to
            // `validateBacking` at all, not even the pre-existing
            // "is this installed" check `applyPillarOverride` has always had.
            // Found live: a running install had `overrides.cairn:
            // "qwen3.5:122b"`, a model that lives only on a declared LAN
            // accelerator. The trust gate must fail closed with no network and
            // has a sub-30ms budget (ADR-0010 §1) — pointed at a host it can
            // only reach over that network, it cannot function at all, and
            // this route is how it got there with no refusal anywhere.
            const { validateBacking } = await import('../fleet/pillarBacking.js');
            const { endpointsForModel, LOCAL_ENDPOINT_ID } = await import('../fleet/inferenceEndpoint.js');
            const installed = Object.keys(MODEL_REGISTRY || {});
            const localModels = installed.filter((m) => endpointsForModel(m).includes(LOCAL_ENDPOINT_ID));
            const { loadCeilings } = await import('../trust/enterpriseCeilings.js');
            const { allowedModelBackings } = await loadCeilings();
            const check = validateBacking(role, resolvedNewTag, {
                installedModels: installed,
                localModels,
                allowedModelBackings,
            });
            if (!check.ok) {
                return res
                    .status(400)
                    .json({ error: check.reason, role, requested: newModel, applied: false });
            }

            // Force the new model (by valid Ollama tag) into this role
            config.overrides[role] = resolvedNewTag;
            await fs.writeFile(fleetPath, JSON.stringify(config, null, 2), 'utf8');

            // Delete the old model to save space if it exists and is no longer used in any role
            if (oldModel && oldModel !== resolvedNewTag) {
                const stillUsedInOverrides = Object.values(config.overrides || {}).some(
                    (m) => m === oldModel,
                );
                if (!stillUsedInOverrides) {
                    await new Promise((resolve) => {
                        // argv array, not a quoted shell string. `oldModel` is a
                        // previously-validated tag, so this was defended by input
                        // validation rather than by structure -- and the double
                        // quotes it relied on stop neither $(...) nor backticks.
                        // Changed with the setup-wizard injection on 2026-09-19:
                        // the same shape, one validation step away from the same
                        // outcome.
                        execFile('ollama', ['rm', oldModel], { timeout: 30000 }, resolve);
                    });
                }
            }
        } else if (action === 'decline') {
            // Pin the old model so the new one doesn't auto-takeover
            if (oldModel) {
                config.overrides[role] = oldModel;
                await fs.writeFile(fleetPath, JSON.stringify(config, null, 2), 'utf8');
            }
        }

        // Always refresh and apply the new state
        const { applyFleetState, refreshModels } = await import('../fleet/index.js');
        await refreshModels();
        await applyFleetState();

        res.json({ success: true, role, action, activatedModel: resolvedNewTag });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

function broadcastWs(msg) {
    if (!global.wss) return;
    const payload = JSON.stringify(msg);
    global.wss.clients.forEach((c) => {
        if (c.readyState === 1) c.send(payload);
    });
}

/**
 * What this machine can hold, and how every installed model sits in it.
 *
 * ── WHY THIS IS ITS OWN ROUTE AND NOT PART OF /api/system/health ────────────
 * Health answers "is it working". This answers "what will fit", which is a
 * different question with a different failure mode: health degrades to a warning,
 * whereas an unestablished capacity must degrade to *silence about capacity*
 * rather than to a conservative default presented as a finding. Keeping them
 * apart is what lets `hostMeasured: false` mean something on this route without
 * turning a health check red.
 *
 * Every figure carries its basis. The envelope is bands rather than a computed
 * figure, because the inputs — an estimated bytes-per-parameter, a context window
 * nobody has chosen yet, a runtime reserve that is a floor and not a model —
 * do not support a decimal place.
 */
app.get('/api/fleet/host-capacity', async (req, res) => {
    try {
        const { describeHost, modelEnvelopeForHost } = await import('../hardware/host.js');
        const { assessRecommendationFit } = await import('../fleet/recommendationFit.js');

        const host = await describeHost();
        const envelope = modelEnvelopeForHost(host);

        // Installed models, judged the same way recommendations are. Same
        // function, so the Fleet tab and the upgrade panel cannot disagree about
        // whether a model fits — which they would within a week if this computed
        // its own answer from the same inputs.
        const installed = Object.entries(MODEL_REGISTRY).map(([tag, meta]) => {
            const fit = assessRecommendationFit({ model: tag }, host, MODEL_REGISTRY);
            return {
                model: tag,
                sizeGB: fit.sizeGB,
                sizeBasis: fit.sizeBasis,
                sizeLabel: fit.sizeLabel,
                placement: fit.placement,
                fitReason: fit.fitReason,
                role: meta?.role || null,
            };
        });

        res.json({ ok: true, host, envelope, installed });
    } catch (e) {
        // A reason, not an empty shape. A capacity card with no figures and no
        // explanation is indistinguishable from one that failed to render.
        res.status(500).json({ ok: false, reason: e.message });
    }
});

app.post('/api/fleet/fetch-recommendations', async (req, res) => {
    res.json({ success: true, message: 'Web recommendation search started.' });
    (async () => {
        try {
            const { fetchWebRecommendations } = await import('../fleet/harness.js');
            // 60-second hard timeout — if Gemini web search hangs, broadcast
            // the hardware-matrix fallback immediately so the UI isn't blank.
            await Promise.race([
                fetchWebRecommendations(broadcastToAll),
                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 60000)),
            ]);
        } catch (e) {
            console.warn(
                '[API] fetch-recommendations timed out or failed, broadcasting hardware fallback:',
                e.message,
            );
            try {
                const { broadcastFallbackRecommendations } = await import('../fleet/harness.js');
                broadcastFallbackRecommendations(broadcastToAll);
            } catch (fallbackErr) {
                console.error('[API] Could not broadcast fallback recommendations:', fallbackErr.message);
            }
        }
    })();
});

app.post('/api/system/reset', async (req, res) => {
    try {
        const { targets } = req.body;
        if (!Array.isArray(targets)) return res.status(400).json({ error: 'targets must be an array' });

        if (targets.includes('conversations')) {
            await fs
                .rm(path.join(VAULT_DIR, 'conversations'), { recursive: true, force: true })
                .catch(() => {});
            activeConversation = null;
        }
        if (targets.includes('approvals')) {
            await fs.rm(path.join(VAULT_DIR, 'approved_plans.json'), { force: true }).catch(() => {});
        }
        if (targets.includes('telemetry')) {
            await fs.rm(path.join(VAULT_DIR, 'telemetry.json'), { force: true }).catch(() => {});
        }
        if (targets.includes('vault_scripts')) {
            await fs.rm(path.join(VAULT_DIR, 'scripts'), { recursive: true, force: true }).catch(() => {});
            await fs.rm(path.join(VAULT_DIR, 'index.json'), { force: true }).catch(() => {});
        }
        if (targets.includes('cloud_logs')) {
            await fs.rm(path.join(VAULT_DIR, 'cloud_logs'), { recursive: true, force: true }).catch(() => {});
        }
        if (targets.includes('factory')) {
            await fs.rm(path.join(VAULT_DIR, 'agent_config.json'), { force: true }).catch(() => {});
            await fs.rm(path.join(VAULT_DIR, 'fleet_config.json'), { force: true }).catch(() => {});
        }

        res.json({ success: true, relaunching: true });

        // Wait 1.5 seconds for the UI to display the success message, then cleanly relaunch the application
        setTimeout(() => {
            console.log('[SYSTEM] Hard reset executed. Terminating and relaunching cleanly...');
            process.emit('jarvis-relaunch');
        }, 1500);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Expose EventBus trigger endpoint for external/daemon use
app.post('/api/events/post', async (req, res) => {
    try {
        const { event, data } = req.body;
        if (!event) return res.status(400).json({ error: 'event name required' });
        const { eventBus } = await import('../events/eventBus.js');
        eventBus.post(event, data || {});
        res.json({ success: true, event });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

function onConsoleConnection(ws) {
    ws.send(JSON.stringify({ type: 'log', message: ` Connected to V2 Console...` }));

    // Where inference resolved to, first — the splash reads it while the warmup
    // rows are still filling in, and a client that connected late would
    // otherwise never learn it.
    if (fleetResolutionState) {
        try {
            ws.send(JSON.stringify(fleetResolutionState));
        } catch {}
    }

    // Replay full warmup event sequence for this new client
    if (warmupHistory.length > 0) {
        warmupHistory.forEach((evt) => {
            try {
                ws.send(JSON.stringify(evt));
            } catch {}
        });
    } else {
        if (warmupStartState) ws.send(JSON.stringify(warmupStartState));
        if (warmupLastState && warmupLastState !== warmupStartState) ws.send(JSON.stringify(warmupLastState));
    }

    // Trigger dynamic welcome message only after warmup is completely finished
    if (warmupLastState && warmupLastState.type === 'warmup_complete') {
        generateWelcomeMessage(ws);
    } else {
        // Wait for the completion broadcast before generating the welcome message
        const onMessage = (data) => {
            if (data.type === 'warmup_complete') {
                generateWelcomeMessage(ws);
            }
        };
        // We inject a hook into the global broadcast mechanism just for this client
        const originalSend = ws.send.bind(ws);
        ws.send = (msg) => {
            originalSend(msg);
            try {
                const parsed = JSON.parse(msg);
                onMessage(parsed);
            } catch (e) {}
        };
    }

    // Handle UI → Server messages (approval gate responses)
    ws.on('message', (data) => {
        try {
            const msg = JSON.parse(data.toString());
            // Approval gate: user responded to an approval_required event
            if (msg.type === 'approval_response' && msg.requestId && msg.decision) {
                resolveApproval(msg.requestId, msg.decision);
                console.log(`[APPROVAL] ${msg.requestId} → ${msg.decision}`);
            }
        } catch (e) {
            console.error('[WS] Failed to parse message:', e.message);
        }
    });
}

// ── OpenAI-compatible surface ────────────────────────────────────────────────
// Registered AFTER the session-token middleware above, deliberately. That
// middleware already covers `/v1/`: it allows localhost without a token and
// requires one from anything else, which is exactly the policy a local API server
// wants. Registering these routes earlier — as the setup wizard's routes are —
// would put an inference endpoint outside the only auth check in the process.
registerOpenAiCompat(app, { broadcast: broadcastWs });

// ── REMOVED 2026-09-19: THIS HANDLER STOPPED CAIRN SHUTTING DOWN ────────────
//
// It read:
//
//     process.on('SIGINT', () => {
//         if (openClawProcess) openClawProcess.kill('SIGKILL');
//         process.exit();
//     });
//
// and `openClawProcess` was declared NOWHERE in src/ — it appeared exactly once
// in the tree, on that line. So `if (openClawProcess)` threw ReferenceError and
// the `process.exit()` beneath it never ran.
//
// That would be minor alone. It was not alone. Three SIGINT handlers are
// registered, and because server-entry.js imports this file, in this order:
//
//   1. server.js:4636      closeServer          cleanup
//   2. HERE                threw
//   3. server-entry.js:56  gracefulShutdown     the one that calls process.exit(0)
//
// A listener that throws stops the listeners after it, and server-entry.js
// installs an `uncaughtException` handler that logs and deliberately does not
// exit. **So Ctrl-C left the headless server running**, and closeAllTunnels(),
// killAllDaemons() and "Shutdown complete" never ran. SIGTERM was unaffected, so
// `docker stop` was always fine; the blast radius was `npm run server` and the
// hub in a terminal.
//
// Deleted rather than repaired: shutdown belongs in `gracefulShutdown`, which
// already closes tunnels and kills daemons, and a second handler racing it to
// `process.exit()` is how the first one came to skip the second. Nothing else
// referenced OpenClaw here.
//
// Found by generalising `tests/module_imports_resolve.test.js` from "a Node
// builtin used and not imported" to "any free identifier used as an object",
// which is the class that guard was written for and had been scoped to twelve
// names. `tests/shutdown_handlers.test.js` holds both halves now.
