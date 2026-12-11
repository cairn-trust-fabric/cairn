import { spawn, execSync, execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';
import { childEnv } from '../security/childEnv.js';

// Registry of active daemon processes
// Map<string, { id, name, pid, startTime, process, output[], exited, exitCode, spawnError }>
const daemons = new Map();

/**
 * Output of daemons that have already exited, kept so it can still be retrieved.
 *
 * Without this, a script that ran, printed and exited left NOTHING behind for the
 * agent to read — its stdout went to the websocket log panel and nowhere else. That
 * is how a monitoring run came to be summarised in chat with `[CPU usage value]`
 * placeholders: there was no captured output to summarise, and no signal saying so.
 */
const finishedDaemons = new Map();

// Per-daemon cap. Monitoring scripts can be chatty and this is a diagnostic buffer,
// not a log store — the readable log on disk is the durable record.
const MAX_OUTPUT_LINES = 500;

/**
 * How long `settled` waits before calling a process "still there".
 *
 * Exported so the tool that reports to the operator can state the window rather
 * than implying it observed a steady state. It observed an instant.
 */
export const SETTLE_MS = 1500;

function recordOutput(record, stream, text) {
    const lines = String(text)
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
    for (const line of lines) {
        record.output.push({ stream, line, at: Date.now() });
    }
    if (record.output.length > MAX_OUTPUT_LINES) {
        record.output.splice(0, record.output.length - MAX_OUTPUT_LINES);
        record.truncated = true;
    }
}

/**
 * Everything observed from a daemon, or a structural statement that nothing was.
 *
 * Returns {found: false} rather than an empty result when the name is unknown, so a
 * caller cannot read "no output" from "no such daemon" — they have different
 * meanings and only one of them is evidence about the script.
 */
export function getDaemonOutput(nameOrId) {
    let record = daemons.get(nameOrId) || finishedDaemons.get(nameOrId);
    if (!record) {
        for (const r of [...daemons.values(), ...finishedDaemons.values()]) {
            if (r.name === nameOrId) {
                record = r;
                break;
            }
        }
    }
    if (!record) return { found: false };

    return {
        found: true,
        name: record.name,
        pid: record.pid,
        running: !record.exited,
        exitCode: record.exited ? record.exitCode : null,
        spawnError: record.spawnError || null,
        truncated: !!record.truncated,
        stdout: record.output.filter((o) => o.stream === 'stdout').map((o) => o.line),
        stderr: record.output.filter((o) => o.stream === 'stderr').map((o) => o.line),
    };
}

// Global reference to the websocket broadcaster
let wsBroadcast = null;

export function setDaemonBroadcaster(broadcaster) {
    wsBroadcast = broadcaster;
}

async function getPersistentDaemons() {
    const registryPath = path.join(VAULT_DIR, 'daemons.json');
    try {
        const data = await fs.readFile(registryPath, 'utf8');
        return JSON.parse(data);
    } catch {
        return [];
    }
}

async function saveDaemonConfig(scriptName, argsStr) {
    const registryPath = path.join(VAULT_DIR, 'daemons.json');
    const daemonsList = await getPersistentDaemons();
    if (!daemonsList.find((d) => d.scriptName === scriptName && d.argsStr === argsStr)) {
        daemonsList.push({ scriptName, argsStr });
        await fs.mkdir(path.dirname(registryPath), { recursive: true });
        await fs.writeFile(registryPath, JSON.stringify(daemonsList, null, 2), 'utf8');
    }
}

export async function removePersistentDaemon(scriptName) {
    const registryPath = path.join(VAULT_DIR, 'daemons.json');
    let daemonsList = await getPersistentDaemons();
    const initialLen = daemonsList.length;
    daemonsList = daemonsList.filter((d) => d.scriptName !== scriptName);
    if (daemonsList.length !== initialLen) {
        await fs.writeFile(registryPath, JSON.stringify(daemonsList, null, 2), 'utf8');
    }
}

/**
 * Restore the daemons the operator asked to survive a restart.
 *
 * WHAT THIS USED TO SAY, AND WHY IT WAS ALWAYS TRUE
 * It called startDaemon and then logged `Restored persistent daemon: X` — a
 * success-shaped sentence produced by nothing more than the previous statement
 * not throwing. spawn() cannot throw for the failures that matter here: a missing
 * binary arrives on the 'error' event a tick later, and a script that exits
 * immediately arrives on 'close' later still. The try/catch around it was dead
 * code, and the log line asserted an outcome nobody had waited for.
 *
 * On the operator's machine it printed that sentence 41 times across 13 days for
 * `monitor_downloads.ps1`, a script that is not in the vault. The product told its
 * own log it had restored a daemon, once per launch, every launch, and the only
 * visible trace was an exited daemon in a panel.
 *
 * So: check first, await what happened, and report the three outcomes separately.
 * Stale entries are pruned, because an entry pointing at a script that no longer
 * exists can never run again — leaving it means the ghost returns tomorrow — and
 * the prune is announced rather than done quietly.
 */
export async function initPersistentDaemons() {
    console.log('[DAEMON] Initialising persistent daemons...');
    const daemonsList = await getPersistentDaemons();
    if (daemonsList.length === 0) return { restored: [], exited: [], pruned: [] };

    const restored = [];
    const exited = [];
    const pruned = [];

    // Started together, awaited together: each settle window is up to 1.5s, and
    // serialising them would put N * 1.5s in front of the operator at launch.
    const pending = [];
    for (const d of daemonsList) {
        const started = startDaemon(d.scriptName, d.argsStr, false);
        if (!started.started) {
            pruned.push({ scriptName: d.scriptName, reason: started.reason });
            console.warn(`[DAEMON] Not restored — ${started.reason}`);
            continue;
        }
        pending.push({ config: d, started });
    }

    for (const { config, started } of pending) {
        const observed = await started.settled;
        if (observed.spawnError) {
            exited.push({ scriptName: config.scriptName, reason: observed.spawnError });
            console.warn(`[DAEMON] ${config.scriptName} could not be started: ${observed.spawnError}`);
        } else if (observed.exitCode !== null) {
            const meaning = describeExitCode(observed.exitCode);
            exited.push({ scriptName: config.scriptName, exitCode: observed.exitCode });
            console.warn(
                `[DAEMON] ${config.scriptName} exited immediately with code ${observed.exitCode}` +
                    `${meaning ? ` — ${meaning}` : ''}. It is NOT running and it is monitoring nothing. ` +
                    `A script that prints and exits is a sampler; schedule it rather than daemonising it.`,
            );
        } else {
            restored.push(config.scriptName);
            console.log(`[DAEMON] Restored persistent daemon: ${config.scriptName} (PID ${started.pid})`);
        }
    }

    // Pruned only for the case the entry can never recover from: the script is
    // gone. A daemon that started and died is left registered, because that is a
    // script problem the operator may well fix.
    for (const p of pruned) {
        await removePersistentDaemon(p.scriptName).catch(() => {});
        console.warn(
            `[DAEMON] Removed '${p.scriptName}' from the persistent daemon registry — its script is no longer ` +
                `in the Automation Vault, so it could never start again.`,
        );
    }

    return { restored, exited, pruned };
}

/**
 * Human-readable meaning for exit codes we have MEASURED, and nothing else.
 *
 * The operator was shown `[DAEMON EXITED] Code: 4294770688` and reasonably read
 * it as the script failing. It is not: -196608 (0xFFFD0000 unsigned) is what
 * `powershell.exe -File` returns when the file it was pointed at does not exist.
 * Nothing had run, so nothing could have failed.
 *
 * Deliberately a two-entry table rather than a guide to Win32 status codes.
 * Inventing meanings for codes nobody here has observed would put a confident
 * explanation in front of the operator on exactly the occasions we do not know
 * what happened — the failure this whole area exists to prevent. An unmapped
 * code returns null and is printed raw.
 */
export function describeExitCode(code) {
    if (code === 0) return 'exited normally';
    // Both spellings: Node reports the signed value, the panel has shown the
    // unsigned one, and they are the same event.
    if (code === -196608 || code === 4294770688)
        return 'PowerShell could not find the script file, so nothing was run';
    return null;
}

/**
 * Every daemon this process has started, running or finished.
 *
 * `listDaemons()` returns only the LIVE ones, which is right for the panel and
 * wrong for the question "did this turn start anything" — a sampler started as a
 * daemon has already exited by the time anyone asks, and an empty live list is
 * then indistinguishable from never having tried. Those are different facts and
 * the outcome assertion reports them differently.
 */
export function listDaemonRuns() {
    return [...daemons.values(), ...finishedDaemons.values()].map((d) => ({
        id: d.id,
        name: d.name,
        pid: d.pid,
        startTime: d.startTime,
        running: !d.exited,
        exitCode: d.exited ? d.exitCode : null,
        spawnError: d.spawnError || null,
    }));
}

/**
 * Start a vault script as a background process.
 *
 * Returns `{started: false, reason}` or `{started: true, id, pid, name, settled}`.
 * The discriminant is not decoration: this used to return an object either way
 * and the caller had no structural way to tell a refusal from a launch.
 *
 * WHY THE EXISTENCE CHECK IS HERE AND NOT ONLY IN THE TOOL
 * `run_daemon_script` has always checked that the script exists before calling
 * this. Nothing else did — and there are two other callers: `initPersistentDaemons`
 * restoring the registry at every launch, and the server's `interest_tracker.js`
 * auto-start. Both built a path to a file that is not in the vault and spawned it
 * anyway, because spawn() succeeds at spawning powershell.exe regardless of what
 * it is pointed at. The process then died instantly and was recorded as a daemon
 * that exited.
 *
 * Measured cost of that on the operator's machine: `monitor_downloads.ps1` was
 * "restored" 41 times between 2026-07-31 and 2026-08-13, once per app launch,
 * against a script that had been deleted from the vault. Every one of those
 * appeared in the Active Daemons panel as an exited daemon, so the panel named a
 * script the vault did not contain and the operator was left to work out which of
 * the two surfaces was lying.
 *
 * This is the handover's third-order trap exactly: fixing one execution route
 * does not fix its siblings. The guard belongs at the layer every route reaches.
 */
export function startDaemon(scriptName, argsStr = '', persist = false) {
    const isNode = scriptName.endsWith('.js');
    const scriptPath = path.join(VAULT_DIR, 'scripts', scriptName);

    if (!existsSync(scriptPath)) {
        return {
            started: false,
            name: scriptName,
            reason: `'${scriptName}' is not in the Automation Vault, so there was nothing to start. No process was launched.`,
        };
    }

    // Parse args if any
    const argsArray = argsStr.split(' ').filter((a) => a.trim().length > 0);

    let command, spawnArgs;
    if (isNode) {
        command = 'node';
        spawnArgs = [scriptPath, ...argsArray];
    } else {
        command = 'powershell.exe';
        spawnArgs = [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            scriptPath,
            ...argsArray,
        ];
    }

    const id = `daemon_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const startTime = Date.now();

    // `env` is not optional here. Without it Node copies this process's
    // environment, which holds every credential config/index.js decrypted at
    // startup — so a daemon script reading `$env:GEMINI_API_KEY` got the key.
    // A daemon is the longest-lived thing CAIRN spawns and the least watched, so
    // of the three execution routes this was the worst one to leave inheriting.
    const child = spawn(command, spawnArgs, {
        cwd: path.dirname(scriptPath),
        env: childEnv(),
    });

    const record = {
        id,
        name: scriptName,
        pid: child.pid,
        startTime,
        process: child,
        output: [],
        exited: false,
        exitCode: null,
        spawnError: null,
        truncated: false,
    };
    daemons.set(id, record);

    const sendLog = (message, isError = false) => {
        if (wsBroadcast) {
            wsBroadcast({ type: 'daemon_log', id, name: scriptName, message, isError });
        }
    };

    sendLog(`[DAEMON STARTED] PID: ${child.pid}`);

    // Output is now retained as well as broadcast. Broadcasting alone put the only
    // copy of a script's results in a UI panel, which is unreachable from the agent
    // and gone when the panel is cleared.
    child.stdout.on('data', (data) => {
        recordOutput(record, 'stdout', data.toString());
        sendLog(data.toString().trim());
    });

    child.stderr.on('data', (data) => {
        recordOutput(record, 'stderr', data.toString());
        sendLog(data.toString().trim(), true);
    });

    // `settled` resolves once the process has either failed to start, exited, or
    // survived long enough to be worth calling running. Callers that report to a
    // user must await it: `spawn` returns synchronously and an ENOENT arrives on the
    // next tick, so returning immediately meant announcing "successfully started"
    // for a process that never existed.
    record.settled = new Promise((resolve) => {
        const finish = () => resolve(getDaemonOutput(id));
        child.on('close', finish);
        child.on('error', finish);
        setTimeout(finish, SETTLE_MS);
    });

    child.on('close', (code) => {
        const meaning = describeExitCode(code);
        sendLog(`[DAEMON EXITED] Code: ${code}${meaning ? ` — ${meaning}` : ''}`);
        record.exited = true;
        record.exitCode = code;
        daemons.delete(id);
        finishedDaemons.set(id, record);
        if (wsBroadcast) wsBroadcast({ type: 'daemon_status_update' });
    });

    child.on('error', (err) => {
        sendLog(`[DAEMON ERROR] ${err.message}`, true);
        record.exited = true;
        record.spawnError = err.message;
        recordOutput(record, 'stderr', err.message);
        daemons.delete(id);
        finishedDaemons.set(id, record);
        if (wsBroadcast) wsBroadcast({ type: 'daemon_status_update' });
    });

    if (wsBroadcast) wsBroadcast({ type: 'daemon_status_update' });

    if (persist) {
        saveDaemonConfig(scriptName, argsStr).catch((e) => console.error('[DAEMON] Failed to persist:', e));
    }

    return { started: true, id, pid: child.pid, name: scriptName, settled: record.settled };
}

/**
 * Stop and de-register every daemon running the named script.
 *
 * Exists because deleting a script left its daemon running against a file that is
 * no longer there, and left the persistent registration behind to resurrect it at
 * the next launch. Returns what it actually did, so the caller can say so.
 */
export async function purgeDaemonsForScript(scriptName) {
    const killed = [];
    for (const [id, d] of [...daemons.entries()]) {
        if (d.name === scriptName) {
            killDaemon(id);
            killed.push(id);
        }
    }
    const before = await getPersistentDaemons();
    await removePersistentDaemon(scriptName);
    const wasRegistered = before.some((d) => d.scriptName === scriptName);
    return { killed, wasRegistered };
}

export function killDaemon(id) {
    const daemon = daemons.get(id);
    if (!daemon) return false;

    // Auto-remove from persistent registry if killed manually
    removePersistentDaemon(daemon.name).catch(() => {});

    try {
        if (process.platform === 'win32') {
            try {
                // H-4: argv array, not a shell string. pid is numeric in practice
                // but building shell commands from stored values is the habit that
                // produces injection bugs, so it is removed on principle.
                execFileSync('taskkill', ['/pid', String(daemon.pid), '/f', '/t'], { stdio: 'ignore' });
            } catch (err) {
                daemon.process.kill('SIGKILL');
            }
        } else {
            daemon.process.kill('SIGKILL');
        }
    } catch (e) {
        console.error('Failed to kill daemon', e);
    } finally {
        daemons.delete(id);
        if (wsBroadcast) wsBroadcast({ type: 'daemon_status_update' });
    }
    return true;
}

export function killAllDaemons() {
    console.log('[DAEMON] Forcefully terminating all active daemons...');
    for (const [id, daemon] of daemons.entries()) {
        try {
            if (process.platform === 'win32') {
                // H-4: argv array, not a shell string. pid is numeric in practice
                // but building shell commands from stored values is the habit that
                // produces injection bugs, so it is removed on principle.
                execFileSync('taskkill', ['/pid', String(daemon.pid), '/f', '/t'], { stdio: 'ignore' });
            } else {
                daemon.process.kill('SIGKILL');
            }
        } catch {
            // Ignore process already dead
        } finally {
            daemons.delete(id);
        }
    }
}

export function listDaemons() {
    return Array.from(daemons.values()).map((d) => ({
        id: d.id,
        name: d.name,
        pid: d.pid,
        startTime: d.startTime,
    }));
}
