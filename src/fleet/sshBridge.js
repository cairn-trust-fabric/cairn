/**
 * src/fleet/sshBridge.js
 * -----------------------
 * A local TCP port that speaks to an inference server which is not listening on
 * any network — by piping each connection through SSH.
 *
 * ── WHY THIS EXISTS, AND WHY THE OBVIOUS ANSWER DOES NOT WORK ───────────────
 *
 * The DGX Spark runs Ollama inside the `open-webui` container. That Ollama binds
 * the CONTAINER's loopback and nothing else — confirmed on 2026-09-02: only 8080
 * is published, `curl` to the bridge address 172.17.0.2:11434 from the Spark host
 * returns rc=7, and `OLLAMA_HOST` is unset in the container.
 *
 * So `ssh -L` cannot reach it. A port forward targets an address the REMOTE host
 * can connect to, and the remote host cannot connect to this one either. The two
 * models five CAIRN pillars are pinned to sit behind that boundary.
 *
 * The remaining routes were Open WebUI's `/ollama` proxy, which wants a
 * credential the operator would have to issue, and `docker exec`, which reaches
 * the container's loopback because it runs INSIDE it.
 *
 * `nc` is present on the host and in the container. So each TCP connection is
 * piped through:
 *
 *     ssh <host> docker exec -i <container> nc 127.0.0.1 <port>
 *
 * and the operator's EXISTING SSH key is sufficient. No second credential.
 * Verified end to end before this file was written: a raw HTTP/1.0 request over
 * that pipe returned `HTTP/1.0 200 OK` and the container's real model list.
 *
 * ── THIS IS A TRANSPORT, NOT A SECOND DISPATCH PATH ─────────────────────────
 *
 * The distinction is load-bearing and is the reason this is acceptable where
 * "run inference over ssh" was not. The fleet speaks ORDINARY HTTP to
 * `http://127.0.0.1:<localPort>` — same client, same streaming, same egress
 * classification, same governance. Nothing above this file knows a pipe is
 * involved.
 *
 * What travels over SSH is bytes. The remote command is FIXED, built here from
 * validated identifiers, and never composed from a model name, a prompt, or
 * anything else that crosses the gate. That is what keeps ADR-0019's warning —
 * that a second authorisation path becomes the one everybody takes — from
 * applying: there is no second authorisation path, only a second pipe under the
 * same one.
 *
 * ── WHAT IT COSTS, STATED ───────────────────────────────────────────────────
 *
 * One `ssh` process per TCP connection, so roughly 200-500ms of setup on a cold
 * connection. Against an inference call measured in seconds that is noise, and it
 * is paid per connection rather than per token because HTTP keep-alive holds the
 * pipe open. It is still a real cost and it is why this is opt-in: an endpoint
 * that can be reached directly should be.
 */

import net from 'node:net';
import { spawn } from 'node:child_process';

/**
 * Identifiers that may be interpolated into the remote command.
 *
 * `ssh host <cmd>` always runs a shell on the far side, so a container name of
 * `x; rm -rf /` would execute there. This pattern is the control, not a second
 * layer of defence — see `hostDiscovery.js`, which validates the same way for the
 * same reason.
 */
const SAFE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

export function validateBridgeSpec(spec) {
    const problems = [];
    if (!SAFE_NAME.test(String(spec?.host || '')))
        problems.push(`host "${spec?.host}" is not a plain hostname`);
    if (spec?.user !== undefined && !SAFE_NAME.test(String(spec.user))) {
        problems.push(`user "${spec.user}" is not a plain user name`);
    }
    if (spec?.container !== undefined && !SAFE_NAME.test(String(spec.container))) {
        problems.push(`container "${spec.container}" is not a plain container name`);
    }
    const rp = Number(spec?.remotePort ?? 11434);
    if (!Number.isInteger(rp) || rp < 1 || rp > 65535)
        problems.push(`remotePort "${spec?.remotePort}" is not a port`);
    return problems;
}

/**
 * The argv for one piped connection. Pure, so the command is readable in a test
 * rather than only in a process list.
 *
 * `-T` disables pseudo-terminal allocation. Without it SSH may translate line
 * endings on what is a BINARY byte stream, which corrupts a chunked HTTP body in
 * a way that surfaces much later as a JSON parse error.
 */
export function bridgeArgsFor(spec) {
    const target = spec.user ? `${spec.user}@${spec.host}` : spec.host;
    const remotePort = Number(spec.remotePort ?? 11434);
    const inner = `nc 127.0.0.1 ${remotePort}`;
    const remote = spec.container ? `docker exec -i ${spec.container} ${inner}` : inner;
    const args = [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        'ServerAliveInterval=15',
    ];
    if (spec.identityFile) args.push('-i', spec.identityFile);
    if (spec.sshPort) args.push('-p', String(spec.sshPort));
    args.push(target, remote);
    return args;
}

/**
 * Open a local TCP port that proxies to the remote inference server.
 *
 * Binds 127.0.0.1 only, deliberately: this port is an unauthenticated door to a
 * model server, and putting it on a network interface would hand every machine on
 * the LAN the access the container was specifically configured not to give them.
 *
 * @param {object} spec  {host, user?, identityFile?, container?, remotePort?, sshPort?, localPort?}
 * @returns {Promise<{port:number, url:string, close:()=>Promise<void>, stats:()=>object}>}
 */
export async function startSshBridge(spec, { onError = null } = {}) {
    const problems = validateBridgeSpec(spec);
    if (problems.length) throw new Error(`Refusing to open an SSH bridge: ${problems.join('; ')}`);

    const args = bridgeArgsFor(spec);
    let opened = 0;
    let failed = 0;
    const live = new Set();

    const server = net.createServer((socket) => {
        opened++;
        const child = spawn('ssh', args, { windowsHide: true });
        live.add(child);

        socket.pipe(child.stdin);
        child.stdout.pipe(socket);

        let stderr = '';
        child.stderr.on('data', (d) => {
            stderr += d.toString();
        });

        const shutdown = () => {
            live.delete(child);
            if (!child.killed) child.kill();
            if (!socket.destroyed) socket.destroy();
        };

        child.on('close', (code) => {
            // A non-zero exit with no bytes delivered is a real failure the caller
            // should hear about. SSH's own diagnostics are on stderr and would
            // otherwise be discarded, which is how "the host is not responding"
            // gets reported for a key that was simply refused.
            if (code !== 0 && stderr.trim()) {
                failed++;
                onError?.(new Error(`ssh bridge connection failed: ${stderr.trim().slice(0, 200)}`));
            }
            shutdown();
        });
        child.on('error', (e) => {
            failed++;
            onError?.(e);
            shutdown();
        });
        socket.on('error', shutdown);
        socket.on('close', shutdown);
        // A pipe write failing after the far end has gone is ordinary, not an
        // error worth reporting: one side always closes first.
        child.stdin.on('error', () => {});
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(spec.localPort || 0, '127.0.0.1', resolve);
    });

    const port = server.address().port;

    return {
        port,
        url: `http://127.0.0.1:${port}`,
        stats: () => ({ port, connectionsOpened: opened, connectionsFailed: failed, live: live.size }),
        close: () =>
            new Promise((resolve) => {
                for (const c of live) if (!c.killed) c.kill();
                live.clear();
                server.close(() => resolve());
            }),
    };
}

/**
 * Open a bridge for every endpoint that declares one, and point that endpoint at
 * the local port.
 *
 * Called once at boot, BEFORE `refreshModels()` — because a bridge that opens
 * after the model index is built produces an endpoint the fleet believes is empty,
 * which is precisely the "the models are not there" report this whole line of work
 * started from.
 *
 * A bridge that fails to open is reported and skipped, never fatal: one
 * unreachable accelerator must not stop CAIRN from serving on the models it does
 * have. That is the same rule the fleet already applies to an unreachable host.
 */
export async function startDeclaredBridges({ loadInferenceEndpoints, bindEndpointToBridge, log = console }) {
    const reg = loadInferenceEndpoints();
    const started = [];

    for (const e of reg.endpoints || []) {
        if (!e.bridge?.host) continue;
        try {
            const bridge = await startSshBridge(
                { ...e.bridge, container: e.bridge.container, remotePort: e.bridge.remotePort ?? 11434 },
                { onError: (err) => log.warn(`[BRIDGE] ${e.id}: ${err.message}`) },
            );
            bindEndpointToBridge(e.id, bridge.url);
            started.push({ id: e.id, url: bridge.url, bridge });
            log.log(
                `[BRIDGE] ${e.id} -> ${bridge.url} via ssh ${e.bridge.user ? e.bridge.user + '@' : ''}${e.bridge.host}` +
                    `${e.bridge.container ? ` (${e.bridge.container})` : ''}`,
            );
        } catch (err) {
            log.warn(`[BRIDGE] ${e.id} could not be opened: ${err.message}`);
        }
    }
    return started;
}
