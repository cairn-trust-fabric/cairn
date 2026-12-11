/**
 * tests/monitoring_honesty.test.js
 * ---------------------------------
 * Acceptance suite for the monitoring-fabrication defect.
 *
 * WHAT HAPPENED. The operator asked CAIRN to monitor their PC. CAIRN wrote
 * system_monitor.ps1, saved it, started it with run_daemon_script, and then
 * presented a "System Monitor Execution Report" containing a results table whose
 * cells read `[CPU usage value]`, `[RAM usage value]` and `[Output of new files
 * in Downloads folder]`.
 *
 * Nothing had been observed. run_daemon_script returned `Daemon successfully
 * started. Name/PID/ID` and daemon stdout went only to a websocket log panel, so
 * the model had a success-shaped string, no data, and a request for a report.
 *
 * This is the handover's §1 pattern at its worst: not a wrong value but a wrong
 * NARRATIVE, asserted under headings that claim measurement, about the system's
 * own observability. So the tests below are about what the machine is capable of
 * SAYING, not about whether a particular model behaved on one occasion:
 *
 *   1. The daemon tool's return value must carry an explicit "you have not seen
 *      the output" disclosure whenever no output was captured.
 *   2. A script that exits immediately must be reported as having exited, not as
 *      monitoring anything.
 *   3. Absent output and an absent daemon must not produce the same message.
 *   4. A healthy scheduled run must produce NO alert, and a change must produce
 *      exactly one — a monitor that alerts every run gets muted, after which it
 *      is dead and silent.
 *
 * Runs fully offline. No PowerShell, no cron, no notifications.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-monitor-test-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

// ── child_process stub ────────────────────────────────────────────────────────
// The daemon manager is driven through a fake child process so the suite can
// stage "exited immediately", "still running" and "binary missing" deterministically
// on any platform. Staging these by spawning something real would make the suite
// depend on the host, which is the mistake toolchain_honesty already recorded.
class FakeChild {
    constructor() {
        this.pid = 4321;
        this._handlers = { close: [], error: [] };
        this.stdout = { on: (_e, cb) => (this._stdout = cb) };
        this.stderr = { on: (_e, cb) => (this._stderr = cb) };
    }
    on(event, cb) {
        if (this._handlers[event]) this._handlers[event].push(cb);
        return this;
    }
    emitStdout(text) {
        if (this._stdout) this._stdout(Buffer.from(text));
    }
    emitClose(code) {
        this._handlers.close.forEach((cb) => cb(code));
    }
    emitError(err) {
        this._handlers.error.forEach((cb) => cb(err));
    }
}

let currentChild = null;

// ── MOCK THE WHOLE MODULE, NOT THE FIVE FUNCTIONS THIS SUITE USES ────────────
// A Jest ESM module mock REPLACES child_process for the entire module graph. The
// first version of this factory returned only the five process-starting functions
// under test, which broke node-cron — it does `import { fork } from
// 'child_process'`, arrives here through tools/scheduler.js, and the whole suite
// failed at import with "does not provide an export named 'fork'".
//
// `fork` is therefore deliberately left REAL. Nothing in this suite calls it:
// startCronJob is never invoked, and cron.schedule is not reached. It only needs
// to exist as an export for node-cron to load.
//
// The real module is imported before the mock is registered — `unstable_mockModule`
// is not hoisted the way CJS `jest.mock` is, so this order is load-bearing.
const actualCp = await import('node:child_process');

const cpMock = {
    ...actualCp,
    spawn: jest.fn(() => {
        currentChild = new FakeChild();
        return currentChild;
    }),
    exec: jest.fn((cmd, opts, cb) => {
        const done = typeof opts === 'function' ? opts : cb;
        if (done) setImmediate(() => done(null, '', ''));
    }),
    execFile: jest.fn((bin, argv, opts, cb) => {
        if (cb) setImmediate(() => cb(null, '', ''));
    }),
    execSync: jest.fn(() => ''),
    execFileSync: jest.fn(() => ''),
};
cpMock.default = cpMock;

jest.unstable_mockModule('child_process', () => cpMock);
jest.unstable_mockModule('node:child_process', () => cpMock);

// ── THE SUITE MUST NOT FIRE A REAL WINDOWS TOAST ────────────────────────────
// `sendAlert` hands the notification to node-notifier, which shells out to
// `node_modules/node-notifier/vendor/snoreToast/snoretoast-x64.exe` — a real
// process, showing a real toast, on the machine running the tests. Two things
// were wrong with letting that happen:
//
//   1. It pops "CPU sustained at 96%" at whoever runs `npm test`. An alert the
//      operator did not earn is indistinguishable from one they did, which is
//      precisely the confusion this suite exists to prevent.
//   2. snoretoast outlives the assertion. It was the last unreaped child in the
//      run, and a worker still holding a child handle is force-exited by Jest —
//      which drops its coverage fragment and made `npm run test:coverage` fail
//      thresholds at random on an unchanged tree. See docs/NEXT-BUILD-PLAN.md A6.
//
// Nothing is lost by mocking it. `dispatch.js` says so itself: a toast handed to
// the OS cannot be confirmed as seen — Focus Assist, Do Not Disturb and a
// missing helper all swallow it silently — so there was never an assertion to
// make against the real binary. The mock lets the suite assert the distinction
// the module actually promises, which the real call could not.
const notifySpy = jest.fn();
jest.unstable_mockModule('node-notifier', () => ({
    default: { notify: notifySpy },
    notify: notifySpy,
}));

let manager;
let scheduler;
let assertion;

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(path.join(TEST_VAULT, 'scripts'), { recursive: true });
    await fs.writeFile(path.join(TEST_VAULT, 'scripts', 'system_monitor.ps1'), '# stub', 'utf8');
    // Present in the vault so the manager's existence guard lets it through to
    // spawn. The failure this file stages is a missing INTERPRETER, which is a
    // different thing from a missing script and must stay testable on its own.
    await fs.writeFile(path.join(TEST_VAULT, 'scripts', 'no_interpreter.ps1'), '# stub', 'utf8');

    manager = await import('../src/daemon/manager.js');
    scheduler = await import('../tools/scheduler.js');
    assertion = await import('../src/orchestrator/outcomeAssertion.js');
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('daemon output is captured, not just broadcast', () => {
    test('stdout from a daemon is retrievable after it exits', async () => {
        const d = manager.startDaemon('system_monitor.ps1', '', false);
        currentChild.emitStdout('cpuPercent=12.5\n');
        currentChild.emitClose(0);
        await d.settled;

        const observed = manager.getDaemonOutput('system_monitor.ps1');
        expect(observed.found).toBe(true);
        expect(observed.running).toBe(false);
        expect(observed.exitCode).toBe(0);
        // The regression: this used to exist only inside a websocket message.
        expect(observed.stdout).toContain('cpuPercent=12.5');
    });

    test('an unknown daemon is reported as unknown, not as silent', () => {
        const observed = manager.getDaemonOutput('never_started.ps1');
        // {found:false} rather than an empty stdout array. "I have no record of
        // this" and "it printed nothing" are different claims, and only the second
        // is evidence about the script.
        expect(observed.found).toBe(false);
        expect(observed.stdout).toBeUndefined();
    });

    test('a spawn failure is recorded rather than reported as started', async () => {
        const d = manager.startDaemon('no_interpreter.ps1', '', false);
        expect(d.started).toBe(true);
        currentChild.emitError(Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }));
        await d.settled;

        const observed = manager.getDaemonOutput('no_interpreter.ps1');
        expect(observed.found).toBe(true);
        expect(observed.running).toBe(false);
        expect(observed.spawnError).toMatch(/ENOENT/);
    });
});

/**
 * THE GHOST DAEMON.
 *
 * `monitor_downloads.ps1` was started as a persistent daemon, then deleted from
 * the vault through the Automation Vault panel. The registration survived the
 * delete, so `initPersistentDaemons` respawned it at every launch — 41 times
 * between 2026-07-31 and 2026-08-13 on the operator's machine — logging
 * "Restored persistent daemon: monitor_downloads.ps1" each time, off nothing more
 * than spawn() not having thrown yet.
 *
 * What the operator saw was the Active Daemons panel naming a script the vault
 * did not contain, with `Code: 4294770688` beside it. That code is what
 * `powershell.exe -File` returns for a file that is not there: nothing ran, so
 * nothing had failed, and the panel said neither.
 *
 * Three properties, each of which independently prevents it.
 */
describe('a daemon is never started against a script that is not in the vault', () => {
    test('startDaemon refuses, and the refusal cannot be read as a launch', () => {
        const result = manager.startDaemon('deleted_last_week.ps1', '', false);

        // The discriminant is the point. This used to return {id, pid, name,
        // settled} whatever happened, so a caller had no structural way to tell
        // a launch from a corpse — and `pid` was a real pid, of a process that
        // was already dying.
        expect(result.started).toBe(false);
        expect(result.pid).toBeUndefined();
        expect(result.settled).toBeUndefined();
        expect(result.reason).toMatch(/not in the Automation Vault/i);
        // No process object was created, so nothing lands in the panel.
        expect(manager.getDaemonOutput('deleted_last_week.ps1').found).toBe(false);
    });

    test('the exit code the operator was shown is explained, not printed raw', () => {
        // Both spellings of the same event: Node reports the signed value, the
        // daemon panel has shown the unsigned one.
        expect(manager.describeExitCode(-196608)).toMatch(/could not find the script file/i);
        expect(manager.describeExitCode(4294770688)).toMatch(/could not find the script file/i);
        expect(manager.describeExitCode(0)).toMatch(/normally/i);

        // A code nobody here has measured gets no explanation. Inventing one
        // would put a confident diagnosis in front of the operator on exactly
        // the occasions we do not know what happened.
        expect(manager.describeExitCode(1)).toBeNull();
        expect(manager.describeExitCode(-1073741819)).toBeNull();
    });

    test('initPersistentDaemons prunes a registration whose script is gone, and says so', async () => {
        const registry = path.join(TEST_VAULT, 'daemons.json');
        await fs.writeFile(
            registry,
            JSON.stringify([
                { scriptName: 'system_monitor.ps1', argsStr: '' },
                { scriptName: 'monitor_downloads.ps1', argsStr: '' },
            ]),
            'utf8',
        );

        const outcome = await manager.initPersistentDaemons();

        expect(outcome.pruned.map((p) => p.scriptName)).toEqual(['monitor_downloads.ps1']);
        // Gone from disk, so the next launch does not resurrect it. This is the
        // property that stops the ghost returning tomorrow.
        const remaining = JSON.parse(await fs.readFile(registry, 'utf8'));
        expect(remaining.map((d) => d.scriptName)).toEqual(['system_monitor.ps1']);

        // The surviving entry is counted as restored only after its settle window
        // has been AWAITED and found it still alive. The old code logged
        // "Restored" straight off the synchronous spawn() return, which is true of
        // a process that is about to die on the next tick.
        expect(outcome.restored).toEqual(['system_monitor.ps1']);
        expect(outcome.exited).toEqual([]);
    }, 10000);
});

/**
 * WHAT THE OPERATOR ACTUALLY ASKED FOR, AND WHAT THEY WERE TOLD.
 *
 *   "create and execute a script that will monitor my download folder and
 *    notify me when anything new downloads"
 *
 * They got a script, and beneath it: "a recurring schedule or background daemon
 * should now be active — but no scheduled task or background daemon was created".
 * Their report was that the flow "did complete but not correctly, yet says that
 * it didn't", which is exactly right.
 *
 * The cause: `recurring_established` read vault/daemons.json, which is a RESTART
 * registry rather than a record of what is running. `run_daemon_script` defaults
 * to persist:false, so a daemon started during the turn writes nothing to it and
 * is invisible to the check — while an entry left behind by a script deleted two
 * weeks ago can satisfy it.
 *
 * Three states, and the whole value of this component is keeping them apart.
 */
describe('the recurring assertion reports what was measured, in three states', () => {
    const REQUEST =
        'create and execute a script that will monitor my download folder and notify me when anything new downloads';

    async function recurringOutcome(plan, message = REQUEST) {
        const result = await assertion.assertOutcomes(message, plan);
        return [...result.met, ...result.unmet].find((o) => o.id === 'recurring_established');
    }

    test('a daemon started during the turn is seen even though nothing was persisted', async () => {
        const plan = { action: 'run_daemon_script', instruction: 'Start the download monitor.' };
        await assertion.snapshotVaultState(plan);

        // persist:false — the default, and the case the file-based check could
        // never see.
        const d = manager.startDaemon('system_monitor.ps1', '', false);
        expect(d.started).toBe(true);
        const observed = await d.settled;
        expect(observed.running).toBe(true);

        const outcome = await recurringOutcome(plan);
        expect(outcome.detail).toMatch(/running as a background process/i);
        expect(outcome.detail).toMatch(/system_monitor\.ps1/);

        manager.killDaemon(d.id);
    }, 10000);

    test('a sampler that started and died is reported as that, not as nothing happening', async () => {
        const plan = { action: 'run_daemon_script', instruction: 'Start the download monitor.' };
        await assertion.snapshotVaultState(plan);

        const d = manager.startDaemon('system_monitor.ps1', '', false);
        currentChild.emitClose(0); // prints once and exits: a sampler, not a daemon
        await d.settled;

        const outcome = await recurringOutcome(plan);

        // Still unmet — nothing is monitoring anything, and saying otherwise
        // would be the fabrication this suite exists for.
        expect(outcome.detail).toMatch(/exited immediately with code 0/i);
        expect(outcome.detail).toMatch(/nothing is being monitored/i);
        // But NOT the sentence that made the report untrustworthy. CAIRN started
        // a process; telling the operator it created nothing is false, and it is
        // false in the direction that makes them distrust a correct report next
        // time.
        expect(outcome.detail).not.toMatch(/no scheduled task or background daemon was created/i);
    }, 10000);

    test('a running daemon that will not survive a restart says so', async () => {
        // Two facts, not one. "Running now" and "still running tomorrow" fail
        // separately, and the second fails SILENTLY: an unregistered daemon is
        // indistinguishable from a registered one until CAIRN is next closed, at
        // which point the monitoring the operator believes is in place is not.
        await fs.writeFile(path.join(TEST_VAULT, 'daemons.json'), '[]', 'utf8');

        const plan = { action: 'run_daemon_script', instruction: 'Start the download monitor.' };
        await assertion.snapshotVaultState(plan);

        const d = manager.startDaemon('system_monitor.ps1', '', false);
        await d.settled;

        const outcome = await recurringOutcome(plan);
        expect(outcome.detail).toMatch(/running as a background process/i);
        expect(outcome.detail).toMatch(/NOT registered to restart/i);
        expect(outcome.detail).toMatch(/stops the next time it is closed/i);

        manager.killDaemon(d.id);
    }, 10000);

    test('a registered daemon is reported as registered, not merely running', async () => {
        const plan = { action: 'run_daemon_script', instruction: 'Start the download monitor.' };
        await assertion.snapshotVaultState(plan);

        const d = manager.startDaemon('system_monitor.ps1', '', true);
        await d.settled;

        const outcome = await recurringOutcome(plan);
        expect(outcome.detail).toMatch(/registered to restart when CAIRN does/i);
        expect(outcome.detail).not.toMatch(/NOT registered/i);

        manager.killDaemon(d.id);
    }, 10000);

    test('a turn that starts nothing is still reported as unmet', async () => {
        // The guard on the two above: measuring live state must not make the
        // check permissive. A stale daemons.json entry must not satisfy it
        // either — this vault has one, left by the previous test's registry.
        await fs.writeFile(
            path.join(TEST_VAULT, 'daemons.json'),
            JSON.stringify([{ scriptName: 'monitor_downloads.ps1', argsStr: '' }]),
            'utf8',
        );
        const plan = { action: 'reply_to_user', instruction: 'Explain what a daemon is.' };
        await assertion.snapshotVaultState(plan);

        const outcome = await recurringOutcome(plan);
        expect(outcome.detail).toMatch(/nothing was scheduled and no background process was started/i);
    }, 10000);
});

describe('scheduled runs alert on change, and stay silent otherwise', () => {
    const quiet = JSON.stringify({ sampled: { cpuPercent: 11 }, alerts: [] });

    test('a healthy run with nothing to report raises no alert', () => {
        const { alerts } = scheduler.deriveAlerts('system_monitor.ps1', quiet, {
            failing: false,
            lastHash: null,
        });
        // Silence is the correct output of a healthy check. A monitor that speaks
        // every run trains the operator to ignore it.
        expect(alerts).toEqual([]);
    });

    test('a structured alert from the script is passed through exactly once', () => {
        const output = JSON.stringify({
            sampled: { cpuPercent: 96 },
            alerts: [{ level: 'WARN', title: 'CPU sustained at 96%', body: 'chrome.exe' }],
        });
        const { alerts } = scheduler.deriveAlerts('system_monitor.ps1', output, {
            failing: false,
            lastHash: 'x',
        });
        expect(alerts).toHaveLength(1);
        expect(alerts[0].level).toBe('WARN');
        expect(alerts[0].title).toMatch(/96%/);
    });

    test('the monitor failing to run is CRITICAL, and is announced once, not every run', () => {
        const blocked =
            "EXECUTION BLOCKED BY ENVIRONMENT: PowerShell's execution policy refused to load the script.";

        const first = scheduler.deriveAlerts('system_monitor.ps1', blocked, {
            failing: false,
            lastHash: 'x',
        });
        expect(first.alerts).toHaveLength(1);
        expect(first.alerts[0].level).toBe('CRITICAL');
        // The operator must be told monitoring has STOPPED, not that a script
        // misbehaved. A monitor everyone believes is running is worse than none.
        expect(first.alerts[0].title).toMatch(/not running/i);

        // Second consecutive failure: still broken, but do not storm. A muted
        // alert channel is how a dead monitor becomes a silent one.
        const second = scheduler.deriveAlerts('system_monitor.ps1', blocked, first.nextState);
        expect(second.alerts).toEqual([]);
    });

    test('recovery from a failure is reported so the CRITICAL can be closed', () => {
        const { alerts } = scheduler.deriveAlerts('system_monitor.ps1', quiet, {
            failing: true,
            lastHash: null,
        });
        expect(alerts).toHaveLength(1);
        expect(alerts[0].level).toBe('INFO');
        expect(alerts[0].title).toMatch(/running again/i);
    });

    test('unstructured output alerts on change and not on repetition', () => {
        const first = scheduler.deriveAlerts('legacy.ps1', 'disk C: 40% free', {
            failing: false,
            lastHash: null,
        });
        expect(first.alerts).toEqual([]); // nothing to compare against yet

        const same = scheduler.deriveAlerts('legacy.ps1', 'disk C: 40% free', first.nextState);
        expect(same.alerts).toEqual([]);

        const changed = scheduler.deriveAlerts('legacy.ps1', 'disk C: 8% free', same.nextState);
        expect(changed.alerts).toHaveLength(1);
        expect(changed.alerts[0].body).toMatch(/8% free/);
    });
});

describe('alerts survive the operator not looking at the app', () => {
    test('an alert is written to a durable log, and delivery is reported honestly', async () => {
        const { sendAlert, ALERTS_LOG } = await import('../src/alerts/dispatch.js');

        const res = await sendAlert({
            level: 'WARN',
            title: 'CPU sustained at 96%',
            body: 'chrome.exe',
            source: 'system_monitor.ps1',
        });

        // `delivered` tracks the LOG write, deliberately. node-notifier hands a
        // toast to the OS and cannot tell whether Focus Assist swallowed it, so
        // treating a fired notification as delivery would be the same
        // unverifiable-success claim this whole suite exists to prevent.
        expect(res.delivered).toBe(true);

        const written = await fs.readFile(ALERTS_LOG, 'utf8');
        expect(written).toMatch(/WARN/);
        expect(written).toMatch(/system_monitor\.ps1/);
        expect(written).toMatch(/CPU sustained at 96%/);

        // The toast WAS handed over — asserted so that mocking the notifier
        // cannot quietly turn this into a test of the log alone. `notified`
        // means handed to the OS and nothing more, which is the distinction the
        // module documents and the caller must preserve upstream.
        expect(notifySpy).toHaveBeenCalledTimes(1);
        expect(notifySpy.mock.calls[0][0]).toMatchObject({ title: 'CPU sustained at 96%' });
        expect(res.notified).toBe(true);
    });

    test('a notifier that throws does not stop the alert being delivered', async () => {
        // The property that makes the two surfaces worth having separately. The
        // log is what survives; a toast subsystem failing must not take the
        // durable record down with it, and it must be reported rather than
        // swallowed into an apparent success.
        const { sendAlert } = await import('../src/alerts/dispatch.js');

        notifySpy.mockImplementationOnce(() => {
            throw new Error('notification helper missing');
        });

        const res = await sendAlert({
            level: 'CRITICAL',
            title: 'Disk C: 2% free',
            source: 'system_monitor.ps1',
        });

        expect(res.delivered).toBe(true);
        expect(res.notified).toBe(false);
    });
});
