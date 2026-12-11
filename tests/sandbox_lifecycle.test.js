/**
 * tests/sandbox_lifecycle.test.js
 * --------------------------------
 * Acceptance suite for CAIRN starting the container runtime on demand.
 *
 * THE DISTINCTION THIS WHOLE MODULE EXISTS FOR: **launched is not ready.**
 *
 * `open_application` already exists, is EXECUTE-classified, and passes the
 * approval gate, so it could technically start Docker Desktop today. It returns
 * "Successfully launched Docker Desktop" the instant the process spawns. Docker's
 * daemon answers 30 to 60 seconds later. Using it here would report success and
 * the next verification would still fail on the named pipe — the same shape as
 * `run_daemon_script` reporting "successfully started" for a process that had
 * already exited.
 *
 * SELF-REFERENCE HAZARD. CAIRN is modifying the environment that grades its own
 * output. Nothing is fabricated — the code really does run in a real container,
 * so the grade stays earned — but the evidence must let a later reader tell a
 * machine that was ready from one CAIRN made ready. That is asserted below.
 *
 * Runs fully offline. Docker is not started; the no-runtime path is exercised.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { ensureSandboxReady, describeReadiness } from '../src/utils/sandboxLifecycle.js';
import { requiredCapability } from '../src/trust/governanceGate.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('readiness is observed, never assumed', () => {
    test('a bounded attempt returns a verdict rather than hanging', async () => {
        // An unbounded wait turns a machine where Docker will never start into a
        // verification that appears to hang forever — indistinguishable from a
        // hung product.
        const started = Date.now();
        const r = await ensureSandboxReady({ timeoutMs: 1000 });
        expect(typeof r.ready).toBe('boolean');
        expect(Date.now() - started).toBeLessThan(30_000);
    }, 40_000);

    test('when it is not ready, it says why', async () => {
        const r = await ensureSandboxReady({ timeoutMs: 1000 });
        if (!r.ready) {
            expect(typeof r.reason).toBe('string');
            expect(r.reason.length).toBeGreaterThan(20);
        }
    }, 40_000);

    test('it never claims to have started something it did not', async () => {
        const r = await ensureSandboxReady({ timeoutMs: 1000 });
        // On a host with no Docker CLI there is nothing to launch, and saying
        // otherwise would leave the operator believing a background service is now
        // running on their machine.
        if (!r.ready && /not installed/i.test(r.reason || '')) {
            expect(r.started).toBe(false);
        }
    }, 40_000);

    test('the three outcomes read differently', () => {
        const already = describeReadiness({ ready: true, started: false, waitedMs: 0 });
        const started = describeReadiness({ ready: true, started: true, waitedMs: 42_000 });
        const failed = describeReadiness({
            ready: false,
            started: true,
            waitedMs: 90_000,
            reason: 'did not answer',
        });

        expect(already).toMatch(/already running/i);
        expect(started).toMatch(/CAIRN started/i);
        expect(started).toMatch(/42s/);
        expect(failed).toMatch(/did not answer/);

        // Three genuinely different facts must not render alike.
        expect(new Set([already, started, failed]).size).toBe(3);
    });
});

describe('the ADR obligations are met in code', () => {
    test('it is EXECUTE-classified, not READ', () => {
        // It starts a heavyweight background service. That it improves assurance is
        // not a reason to classify it leniently — a side effect the operator did
        // not sanction is a side effect whatever its motive.
        expect(requiredCapability('ensure_sandbox_ready')).toBe('execute');
    });

    test('it never stops Docker', async () => {
        // Starting is additive and the operator can undo it. Stopping a daemon they
        // may have their own containers running on is destructive and CAIRN cannot
        // put it back.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandboxLifecycle.js'), 'utf8');
        const body = src
            .split('\n')
            .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
            .join('\n');

        expect(body).not.toMatch(/docker\s+(stop|kill)|Stop-Process.*Docker/i);
    });

    test('readiness is defined as the daemon answering, not the process existing', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandboxLifecycle.js'), 'utf8');
        expect(src).toMatch(/docker info --format/);
        // A poll loop must exist; returning straight after launch is the defect.
        expect(src).toMatch(/while \(Date\.now\(\) - began < timeoutMs\)/);
    });

    test('the tool is not implemented through open_application', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'tools/executor.js'), 'utf8');
        const block = src.slice(
            src.indexOf("if (name === 'ensure_sandbox_ready')"),
            src.indexOf("if (name === 'open_application')"),
        );
        expect(block).toMatch(/ensureSandboxReady/);
        expect(block).not.toMatch(/execFile\('cmd\.exe'/);
    });
});

describe('a changed environment is disclosed', () => {
    test('sandbox results can record that CAIRN started the runtime', async () => {
        // The self-reference hazard, made legible. The grade is earned either way,
        // but an auditor is entitled to know the verifying environment was altered
        // during the run rather than found in place.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandbox.js'), 'utf8');
        expect(src).toMatch(/environmentStartedByCairn/);
        expect(src).toMatch(/markSandboxStartedByCairn/);
    });

    test('starting the runtime invalidates the cached availability verdict', async () => {
        // Otherwise a cached "Docker unavailable" outlives the condition it
        // described, and the operator who just fixed it is told it is still broken.
        const src = await fs.readFile(path.join(REPO_ROOT, 'src/utils/sandbox.js'), 'utf8');
        const fn = src.slice(src.indexOf('export function markSandboxStartedByCairn'));
        expect(fn.slice(0, 300)).toMatch(/dockerAvailable = null/);
    });

    test('the tool return tells the model not to overclaim', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'tools/executor.js'), 'utf8');
        const block = src.slice(
            src.indexOf("if (name === 'ensure_sandbox_ready')"),
            src.indexOf("if (name === 'open_application')"),
        );
        // The not-ready branch has to forbid the claim explicitly; a model handed
        // "not ready" with no instruction has repeatedly filled the gap.
        expect(block).toMatch(/Do not describe code as sandbox-verified/i);
    });
});
