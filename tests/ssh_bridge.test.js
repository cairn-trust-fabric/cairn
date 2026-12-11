/**
 * tests/ssh_bridge.test.js
 * -------------------------
 * The pipe that makes an inference server reachable when it is listening on
 * nothing a network can address.
 *
 * ── WHAT THIS IS FOR ────────────────────────────────────────────────────────
 *
 * The DGX Spark's Ollama runs inside the `open-webui` container and binds the
 * CONTAINER's loopback. Measured 2026-09-02: only 8080 is published, `curl` to
 * 172.17.0.2:11434 from the Spark host returns rc=7, `OLLAMA_HOST` is unset. So
 * `ssh -L` cannot reach it — a port forward needs an address the REMOTE host can
 * connect to, and the remote host cannot connect to this one either.
 *
 * `docker exec` can, because it runs inside. So each TCP connection is piped
 * through `ssh <host> docker exec -i <container> nc 127.0.0.1 <port>`, and the
 * operator's existing SSH key is sufficient — no second credential.
 *
 * ── WHAT IS PROVEN HERE, AND WHAT WAS PROVEN LIVE ───────────────────────────
 *
 * These tests cover the argv, the validation, and the listener's lifecycle —
 * everything that does not need a Spark. They deliberately do NOT assert that a
 * real generation streams, because a test that needs one specific machine on one
 * LAN is a test that goes red for everybody else.
 *
 * That half was measured against the real host before this file was written:
 * `HTTP/1.0 200 OK` with the container's model list, then a streamed `/api/chat`
 * returning `content: "BRIDGE OK"` from `qwen3.5:35b-a3b` at 79.6 tok/s, then a
 * real server boot reporting `Models from local:10, dgx-spark:2`. Recorded in
 * `docs/HANDOVER.md` §101 rather than asserted here.
 */

import net from 'node:net';
import { validateBridgeSpec, bridgeArgsFor, startSshBridge } from '../src/fleet/sshBridge.js';

const GOOD = { host: 'spark-01.local', user: 'alex', container: 'open-webui' };

describe('the remote command', () => {
    test('[1] a container spec pipes through docker exec -i', () => {
        // `-i` is load-bearing: without stdin attached the pipe is one-way and
        // the HTTP request never reaches Ollama.
        const remote = bridgeArgsFor(GOOD).pop();
        expect(remote).toBe('docker exec -i open-webui nc 127.0.0.1 11434');
    });

    test('[2] without a container it reaches the host loopback directly', () => {
        expect(bridgeArgsFor({ host: 'h' }).pop()).toBe('nc 127.0.0.1 11434');
    });

    test('[3] -T is always set, because this is a byte stream and not a terminal', () => {
        // Without it SSH may translate line endings on a chunked HTTP body, which
        // surfaces much later as a JSON parse error a long way from the cause.
        expect(bridgeArgsFor(GOOD)).toContain('-T');
    });

    test('[4] BatchMode is set, so a passphrase prompt cannot wedge a connection', () => {
        expect(bridgeArgsFor(GOOD)).toContain('BatchMode=yes');
    });

    test('[5] the identity file is its own argv entry, never interpolated', () => {
        const args = bridgeArgsFor({ ...GOOD, identityFile: 'C:/a path/with spaces/key' });
        expect(args[args.indexOf('-i') + 1]).toBe('C:/a path/with spaces/key');
    });

    test('[6] a non-default remote port is honoured', () => {
        expect(bridgeArgsFor({ host: 'h', remotePort: 11500 }).pop()).toContain('nc 127.0.0.1 11500');
    });
});

describe('a route is configuration, and configuration can be hostile', () => {
    // execFile/spawn with an argv array means no LOCAL shell sees these values.
    // But `ssh host <cmd>` always runs a shell on the REMOTE, so validation is
    // the control here, not a second layer of defence.
    test.each([
        ['container injection', { host: 'h', container: 'x; rm -rf /' }],
        ['host substitution', { host: 'h$(id)' }],
        ['user chaining', { host: 'h', user: 'u && curl evil' }],
        ['backticks', { host: 'h', container: 'x`id`' }],
        ['empty host', { host: '' }],
        ['bad port', { host: 'h', remotePort: 99999 }],
    ])('[7] %s is refused', (_l, spec) => {
        expect(validateBridgeSpec(spec).length).toBeGreaterThan(0);
    });

    test('[8] an ordinary spec passes', () => {
        expect(validateBridgeSpec({ ...GOOD, remotePort: 11434 })).toEqual([]);
    });

    test('[9] startSshBridge REFUSES an unsafe spec rather than opening a port', async () => {
        // The listener must not exist at all: a port that is open and piping to a
        // command nobody validated is worse than no bridge.
        await expect(startSshBridge({ host: 'h', container: 'x; whoami' })).rejects.toThrow(/Refusing/);
    });
});

describe('the listener', () => {
    let bridge;
    afterEach(async () => {
        if (bridge) await bridge.close();
        bridge = null;
    });

    test('[10] it binds loopback only, never a network interface', async () => {
        // This port is an unauthenticated door to a model server. Putting it on an
        // interface would hand the LAN the access the container was specifically
        // configured not to give it.
        bridge = await startSshBridge({ host: 'unreachable.invalid', user: 'nobody' });
        const addr = await new Promise((resolve) => {
            const probe = net.connect(bridge.port, '127.0.0.1', () => {
                const a = probe.remoteAddress;
                probe.destroy();
                resolve(a);
            });
            probe.on('error', () => resolve(null));
        });
        expect(addr).toMatch(/127\.0\.0\.1|::ffff:127\.0\.0\.1/);
        expect(bridge.url).toBe(`http://127.0.0.1:${bridge.port}`);
    });

    test('[11] it reports what it has done, for a status surface', async () => {
        bridge = await startSshBridge({ host: 'unreachable.invalid' });
        const s = bridge.stats();
        expect(s).toMatchObject({ port: bridge.port, connectionsOpened: expect.any(Number) });
    });

    test('[12] closing twice is safe', async () => {
        bridge = await startSshBridge({ host: 'unreachable.invalid' });
        await bridge.close();
        await expect(bridge.close()).resolves.toBeUndefined();
        bridge = null;
    });
});
