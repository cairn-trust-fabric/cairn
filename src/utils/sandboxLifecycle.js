/**
 * src/utils/sandboxLifecycle.js
 * ------------------------------
 * Start the container runtime when verification needs it, and report only what
 * was actually observed.
 *
 * ─── WHY NOT `open_application` ─────────────────────────────────────────────
 *
 * That tool already exists, is EXECUTE-classified, and passes the approval gate,
 * so it could technically launch Docker Desktop today. It is the wrong tool
 * because it returns "Successfully launched Docker Desktop" the instant the
 * process spawns, and Docker's daemon takes another 30 to 60 seconds to answer.
 *
 * Launch is not readiness. Reporting the first as the second would produce a
 * confident success followed immediately by a sandbox run failing on the named
 * pipe — the same shape as `run_daemon_script` reporting "successfully started"
 * for a process that had already exited. So this module starts the runtime and
 * then WAITS FOR THE DAEMON TO ANSWER, and says which of those two things it
 * managed.
 *
 * ─── WHAT IT DELIBERATELY WILL NOT DO ───────────────────────────────────────
 *
 * It never stops Docker. Starting is additive and the operator can undo it;
 * stopping a daemon they may have their own containers running on is destructive
 * and CAIRN cannot put it back. An automation that can take away work in progress
 * to tidy up after itself is not a convenience.
 *
 * ─── AGAINST THE ADRs ───────────────────────────────────────────────────────
 *
 * ADR-0001: an EXECUTE-capability tool through the same default-deny gate as
 * everything else, approvable and whitelistable.
 *
 * ADR-0006: this IMPROVES honest disclosure — it converts "static_only because
 * Docker was down" into a genuinely earned sandbox grade. Two obligations follow
 * and both are met here: never claim readiness that was not observed, and record
 * that CAIRN changed the environment so the evidence distinguishes a machine that
 * was ready from one CAIRN made ready.
 *
 * §2 licensing mandate: sandboxed execution is never licence-gated, so neither is
 * this.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import os from 'os';
import fs from 'fs/promises';

const execPromise = promisify(exec);

// Bounded. An unbounded wait turns a machine where Docker will never start into a
// verification that appears to hang forever, which is indistinguishable from a
// hung product.
const READY_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 3_000;

const WINDOWS_CANDIDATES = [
    'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe',
    'C:\\Program Files (x86)\\Docker\\Docker\\Docker Desktop.exe',
];

/** Does the daemon answer? This is the only definition of "ready" that counts. */
export async function daemonResponds() {
    try {
        await execPromise('docker info --format "{{.ServerVersion}}"', { timeout: 8000 });
        return true;
    } catch {
        return false;
    }
}

/** Is the docker CLI present at all? Distinguishes "not installed" from "not running". */
async function cliPresent() {
    try {
        await execPromise('docker --version', { timeout: 5000 });
        return true;
    } catch {
        return false;
    }
}

async function findLauncher() {
    if (process.platform === 'win32') {
        for (const candidate of WINDOWS_CANDIDATES) {
            try {
                await fs.access(candidate);
                return { command: `"${candidate}"`, label: 'Docker Desktop' };
            } catch {
                /* try the next */
            }
        }
        return null;
    }
    if (process.platform === 'darwin') {
        return { command: 'open -a Docker', label: 'Docker Desktop' };
    }
    // Linux: the daemon is a service, not a desktop app, and starting it needs
    // privileges CAIRN should not assume it has.
    return { command: null, label: 'the Docker service' };
}

/**
 * Ensure the container runtime is usable.
 *
 * @returns {{ready: boolean, started: boolean, waitedMs: number, reason: string|null}}
 *
 * `ready` means the daemon answered. `started` means CAIRN launched it during
 * this call — which is what the evidence envelope needs in order to distinguish a
 * machine that was already prepared from one CAIRN prepared.
 *
 * Never throws. A failure to start the sandbox must degrade verification to
 * static_only with a reason, not break the request being verified.
 */
export async function ensureSandboxReady({ trace = () => {}, timeoutMs = READY_TIMEOUT_MS } = {}) {
    if (await daemonResponds()) {
        return { ready: true, started: false, waitedMs: 0, reason: null };
    }

    if (!(await cliPresent())) {
        return {
            ready: false,
            started: false,
            waitedMs: 0,
            reason: 'Docker is not installed on this machine, so there is nothing to start. Runtime verification is unavailable until it is installed.',
        };
    }

    const launcher = await findLauncher();
    if (!launcher || !launcher.command) {
        return {
            ready: false,
            started: false,
            waitedMs: 0,
            reason:
                process.platform === 'linux'
                    ? 'The Docker daemon is not running. On Linux it is a system service and starting it needs privileges CAIRN does not assume — run "sudo systemctl start docker" and retry.'
                    : `The Docker daemon is not running and ${launcher?.label || 'the launcher'} could not be located, so CAIRN could not start it.`,
        };
    }

    trace(`starting ${launcher.label} and waiting for the daemon to answer`);
    try {
        // Fire and forget: the launcher returns long before the daemon is up, so
        // its exit code tells us nothing worth waiting for.
        execPromise(launcher.command, { timeout: 20_000 }).catch(() => {});
    } catch (e) {
        return {
            ready: false,
            started: false,
            waitedMs: 0,
            reason: `Could not launch ${launcher.label}: ${e.message}. Runtime verification is unavailable.`,
        };
    }

    const began = Date.now();
    while (Date.now() - began < timeoutMs) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        if (await daemonResponds()) {
            const waitedMs = Date.now() - began;
            trace(`daemon answered after ${Math.round(waitedMs / 1000)}s`);
            return { ready: true, started: true, waitedMs, reason: null };
        }
    }

    const waitedMs = Date.now() - began;
    return {
        ready: false,
        // `started: true` even though it is not ready — CAIRN did launch something
        // and the operator should know that a Docker Desktop process is now
        // running on their machine, whether or not it became usable.
        started: true,
        waitedMs,
        reason:
            `${launcher.label} was launched but its daemon did not answer within ${Math.round(timeoutMs / 1000)}s. ` +
            `It may still be starting — retry shortly. Runtime behaviour is unverified; this is NOT evidence the script is faulty.`,
    };
}

/** Human-readable summary for the tool return and the audit record. */
export function describeReadiness(result) {
    if (result.ready && !result.started) return 'The container runtime was already running.';
    if (result.ready && result.started) {
        return `CAIRN started the container runtime; the daemon answered after ${Math.round(result.waitedMs / 1000)}s.`;
    }
    return result.reason || 'The container runtime is not available.';
}

export const _internals = { READY_TIMEOUT_MS, POLL_INTERVAL_MS, WINDOWS_CANDIDATES, hostname: os.hostname };
