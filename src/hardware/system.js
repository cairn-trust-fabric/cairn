import si from 'systeminformation';
import { exec } from 'child_process';
import os from 'os';
import fs from 'fs/promises';

// ── THREE "PROACTIVE" ENTRY POINTS WERE REMOVED FROM THIS FILE (2026-09-21) ──
//
// None had a caller -- not in src/, not in the entry scripts, and not in the
// shipped 2.10.7 app.asar (204 files scanned, definitions found, zero calls).
// They are recorded here, rather than only in git, so that anyone tempted to
// bring one back knows what it did:
//
//   startProactiveAgency()   a five-minute cron running scripts from
//                            vault/scripts/autonomous/, gated by
//                            CAIRN_ENABLE_AUTONOMOUS_SCRIPTS. docs/CLAIMS.md
//                            cited that flag as the mechanism keeping unattended
//                            execution off, and the flag gated a function nothing
//                            ran -- so setting it did nothing. Also a two-minute
//                            performance-alert cron.
//   setupAutonomousSensors() watched Downloads and, on every new file, sent the
//                            agent a prompt BUILT FROM THE FILE'S PATH inviting it
//                            to use execute_command. A download's name is chosen
//                            by whoever serves it: that was an unattended prompt
//                            injection one import away from being live.
//   startContextMonitors()   polled the active window and the clipboard every
//                            two seconds into exports nothing read.
//
// Unattended execution that DOES run goes through tools/scheduler.js, whose
// approvals are bound to a script's content (checkScriptApproval in
// tools/executor.js). See
// tests/unattended_execution_off_by_default.test.js, which fails if any of the
// three names reappears anywhere in code.

let lastCpuMeasure = null;
let cachedGpuDiag = { gpu: null, vram: null };
let lastGpuCheck = 0;

/**
 * A percentage, or null when the reading cannot be one.
 *
 * On 2026-12-28 a driver in a bad state reported 17,592,181,860,172 MiB in use on
 * a 10 GB card, and the console showed VRAM at 171798650978 %.
 */
export function percentOf(used, total) {
    if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0 || used < 0 || used > total)
        return null;
    return Math.round((used / total) * 100);
}

/** How full the disk holding the vault is, or null. This was the number 42, typed in, for every machine. */
async function diskUsage() {
    try {
        const { VAULT_DIR } = await import('../../config/index.js');
        const { blocks, bfree } = await fs.statfs(VAULT_DIR);
        return percentOf(blocks - bfree, blocks);
    } catch {
        return null;
    }
}

/** What this machine is doing now. A figure that could not be read is null, and never a guess. */
export async function getPcDiagnostics() {
    try {
        const cpus = os.cpus();
        let totalDiff = 0,
            idleDiff = 0;
        if (cpus && cpus.length) {
            let user = 0,
                sys = 0,
                idle = 0,
                irq = 0;
            for (const cpu of cpus) {
                user += cpu.times.user;
                sys += cpu.times.sys;
                idle += cpu.times.idle;
                irq += cpu.times.irq;
            }
            const currentTotal = user + sys + idle + irq;
            if (lastCpuMeasure) {
                totalDiff = currentTotal - lastCpuMeasure.total;
                idleDiff = idle - lastCpuMeasure.idle;
            }
            lastCpuMeasure = { total: currentTotal, idle };
        }
        const cpuUsage = totalDiff > 0 ? Math.round(((totalDiff - idleDiff) / totalDiff) * 100) : null;

        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const memUsage = Math.round(((totalMem - freeMem) / totalMem) * 100);

        const now = Date.now();
        if (now - lastGpuCheck > 10000) {
            lastGpuCheck = now;
            si.graphics()
                .then((g) => {
                    if (g && g.controllers && g.controllers.length > 0) {
                        const gpu = g.controllers[0];
                        cachedGpuDiag = {
                            gpu: percentOf(gpu.utilizationGpu, 100),
                            vram: percentOf(gpu.memoryUsed, gpu.memoryTotal),
                        };
                    }
                })
                .catch(() => {});
        }

        return {
            cpu: cpuUsage,
            memory: memUsage,
            disk: await diskUsage(),
            gpu: cachedGpuDiag.gpu,
            vram: cachedGpuDiag.vram,
        };
    } catch {
        return { cpu: null, memory: null, disk: null, gpu: null, vram: null };
    }
}

/**
 * Dynamic Prerequisite Assessment
 * Checks OS, Node.js, Git, and Ollama background engine status dynamically.
 * Does NOT hardcode version requirements. Provides official repository/site links and PowerShell commands.
 */
export async function checkPrerequisites() {
    const results = {
        os: {
            name: 'Operating System',
            status: 'PASSED',
            details: `${os.type()} ${os.release()} (${os.arch()})`,
            requirement: 'Windows 11 / Windows Server 2022 (x64)',
            installLink: null,
        },
        node: {
            name: 'Node.js Runtime Engine',
            status: 'UNKNOWN',
            details: process.version,
            requirement: 'Node.js LTS (v20.x or higher recommended)',
            installLink: 'https://nodejs.org',
        },
        git: {
            name: 'Git SCM Client',
            status: 'UNKNOWN',
            details: '',
            requirement: 'Standard SCM client',
            installLink: 'https://git-scm.com/download/win',
            command: 'winget install Git.Git',
        },
        ollama: {
            name: 'Ollama LLM Engine',
            status: 'UNKNOWN',
            details: '',
            requirement: 'Installed as background service',
            installLink: 'https://ollama.com',
            command: 'winget install Ollama.Ollama',
        },
        docker: {
            name: 'Docker (CRUCIBLE Sandbox Engine)',
            status: 'UNKNOWN',
            details: '',
            requirement:
                'Required for real sandboxed code verification (CRUCIBLE pillar). Without it, FORGE falls back to syntax-only checking — still honestly disclosed, but a materially weaker guarantee.',
            installLink: 'https://www.docker.com/products/docker-desktop/',
            command: 'winget install Docker.DockerDesktop',
        },
        windowsSandbox: {
            name: 'Windows Sandbox (CRUCIBLE Windows Verifier)',
            status: 'UNKNOWN',
            details: '',
            requirement:
                'Required to runtime-verify Windows-only PowerShell (CIM/WMI, registry, services). Docker cannot verify these — a Linux container has no Windows API surface. Optional, but without it Windows admin scripts stay at static-only assurance.',
            installLink:
                'https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/',
            command:
                'Enable-WindowsOptionalFeature -Online -FeatureName "Containers-DisposableClientVM" -All',
        },
    };

    // 1. Evaluate Node.js Engine
    try {
        const major = parseInt(process.version.replace('v', '').split('.')[0], 10);
        results.node.status = major >= 20 ? 'PASSED' : 'WARN';
    } catch {
        results.node.status = 'WARN';
    }

    // 2. Evaluate Git SCM Client
    try {
        const gitVersion = await new Promise((resolve) => {
            exec('git --version', { timeout: 3000 }, (err, stdout) => {
                if (err) resolve(null);
                else resolve(stdout.trim());
            });
        });
        if (gitVersion) {
            results.git.status = 'PASSED';
            results.git.details = gitVersion;
        } else {
            results.git.status = 'MISSING';
            results.git.details = 'Git SCM client not detected in system PATH.';
        }
    } catch {
        results.git.status = 'MISSING';
        results.git.details = 'Git SCM client not detected.';
    }

    // 3. Evaluate Ollama LLM Engine Service & Binary
    try {
        const ollamaRes = await fetch('http://localhost:11434/api/version', {
            signal: AbortSignal.timeout(2000),
        }).catch(() => null);
        if (ollamaRes && ollamaRes.ok) {
            const data = await ollamaRes.json().catch(() => ({}));
            results.ollama.status = 'PASSED';
            results.ollama.details = `Background service active (v${data.version || 'online'})`;
        } else {
            const ollamaPath = await new Promise((resolve) => {
                exec('where ollama', { timeout: 3000 }, (err, stdout) => {
                    if (err) resolve(null);
                    else resolve(stdout.trim().split('\r\n')[0]);
                });
            });
            if (ollamaPath) {
                results.ollama.status = 'PASSED';
                results.ollama.details = `Binary found at ${ollamaPath} (service starting...)`;
            } else {
                results.ollama.status = 'MISSING';
                results.ollama.details = 'Ollama engine not detected on system.';
            }
        }
    } catch {
        results.ollama.status = 'MISSING';
        results.ollama.details = 'Ollama engine not detected.';
    }

    // 4. Evaluate Docker (CRUCIBLE's sandbox engine)
    //
    // Same principle as Ollama above: a binary being present does not mean
    // the daemon is running (Docker Desktop very commonly doesn't auto-start
    // on boot). We check the daemon first, since that's what actually
    // matters for CRUCIBLE. But neither check on its own is proof CRUCIBLE
    // genuinely works — see the real validation run below, which is the
    // only check in this whole function that actually executes something
    // rather than just detecting that something exists.
    try {
        const daemonUp = await new Promise((resolve) => {
            exec('docker info', { timeout: 5000 }, (err) => resolve(!err));
        });

        if (daemonUp) {
            results.docker.status = 'PASSED';
            results.docker.details = 'Docker daemon is running.';
        } else {
            const binaryPath = await new Promise((resolve) => {
                exec(
                    process.platform === 'win32' ? 'where docker' : 'which docker',
                    { timeout: 3000 },
                    (err, stdout) => {
                        if (err) resolve(null);
                        else resolve(stdout.trim().split(/\r?\n/)[0]);
                    },
                );
            });
            if (binaryPath) {
                results.docker.status = 'WARN';
                results.docker.details = `Docker is installed (${binaryPath}) but the daemon isn't running. Start Docker Desktop, then re-check.`;
            } else {
                results.docker.status = 'MISSING';
                results.docker.details =
                    'Docker not detected. CRUCIBLE will honestly disclose syntax-only verification until this is installed — not a silent failure, but a real capability gap.';
            }
        }
    } catch {
        results.docker.status = 'MISSING';
        results.docker.details = 'Docker not detected.';
    }

    // 5. If Docker looks available, PROVE it, don't just detect it.
    // This is the "validate usage" step: run a real, trivial sandboxed
    // execution end to end and confirm CRUCIBLE's actual output shape is
    // correct, rather than trusting a daemon ping. A daemon can respond to
    // `docker info` and still fail to actually run a container (bad image
    // cache, permission issues, WSL2 backend not fully initialised on
    // Windows) — this is the only check here that would catch that.
    if (results.docker.status === 'PASSED') {
        try {
            const { runInSandbox } = await import('../utils/sandbox.js');
            const proof = await runInSandbox('console.log("crucible-verify-ok")', 'javascript', {
                timeoutSeconds: 15,
            });
            if (proof.sandboxed && proof.ranSuccessfully && proof.output.includes('crucible-verify-ok')) {
                results.docker.details =
                    'Docker daemon running — CRUCIBLE verified with a live sandboxed test execution.';
            } else {
                results.docker.status = 'WARN';
                results.docker.details = `Docker daemon responds, but a real test execution did not succeed as expected (${proof.reason || 'unexpected output'}). CRUCIBLE may not function correctly — investigate before relying on sandboxed verification.`;
            }
        } catch (e) {
            results.docker.status = 'WARN';
            results.docker.details = `Docker daemon responds, but a live test execution failed: ${e.message}. CRUCIBLE may not function correctly.`;
        }
    }

    // 6. Windows Sandbox — CRUCIBLE's Windows-only verification path.
    // Deliberately reported as INFO/WARN rather than MISSING on non-Windows
    // or Home editions: it is genuinely optional, and its absence degrades
    // assurance tier rather than breaking anything.
    try {
        const { checkWindowsSandboxAvailable } = await import('../utils/windowsSandbox.js');
        const wsb = await checkWindowsSandboxAvailable();
        if (wsb.available) {
            results.windowsSandbox.status = 'PASSED';
            results.windowsSandbox.details =
                `Windows Sandbox available${wsb.edition ? ` (${wsb.edition})` : ''} — Windows-only ` +
                `PowerShell can be runtime-verified in a disposable VM.` +
                // Available-because-confirmed and available-because-assumed are two
                // different claims, and this panel is where the operator finds out
                // which one they have. Saying only "available" for both is the
                // single-badge problem ADR-0013 records for the language registry.
                (wsb.featureState === 'unknown'
                    ? ' The optional feature is present on disk, but its enabled state could not be read on this machine, so availability here is inferred rather than confirmed.'
                    : '');
        } else {
            results.windowsSandbox.status = 'WARN';
            results.windowsSandbox.details = wsb.reason;
            if (!wsb.canBeEnabled) {
                // The edition genuinely cannot run Windows Sandbox. Showing an
                // Enable-WindowsOptionalFeature command here would be advice
                // that can never succeed — remove it rather than let the user
                // burn time on it. Same for the "Download" link: there is
                // nothing to download.
                results.windowsSandbox.command = null;
                results.windowsSandbox.installLink = null;
                results.windowsSandbox.requirement =
                    'Not available on this Windows edition. CRUCIBLE will verify portable code via Docker as normal; Windows-only PowerShell will be reported honestly as static_only rather than silently unverified.';
            }
        }
    } catch (e) {
        results.windowsSandbox.status = 'WARN';
        results.windowsSandbox.details = `Could not determine Windows Sandbox availability: ${e.message}`;
        results.windowsSandbox.command = null;
        results.windowsSandbox.installLink = null;
    }

    // ── THE SANDBOX STOPS BEING OPTIONAL WHEN A GATEWAY AGENT CAN EXECUTE ───
    //
    // v3 B5 T2 (ADR-0018 §3). Every line above grades Docker and Windows Sandbox
    // against CRUCIBLE, where their absence costs assurance: FORGE falls back to
    // syntax-only checking, honestly disclosed, and the product still works.
    //
    // That is no longer the only thing they are for. An agent arriving through the
    // MCP gateway may not execute on the host at all, so its `execute_command` is
    // ROUTED into a sandbox — and where there is no sandbox the call is refused,
    // never downgraded. In that configuration the absence of both is not a weaker
    // guarantee, it is a tool that does not run.
    //
    // So the requirement is conditional on the vault, and it is computed rather
    // than documented: an operator who reads "Optional" beside Docker and then
    // watches Claude Code fail to run a command has been told the opposite of what
    // is true for their install. `chapter2_setup.md` says the same thing in prose;
    // this is the copy the product can check.
    try {
        const { loadInboundClients, CLIENT_STATE } = await import('../gateway/mcp/inboundClients.js');
        const register = loadInboundClients();
        const executors =
            register.state === CLIENT_STATE.REGISTERED
                ? register.clients.filter(
                      (c) => c.enabled !== false && (c.scopes || []).includes('exec:sandbox'),
                  )
                : [];

        if (executors.length) {
            const who = executors.map((c) => c.name).join(', ');
            const noSandbox =
                results.docker.status !== 'PASSED' && results.windowsSandbox.status !== 'PASSED';

            for (const key of ['docker', 'windowsSandbox']) {
                results[key].requirement =
                    `REQUIRED on this install, not optional: ${who} ${executors.length === 1 ? 'is' : 'are'} ` +
                    'declared with exec:sandbox, and an agent arriving through the MCP gateway may not run on ' +
                    'the host (ADR-0018 §3). Its commands are routed into a sandbox, and refused outright if ' +
                    `none is available. ${results[key].requirement}`;
            }

            // Only escalate the STATUS when neither is usable. Either one alone
            // satisfies the routing, and marking a working install FAIL because it
            // has Docker but not Windows Sandbox would be the false alarm that
            // teaches an operator to ignore this report.
            if (noSandbox) {
                results.docker.status = 'MISSING';
                results.docker.details =
                    `No sandbox is available, and ${who} ${executors.length === 1 ? 'is' : 'are'} declared ` +
                    'with exec:sandbox. Commands from ' +
                    `${executors.length === 1 ? 'that agent' : 'those agents'} are being REFUSED, not run — ` +
                    `this is a broken integration rather than a weaker one. ${results.docker.details}`;
            }
        }
    } catch {
        // A prerequisites report must not fail because the client register is
        // unreadable. The register reports its own state elsewhere, and a missing
        // escalation here is the safe direction: it understates the requirement
        // rather than inventing one.
    }

    return results;
}
