/**
 * tests/control_plane_auth.test.js
 * --------------------------------
 * The control plane trusts the socket peer, never a header.
 *
 * WHY THIS EXISTS
 * On 2026-09-16 the auth guard accepted `req.hostname === 'localhost'` — the
 * `Host:` header — as proof of locality. `Host: localhost` from any reachable
 * address was trusted, the session token was skipped, and `POST /api/settings/mcp`
 * spawns an arbitrary command. That was an unauthenticated host RCE for anyone who
 * could reach the port (`docs/CAPABILITY-REVIEW-2026-09-16.md`).
 *
 * The regression these tests hold shut has two halves: the locality primitive
 * must match ONLY real loopback socket addresses, and the guard (and the
 * WebSocket check, and the bind) must be wired to it rather than to any header.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isLoopbackPeer } from '../src/api/loopback.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('isLoopbackPeer trusts only a real loopback socket address', () => {
    test.each(['127.0.0.1', '127.0.0.53', '127.1.2.3', '::1', '::ffff:127.0.0.1', '::FFFF:127.0.0.1'])(
        'accepts loopback peer %s',
        (addr) => expect(isLoopbackPeer(addr)).toBe(true),
    );

    test.each([
        '172.18.160.1', // the LAN address the RCE was proven from
        '192.168.1.50',
        '10.0.0.9',
        '::ffff:192.168.1.50',
        '8.8.8.8',
        '0.0.0.0',
        '', // no address
        undefined,
        null,
        'localhost', // a NAME is not a socket address — this is the whole point
        '127.0.0.1.evil.com', // not the loopback block
        '127.0.0.256', // out of range
        '1127.0.0.1',
    ])('rejects non-loopback / non-address %s', (addr) => expect(isLoopbackPeer(addr)).toBe(false));
});

describe('the guard and its neighbours are wired to the peer, not a header', () => {
    let src;
    beforeAll(() => {
        src = fs.readFileSync(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
    });

    test('the HTTP guard decides locality from the socket, and never from req.hostname', () => {
        const guard = src.slice(
            src.indexOf('// API GUARD'),
            src.indexOf('// ── FIRST-RUN SETUP WIZARD ROUTES'),
        );
        expect(guard).toMatch(/isLoopbackPeer\(req\.socket\?\.remoteAddress/);
        // The vulnerable clauses must be gone from the decision entirely.
        expect(guard).not.toMatch(/req\.hostname === 'localhost'/);
        expect(guard).not.toMatch(/remoteIp\.includes\('localhost'\)/);
    });

    test('the WebSocket check trusts the peer, not the Origin header', () => {
        const wss = src.slice(src.indexOf('verifyClient:'), src.indexOf('verifyClient:') + 700);
        expect(wss).toMatch(/isLoopbackPeer\(remoteIp\)/);
        // The old Origin-based localhost trust (and its stale :3000) must be gone.
        expect(wss).not.toMatch(/origin\.includes\('localhost:3000'\)/);
    });

    test('the server binds BIND_HOST, which defaults to loopback', () => {
        expect(src).toMatch(/app\.listen\(PORT, BIND_HOST,/);
        const cfg = fs.readFileSync(path.join(ROOT, 'config', 'index.js'), 'utf8');
        expect(cfg).toMatch(/export const BIND_HOST = process\.env\.CAIRN_BIND_HOST \|\| '127\.0\.0\.1'/);
    });

    test('there is still exactly one copy of the token rule', () => {
        expect(src.split('token !== SESSION_TOKEN').length - 1).toBe(1);
    });
});
