import { app, BrowserWindow, Tray, Menu, nativeImage, shell, Notification } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import fsSync from 'fs';
import { createRequire } from 'module';
import contextMenu from 'electron-context-menu';

// Load dotenv early so vault/.env keys (GEMINI_API_KEY etc.) are in process.env
// for all child modules — must happen before any server or config module imports.
const _require = createRequire(import.meta.url);
const _dotenv = _require('dotenv');

// ── WINDOWS APPLICATION IDENTITY ─────────────────────────────────────────────
// Without an explicit AppUserModelID, Windows silently discards notifications
// from an Electron app: Notification.isSupported() returns true, .show() resolves,
// and nothing is ever displayed. That is why the close-to-tray toast never
// appeared. It must match the NSIS shortcut identity to be honoured.
//
// ── AND IT DID NOT MATCH. FIXED 2026-08-22. ─────────────────────────────────
// This read `com.cairn.trustfabric`. `electron-builder.json`'s `appId` — which is
// what electron-builder stamps onto the Start-menu and desktop shortcuts as
// System.AppUserModel.ID — is `com.cairn.desktop`. Measured on the installed
// 2.5.0 build:
//
//     shortcut AUMID   com.cairn.desktop
//     runtime  AUMID   com.cairn.trustfabric
//
// The comment two lines above states the requirement and the code broke it. When
// the window's AUMID matches no installed shortcut, Windows cannot associate the
// taskbar button with that shortcut, so it does not inherit the shortcut's icon
// and falls back — which is the "the icon reverted to Electron's" report, and it
// is ALSO why the toast this line was added for may never have worked.
//
// That is why the icon kept coming back after being fixed: the earlier fixes were
// to asset LOADING (see loadAssetImage below, corrected twice). This is identity
// ASSOCIATION. Same symptom, different cause, so every asset-side fix looked
// right and changed nothing.
//
// Hardcoded rather than derived because electron-builder does not write `appId`
// into the packaged metadata — `extraMetadata` only sets `main`. So this is a
// second copy, and `tests/windows_app_identity.test.js` fails the build if the
// two ever disagree again.
//
// DO NOT "fix" this by changing `appId` instead. The NSIS uninstall GUID is
// derived from `appId`, so changing it orphans every existing installation —
// exactly the defect 2.5.0 was cut to repair.
if (process.platform === 'win32') {
    app.setAppUserModelId('com.cairn.desktop');
}

app.commandLine.appendSwitch('disable-direct-composition');
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');

contextMenu({
    showSearchWithGoogle: false,
    showCopyImage: false,
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow = null;
let tray = null;
let isQuitting = false;
// Tray notice fires once per session, not on every close (see mainWindow 'close').
let hasShownTrayNotice = false;

// Check command line arguments for hidden/minimized autostart execution
const isAutostart = process.argv.includes('--hidden') || process.argv.includes('--minimized');

// Resolve configuration directory (userData directory in packaged builds)
/**
 * Sanctioned exception to ADR-0012, and one of only two.
 *
 * This runs before config/index.js is imported and sets CAIRN_VAULT_DIR, which is
 * what every other module then resolves from. It must stay consistent with
 * `resolveVaultDir()` in config/index.js: both honour an explicit
 * CAIRN_VAULT_DIR first, then choose by whether the build is packaged.
 *
 * If these two ever disagree, the product has two answers to "where is the vault"
 * and every path-dependent check becomes unreliable in a way that does not error.
 */
function getVaultDir() {
    if (process.env.CAIRN_VAULT_DIR) return process.env.CAIRN_VAULT_DIR;
    if (app.isPackaged) {
        const userVault = path.join(app.getPath('userData'), 'vault');
        if (!fsSync.existsSync(userVault)) {
            fsSync.mkdirSync(userVault, { recursive: true });
        }
        return userVault;
    }
    return path.join(__dirname, '..', '..', 'vault');
}

process.env.CAIRN_VAULT_DIR = getVaultDir();

// Publish the OPERATING SYSTEM's locale and time zone for src/utils/locale.js,
// the same way the vault path is published above and for the same reason: this
// is the only process that can read them authoritatively. Node's ICU default
// does not always follow Windows regional settings, whereas Electron's
// getSystemLocale() reads the OS setting directly. Everything downstream reads
// CAIRN_LOCALE rather than working it out again.
try {
    const sysLocale = app.getSystemLocale?.() || app.getLocale?.();
    if (sysLocale) process.env.CAIRN_LOCALE = sysLocale;
} catch {
    /* non-fatal: locale.js falls back to ICU, then to a documented default */
}
try {
    process.env.CAIRN_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
} catch {
    /* as above */
}

// Load the vault .env (API keys, cloud config) into process.env.
// This runs before server.js imports so config/index.js picks up the right values.
function loadVaultEnv() {
    const vaultEnvPath = path.join(getVaultDir(), '.env');
    if (fsSync.existsSync(vaultEnvPath)) {
        _dotenv.config({ path: vaultEnvPath, override: true });
        console.log(`[Vault] Loaded env from ${vaultEnvPath}`);
    } else {
        // Fallback to root .env (dev mode)
        const rootEnvPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');
        if (fsSync.existsSync(rootEnvPath)) {
            _dotenv.config({ path: rootEnvPath });
            console.log(`[Vault] Loaded fallback env from ${rootEnvPath}`);
        }
    }
}
loadVaultEnv();

async function seedVaultFiles() {
    const vaultDir = getVaultDir();
    const repoRootDir = path.join(__dirname, '..', '..');

    // 1. Seed .env file if missing in AppData vault (dev mode only — repo .env is never
    // included in the packaged build, so this only applies when running from source).
    const userEnvPath = path.join(vaultDir, '.env');
    if (!fsSync.existsSync(userEnvPath)) {
        const repoEnvPath = path.join(repoRootDir, '.env');
        if (fsSync.existsSync(repoEnvPath)) {
            try {
                await fs.copyFile(repoEnvPath, userEnvPath);
                console.log(`[Vault] Seeded .env from repo (dev mode) to ${userEnvPath}`);
            } catch {}
        }
    }

    // 2. agent_config.json is NEVER copied from the repo — it is always written from
    // scratch by the setup wizard (POST /api/setup/complete) on first run.
    // This prevents personal config from being bundled into the installer.
    // The setup wizard detects the missing onboardingComplete flag and launches itself.

    // 3. Seed mcp_servers.json if missing — Playwright in particular.
    // The search path escalates to browser tools when a plain text search
    // cannot answer the question. On a fresh install there was no
    // mcp_servers.json at all, so that escalation had nothing to escalate TO:
    // the user got silence where they should have got an answer. Shipping a
    // default makes the fallback real rather than theoretical.
    const userMcpPath = path.join(vaultDir, 'mcp_servers.json');
    if (!fsSync.existsSync(userMcpPath)) {
        const defaultMcpPath = path.join(repoRootDir, 'config', 'mcp_servers.default.json');
        try {
            if (fsSync.existsSync(defaultMcpPath)) {
                const raw = await fs.readFile(defaultMcpPath, 'utf8');
                await fs.writeFile(
                    userMcpPath,
                    raw.replace(/\{VAULT_DIR\}/g, vaultDir.replace(/\\/g, '/')),
                    'utf8',
                );
                console.log(`[Vault] Seeded default MCP servers (incl. Playwright) to ${userMcpPath}`);
            }
        } catch (e) {
            console.warn('[Vault] Failed to seed mcp_servers.json:', e.message);
        }
    }

    // 4. Seed connectors.json if missing in AppData vault — always write canonical
    // defaults programmatically, never copy the repo file which may contain
    // personal paths or session-auto-discovered entries.
    const userConnectorsPath = path.join(vaultDir, 'connectors.json');
    if (!fsSync.existsSync(userConnectorsPath)) {
        const canonicalConnectors = [
            {
                id: 'conn-local-workspace',
                type: 'LOCAL_WORKSPACE',
                name: 'Local Repository & Workspace',
                endpoint: app.getPath('userData'),
                authType: 'NONE',
                status: 'UNCONFIGURED',
                lastChecked: null,
                config: { globPatterns: ['docs/**/*.md', 'README.md'] },
            },
            {
                id: 'conn-github-enterprise',
                type: 'GITHUB',
                name: 'GitHub Enterprise Org',
                endpoint: 'https://api.github.com',
                authType: 'PAT_OR_OAUTH2',
                status: 'UNCONFIGURED',
                lastChecked: null,
                config: { org: '', repo: '', token: '' },
            },
            {
                id: 'conn-jira-cloud',
                type: 'JIRA',
                name: 'Atlassian Jira Enterprise',
                endpoint: 'https://company.atlassian.net',
                authType: 'API_TOKEN',
                status: 'UNCONFIGURED',
                lastChecked: null,
                config: { domain: '', email: '', apiToken: '' },
            },
            {
                id: 'conn-sharepoint',
                type: 'SHAREPOINT',
                name: 'Microsoft SharePoint / Azure AD',
                endpoint: 'https://graph.microsoft.com/v1.0',
                authType: 'AZURE_AD_CLIENT_CREDENTIALS',
                status: 'UNCONFIGURED',
                lastChecked: null,
                config: { tenantId: '', clientId: '', clientSecret: '' },
            },
        ];
        try {
            await fs.writeFile(userConnectorsPath, JSON.stringify(canonicalConnectors, null, 2), 'utf8');
            console.log(`[Vault] Seeded canonical connectors.json to ${userConnectorsPath}`);
        } catch (e) {
            console.warn('[Vault] Failed to seed connectors.json:', e.message);
        }
    }
}

async function ensureConfigExists() {
    await seedVaultFiles();
}

async function getAgentName() {
    return 'CAIRN Trust Fabric';
}

/**
 * Checks whether first-run onboarding has been completed.
 * Reads vault/agent_config.json in the AppData vault (not the repo)
 * and verifies fleet_config.json also exists.
 * Runs before the server starts so it's a direct file check, not an API call.
 */
async function isAppConfigured() {
    try {
        const vaultDir = getVaultDir();
        const configPath = path.join(vaultDir, 'agent_config.json');
        const fleetPath = path.join(vaultDir, 'fleet_config.json');
        const raw = await fs.readFile(configPath, 'utf8');
        const cfg = JSON.parse(raw);
        if (!cfg.onboardingComplete) return false;
        await fs.access(fleetPath);
        return true;
    } catch {
        return false;
    }
}

function configureAutoStart() {
    // IT Administrator policy override flag
    const override = process.env.CAIRN_AUTOSTART_ENABLE;
    const shouldEnable = override === undefined ? true : override.toLowerCase() !== 'false';

    try {
        app.setLoginItemSettings({
            openAtLogin: shouldEnable,
            openAsHidden: true,
            args: ['--hidden'],
        });
        console.log(`[AutoStart] Configured login item settings (enabled: ${shouldEnable})`);
    } catch (err) {
        console.warn('[AutoStart Warning] Failed to configure login item settings:', err.message);
    }
}

/**
 * Load a bundled asset as a NativeImage, through the patched fs.
 *
 * ── WHY A PATH IS NOT GOOD ENOUGH IN A PACKAGED BUILD ───────────────────────
 * In a packaged build these assets live inside `app.asar`. Electron patches
 * `fs` so `readFileSync` reads from the archive, but the NATIVE image loaders —
 * `nativeImage.createFromPath`, and the `icon:` option on `BrowserWindow`,
 * `Notification` and menu items — do not always go through that patch. When they
 * do not, they fail SILENTLY: no throw, no log, just no icon.
 *
 * ── AND WHY `asarUnpack` IS PART OF THIS FIX ────────────────────────────────
 * electron-builder.json unpacks these four icons from the archive. It carries no
 * comment saying why, because electron-builder REJECTS unknown top-level keys and
 * fails the whole build before packaging starts — a `_why` key is a build
 * failure, caught by tests/speech_accessibility.js. So the reason lives here:
 * `createFromPath` is the only call that decodes a multi-size `.ico`, and it
 * cannot read from inside `app.asar`. Unpacking is what makes a path decode
 * possible at all.
 *
 * That is exactly what shipped. `createTray` was fixed for it on 2026-08-16 and
 * carries the full account; the window icon two hundred lines below still handed
 * Electron a raw path, so the packaged 2.3.0 build ran with **Electron's own
 * default icon** in the taskbar and the window. Found by launching the build and
 * looking at it — the fifth time in this project that a defect surfaced from a
 * running screen rather than from a green suite.
 *
 * One loader now, used by both. Two implementations of the same lesson is one
 * implementation that will silently fall behind, which is the note `CONDUCT_RULES`
 * makes about duplicated prompt text and this file makes about duplicated icons.
 *
 * @param {string[]} names candidate filenames under public/assets, best first
 * @returns {import('electron').NativeImage|null}
 */
/**
 * The application icon, as a NativeImage.
 *
 * Module-scoped because BOTH `createWindow` (the BrowserWindow and its
 * notifications) and `createTray` (the context-menu handlers) need it, and
 * they are separate functions. Loaded once in `createWindow`; `undefined`
 * until then, which every Electron consumer accepts as "use the default".
 */
let appIcon;

function loadAssetImage(names) {
    const assets = path.join(__dirname, '..', '..', 'public', 'assets');
    for (const name of names) {
        const candidate = path.join(assets, name);
        if (!fsSync.existsSync(candidate)) continue;

        // ── PATH FIRST, THEN BUFFER. BOTH ARE NEEDED. ───────────────────────
        // Measured against Electron 42 on 2026-08-20, because the first version
        // of this loader assumed one call could do both jobs and it cannot:
        //
        //   icon.ico    createFromBuffer EMPTY      createFromPath 256x256
        //   icon.png    createFromBuffer 512x512    createFromPath 512x512
        //
        // `createFromBuffer` decodes PNG and JPEG only. Handed an .ico it does
        // not throw — it returns an EMPTY image. So a loader built on buffers
        // alone silently skips every .ico it is given and lands on whatever PNG
        // comes next, which is exactly what shipped in 2.3.1: the window got the
        // 512px PNG, a single representation with nothing for the 16 and 32 pixel
        // slots Windows actually asks for.
        //
        // `createFromPath` decodes the .ico with all seven of its sizes, and
        // reads from a real file — which is why `asarUnpack` in
        // electron-builder.json now places these four icons outside the archive.
        // Inside it, path loading fails silently, which is the hazard the tray
        // fix documented in the first place.
        //
        // Trying both, in this order, is what makes the loader correct packaged
        // AND unpackaged, for .ico AND .png. Neither call alone is.
        for (const [decode, how] of [
            [() => nativeImage.createFromPath(candidate), 'path'],
            [() => nativeImage.createFromBuffer(fsSync.readFileSync(candidate)), 'buffer'],
        ]) {
            try {
                const img = decode();
                // `isEmpty()` is the check that matters: neither call throws on a
                // file it cannot decode, so a try/catch alone would accept a
                // corrupt or undecodable image and display nothing.
                if (!img.isEmpty()) {
                    const { width, height } = img.getSize();
                    console.log(`[ICON] Loaded ${name} via ${how} (${width}x${height}).`);
                    return img;
                }
            } catch (e) {
                console.warn(`[ICON] ${name} could not be read via ${how}: ${e.message}`);
            }
        }
        console.warn(`[ICON] ${name} could not be decoded by either route; trying the next candidate.`);
    }
    return null;
}

function createTray(agentName) {
    if (tray) return;

    // ── A TRAY ICON IS NOT A SMALL APP ICON ─────────────────────────────────
    // This used to load `icon.png` — the 512px application icon — and hand it
    // straight to Tray. Electron then downscales it to the 16 or 32 pixel slot,
    // and the result is visibly softer than every other icon in the tray; on the
    // stacked-stones mark the seams between stones are the first thing to go.
    //
    // `tray-32.png` and `tray-16.png` are rendered from the vector AT those
    // sizes by scripts/build-icons.js. The list is ordered largest-first because
    // Windows scales a 32 down to 16 far better than it scales a 16 up to 32.
    // Largest first: Windows scales a 32 down to 16 far better than it scales a
    // 16 up to 32. See loadAssetImage for why these are read rather than pathed.
    let trayIcon = loadAssetImage(['tray-32.png', 'tray-16.png', 'icon.png', 'icon.ico']);

    if (!trayIcon) {
        // An empty image still produces a tray entry, so the menu remains
        // reachable — but say so, because a blank tray icon otherwise looks like
        // the app failed to start rather than like a missing asset.
        console.warn('[TRAY] No usable icon was found. Run `npm run build:icons`.');
        trayIcon = nativeImage.createEmpty();
    }

    tray = new Tray(trayIcon);
    tray.setToolTip(`CAIRN Trust Fabric -- Security & Trust Engine`);

    const updateTrayMenu = () => {
        const loginSettings = app.getLoginItemSettings();
        const contextMenuTemplate = Menu.buildFromTemplate([
            {
                label: `CAIRN Trust Fabric`,
                enabled: false,
            },
            {
                label: `Status: Running (Local Port 3000)`,
                enabled: false,
            },
            { type: 'separator' },
            {
                label: 'Show CAIRN Interface',
                click: () => {
                    if (mainWindow) {
                        mainWindow.show();
                        mainWindow.focus();
                    } else {
                        getAgentName().then((name) => createWindow(name));
                    }
                },
            },
            {
                label: 'Hide Interface',
                click: () => {
                    if (mainWindow) mainWindow.hide();
                },
            },
            { type: 'separator' },
            {
                label: 'Launch at System Login',
                type: 'checkbox',
                checked: loginSettings.openAtLogin,
                click: (menuItem) => {
                    app.setLoginItemSettings({
                        openAtLogin: menuItem.checked,
                        openAsHidden: true,
                        args: ['--hidden'],
                    });
                },
            },
            {
                // Opened app.getPath('userData') — the PARENT of where anything
                // useful lives, and not necessarily the vault at all: the vault
                // resolver also honours a legacy "CAIRN Trust Fabric" folder and
                // CAIRN_VAULT_DIR. So this could open an unrelated empty directory.
                //
                // shell.openPath also returns an error STRING rather than throwing,
                // and the result was discarded — so if the folder did not exist the
                // menu item did nothing at all, silently. A menu action that can
                // quietly do nothing is a dead button.
                // The troubleshooting ask: when something goes wrong, get me the
                // output that explains it. That is cairn.log — the tee'd console
                // stream with timestamps, warnings and stack traces.
                //
                // NOT vault/audit: those are the governance/decision archives.
                // They answer "what was authorised and by whom", which is a
                // compliance question, not a diagnostic one. Pointing a user at
                // them during an incident would waste their time.
                label: 'View Log File (troubleshooting)',
                click: async () => {
                    try {
                        const { VAULT_DIR } = await import('../../config/index.js');
                        const logPath = path.join(VAULT_DIR, 'cairn.log');

                        if (!fsSync.existsSync(logPath)) {
                            // An absent log is itself diagnostic information, and
                            // silently opening nothing would leave the user guessing.
                            if (Notification.isSupported()) {
                                new Notification({
                                    title: 'CAIRN Trust Fabric',
                                    body: `No log file yet at ${logPath}. It is created when the backend starts.`,
                                    icon: appIcon,
                                }).show();
                            }
                            return;
                        }

                        const err = await shell.openPath(logPath);
                        if (err) {
                            // No handler for .log on this machine — fall back to
                            // revealing it so the user can still get at it.
                            shell.showItemInFolder(logPath);
                        }
                    } catch (e) {
                        console.error('[Electron] Could not open log file:', e.message);
                        if (Notification.isSupported()) {
                            new Notification({
                                title: 'CAIRN Trust Fabric',
                                body: `Could not open the log file: ${e.message}`,
                                icon: appIcon,
                            }).show();
                        }
                    }
                },
            },
            {
                label: 'Reveal Logs in Explorer',
                click: async () => {
                    try {
                        const { VAULT_DIR } = await import('../../config/index.js');
                        const logPath = path.join(VAULT_DIR, 'cairn.log');
                        if (fsSync.existsSync(logPath)) shell.showItemInFolder(logPath);
                        else {
                            await fs.mkdir(VAULT_DIR, { recursive: true });
                            shell.openPath(VAULT_DIR);
                        }
                    } catch (e) {
                        console.error('[Electron] Could not reveal logs:', e.message);
                    }
                },
            },
            { type: 'separator' },
            {
                label: 'Quit CAIRN',
                click: () => {
                    isQuitting = true;
                    app.quit();
                },
            },
        ]);
        tray.setContextMenu(contextMenuTemplate);
    };

    updateTrayMenu();

    tray.on('double-click', () => {
        if (mainWindow) {
            if (mainWindow.isVisible()) {
                mainWindow.focus();
            } else {
                mainWindow.show();
                mainWindow.focus();
            }
        } else {
            getAgentName().then((name) => createWindow(name));
        }
    });
}

let serverBootPromise = null;

function bootServerOnce() {
    if (!serverBootPromise) {
        console.log('[Electron] Initialising CAIRN API Backend Server...');
        serverBootPromise = import('../api/server.js').catch((err) => {
            console.error('[Boot Error] Failed to load server.js:', err.message, err.stack);
        });
    }
    return serverBootPromise;
}

/**
 * Did the hub fail to take its port? Then say so, in words, and stop.
 *
 * ── WHY THIS IS SEPARATE FROM THE `.catch` ABOVE ────────────────────────────
 *
 * The catch handles a failed IMPORT. `app.listen` failing is not that: the module
 * imports perfectly well and then emits `error` on its server a tick later. With
 * nothing listening for that event it became an uncaught exception in this
 * process, and Electron showed a `node:net` stack trace to a user (reported from
 * a real 2.10.0 install, 2026-09-06).
 *
 * Polled rather than awaited because `listen` resolves neither way — it is an
 * event emitter, and the import promise settles long before the port is decided.
 * Bounded, and a timeout is NOT treated as a failure: a slow boot is normal and
 * the health poll that follows is what establishes readiness. This answers one
 * question only — did listening fail outright.
 */
async function reportListenFailure() {
    const { getListenError } = await import('../api/server.js');
    for (let i = 0; i < 40; i++) {
        const err = getListenError();
        if (err) {
            const { dialog } = await import('electron');
            dialog.showErrorBox('CAIRN Trust Fabric cannot start', err.message);
            app.quit();
            return true;
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    return false;
}

/**
 * Poll /api/health until it answers, then call `onReady`. Exactly once — never
 * loads a URL that has not been confirmed to work.
 *
 * ── THE DEFECT THIS REPLACES ─────────────────────────────────────────────────
 *
 * Both callers used to poll for exactly 12 seconds (`maxAttempts: 30` at
 * 400ms) and then, on timeout, called `mainWindow.loadURL(target)` ANYWAY —
 * "Health check timeout. Force-loading target URL" was the log line, and it
 * meant exactly what it said: give up waiting and try it regardless. If the
 * server was not actually listening yet, that load failed and the window
 * showed nothing, with no retry and no further explanation. The console kept
 * printing server-side boot logs the whole time — a full, successful boot
 * sequence sits in `docs/HANDOVER.md` for this exact defect, over a dead
 * window — which is what makes the log look like the cause when it is not.
 *
 * Measured live: MCP tool-server connection alone can take up to 15 seconds
 * PER SERVER before `app.listen()` is even reached (`[MCP] Server 'x'
 * unavailable ... timed out after 15000ms`, once per configured server) — a
 * 12-second client-side ceiling was racing a startup sequence with components
 * that alone can exceed it. Reported live, 2026-08-25, twice: "CAIRN isn't
 * loading again."
 *
 * ── WHY THIS DOES NOT JUST RAISE THE NUMBER ──────────────────────────────────
 *
 * A bigger fixed ceiling races the same class of variance one threshold later
 * — a slower disk, a stalled MCP handshake, a first run pulling something.
 * This poll never gives up: it keeps trying, and discloses every ~10 seconds
 * so a genuinely stuck boot is still visible in the console rather than
 * silent. The caller decides separately (see `armBootTimeoutNotice` below)
 * whether an unusually long wait deserves telling the operator about —
 * "not yet" and "never" are different facts, and this function only ever
 * knows the first one.
 */
function pollUntilHealthy(onReady) {
    const POLL_MS = 400;
    const DISCLOSE_EVERY_MS = 10_000;
    let attempts = 0;
    let lastDisclosedAt = 0;
    const startedAt = Date.now();

    // ── STOPPED HERE, NOT LEFT TO THE CALLER ─────────────────────────────────
    //
    // A first version of this left the interval running unconditionally on the
    // reasoning that `onReady` was idempotent, so a few extra checks after the
    // transition would cost nothing. Verified live rather than assumed, and it
    // was wrong: the interval kept hitting `/api/health` every 400ms and
    // printing "Still waiting for the server to answer" for the rest of the
    // session — including 41 seconds and counting AFTER the window had already
    // transitioned. A poll that never stops is a leak wearing a comment that
    // says otherwise, and "idempotent" was never the property that mattered;
    // "stops" was.
    const intervalId = setInterval(async function check() {
        attempts++;
        const elapsedMs = Date.now() - startedAt;

        try {
            const http = await import('http');
            const req = http.get('http://127.0.0.1:3000/api/health', (res) => {
                res.resume(); // drain — this is a liveness probe, not a data fetch
                if (res.statusCode === 200 || res.statusCode === 401) {
                    clearInterval(intervalId);
                    onReady();
                }
            });
            req.on('error', () => {});
            req.end();
        } catch {}

        if (elapsedMs - lastDisclosedAt >= DISCLOSE_EVERY_MS) {
            lastDisclosedAt = elapsedMs;
            console.log(
                `[Electron] Still waiting for the server to answer (${Math.round(elapsedMs / 1000)}s elapsed, ${attempts} checks)...`,
            );
        }
    }, POLL_MS);
}

/**
 * If the server has not answered within `afterMs`, say so in the window
 * instead of leaving it blank with no explanation. Cancelled by calling the
 * returned function once the real page loads.
 *
 * A `data:` URL rather than a bundled file: nothing in it can depend on the
 * CAIRN server, since the entire premise is that the server has not answered.
 * `pollUntilHealthy` above is what actually keeps trying — this only ever
 * decides whether to say something about how long that is taking.
 */
function armBootTimeoutNotice(afterMs = 30_000) {
    const timer = setTimeout(() => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        console.warn(
            `[Electron] Server has not answered within ${Math.round(afterMs / 1000)}s. Showing status.`,
        );
        const html = `<!doctype html><html><body style="background:#0b0e14;color:#e6e6e6;
            font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;
            height:100vh;margin:0;text-align:center;padding:2rem;box-sizing:border-box;">
            <div style="max-width:32rem;">
            <h2 style="margin-bottom:0.5rem;">CAIRN is taking longer than usual to start</h2>
            <p style="color:#9aa8bd;line-height:1.5;">The local server has not responded yet. This window
            will open automatically the moment it does — there is nothing to do here. If this continues for
            several minutes, close and reopen CAIRN, or check <code>vault/cairn.log</code> for what is
            taking so long.</p>
            </div></body></html>`;
        mainWindow.loadURL('data:text/html,' + encodeURIComponent(html));
    }, afterMs);
    return () => clearTimeout(timer);
}

/**
 * Waits for the local server to become healthy, then navigates to the
 * first-run setup wizard served from http://127.0.0.1:3000/setup.html.
 * Called instead of waitForServerAndLoadURL() when onboarding is incomplete.
 */
async function waitForServerAndLoadSetup() {
    const cancelNotice = armBootTimeoutNotice();
    let loaded = false;
    pollUntilHealthy(() => {
        if (loaded || !mainWindow || mainWindow.isDestroyed()) return;
        loaded = true;
        cancelNotice();
        console.log('[Electron] Server online — loading first-run setup wizard.');
        mainWindow.loadURL('http://127.0.0.1:3000/setup.html');
    });
}

// Registered once globally so it fires correctly whether triggered from setup
// wizard relaunch (/api/setup/relaunch) or normal SYSTEM → RESET flow.
process.on('jarvis-relaunch', async () => {
    isQuitting = true;
    try {
        const { closeServer } = await import('../api/server.js');
        closeServer();
    } catch {}
    try {
        const { killAllDaemons } = await import('../daemon/manager.js');
        killAllDaemons();
    } catch {}
    app.relaunch();
    app.exit(0);
});

async function waitForServerAndLoadURL() {
    let auth = '';
    try {
        const tokenPath = path.join(getVaultDir(), 'session_token.txt');
        if (fsSync.existsSync(tokenPath)) {
            auth = '?auth=' + (await fs.readFile(tokenPath, 'utf8')).trim();
        }
    } catch (e) {
        console.error('[Boot] Failed to read auth token:', e.message);
    }

    const targetUrl = 'http://127.0.0.1:3000/' + auth;
    const cancelNotice = armBootTimeoutNotice();
    let loaded = false;
    pollUntilHealthy(() => {
        if (loaded || !mainWindow || mainWindow.isDestroyed()) return;
        loaded = true;
        cancelNotice();
        console.log(`[Electron] Server verified online! Transitioning window to ${targetUrl}`);
        mainWindow.loadURL(targetUrl);
    });
}

function createWindow(agentName, setupMode = false) {
    if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
        return;
    }

    // A NativeImage, NOT a path. Handing Electron a path that resolves inside
    // app.asar is what left the packaged build showing Electron's default icon —
    // see loadAssetImage. `appIcon` is consumed by BrowserWindow, the menu items
    // and Notification below, all of which accept a NativeImage.
    //
    // `.ico` first: Windows uses the multi-resolution icon for the taskbar and
    // the Alt-Tab switcher, and a single 512px PNG downscales visibly worse.
    //
    // ── MODULE-SCOPED, BECAUSE createTray READS IT TOO (2026-09-19) ─────────
    //
    // The comment above already said `appIcon` is consumed by "the menu items",
    // and it was a `const` local to createWindow while the tray menu is built
    // in createTray — a different function, several hundred lines earlier. So
    // the two `icon: appIcon` references in the tray's "Open log" handler threw
    // ReferenceError instead of showing their notification.
    //
    // Both are error paths — the log file is missing, or the OS could not open
    // it — which is why it survived: the branch that reports a problem had a
    // problem of its own. Found by `no-undef` on its first run over src/.
    appIcon = loadAssetImage(['icon.ico', 'icon.png']) || undefined;
    if (!appIcon) {
        // Stated, because a window wearing Electron's default icon looks like a
        // different application rather than like a missing file.
        console.warn('[ICON] No application icon could be loaded. Run `npm run build:icons`.');
    }

    mainWindow = new BrowserWindow({
        width: setupMode ? 1240 : 1440,
        height: setupMode ? 940 : 920,
        minWidth: 1040,
        minHeight: 760,
        resizable: true,
        title: setupMode ? 'CAIRN Trust Fabric — Setup' : 'CAIRN Trust Fabric — Enterprise AI Hub',
        icon: appIcon,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            autoplayPolicy: 'no-user-gesture-required',
        },
        autoHideMenuBar: true,
        backgroundColor: '#060d1f',
        show: !isAutostart,
    });

    // Flush stale assets on every launch
    mainWindow.webContents.session.clearCache().catch(() => {});

    // Show boot screen immediately while server starts
    mainWindow.loadFile(path.join(__dirname, '..', '..', 'public', 'boot.html'));

    // Start server and route to appropriate screen once healthy
    bootServerOnce();
    if (setupMode) {
        waitForServerAndLoadSetup();
    } else {
        waitForServerAndLoadURL();
    }

    mainWindow.on('close', (event) => {
        // During setup, allow the window to close normally (user cancelled).
        // After setup, minimise to tray instead of exiting.
        if (!setupMode && !isQuitting) {
            event.preventDefault();
            mainWindow.hide();

            // ── ONE notification, and only the first time ────────────────────
            // Three mechanisms fired here: an in-app toast (invisible, since the
            // window has just been hidden), a tray balloon, AND an OS Notification
            // — so the user saw the same sentence twice on every close.
            //
            // Notification is the modern Windows 10/11 path; displayBalloon is
            // legacy and on current Windows is itself translated into a toast,
            // which is precisely why two appeared. Balloon is kept only as a
            // fallback where Notification is unsupported.
            //
            // It also fires once per session. Telling someone the same thing every
            // time they close a window is not reassurance, it is nagging — they
            // learned it the first time.
            if (!hasShownTrayNotice) {
                hasShownTrayNotice = true;
                try {
                    const title = 'CAIRN Trust Fabric';
                    const body = 'Still running in the background — find it in the system tray.';

                    if (Notification.isSupported()) {
                        new Notification({ title, body, icon: appIcon }).show();
                    } else if (tray && typeof tray.displayBalloon === 'function') {
                        tray.displayBalloon({ title, content: body, iconType: 'info' });
                    }
                } catch (e) {
                    console.warn('[Electron] Notification dispatch error:', e.message);
                }
            }
        }
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

// Enforce single instance lock for enterprise desktop client
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
        }
    });

    app.whenReady().then(async () => {
        await ensureConfigExists();
        const agentName = await getAgentName(); // always 'CAIRN Trust Fabric'
        const configured = await isAppConfigured();

        console.log(`[Electron] Starting CAIRN Desktop Engine... (configured: ${configured})`);

        configureAutoStart();
        createTray(agentName);
        // Pre-start the server in all cases — setup wizard calls its API routes
        bootServerOnce();

        // Not awaited: a window must not wait on a check that usually finds
        // nothing. If listening did fail, this quits with a dialog naming the
        // port — instead of the `node:net` stack trace Electron used to show.
        reportListenFailure();

        if (isAutostart && configured) {
            console.log('[Electron] Autostart mode — running in background tray.');
        } else {
            // Show window: route to setup wizard if first run, main UI otherwise
            createWindow(agentName, !configured);
        }
    });
}

// Ensure clean exit and daemon/server shutdown on quit
async function performCleanShutdown() {
    console.log('[Electron] Executing clean shutdown of all background services and daemons...');
    try {
        const { closeServer } = await import('../api/server.js');
        closeServer();
    } catch {}
    try {
        const { killAllDaemons } = await import('../daemon/manager.js');
        killAllDaemons();
    } catch {}
}

app.on('before-quit', (event) => {
    isQuitting = true;
    // Prevent default quit so we can await async cleanup first
    event.preventDefault();
    // Tell renderer to stop TTS immediately
    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            mainWindow.webContents
                .executeJavaScript('if (window._cairnStopTTS) window._cairnStopTTS();')
                .catch(() => {});
        } catch {}
    }
    performCleanShutdown().finally(() => {
        // Force hard exit after cleanup (or after 3s timeout to avoid hang)
        app.exit(0);
    });
});

app.on('window-all-closed', () => {
    // Keep app running in background tray unless user quits from tray
});

app.on('activate', async () => {
    if (mainWindow === null) {
        const agentName = await getAgentName();
        createWindow(agentName);
    }
});
