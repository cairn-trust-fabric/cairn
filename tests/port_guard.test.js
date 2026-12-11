/**
 * tests/port_guard.test.js
 * ------------------------
 * CAIRN does not take a port by killing whatever holds it.
 *
 * THE OBSERVED FAILURE, §67.5
 * `freePort()` ran at boot and killed whatever held the port — `taskkill /F` on
 * Windows, `lsof -ti:PORT | xargs kill -9` on POSIX, which does not even exempt the
 * calling process. On 2026-08-29 it silently terminated an operator instance that
 * had been running for 5.9 hours, and it was nearly hit again the same day: the
 * packaged build was only launched after someone checked /api/health BY HAND.
 * docs/RELEASE-CHECKLIST.md still carries that manual check.
 *
 * Item 9 of the pick-up list said this needs a DECISION rather than a patch — warn
 * and refuse, or warn and proceed. It refuses, and these tests are what makes that
 * a fact about the program rather than an intention in a comment.
 *
 * WHY THIS SUITE EXISTS AT ALL
 * The old code was twenty lines inline in server.js and nothing tested it. A guard
 * whose whole purpose is to NOT do something destructive is exactly the kind that
 * passes review by inspection and fails in the one case nobody tried — and the
 * evidence that it worked would have been an absence either way.
 */

import net from 'net';
import {
    isPortInUse,
    probeCairn,
    describeHolder,
    decidePortAction,
    forceRequested,
    ensurePortAvailable,
    describeListenError,
} from '../src/api/portGuard.js';
import { BIND_HOST } from '../config/index.js';

/** Hold a port for the duration of one test, and be certain it is released. */
async function holdPort(port) {
    const server = net.createServer(() => {});
    await new Promise((resolve, reject) => {
        server.once('error', reject).listen(port, '0.0.0.0', resolve);
    });
    return () => new Promise((r) => server.close(r));
}

/**
 * Hold a port the way `server.js` holds it: on `BIND_HOST`, which is
 * `127.0.0.1` unless the operator sets `CAIRN_BIND_HOST`.
 *
 * This fixture is the defect it was written to catch, twice. It was first added
 * because `holdPort` named the same host the guard did, so the two agreed with
 * each other and both differed from the server. Then the server moved to
 * `BIND_HOST` in 2.10.2, and this fixture — still documented as "the way
 * `server.js` holds it", with no host — went on holding `::` for three releases.
 * A fixture that claims to mirror production has to be read from production.
 */
async function holdPortLikeTheServer(port) {
    const server = net.createServer(() => {});
    await new Promise((resolve, reject) => {
        server.once('error', reject).listen(port, BIND_HOST, resolve);
    });
    return () => new Promise((r) => server.close(r));
}

/** A holder on the IPv6 wildcard — what the server bound before 2.10.2. */
async function holdPortOnIpv6Wildcard(port) {
    const server = net.createServer(() => {});
    await new Promise((resolve, reject) => {
        server.once('error', reject).listen(port, '::', resolve);
    });
    return () => new Promise((r) => server.close(r));
}

// High and unlikely to collide with anything a developer is running.
const HELD = 39321;
const FREE = 39322;

describe('Detecting that a port is occupied', () => {
    test('an occupied port is detected, and a free one is not', async () => {
        const release = await holdPort(HELD);
        try {
            expect(await isPortInUse(HELD)).toBe(true);
            expect(await isPortInUse(FREE)).toBe(false);
        } finally {
            await release();
        }
    });

    test('detection is a BIND, so it cannot disagree with what listen will do', async () => {
        // netstat parsing is a different question wearing the same clothes, and was
        // already wrong once here — the POSIX branch did not exempt the calling
        // process. The probe asks the OS exactly what the server is about to ask.
        const release = await holdPort(HELD);
        try {
            await expect(holdPort(HELD)).rejects.toMatchObject({ code: 'EADDRINUSE' });
        } finally {
            await release();
        }
    });
});

/**
 * ── THE CRASH A USER ACTUALLY SAW (2026-09-06) ──────────────────────────────
 *
 * Electron showed `listen EADDRINUSE: address already in use :::3000` over a
 * `node:net` stack trace, on a machine where this guard had already reported the
 * port free. Measured there while CAIRN held it:
 *
 *     bind 0.0.0.0:3000  ->  FREE          <- what the guard asked
 *     bind      :::3000  ->  EADDRINUSE    <- what app.listen(PORT) asked
 *
 * The guard's header had the principle right — the probe asks the OS exactly what
 * the server is about to ask — and the code passed a host the server does not.
 */
describe('the probe asks the question the server asks', () => {
    test('a port held the way the SERVER holds it is detected', async () => {
        const release = await holdPortLikeTheServer(HELD);
        try {
            expect(await isPortInUse(HELD)).toBe(true);
        } finally {
            await release();
        }
    });

    test('and a port held on the IPv6 wildcard is still detected', async () => {
        // Measured on Windows 11: with a holder on `::`, a 127.0.0.1 BIND
        // succeeds. Only the loopback connect finds it.
        const release = await holdPortOnIpv6Wildcard(HELD);
        try {
            expect(await isPortInUse(HELD)).toBe(true);
        } finally {
            await release();
        }
    });

    test('and a port held on the IPv4 wildcard is still detected', async () => {
        // Both must be caught. A fix that only moved the blind spot would pass
        // the test above and fail a machine binding the other way.
        const release = await holdPort(HELD);
        try {
            expect(await isPortInUse(HELD)).toBe(true);
        } finally {
            await release();
        }
    });

    test('and a free port is still free', async () => {
        // The load-bearing negative: a probe that always answered "in use" would
        // pass both tests above and stop CAIRN from ever starting.
        expect(await isPortInUse(FREE)).toBe(false);
    });
});

/**
 * ── THE PROBE MUST NOT BIND A WILDCARD (HANDOVER §146.5, 2.10.9) ───────────
 *
 * The 2.10.8 clean-machine walk met a Windows Firewall prompt on first run,
 * raised by this probe binding `::` and `0.0.0.0` merely to LOOK at the port.
 * Windows reads a wildcard bind as a request to accept inbound connections.
 * Every bind the probe makes is recorded here, and with the default host none
 * may be a wildcard — while the tests above prove a wildcard HOLDER is still
 * found, by connecting rather than binding.
 */
describe('the probe does not ask Windows for inbound access', () => {
    const WILDCARDS = [undefined, null, '', '0.0.0.0', '::'];

    async function bindsMadeDuring(fn) {
        const hosts = [];
        const original = net.Server.prototype.listen;
        net.Server.prototype.listen = function (...args) {
            // listen(port, host, cb) or listen(port, cb) or listen({port, host})
            const [first, second] = args;
            hosts.push(
                typeof first === 'object' && first !== null
                    ? first.host
                    : typeof second === 'string'
                      ? second
                      : undefined,
            );
            return original.apply(this, args);
        };
        try {
            await fn();
        } finally {
            net.Server.prototype.listen = original;
        }
        return hosts;
    }

    test('probing a free port binds only the loopback address', async () => {
        const hosts = await bindsMadeDuring(() => isPortInUse(FREE));
        expect(hosts.length).toBeGreaterThan(0);
        for (const h of hosts) expect(WILDCARDS).not.toContain(h);
        expect(hosts.every((h) => h === BIND_HOST)).toBe(true);
    });

    test('probing an occupied port binds only the loopback address too', async () => {
        const release = await holdPort(HELD); // a holder on 0.0.0.0
        try {
            let inUse;
            const hosts = await bindsMadeDuring(async () => {
                inUse = await isPortInUse(HELD);
            });
            expect(inUse).toBe(true);
            for (const h of hosts) expect(WILDCARDS).not.toContain(h);
        } finally {
            await release();
        }
    });

    test('the default really is loopback — not a wildcard by configuration', () => {
        // If CAIRN_BIND_HOST is set in the environment running the suite, the
        // two tests above are asserting against the operator's choice instead.
        expect(['127.0.0.1', '::1']).toContain(BIND_HOST);
    });
});

describe('The decision', () => {
    test('a free port proceeds', () => {
        expect(decidePortAction({ inUse: false, force: false })).toBe('proceed');
        expect(decidePortAction({ inUse: false, force: true })).toBe('proceed');
    });

    test('an occupied port REFUSES by default — this is the whole fix', () => {
        expect(decidePortAction({ inUse: true, force: false })).toBe('refuse');
    });

    test('the destructive path exists, but only when explicitly asked for', () => {
        expect(decidePortAction({ inUse: true, force: true })).toBe('force-kill');
    });

    test('force is opt-in, and not by accident', () => {
        expect(forceRequested({}, [])).toBe(false);
        expect(forceRequested({ CAIRN_FORCE_PORT: '0' }, [])).toBe(false);
        // A truthy-but-not-1 value must not arm a destructive default. `'false'`
        // and `'no'` are the shapes an operator actually types when they mean the
        // opposite, and `Boolean('false')` is true.
        expect(forceRequested({ CAIRN_FORCE_PORT: 'false' }, [])).toBe(false);
        expect(forceRequested({ CAIRN_FORCE_PORT: '1' }, [])).toBe(true);
        expect(forceRequested({}, ['node', 'server.js', '--force-port'])).toBe(true);
    });
});

describe('Saying what is on the port before refusing', () => {
    test('a running CAIRN is named, with its version and uptime', () => {
        const msg = describeHolder({
            port: 3000,
            running: { version: '2.8.1', uptime: 21240 },
            holder: null,
        });
        expect(msg).toMatch(/ALREADY RUNNING/);
        expect(msg).toContain('2.8.1');
        expect(msg).toContain('354 minute');
    });

    test('a non-CAIRN holder is named by pid and process', () => {
        const msg = describeHolder({ port: 3000, running: null, holder: { pid: '4812', name: 'node.exe' } });
        expect(msg).toContain('4812');
        expect(msg).toContain('node.exe');
        expect(msg).toMatch(/not CAIRN/);
    });

    test('an unidentifiable holder says so rather than inventing one', () => {
        // The honest third answer. Printing it beats guessing at either of the
        // other two, which is the same rule the assurance ladder follows.
        const msg = describeHolder({ port: 3000, running: null, holder: null });
        expect(msg).toMatch(/could not identify/i);
    });
});

describe('Is the thing on the port a CAIRN?', () => {
    test('a healthy CAIRN health response is recognised', async () => {
        const fake = async () => ({ ok: true, json: async () => ({ status: 'healthy', version: '2.8.1' }) });
        expect(await probeCairn(3000, fake)).toMatchObject({ version: '2.8.1' });
    });

    test('anything else is not claimed to be CAIRN', async () => {
        // A server that answers 200 with unrelated JSON is NOT CAIRN, and reporting
        // it as one would tell the operator to "open the instance already running"
        // at something that is not CAIRN.
        const notCairn = async () => ({ ok: true, json: async () => ({ hello: 'world' }) });
        expect(await probeCairn(3000, notCairn)).toBeNull();

        const notHttp = async () => {
            throw new Error('ECONNRESET');
        };
        expect(await probeCairn(3000, notHttp)).toBeNull();

        const errorStatus = async () => ({ ok: false, json: async () => ({}) });
        expect(await probeCairn(3000, errorStatus)).toBeNull();
    });
});

describe('End to end: an occupied port stops the boot and kills nothing', () => {
    // `probe` and `identify` are injected. Their real implementations reach the
    // network and the shell, and the first version of this test spent 30 seconds
    // doing exactly that against a raw TCP socket that never answers. A suite that
    // runs on every push must not make an operator wait for a timeout to learn
    // that a guard works.
    const notCairn = async () => null;
    const someProcess = async () => ({ pid: '4812', name: 'node.exe' });

    test('it refuses, exits non-zero, and the holder is still alive afterwards', async () => {
        const release = await holdPort(HELD);
        const lines = [];
        let exitCode = null;
        try {
            const outcome = await ensurePortAvailable(HELD, {
                force: false,
                probe: notCairn,
                identify: someProcess,
                log: (m) => lines.push(String(m)),
                warn: (m) => lines.push(String(m)),
                onExit: (c) => {
                    exitCode = c;
                },
            });

            expect(outcome).toBe('refuse');
            expect(exitCode).toBe(1);

            // THE POINT OF THE WHOLE FILE: the thing on the port survived.
            expect(await isPortInUse(HELD)).toBe(true);

            const text = lines.join('\n');
            expect(text).toMatch(/killed nothing/i);
            expect(text).toMatch(/CAIRN_FORCE_PORT=1/);
            // The message carries its own history, because an operator who wants
            // the old behaviour should know what it cost.
            expect(text).toMatch(/5\.9 hours/);
        } finally {
            await release();
        }
    });

    test('a second CAIRN is named, and the operator is told where to find it', async () => {
        // The overwhelmingly common case, and the one §67.5 destroyed. "Port 3000
        // is in use" would be technically true and useless; the operator needs to
        // know it is their own instance and that it is still there.
        const release = await holdPort(HELD);
        const lines = [];
        let exitCode = null;
        try {
            const outcome = await ensurePortAvailable(HELD, {
                force: false,
                probe: async () => ({ status: 'healthy', version: '2.8.1', uptime: 21240 }),
                identify: async () => null,
                log: (m) => lines.push(String(m)),
                warn: (m) => lines.push(String(m)),
                onExit: (c) => {
                    exitCode = c;
                },
            });

            expect(outcome).toBe('refuse');
            expect(exitCode).toBe(1);
            expect(await isPortInUse(HELD)).toBe(true);

            const text = lines.join('\n');
            expect(text).toMatch(/ALREADY RUNNING/);
            expect(text).toContain(`http://127.0.0.1:${HELD}`);
            expect(text).toMatch(/stop it first/i);
        } finally {
            await release();
        }
    });

    test('a free port is a silent proceed', async () => {
        const lines = [];
        let exitCode = null;
        const outcome = await ensurePortAvailable(FREE, {
            force: false,
            probe: notCairn,
            identify: someProcess,
            log: (m) => lines.push(String(m)),
            warn: (m) => lines.push(String(m)),
            onExit: (c) => {
                exitCode = c;
            },
        });
        expect(outcome).toBe('proceed');
        expect(exitCode).toBeNull();
        // Nothing is printed and nothing is probed on the ordinary path: a guard
        // that narrates every clean boot trains the operator to skip its output.
        expect(lines).toEqual([]);
    });
});

/**
 * ── AND IF THE GUARD IS EVER BEATEN, WHAT DOES A PERSON SEE? ────────────────
 *
 * The guard now catches the case that crashed a 2.10.0 install, but a bind can
 * still lose a race, and EADDRINUSE is not the only way `listen` fails. What must
 * never come back is the thing that was reported: a `node:net` stack trace in an
 * Electron dialog, naming the one thing the reader cannot act on.
 */
describe('a port that cannot be taken is explained, not dumped', () => {
    test('the address-in-use message names the port and what to do', () => {
        const msg = describeListenError({ code: 'EADDRINUSE' }, 3000);
        expect(msg).toMatch(/port 3000/);
        // What to do, not only what happened — the T4 rule, applied to a crash.
        expect(msg).toMatch(/system tray|Task Manager/);
        expect(msg).toMatch(/Nothing was changed/);
    });

    test('it carries no stack trace and no node internals', () => {
        // The whole complaint. `at Server.setupListenHandle (node:net:2009:16)`
        // is not a message to a person.
        const stack = [
            'Error: listen EADDRINUSE: address already in use :::3000',
            '    at Server.setupListenHandle [as _listen2] (node:net:2009:16)',
            '    at listenInCluster (node:net:2066:12)',
        ].join(String.fromCharCode(10));
        const msg = describeListenError({ code: 'EADDRINUSE', stack }, 3000);
        expect(msg).not.toMatch(/node:net|setupListenHandle|at Server/);
    });

    test('a permission failure is a different sentence, not the same one', () => {
        // An operator told "check the system tray" about EACCES goes looking for
        // a CAIRN that was never there.
        const msg = describeListenError({ code: 'EACCES' }, 80);
        expect(msg).toMatch(/not permitted|elevation/i);
        expect(msg).not.toMatch(/system tray/);
    });

    test('an unrecognised failure still says the port and that nothing changed', () => {
        // The honest fallback: a code this does not know about must not produce a
        // blank or a lie about the cause.
        const msg = describeListenError({ code: 'ENOTSOCK' }, 3000);
        expect(msg).toMatch(/3000/);
        expect(msg).toMatch(/ENOTSOCK/);
        expect(msg).toMatch(/Nothing was changed/);
    });
});
