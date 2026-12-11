/**
 * tests/ssh_tunnel_endpoint.test.js
 * ----------------------------------
 * Reaching an accelerator that only exposes SSH — and telling the truth about it.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 * A DGX Spark binds its services to loopback. Measured on `spark-01.local`
 * (2026-08-31): Ollama on 127.0.0.1:11434, the dashboard on 127.0.0.1:11000, and
 * 0.0.0.0:22 the only thing on the network. That is the shipped arrangement, and it
 * is why §74.3, §76.4 and §79.1 could not reach it — there was nothing to reach.
 *
 * ── THE HALF THAT IS ABOUT TRUST ────────────────────────────────────────────
 * A forward makes a remote machine answer on 127.0.0.1, and `inferBoundary()` reads
 * loopback as LOCAL. An operator who forwards their Spark to
 * `http://127.0.0.1:11435` and declares it "local" — the natural reading of that
 * URL — would have CAIRN report that every pillar ran on their own machine while the
 * tokens crossed the network. That is §56.13's "zero exfiltration" over-claim
 * arriving through a door nobody had thought about.
 *
 * CAIRN owns the forward, so CAIRN knows the traffic leaves, and the boundary is
 * corrected rather than trusted. The operator cannot get it wrong by accident
 * because they are not the one being asked. Most of this file is that property.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { parseTunnelSpec, tunnelArgs, localPortBusy, tunnelStatus } from '../src/fleet/sshTunnel.js';

const SPARK = {
    host: 'spark-01.local',
    user: 'alex',
    localPort: 11435,
    remotePort: 11434,
    identityFile: 'C:/keys/nvsync.key',
};

describe('Declaring a forward', () => {
    test('a complete spec parses, and remotePort defaults to Ollama’s port', () => {
        const { spec, error } = parseTunnelSpec({ host: 'h', user: 'u', localPort: 11435 });
        expect(error).toBeNull();
        expect(spec).toMatchObject({ host: 'h', user: 'u', localPort: 11435, remotePort: 11434, port: 22 });
    });

    test('no tunnel declared is not an error — most endpoints have none', () => {
        expect(parseTunnelSpec(undefined)).toEqual({ error: null });
        expect(parseTunnelSpec(null)).toEqual({ error: null });
    });

    test.each([
        [{ user: 'u', localPort: 1 }, /host/],
        [{ host: 'h', localPort: 1 }, /user/],
        [{ host: 'h', user: 'u' }, /localPort/],
        [{ host: 'h', user: 'u', localPort: 0 }, /localPort/],
        [{ host: 'h', user: 'u', localPort: 70000 }, /localPort/],
        [{ host: 'h', user: 'u', localPort: 1, remotePort: -1 }, /remotePort/],
    ])('an incomplete spec is rejected, not defaulted: %j', (t, pattern) => {
        // Every field is a fact about someone else's machine and there is no safe
        // guess for any of them. A tunnel CAIRN invented half of would fail with an
        // ssh error the operator cannot map back to anything they wrote.
        expect(parseTunnelSpec(t, 'ep').error).toMatch(pattern);
    });
});

describe('The ssh invocation', () => {
    const args = tunnelArgs(parseTunnelSpec(SPARK).spec);

    test('it forwards the declared ports to loopback on the far side', () => {
        expect(args).toContain('-L');
        expect(args).toContain('11435:127.0.0.1:11434');
    });

    test('it never prompts, because CAIRN has no terminal to prompt on', () => {
        expect(args.join(' ')).toContain('BatchMode=yes');
    });

    test('it fails loudly rather than forwarding nothing', () => {
        // Without ExitOnForwardFailure, ssh happily holds a session open with a
        // dead forward, and every probe through it times out for reasons that look
        // like the far host being down.
        expect(args.join(' ')).toContain('ExitOnForwardFailure=yes');
    });

    test('it carries no remote command — a forward, and nothing else', () => {
        expect(args).toContain('-N');
        expect(args[args.length - 1]).toBe('alex@spark-01.local');
    });

    test('the identity file is passed by PATH, never by content', () => {
        // A private key pasted into the registry would be a secret in a file that is
        // read, copied and pasted into support threads — the §77 argument, and a
        // stronger one, because this key opens a shell.
        expect(args).toContain('-i');
        expect(args).toContain('C:/keys/nvsync.key');
        expect(args.join(' ')).not.toMatch(/BEGIN .*PRIVATE KEY/);
    });

    test('a non-default ssh port is honoured', () => {
        const a = tunnelArgs(parseTunnelSpec({ ...SPARK, port: 2222 }).spec);
        expect(a).toContain('-p');
        expect(a).toContain('2222');
    });
});

describe('A TUNNELLED ENDPOINT IS NEVER LOCAL', () => {
    let dir;
    const load = async (endpoint) => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-tunnel-'));
        fs.writeFileSync(
            path.join(dir, 'inferenceEndpoints.json'),
            JSON.stringify({ endpoints: [endpoint], default: 'local', pillars: {} }),
            'utf8',
        );
        process.env.CAIRN_VAULT_DIR = dir;
        jest.resetModules();
        const m = await import('../src/fleet/inferenceEndpoint.js');
        m.clearInferenceEndpointCache();
        return m.loadInferenceEndpoints({ force: true });
    };

    afterEach(() => {
        delete process.env.CAIRN_VAULT_DIR;
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    test('declaring "local" on a forward is CORRECTED to lan, and says why', async () => {
        // THE POINT OF THE FILE. The URL is 127.0.0.1, so "local" is the natural
        // reading — and it would make CAIRN state that inference ran on this machine
        // when it ran on the Spark.
        const reg = await load({
            id: 'dgx-spark',
            url: 'http://127.0.0.1:11435',
            boundary: 'local',
            tunnel: SPARK,
        });
        const ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
        expect(ep.boundary).toBe('lan');
        expect(ep.boundaryCorrected).toMatch(/alex@spark-01\.local/);
        expect(ep.boundaryCorrected).toMatch(/not this one/);
    });

    test('a NON-tunnelled loopback endpoint stays local, as it should', async () => {
        // The correction must apply to forwards only. This machine's own Ollama is
        // genuinely local and must not be relabelled.
        const reg = await load({ id: 'local', url: 'http://127.0.0.1:11434', boundary: 'local' });
        const ep = reg.endpoints.find((e) => e.id === 'local');
        expect(ep.boundary).toBe('local');
        expect(ep.boundaryCorrected).toBeNull();
    });

    test('a declared lan boundary on a forward is left alone', async () => {
        const reg = await load({
            id: 'dgx-spark',
            url: 'http://127.0.0.1:11435',
            boundary: 'lan',
            tunnel: SPARK,
        });
        const ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
        expect(ep.boundary).toBe('lan');
        expect(ep.boundaryCorrected).toBeNull();
    });

    test('a malformed tunnel rejects the endpoint rather than silently dropping it', async () => {
        const reg = await load({
            id: 'dgx-spark',
            url: 'http://127.0.0.1:11435',
            boundary: 'lan',
            tunnel: { host: 'h' },
        });
        expect(reg.endpoints.some((e) => e.id === 'dgx-spark')).toBe(false);
        expect(reg.rejected.join(' ')).toMatch(/tunnel needs a "user"/);
    });
});

describe('The local port is not assumed to be ours', () => {
    test('a free port reports free', async () => {
        expect(await localPortBusy(11497)).toBe(false);
    });

    test('nothing is reported open before anything is started', () => {
        expect(tunnelStatus()).toEqual([]);
    });
});
