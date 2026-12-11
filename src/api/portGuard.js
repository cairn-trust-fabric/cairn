// src/api/portGuard.js
//
// CAIRN does not take a port by killing whatever holds it.
//
// ── WHAT THIS REPLACED, AND WHAT IT DID ─────────────────────────────────────
// `freePort()` in server.js ran unconditionally at boot and killed whatever held
// the port. On Windows it parsed netstat and issued `taskkill /F`; on POSIX it ran
// `lsof -ti:PORT | xargs kill -9`, which does not even exempt the calling process.
// It announced the kill in the log and never asked.
//
// On 2026-08-29 (§67.5) it silently terminated an operator instance that had been
// running for 5.9 hours. It was nearly hit again the same day: the packaged build
// was only launched after someone checked /api/health BY HAND first, and
// docs/RELEASE-CHECKLIST.md still carries that manual check — a procedure standing
// in for a guard.
//
// ── THE DECISION: WARN AND REFUSE ───────────────────────────────────────────
// The handover left this open deliberately, as a decision rather than a patch:
// warn and refuse, or warn and proceed. It refuses.
//
// Proceeding means destroying a running process — possibly hours of an operator's
// work, possibly something that is not CAIRN at all — to save them one command.
// That trade is never worth making silently, and this codebase already refuses it
// everywhere else: the approval gate, the autonomy ladder and the read-only turn
// guard all exist because an irreversible action taken on CAIRN's own initiative is
// worse than an action not taken.
//
// Refusing is also the honest failure. Binding a port someone else holds fails
// either way; the only question is whether the operator is told WHY, or gets
// EADDRINUSE from a process that has just killed something on their behalf.
//
// ── AND IT IDENTIFIES BEFORE IT REFUSES ─────────────────────────────────────
// "Port 3000 is in use" is not much better than a kill. The guard probes
// /api/health first, because the overwhelmingly common case is a second CAIRN, and
// in that case it can say which version, how long it has been up, and where to open
// it. Only when the holder is not CAIRN does it fall back to naming the PID and
// process, which is enough for the operator to decide.
//
// The override is explicit and loud: CAIRN_FORCE_PORT=1. The old behaviour is still
// reachable for whoever genuinely wants it — it is simply no longer what happens to
// someone who did not ask for it.
//
// ── WHY THIS IS A MODULE AND NOT TWENTY LINES IN server.js ──────────────────
// It was twenty lines in server.js, which is why nothing tested it. A guard whose
// whole purpose is to NOT do something destructive is exactly the kind that passes
// review by inspection and fails in the one case nobody tried. The decision is
// separated from the process exit so it can be driven in a test.

import { exec } from 'child_process';
import { promisify } from 'util';
import net from 'net';
import { BIND_HOST } from '../../config/index.js';

const execAsync = promisify(exec);

/** Has the operator explicitly asked for the old, destructive behaviour? */
export function forceRequested(env = process.env, argv = process.argv) {
    return env.CAIRN_FORCE_PORT === '1' || argv.includes('--force-port');
}

/**
 * Is anything listening on this port?
 *
 * By attempting a BIND, not by parsing netstat. The bind is the same question the
 * server is about to ask the OS, so it cannot disagree with it — whereas netstat
 * parsing is a different question wearing the same clothes, and was already wrong
 * once here (the POSIX branch did not exempt the calling process). netstat and lsof
 * are used below only to IDENTIFY a holder, which is the job they are good at.
 *
 * ── AND IT DID DISAGREE, BECAUSE OF ONE ARGUMENT ────────────────────────────
 *
 * Reported from a real 2.10.0 install on 2026-09-06: Electron showed a `node:net`
 * stack trace, `listen EADDRINUSE: address already in use :::3000`, and **this
 * guard had already said the port was free**. Measured on the reporting machine
 * while CAIRN held the port:
 *
 *     bind 0.0.0.0:3000  ->  FREE           <- what this asked
 *     bind      :::3000  ->  EADDRINUSE     <- what `app.listen(PORT)` asked
 *
 * `server.js` calls `app.listen(PORT)` with no host, so Node binds the IPv6
 * wildcard `::`. This passed `'0.0.0.0'`, the IPv4 wildcard — a different socket,
 * and on Windows one that can bind while `::` is held. The paragraph above was
 * the right principle and the code did not implement it.
 *
 * The first fix was to drop the host, matching the server exactly — and it moved
 * the blind spot instead of removing it: a holder on `0.0.0.0` then went
 * undetected, because on Windows a `::` bind succeeds over it. Caught by the
 * existing test, which is what that test is for.
 *
 * So **both wildcards, in use if either is**. That is deliberately a wider
 * question than "will `listen` throw":
 *
 *   - Held on `::`   — the server's own bind fails. The crash above.
 *   - Held on `0.0.0.0` — the server's bind SUCCEEDS on Windows, and now two
 *     processes serve port 3000. A browser pointed at 127.0.0.1:3000 reaches one
 *     of them and nothing says which. Starting into that is worse than refusing.
 *
 * A guard against starting a second CAIRN has to answer "is anything already
 * serving this port", not "will my particular syscall return an error".
 *
 * ── AND THEN THE WILDCARD BIND BECAME THE PROBLEM (2.10.9) ──────────────────
 *
 * Since 2.10.2 the server binds `BIND_HOST`, which is `127.0.0.1` unless the
 * operator sets `CAIRN_BIND_HOST`. The probe kept binding `::` and `0.0.0.0`,
 * and Windows treats a wildcard bind as a request to accept inbound connections:
 * the 2.10.8 clean-machine walk met a **Windows Firewall prompt on first run**,
 * raised by a probe whose only job was to look (HANDOVER §146.5).
 *
 * The note recorded for this fix said: probe `127.0.0.1` instead. **Measured
 * before doing that, on Windows 11, holder in a separate process:**
 *
 *     holder on      bind 127.0.0.1    connect 127.0.0.1
 *     nothing        FREE              refused, 2 ms
 *     127.0.0.1      EADDRINUSE        connected
 *     0.0.0.0        FREE   <- blind   connected
 *     ::             FREE   <- blind   connected
 *
 * So that fix alone would have removed the prompt and quietly reintroduced the
 * case the paragraph above refuses: CAIRN starting on port 3000 alongside
 * another program already serving it.
 *
 * The probe now asks two questions, neither of which binds a wildcard:
 *
 *   1. **Bind `host`** (default `BIND_HOST`) — exactly the socket the server is
 *      about to open, so it cannot disagree with `listen`.
 *   2. **Connect to `127.0.0.1` and `::1`** — is anything already SERVING this
 *      port where a browser on this machine would reach it? A connect never
 *      raises a firewall prompt. On loopback a listening socket completes the
 *      handshake in the kernel at once and a closed one refuses at once; the
 *      timeout is only for a holder whose backlog is full, and it is read as
 *      "not established" rather than as occupied.
 *
 * An operator who sets `CAIRN_BIND_HOST=0.0.0.0` gets a wildcard probe, because
 * that is what their server will bind and the prompt is then theirs by choice.
 */
export async function isPortInUse(port, { host = BIND_HOST, connectTimeoutMs = 500 } = {}) {
    const bind = () =>
        new Promise((resolve) => {
            const probe = net
                .createServer()
                .once('error', (e) => resolve(e.code === 'EADDRINUSE'))
                .once('listening', () => probe.close(() => resolve(false)))
                .listen(port, host);
        });

    const serving = (address) =>
        new Promise((resolve) => {
            const sock = net.connect({ host: address, port });
            const done = (answer) => {
                sock.destroy();
                resolve(answer);
            };
            sock.setTimeout(connectTimeoutMs, () => done(false));
            sock.once('connect', () => done(true));
            sock.once('error', () => done(false));
        });

    // Sequential, not `Promise.all`: two simultaneous probes of the same port can
    // race each other and report the sibling as the holder.
    if (await bind()) return true;
    if (await serving('127.0.0.1')) return true;
    return serving('::1');
}

/**
 * What to tell somebody when the hub could not take its port.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * Reported from a real 2.10.0 install, 2026-09-06. `app.listen` fails
 * ASYNCHRONOUSLY — it emits `error` on the returned server rather than throwing
 * — and nothing was listening for it. In the packaged app `server.js` is
 * imported into the ELECTRON MAIN PROCESS, so an unhandled `error` event became
 * an uncaught exception and Electron showed its own dialog:
 *
 *     A JavaScript error occurred in the main process
 *     Error: listen EADDRINUSE: address already in use :::3000
 *         at Server.setupListenHandle [as _listen2] (node:net:2009:16)
 *         …
 *
 * A stack trace beginning `node:net` is not a message to a person. It names the
 * one thing they cannot act on and omits the two they can: which port, and what
 * to do about it. `bootServerOnce` in `src/desktop/main.js` has a `.catch`, and
 * it could never have caught this — it catches a failed *import*, and the module
 * imported perfectly well before failing to listen.
 *
 * Separated from the handler so it can be tested without binding a port.
 */
export function describeListenError(err, port) {
    if (err?.code === 'EADDRINUSE') {
        return (
            `CAIRN could not start: something is already using port ${port} on this machine.\n\n` +
            `That is usually CAIRN itself — check the system tray, and the Task Manager for a ` +
            `stray CAIRN or node process from a previous run. It can also be a second copy started ` +
            `from a source checkout while the installed app is running.\n\n` +
            `Nothing was changed. Close whatever holds port ${port} and start CAIRN again.`
        );
    }
    if (err?.code === 'EACCES') {
        return (
            `CAIRN could not start: this account is not permitted to listen on port ${port}.\n\n` +
            `Nothing was changed. A port below 1024 needs elevation on most systems; otherwise a ` +
            `local policy or security product is reserving it.`
        );
    }
    return `CAIRN could not start: the hub failed to listen on port ${port} (${err?.code || err?.message || 'unknown error'}). Nothing was changed.`;
}

/** Is the thing on this port a CAIRN? Returns its reported identity, or null. */
export async function probeCairn(port, fetchImpl = fetch) {
    try {
        const res = await fetchImpl(`http://127.0.0.1:${port}/api/health`, {
            signal: AbortSignal.timeout(2000),
        });
        if (!res.ok) return null;
        const body = await res.json();
        return body?.status === 'healthy' ? body : null;
    } catch {
        // Not CAIRN, not answering, or not HTTP. All the same answer here: this
        // guard cannot claim to know what it is, and saying so is the point.
        return null;
    }
}

/** Best-effort PID and process name for whatever holds the port. */
export async function identifyPortHolder(port, run = execAsync) {
    try {
        if (process.platform === 'win32') {
            const { stdout } = await run(`netstat -ano | findstr :${port}`);
            for (const line of String(stdout).trim().split('\n')) {
                if (!line.includes(`:${port}`) || !line.includes('LISTENING')) continue;
                const pid = line.trim().split(/\s+/).pop();
                if (!pid || pid === '0' || parseInt(pid) === process.pid) continue;
                let name = '';
                try {
                    const { stdout: tl } = await run(`tasklist /FI "PID eq ${pid}" /NH /FO CSV`);
                    name = (String(tl).split(',')[0] || '').replace(/"/g, '').trim();
                } catch {
                    /* a name is a nicety; the pid is the actionable part */
                }
                return { pid, name };
            }
        } else {
            const { stdout } = await run(`lsof -ti:${port}`);
            const pid = String(stdout)
                .trim()
                .split('\n')
                .find((p) => p && parseInt(p) !== process.pid);
            if (!pid) return null;
            let name = '';
            try {
                const { stdout: ps } = await run(`ps -p ${pid} -o comm=`);
                name = String(ps).trim();
            } catch {
                /* as above */
            }
            return { pid, name };
        }
    } catch {
        /* netstat/lsof absent, or returned nothing — fall through */
    }
    return null;
}

/**
 * One sentence naming what is on the port. Pure, so the wording is testable.
 *
 * The three cases are deliberately distinct. "CAIRN is already running" is
 * actionable — open it. "PID 4812 (node.exe)" is actionable — the operator can
 * decide. "Could not identify" is the honest third answer, and printing it beats
 * inventing one of the first two.
 */
export function describeHolder({ port, running, holder }) {
    if (running) {
        const mins = Math.round((running.uptime || 0) / 60);
        const ver = running.version || running.displayVersion || 'unknown version';
        return `CAIRN ${ver} is ALREADY RUNNING on port ${port} (up ${mins} minute${mins === 1 ? '' : 's'}).`;
    }
    if (holder) {
        return `Port ${port} is held by PID ${holder.pid}${holder.name ? ` (${holder.name})` : ''}, which is not CAIRN.`;
    }
    return `Port ${port} is in use, and CAIRN could not identify what is holding it.`;
}

/**
 * Decide what to do about an occupied port. Pure, and the reason this file exists.
 *
 * @returns {'proceed'|'refuse'|'force-kill'}
 */
export function decidePortAction({ inUse, force }) {
    if (!inUse) return 'proceed';
    return force ? 'force-kill' : 'refuse';
}

/**
 * Refuse to start on an occupied port, having said what is on it.
 *
 * `onExit` is injected so a test can drive the refusal without taking the test
 * runner down with it. It defaults to the real exit, because a guard whose failure
 * mode is "carry on anyway" is not a guard: `listen` on a held port fails regardless,
 * and stopping here means the last thing the operator reads is the explanation
 * rather than a stack trace.
 */
export async function ensurePortAvailable(
    port,
    {
        force = forceRequested(),
        log = console.error,
        warn = console.warn,
        onExit = process.exit,
        // Injected so the refusal can be driven in a test without a real HTTP
        // round-trip and a real `netstat`. Both defaults reach the network or the
        // shell, and a suite that runs on every push must not: the first version of
        // the end-to-end test timed out at 30s doing exactly that.
        probe = probeCairn,
        identify = identifyPortHolder,
    } = {},
) {
    if (!(await isPortInUse(port))) return 'proceed';

    const running = await probe(port);
    const holder = running ? null : await identify(port);
    const description = describeHolder({ port, running, holder });
    const action = decidePortAction({ inUse: true, force });

    if (action === 'force-kill') {
        warn(`   [PORT] ${description}`);
        warn(
            `   [PORT] CAIRN_FORCE_PORT is set, so the holder will now be KILLED. This is destructive and was asked for explicitly.`,
        );
        const pid = holder?.pid || (await identify(port))?.pid;
        if (pid) {
            await execAsync(
                process.platform === 'win32' ? `taskkill /F /PID ${pid}` : `kill -9 ${pid}`,
            ).catch(() => {});
            await new Promise((r) => setTimeout(r, 1000));
        }
        return 'force-kill';
    }

    log(`\n   [PORT] ${description}`);
    log(`   [PORT] CAIRN will NOT start, and has killed nothing.\n`);
    if (running) {
        log(`   Open the instance that is already running:  http://127.0.0.1:${port}`);
        log(`   If you meant to restart it, stop it first, then start CAIRN again.`);
    } else {
        log(`   Stop whatever is using port ${port}, or set PORT to a free one.`);
    }
    log(`\n   To take the port by force and kill the holder, start CAIRN with CAIRN_FORCE_PORT=1.`);
    log(
        `   Until 2026-08-29 that was the DEFAULT, and it once ended an operator session that had been running for 5.9 hours.\n`,
    );
    onExit(1);
    return 'refuse';
}
