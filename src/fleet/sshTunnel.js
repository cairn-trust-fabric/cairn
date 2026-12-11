// src/fleet/sshTunnel.js
//
// Reaching an accelerator that only exposes SSH.
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
// A DGX Spark binds its services to loopback. Measured on `spark-01.local`
// (2026-08-31), the listening set is:
//
//     127.0.0.1:11434   Ollama
//     127.0.0.1:11000   DGX Dashboard
//     0.0.0.0:22        SSH
//
// That is the shipped arrangement, not a misconfiguration, and it is why two
// sittings of §74/§76/§79 could not reach it: there is nothing on the network to
// reach. NVIDIA Sync already installs an SSH host alias and a private key for
// exactly this, so the supported way in is a port forward — and an operator who
// has to run `ssh -N -L ...` in a terminal before CAIRN works has a product that
// does not work.
//
// ── THE PART THAT IS ABOUT TRUST, NOT CONVENIENCE ───────────────────────────
// A tunnel makes a remote machine answer on `127.0.0.1`, and `inferBoundary()`
// reads loopback as LOCAL. So an operator who forwards their Spark to
// `http://127.0.0.1:11435` and declares it `local` — which is the natural reading
// of that URL — makes CAIRN report that every pillar ran on their own machine
// while the tokens were crossing the network.
//
// That is precisely the over-claim `inferenceEndpoint.js` was written to prevent
// (§56.13, "zero exfiltration to cloud endpoints"), arriving through a door nobody
// had thought about. So a tunnelled endpoint is NEVER local: this module owns the
// forward, therefore it KNOWS the traffic leaves the machine, and the boundary is
// corrected from what the URL implies to what is true. The operator cannot get it
// wrong by accident, because they are not the one being asked.

import { spawn } from 'child_process';
import net from 'net';

/** id -> { proc, spec, startedAt, lastError } */
const tunnels = new Map();

/** Is something already listening on this local port? */
export async function localPortBusy(port) {
    return new Promise((resolve) => {
        const probe = net
            .createServer()
            .once('error', (e) => resolve(e.code === 'EADDRINUSE'))
            .once('listening', () => probe.close(() => resolve(false)))
            .listen(port, '127.0.0.1');
    });
}

/**
 * Validate a declared tunnel. Returns `{ spec }` or `{ error }`.
 *
 * Rejects rather than defaults, because every field here is a fact about someone
 * else's machine and there is no safe guess for any of them. A tunnel that CAIRN
 * invented half of would fail with an SSH error the operator cannot map back to
 * anything they wrote.
 */
export function parseTunnelSpec(t, where = 'endpoint') {
    if (!t || typeof t !== 'object') return { error: null }; // no tunnel declared: fine
    const host = typeof t.host === 'string' ? t.host.trim() : '';
    const user = typeof t.user === 'string' ? t.user.trim() : '';
    if (!host) return { error: `${where}: tunnel needs a "host".` };
    if (!user) return { error: `${where}: tunnel needs a "user".` };

    const localPort = Number(t.localPort);
    const remotePort = Number(t.remotePort ?? 11434);
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
        return { error: `${where}: tunnel needs an integer "localPort" between 1 and 65535.` };
    }
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
        return { error: `${where}: tunnel "remotePort" must be an integer between 1 and 65535.` };
    }

    return {
        spec: {
            host,
            user,
            localPort,
            remotePort,
            port: Number.isInteger(Number(t.port)) ? Number(t.port) : 22,
            // The NAME of a key file. Never a key. A private key pasted into the
            // registry would be a secret in a file that is read, copied and pasted
            // into support threads — the same argument §77 makes about API keys,
            // and a stronger one, because this key opens a shell.
            identityFile: typeof t.identityFile === 'string' ? t.identityFile.trim() : '',
        },
        error: null,
    };
}

/** The argv for one forward. Separated so a test can assert it without spawning. */
export function tunnelArgs(spec) {
    const args = [
        '-N', // no remote command: this is a forward, nothing else
        '-T', // no pty
        '-o',
        'BatchMode=yes', // never prompt — CAIRN has no terminal to prompt on
        '-o',
        'ExitOnForwardFailure=yes', // fail loudly rather than sit there forwarding nothing
        '-o',
        'ServerAliveInterval=30',
        '-o',
        'ServerAliveCountMax=3',
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        'ConnectTimeout=10',
        '-L',
        `${spec.localPort}:127.0.0.1:${spec.remotePort}`,
    ];
    if (spec.port && spec.port !== 22) args.push('-p', String(spec.port));
    if (spec.identityFile) args.push('-i', spec.identityFile);
    args.push(`${spec.user}@${spec.host}`);
    return args;
}

/**
 * Make sure this endpoint's forward is up. Idempotent and cheap to call.
 *
 * Returns `{ ok, reason }`. NEVER throws: an accelerator that cannot be reached is
 * a fact to be reported and fallen back from, which is the rule `probeEndpoint`
 * already follows.
 */
export async function ensureTunnel(id, spec, { log = console.warn } = {}) {
    const existing = tunnels.get(id);
    if (existing && existing.proc && existing.proc.exitCode === null && !existing.proc.killed) {
        return { ok: true, reason: 'already open' };
    }

    // Something else on the port is NOT our tunnel and must not be assumed to be.
    // Forwarding onto an occupied port would either fail or, worse, leave CAIRN
    // talking to whatever was already there while believing it reached the Spark.
    if (await localPortBusy(spec.localPort)) {
        if (existing) {
            // We had one and lost the handle — the port is plausibly still ours.
            return { ok: true, reason: 'port already forwarded' };
        }
        return {
            ok: false,
            reason:
                `local port ${spec.localPort} is already in use by something CAIRN did not start. ` +
                `Choose a different localPort, or stop whatever holds it.`,
        };
    }

    let proc;
    try {
        proc = spawn('ssh', tunnelArgs(spec), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (e) {
        return { ok: false, reason: `could not start ssh: ${e.message}` };
    }

    let stderr = '';
    proc.stderr?.on('data', (d) => {
        stderr += String(d).slice(0, 400);
    });
    proc.on('exit', (code) => {
        const rec = tunnels.get(id);
        if (rec && rec.proc === proc) {
            rec.proc = null;
            rec.lastError = stderr.trim() || `ssh exited with code ${code}`;
            log(`[TUNNEL] ${id}: forward closed — ${rec.lastError}`);
        }
    });

    tunnels.set(id, { proc, spec, startedAt: Date.now(), lastError: null });

    // Wait for the forward to actually accept, rather than for ssh to merely have
    // been spawned. `ExitOnForwardFailure` means a failure shows up as an exit, so
    // this loop distinguishes "listening" from "died on the way up".
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        if (proc.exitCode !== null) {
            return { ok: false, reason: stderr.trim() || `ssh exited immediately (code ${proc.exitCode})` };
        }
        if (await localPortBusy(spec.localPort)) return { ok: true, reason: 'opened' };
        await new Promise((r) => setTimeout(r, 250));
    }
    return { ok: false, reason: `forward did not come up within 8s${stderr ? `: ${stderr.trim()}` : ''}` };
}

/** Close one forward. */
export function closeTunnel(id) {
    const rec = tunnels.get(id);
    if (rec?.proc) {
        try {
            rec.proc.kill();
        } catch {
            /* already gone */
        }
    }
    tunnels.delete(id);
}

/** Close all forwards. Called on shutdown so CAIRN does not leak ssh processes. */
export function closeAllTunnels() {
    for (const id of [...tunnels.keys()]) closeTunnel(id);
}

/** What CAIRN currently holds open. Never includes a key path's contents. */
export function tunnelStatus() {
    return [...tunnels.entries()].map(([id, r]) => ({
        id,
        open: Boolean(r.proc && r.proc.exitCode === null),
        localPort: r.spec.localPort,
        target: `${r.spec.user}@${r.spec.host}:${r.spec.remotePort}`,
        upForMs: Date.now() - r.startedAt,
        lastError: r.lastError,
    }));
}
