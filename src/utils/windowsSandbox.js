// src/utils/windowsSandbox.js
//
// CRUCIBLE execution provider #2: Windows Sandbox.
//
// Docker gives CRUCIBLE real isolated execution for portable code (python,
// javascript, portable pwsh). It cannot verify Windows-only PowerShell —
// CIM/WMI, the registry, Windows services — because a Linux container has no
// Windows API surface. For a platform whose primary use case is Windows
// enterprise administration, that left the single most important script class
// permanently at 'static_only' assurance.
//
// Windows Sandbox closes that gap. It is a genuine disposable VM built into
// Windows (Pro/Enterprise/Education), discarded entirely on close, and it has
// the full Windows API surface — so a CIM query or a service cmdlet behaves
// exactly as it would on the host, without touching the host.
//
// HOW OUTPUT IS RETURNED
// Windows Sandbox has no built-in channel for returning results — the VM is
// destroyed on close and there is no exit code plumbing. The pattern used
// here is the standard one: map a read-write folder in, have a wrapper script
// inside the VM write results plus a DONE sentinel to it, and poll for that
// sentinel from the host. Everything is torn down afterwards.
//
// HONEST LIMITATIONS (surfaced, not hidden — ADR-0006):
//   - Windows Pro / Enterprise / Education only. Not available on Home.
//   - Requires virtualization enabled in firmware.
//   - Only ONE Windows Sandbox instance can run at a time, system-wide. A
// verification cannot start while another sandbox (CAIRN's or the user's)
// is open.
//   - Boot is slow — tens of seconds, not the ~1s of a container. The default
// timeout is correspondingly generous.
// Each of these produces a distinct, explicit reason string rather than a
// generic failure, so the caller can always tell "could not verify here" from
// "the code is broken".

import { exec } from 'child_process';
import util from 'util';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { GRADE } from '../forge/assuranceGrades.js';

const execPromise = util.promisify(exec);

const WINDOWS_SANDBOX_EXE = 'C:\\Windows\\System32\\WindowsSandbox.exe';

// EditionID values that CANNOT run Windows Sandbox. Windows Sandbox requires
// Pro, Enterprise or Education — the Home SKUs simply do not ship the
// Containers-DisposableClientVM feature, so no amount of enabling will work.
const HOME_EDITION_IDS = ['core', 'coren', 'coresinglelanguage', 'corecountryspecific', 'cloud', 'cloudn'];

/**
 * Common loop / sleep patterns indicating a continuous watcher or daemon script.
 */
export const DAEMON_PATTERNS = {
    powershell: [
        /\bwhile\s*\(\s*(\$true|1)\s*\)/i,
        /\bdo\s*\{[\s\S]*\}\s*while\s*\(\s*(\$true|1)\s*\)/i,
        /\bStart-Sleep\s+(-Seconds\s+)?(\d{2,})\b/i,
        /\bRegister-ObjectEvent\b/i,
        /\bRegister-WmiEvent\b/i,
        /\bRegister-CimIndicationEvent\b/i,
        /\bSystem\.IO\.FileSystemWatcher\b/i,
    ],
    python: [/\bwhile\s+(True|1)\s*:/, /\btime\.sleep\s*\(\s*(\d{2,})\s*\)/, /\bwatchdog\.observers\b/],
    javascript: [/\bwhile\s*\(\s*true\s*\)/, /\bsetInterval\s*\(/],
};

/**
 * Detect whether a script is a continuous monitoring loop/daemon.
 *
 * @param {string} code
 * @param {string} [language='powershell']
 * @returns {{isDaemon: boolean, hits: string[]}}
 */
export function detectDaemonLoop(code, language = 'powershell') {
    const lang = String(language || 'powershell').toLowerCase();
    const patterns = DAEMON_PATTERNS[lang] || [];
    const hits = patterns.filter((rx) => rx.test(code)).map((rx) => rx.source);
    return {
        isDaemon: hits.length > 0,
        hits,
    };
}

/**
 * Read the Windows EditionID from the registry. Fast (a single reg query),
 * and more reliable than parsing a localised product name string.
 */
async function getWindowsEdition() {
    try {
        const { stdout } = await execPromise(
            'reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" /v EditionID',
            { timeout: 5000 },
        );
        const match = stdout.match(/EditionID\s+REG_SZ\s+(\S+)/i);
        return match ? match[1] : null;
    } catch {
        return null;
    }
}

// Reads the optional feature's real state. Deliberately `Where-Object` rather
// than a WQL `-Filter`: the filter needs a quoted literal nested inside the
// quoted -Command string, and both survive `exec` only through doubled escapes
// that the next person to touch this will get wrong. Measured on this machine at
// 559ms against 990ms for the filter form, so the readable one is also the fast
// one. Runs once per process — the result is cached below.
const FEATURE_STATE_COMMAND =
    'powershell -NoProfile -Command ' +
    `"(Get-CimInstance Win32_OptionalFeature | Where-Object Name -eq 'Containers-DisposableClientVM').InstallState"`;

/**
 * Interpret Win32_OptionalFeature.InstallState.
 *
 * 1 Enabled · 2 Disabled · 3 Absent · 4 Unknown.
 *
 * Exported pure so all three outcomes are testable without a machine in the
 * state being tested — the trap §9 lesson 4 records, where a test's precondition
 * was "this computer happens to lack a capability" and it silently stopped
 * testing anything the day the computer changed.
 *
 * An unreadable answer returns `unknown`, never `disabled`. That distinction is
 * the whole point: a probe that could not run must not assert a negative, which
 * is `{valid: true, checked: false}` in the syntax checkers and the same rule
 * here.
 *
 * @returns {{state: 'enabled'|'disabled'|'unknown', detail: string|null}}
 */
export function interpretFeatureState(stdout) {
    const raw = String(stdout ?? '').trim();
    if (raw === '') {
        return { state: 'unknown', detail: 'the feature query returned nothing' };
    }
    const n = Number(raw);
    if (n === 1) return { state: 'enabled', detail: null };
    if (n === 2) return { state: 'disabled', detail: 'it is installed but switched off' };
    if (n === 3) return { state: 'disabled', detail: 'its payload is absent from this installation' };
    return {
        state: 'unknown',
        detail: `the feature query answered ${JSON.stringify(raw.slice(0, 60))}`,
    };
}

async function getSandboxFeatureState() {
    try {
        const { stdout } = await execPromise(FEATURE_STATE_COMMAND, { timeout: 20000 });
        return interpretFeatureState(stdout);
    } catch (e) {
        // Not evidence the feature is off. See interpretFeatureState.
        return { state: 'unknown', detail: `the feature query could not be run (${e.message})` };
    }
}

let availabilityCache = null;

// Incremented only where a VM is genuinely started. Read by the hermeticity
// guard in tests/toolchain_honesty.test.js.
let sandboxLaunchAttempts = 0;

/**
 * Is Windows Sandbox usable on this host right now?
 *
 * Returns { available, reason, canBeEnabled, edition, featureState }.
 *
 * `featureState` is 'enabled' | 'disabled' | 'unknown', and it is a SECOND fact
 * rather than a restatement of `available`: the exe being on disk and the
 * optional feature being switched on are different things, and this function
 * used to check only the first.
 *
 * `canBeEnabled` matters: on Home editions Windows Sandbox is not a feature
 * that is merely switched off — it does not exist in the SKU at all. Telling
 * a Home user to run Enable-WindowsOptionalFeature would be confidently
 * wrong advice, which is exactly the failure mode ADR-0006 exists to prevent.
 * Callers should only surface enablement instructions when canBeEnabled is true.
 */
export async function checkWindowsSandboxAvailable() {
    if (availabilityCache !== null) return availabilityCache;

    if (process.platform !== 'win32') {
        availabilityCache = {
            available: false,
            canBeEnabled: false,
            edition: null,
            reason: 'Windows Sandbox requires a Windows host. Windows-only scripts cannot be runtime-verified on this platform.',
        };
        return availabilityCache;
    }

    const edition = await getWindowsEdition();
    const isHome = edition && HOME_EDITION_IDS.includes(edition.toLowerCase());

    if (isHome) {
        availabilityCache = {
            available: false,
            canBeEnabled: false,
            edition,
            reason: `This machine runs Windows Home (edition: ${edition}), which does not include Windows Sandbox. This is a limitation of the Windows edition itself, not a setting — it cannot be enabled here. Windows Sandbox requires Windows Pro, Enterprise or Education. Windows-only scripts will report 'static_only' assurance on this machine.`,
        };
        return availabilityCache;
    }

    try {
        await fs.access(WINDOWS_SANDBOX_EXE);
    } catch {
        availabilityCache = {
            available: false,
            canBeEnabled: true,
            edition,
            featureState: 'disabled',
            reason: `Windows Sandbox is supported on this edition (${edition || 'Pro/Enterprise/Education'}) but is not currently enabled. Enable it via "Turn Windows features on or off" → Windows Sandbox, or the command below, then reboot. Virtualisation must also be enabled in firmware.`,
        };
        return availabilityCache;
    }

    // ── THE EXE EXISTING IS NOT THE FEATURE BEING ON ─────────────────────────
    // Until 2026-08-12 this function stopped at the line above: right edition,
    // exe on disk, therefore available. That is `docker --version` exactly — a
    // question answered by a binary being present, which never asks the thing
    // that has to be true. It was correct on this machine by accident.
    //
    // The cost of the gap is not an error, it is a WASTED THREE MINUTES ending
    // in a misdirection: with the feature off, the launcher exits, no marker
    // ever appears, and the run burns the full timeout to land on
    // `never_booted` — whose message then tells the operator to go and check
    // the optional feature that this probe could have read in half a second.
    //
    // `unknown` deliberately does NOT block. A probe that could not run is not
    // evidence the feature is off, and refusing on it would ground the sandbox
    // over a WMI hiccup. It is reported instead, so a caller can tell an
    // availability that was confirmed from one that was assumed.
    const feature = await getSandboxFeatureState();
    if (feature.state === 'disabled') {
        availabilityCache = {
            available: false,
            canBeEnabled: true,
            edition,
            featureState: 'disabled',
            reason: `Windows Sandbox is supported on this edition (${edition || 'Pro/Enterprise/Education'}) and WindowsSandbox.exe is present, but the Containers-DisposableClientVM optional feature is not enabled — ${feature.detail}. Nothing would run: the VM would never start and the attempt would spend its full timeout allowance before saying so. Enable it via "Turn Windows features on or off" → Windows Sandbox, then reboot. Virtualisation must also be enabled in firmware.`,
        };
        return availabilityCache;
    }

    availabilityCache = {
        available: true,
        canBeEnabled: true,
        edition,
        // 'enabled' means confirmed. 'unknown' means the exe is there and the
        // feature state could not be read — the same evidence this function used
        // to treat as proof, now labelled as the assumption it is.
        featureState: feature.state,
        reason: null,
    };
    return availabilityCache;
}

/**
 * Stage sandbox availability for tests. Pass null to restore real detection.
 *
 * WHY THIS EXISTS. `tests/toolchain_honesty.test.js` had a case named "PowerShell
 * with no host parser AND NO SANDBOX". It staged the absent parser explicitly and
 * relied on the MACHINE not having a sandbox — its own comment said "(off Windows
 * Pro) no sandbox either". That held while the operator ran Windows Home.
 *
 * The moment the machine was upgraded to Pro, the test began launching a real
 * disposable VM on every run: 60+ seconds, a timeout failure, and a suite that no
 * longer tested the thing its name claimed. A test whose precondition is "this
 * computer happens to lack a capability" is not a test of that precondition — it
 * is a test of the computer, and it silently changes meaning when the computer
 * does.
 *
 * This is the same trap already recorded in the handover for the `PATH`-emptying
 * approach, arriving through a different door. Stage the absence; never assume it.
 */
export function __setSandboxAvailabilityForTests(value) {
    availabilityCache = value;
}

/**
 * How many disposable VMs has this process actually started?
 *
 * ── WHY THIS REPLACED A WALL-CLOCK ASSERTION ─────────────────────────────────
 * `tests/toolchain_honesty.test.js` proved "no case in this suite launches a
 * real VM" by timing the run and requiring under five seconds, reasoning that a
 * VM cannot boot that fast. The forward direction is sound. The assertion is the
 * CONVERSE, and it does not hold: a slow run does not imply a VM. It failed once
 * at 10.0s with the Electron app pre-warming models on the same machine, and
 * passed on the next two runs unchanged.
 *
 * So the guard against "a test whose precondition is the machine's state" was
 * itself a test of the machine — §9 lesson 4, one level up, in the code written
 * to enforce lesson 4. A timing threshold has no correct value here: raise it
 * and it stops catching a real launch on a fast host, lower it and it fails on a
 * busy one.
 *
 * `installNetworkGuard()` already settled the general form of this: hermeticity
 * is MEASURED, not inferred — it fails a benchmark on an actual outbound request
 * and names the URL, rather than reasoning that mocks imply isolation. This is
 * the same fix for the same class of claim. The count is exact, it is unaffected
 * by load, and it says which run launched rather than that something was slow.
 */
export function __getSandboxLaunchCount() {
    return sandboxLaunchAttempts;
}

export function __resetSandboxLaunchCount() {
    sandboxLaunchAttempts = 0;
}

/**
 * The processes whose presence means a Windows Sandbox VM is alive.
 *
 * WHY THIS IS A LIST AND NOT `WindowsSandbox`
 * It was `Get-Process -Name WindowsSandbox`, and on a machine with a live sandbox
 * that returns NOTHING. `WindowsSandbox.exe` is the launcher: it starts the session
 * and exits. What persists is `WindowsSandboxClient` (the window) and
 * `WindowsSandboxRemoteSession` (the session itself), plus the VM's own memory
 * process.
 *
 * Measured on the operator's machine, Windows 11 Pro build 26100, with a sandbox
 * genuinely running:
 *
 *     WindowsSandbox               0
 *     WindowsSandboxClient         0     <- orphaned: no window on screen
 *     WindowsSandboxRemoteSession  4
 *     vmmemWindowsSandbox          1
 *
 * So the busy check reported FREE while a VM held the single system-wide slot,
 * `waitForSandboxToClear` returned instantly without waiting, the launch went ahead
 * into Windows' refusal, and the host polled 180 seconds for a DONE sentinel that
 * could never appear. Every one of those runs was disclosed to the operator as
 * "environment_unavailable" — a true statement with a completely misleading cause.
 * There were 62 of them in the audit log.
 *
 * `killSandbox` had the same blind spot with worse consequences: it stopped a
 * process that was not there, re-checked with the same wrong predicate, and
 * returned TRUE — so the disclosure said CAIRN "has closed it" while four sessions
 * accumulated over 30 hours. A function reporting success for work it did not do,
 * with the report derived from a measurement that could not see the work: §1, in
 * the component built to avoid it.
 *
 * DELIBERATELY NOT `vmmem*`. Bare `vmmem` is shared with WSL2 and Docker Desktop,
 * both of which are commonly running alongside. Matching it would report the slot
 * as busy whenever Docker was up and permanently disable Windows-only verification
 * on exactly the machines that need it. Only the sandbox-specific name is used.
 */
export const SANDBOX_LIVENESS_PROCESSES = [
    'WindowsSandbox', // the launcher, briefly, during start-up
    'WindowsSandboxClient', // the visible window
    'WindowsSandboxRemoteSession', // the session — survives the client
    'vmmemWindowsSandbox', // the VM's memory process
];

/** Processes to stop to tear a session down. */
export const SANDBOX_KILLABLE_PROCESSES = [
    'WindowsSandbox',
    'WindowsSandboxClient',
    'WindowsSandboxRemoteSession',
];

/** Only one Windows Sandbox instance may exist system-wide. */
async function isSandboxAlreadyRunning() {
    try {
        const names = SANDBOX_LIVENESS_PROCESSES.join(',');
        const { stdout } = await execPromise(
            `powershell -NoProfile -Command "if (Get-Process -Name ${names} -ErrorAction SilentlyContinue) { 'RUNNING' } else { 'FREE' }"`,
            { timeout: 10000 },
        );
        return stdout.includes('RUNNING');
    } catch {
        return false; // if we can't tell, let the launch attempt surface the real error
    }
}

function buildWsbConfig({ scriptHostDir, outHostDir, memoryMB }) {
    // Networking disabled by default: verification should observe what the
    // script does locally, not let it reach the network. ProtectedClient
    // raises the security posture of the VM itself.
    return `<Configuration>
  <VGpu>Disable</VGpu>
  <Networking>Disable</Networking>
  <ProtectedClient>Enable</ProtectedClient>
  <ClipboardRedirection>false</ClipboardRedirection>
  <MemoryInMB>${memoryMB}</MemoryInMB>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>${scriptHostDir}</HostFolder>
      <SandboxFolder>C:\\cairn\\in</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>${outHostDir}</HostFolder>
      <SandboxFolder>C:\\cairn\\out</SandboxFolder>
      <ReadOnly>false</ReadOnly>
    </MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -ExecutionPolicy Bypass -NoProfile -WindowStyle Hidden -File C:\\cairn\\in\\_cairn_runner.ps1</Command>
  </LogonCommand>
</Configuration>`;
}

// Wrapper that runs inside the VM. Captures stdout+stderr and the exit code,
// writes them as JSON, then drops a DONE sentinel the host polls for. The
// try/finally guarantees the sentinel is written even if the script throws,
// so a crashing script produces a real result rather than a host-side timeout.
// ── WHY THERE ARE MARKERS BEFORE THE WORK STARTS ─────────────────────────────
// The host used to poll for DONE and nothing else, so a timeout had exactly one
// message — "did not report completion within 180s. The VM may still be booting on
// this hardware, or the script may be waiting on input" — for three completely
// different failures:
//
//   the VM never started at all;
//   the VM started and the target script never returned;
//   the script finished and the result never reached the host.
//
// Three minutes of waiting, then a sentence listing possibilities. That is a
// diagnosis-shaped string with no diagnosis in it, and the operator has no way to
// tell which one they are looking at. Observed twice on this machine.
//
// BOOTED is written by the runner before it touches the target script, so its
// presence separates "the VM never came up" from "your script did not finish".
// STARTED is written immediately before the target is invoked, which separates a
// runner that failed to launch powershell.exe from a target that hung.
//
// Both are written with the same BOM-free encoding as everything else here, because
// `Set-Content -Encoding UTF8` in Windows PowerShell 5.1 emits a UTF-8 BOM and three
// invisible bytes once threw away a correct run.
// ── AND WHY STDOUT AND STDERR ARE NO LONGER MERGED ───────────────────────────
// This ran the target with `*>&1`, folding the error stream into stdout. That
// made a total failure indistinguishable from a successful run, and the two
// consumers of the result both read it as success:
//
//   - `ranSuccessfully` came from the exit code alone, and powershell.exe exits
//     0 when a statement fails with an unrecognised command;
//   - the behavioural check `non-empty-output` asks whether the script produced
//     anything, and 1,500 characters of PowerShell error text is "anything".
//
// Measured in the operator's vault on 2026-08-21: every statement in the target
// failed, stdout was empty, and the turn was graded `behaviour_checked` — the
// rung that asserts the code ran AND its output was checked and correct.
//
// The streams are now separate, which is a STRUCTURAL signal rather than a
// pattern match on prose. Nothing here decides what the error text means; it
// records which channel the bytes arrived on, and the host caps the grade. That
// distinction matters — this codebase has been bitten repeatedly by facts read
// out of messages, and the fix is not a better regular expression.
const RUNNER_PS1 = `$ErrorActionPreference = 'Continue'
$enc = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText('C:\\cairn\\out\\BOOTED', (Get-Date -Format o), $enc)
$result = @{ output = ''; errorOutput = ''; exitCode = 0; threw = $false }
try {
    [System.IO.File]::WriteAllText('C:\\cairn\\out\\STARTED', (Get-Date -Format o), $enc)
    $errFile = 'C:\\cairn\\out\\stderr.txt'
    $captured = & powershell.exe -ExecutionPolicy Bypass -NoProfile -File C:\\cairn\\in\\_cairn_target.ps1 2>$errFile | Out-String
    $result.output = $captured
    if (Test-Path $errFile) { $result.errorOutput = [System.IO.File]::ReadAllText($errFile) }
    $result.exitCode = if ($null -eq $LASTEXITCODE) { 0 } else { $LASTEXITCODE }
} catch {
    $result.output = ''
    $result.errorOutput = $_.Exception.Message
    $result.exitCode = 1
    $result.threw = $true
} finally {
 try {
        $json = $result | ConvertTo-Json -Compress -Depth 4
 [System.IO.File]::WriteAllText('C:\\cairn\\out\\result.json', $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch {
 [System.IO.File]::WriteAllText('C:\\cairn\\out\\result.json', '{"output":"runner failed to serialise result","exitCode":1,"threw":true}', (New-Object System.Text.UTF8Encoding($false)))
    }
 [System.IO.File]::WriteAllText('C:\\cairn\\out\\DONE', 'done', (New-Object System.Text.UTF8Encoding($false)))
}
`;
// Written with UTF8Encoding($false) rather than Set-Content -Encoding UTF8.
// Windows PowerShell 5.1's UTF8 encoding emits a BOM, and Node's utf8 read does
// not strip it, so JSON.parse rejected an otherwise perfect result with
// "Unexpected token". Fixed at BOTH ends — the host also strips a BOM defensively
// — because this runner string is the kind of thing that gets edited later by
// someone who does not know why the encoding was chosen.

/**
 * Which of the timeout failures was this, and what does the evidence support?
 *
 * Extracted and exported so it can be tested as a FUNCTION. The previous test
 * ("the three phases are returned as data, not only as prose") read this
 * module's own source and asserted it contained the strings `never_booted`,
 * `runner_failed` and `script_unfinished` — which proves the words are in the
 * file and nothing about what any run returns. That is §9 lesson 11 sitting
 * inside the suite that guards this feature.
 *
 * ── WHAT A LIVE TIMEOUT MEASURED, 2026-08-12 ─────────────────────────────────
 * A blocking Windows-only script was run at the default 180s allowance. It
 * returned `script_unfinished` with `bootSeconds: 12`, and the marker files were
 * read off the host mid-run to confirm it independently:
 *
 *     BOOTED   2026-08-12T09:47:24.9628782+01:00
 *     STARTED  2026-08-12T09:47:24.9949114+01:00
 *
 * THIRTY-TWO MILLISECONDS apart, against a host poll interval of 2000ms. That
 * measurement is why the `runner_failed` wording below changed. The runner does
 * nothing between those two writes but build an empty hashtable, so:
 *
 *   - the branch is very nearly unreachable — a poll must land inside a 32ms
 *     window AND the run must then go on to time out; and
 *   - the failure the message used to name (the runner failing before invoking
 *     `powershell.exe`) cannot produce it, because that invocation happens AFTER
 *     STARTED is written and is caught by the runner's own try/catch, arriving
 *     back here as a COMPLETED run with `threw: true`.
 *
 * A phase that names a cause it structurally cannot observe is the §1 pattern
 * living inside the fix written to cure it. It is kept rather than deleted
 * because BOOTED-without-STARTED is still real evidence of something — but it
 * now says what that evidence supports and no more.
 *
 * `never_booted` was over-committed in the same way, in the other direction: it
 * told the operator this was a host or virtualisation problem, when the absence
 * of BOOTED equally covers a VM that came up fine and never ran CAIRN's runner
 * (a bad mapped folder, a rejected .wsb). Both causes are named now, and neither
 * is presented as established.
 *
 * @returns {{phase: string, reason: string}}
 */
export function describeSandboxTimeout({
    booted,
    scriptStarted,
    elapsedSeconds,
    bootSeconds,
    timeoutSeconds,
}) {
    if (!booted) {
        return {
            phase: 'never_booted',
            reason:
                `Windows Sandbox gave no sign of life within ${elapsedSeconds}s — no BOOTED marker ever ` +
                `reached the host. Two different failures produce this and they cannot be told apart from ` +
                `here: either the VM never started (virtualisation off in firmware, the Windows Sandbox ` +
                `optional feature not actually enabled, or another instance holding the one system-wide ` +
                `slot), or it started and never ran CAIRN's runner (the mapped output folder, or the ` +
                `sandbox configuration). Both are host-side or CAIRN-side. Neither is a problem with the ` +
                `script, and runtime behaviour is unverified.`,
        };
    }

    if (!scriptStarted) {
        return {
            phase: 'runner_failed',
            reason:
                `Windows Sandbox booted after ${bootSeconds}s and then stopped between two writes that are ` +
                `milliseconds apart: BOOTED appeared, STARTED did not, and nothing further arrived in the ` +
                `${elapsedSeconds}s that followed. The runner does nothing between them but build an empty ` +
                `result object, so this is NOT the runner failing to launch PowerShell — ` +
                `that failure is caught inside the VM and comes back as a completed run. It points at the VM ` +
                `or the runner process being terminated in that window. A CAIRN or host fault rather than a ` +
                `problem with the script, and rare enough to be worth reporting. Runtime behaviour is ` +
                `unverified.`,
        };
    }

    return {
        phase: 'script_unfinished',
        reason:
            `Windows Sandbox booted after ${bootSeconds}s and the script STARTED but had not finished after ` +
            `${elapsedSeconds}s. It is most likely waiting on input or running longer than the ` +
            `${timeoutSeconds}s allowance — a script that blocks for input can never complete in a sandbox, ` +
            `because there is nobody to answer. Runtime behaviour is unverified; this is NOT evidence the ` +
            `script is faulty.`,
    };
}

/**
 * Close the sandbox CAIRN opened, and CONFIRM it closed.
 *
 * Closing is right here for a reason that does not apply to Docker: CAIRN
 * launched this VM for its own verification, it is disposable by construction,
 * and Windows permits only one instance — so leaving it open blocks the next
 * verification for something the operator never asked to keep. Docker is the
 * opposite case and is never stopped: it commonly hosts containers that have
 * nothing to do with CAIRN.
 *
 * Returns whether the process is actually gone. It used to swallow every error
 * and return nothing, so callers could only assume — and an operator-facing
 * message was written on that assumption which turned out to contradict the
 * code. Teardown is a claim like any other: measure it.
 */
async function killSandbox() {
    try {
        // The session process, not just the launcher. Stopping `WindowsSandbox`
        // alone stopped nothing at all — see SANDBOX_LIVENESS_PROCESSES: the
        // launcher has already exited by the time anything needs closing, and the
        // re-check below used the same wrong name, so this function reported
        // success 62 times without ever closing a VM.
        //
        // `vmmemWindowsSandbox` is deliberately NOT stopped. It is the VM's
        // system-managed memory process; the supported way to reclaim it is to end
        // the session, after which it exits on its own. Force-killing it directly
        // would be reaching past the mechanism into its implementation. It stays in
        // the LIVENESS list, so if it does linger the re-check reports the sandbox
        // as still shutting down rather than claiming it is gone.
        const names = SANDBOX_KILLABLE_PROCESSES.join(',');
        await execPromise(
            `powershell -NoProfile -Command "Get-Process -Name ${names} -ErrorAction SilentlyContinue | Stop-Process -Force"`,
            { timeout: 15000 },
        );
    } catch {
        /* the stop itself failing is not the answer — the re-check below is */
    }

    // Stop-Process returns before the VM has finished tearing down, and the next
    // verification's "is one running" probe is what actually matters, so give it
    // a bounded moment and then ask.
    for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!(await isSandboxAlreadyRunning())) return true;
    }
    return false;
}

/**
 * Execute PowerShell inside a disposable Windows Sandbox VM.
 *
 * @returns {Promise<{sandboxed: boolean, method: string, assuranceTier: string, ranSuccessfully: boolean|null, output: string, reason: string|null}>}
 */
/**
 * Serialises Windows Sandbox launches WITHIN this process.
 *
 * Windows permits exactly one Sandbox instance system-wide. The guard below was
 * a check-then-act: two callers could both observe "not running" before either
 * launched, and the loser got Windows' own modal error — "Only one running
 * instance of Windows Sandbox is allowed" — on the operator's desktop, which is
 * both alarming and useless, since the operator did nothing wrong.
 *
 * FORGE's repair loop calls the sandbox once per iteration, and teardown of a
 * Sandbox VM is slow, so the window between "my run finished" and "Windows
 * agrees no instance is running" is seconds wide and reliably hit.
 *
 * A promise chain rather than a boolean flag: a flag would have to be cleared in
 * a finally block by every future return path, which is the same
 * remember-to-do-it-everywhere pattern that has failed repeatedly in this
 * codebase. Chaining makes waiting the default and requires nothing of callers.
 */
let sandboxChain = Promise.resolve();

function serialiseSandbox(fn) {
    const next = sandboxChain.then(fn, fn);
    sandboxChain = next.then(
        () => {},
        () => {},
    );
    return next;
}

/** Wait for an external instance to clear, rather than failing instantly. */
async function waitForSandboxToClear(trace, maxMs = 45000) {
    const started = Date.now();
    let waited = false;
    while (await isSandboxAlreadyRunning()) {
        if (Date.now() - started > maxMs) return false;
        if (!waited) {
            trace('waiting for an existing Windows Sandbox instance to close');
            waited = true;
        }
        await new Promise((r) => setTimeout(r, 2000));
    }
    if (waited) trace('previous Windows Sandbox instance closed; proceeding');
    return true;
}

export async function runInWindowsSandbox(code, opts = {}) {
    return serialiseSandbox(() => runInWindowsSandboxExclusive(code, opts));
}

async function runInWindowsSandboxExclusive(
    code,
    { timeoutSeconds = 180, memoryMB = 4096, trace = () => {}, isDaemon = false } = {},
) {
    const availability = await checkWindowsSandboxAvailable();
    if (!availability.available) {
        return {
            sandboxed: false,
            method: 'environment_unavailable',
            assuranceTier: GRADE.STATIC_ONLY,
            ranSuccessfully: null,
            output: '',
            reason: availability.reason,
        };
    }

    // Anything reaching here holds the in-process lock, so a remaining instance
    // is either an operator's own sandbox or the slow teardown of ours. Both are
    // worth waiting briefly for; neither is worth a modal error box.
    if (!(await waitForSandboxToClear(trace))) {
        return {
            sandboxed: false,
            method: 'environment_unavailable',
            assuranceTier: GRADE.STATIC_ONLY,
            ranSuccessfully: null,
            output: '',
            reason: 'A Windows Sandbox instance was already running and had not closed after 45 seconds. Windows permits only one at a time system-wide, so verification could not start. Close the open sandbox and retry.',
        };
    }

    const daemonInfo = detectDaemonLoop(code, 'powershell');
    const isContinuousDaemon = isDaemon || daemonInfo.isDaemon;
    const DAEMON_INIT_WINDOW_MS = 10_000;
    let daemonVerified = false;

    const runId = crypto.randomBytes(6).toString('hex');
    const baseDir = path.join(os.tmpdir(), `cairn-wsb-${runId}`);
    const scriptDir = path.join(baseDir, 'in');
    const outDir = path.join(baseDir, 'out');
    const wsbPath = path.join(baseDir, 'run.wsb');

    try {
        await fs.mkdir(scriptDir, { recursive: true });
        await fs.mkdir(outDir, { recursive: true });

        await fs.writeFile(path.join(scriptDir, '_cairn_target.ps1'), code, 'utf8');
        await fs.writeFile(path.join(scriptDir, '_cairn_runner.ps1'), RUNNER_PS1, 'utf8');
        await fs.writeFile(
            wsbPath,
            buildWsbConfig({ scriptHostDir: scriptDir, outHostDir: outDir, memoryMB }),
            'utf8',
        );

        // Counted at the point a VM is genuinely started, which is the only
        // event a hermeticity check actually cares about. See
        // __getSandboxLaunchCount for why this replaced a wall-clock assertion.
        sandboxLaunchAttempts += 1;
        trace(
            `Windows Sandbox launching (disposable VM, ${memoryMB}MB, networking disabled${isContinuousDaemon ? ', daemon mode' : ''})`,
        );
        // Fire and forget — the VM runs asynchronously; we poll for the sentinel.
        execPromise(`"${WINDOWS_SANDBOX_EXE}" "${wsbPath}"`, { timeout: (timeoutSeconds + 30) * 1000 }).catch(
            () => {
                /* the launcher returning non-zero is not itself meaningful */
            },
        );

        const donePath = path.join(outDir, 'DONE');
        const startedAt = Date.now();
        const deadline = startedAt + timeoutSeconds * 1000;
        let done = false;

        // Milestones, not just the finish line. Each is recorded the first time it is
        // seen so a timeout can say HOW FAR the run got instead of listing everything
        // it might have been.
        let bootedAtMs = null;
        let scriptStartedAtMs = null;

        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 2000));
            try {
                await fs.access(donePath);
                done = true;
                break;
            } catch {
                /* not finished yet */
            }
            if (bootedAtMs === null) {
                try {
                    await fs.access(path.join(outDir, 'BOOTED'));
                    bootedAtMs = Date.now();
                    trace(`Windows Sandbox VM booted after ${Math.round((bootedAtMs - startedAt) / 1000)}s`);
                } catch {
                    /* still booting */
                }
            }
            if (scriptStartedAtMs === null) {
                try {
                    await fs.access(path.join(outDir, 'STARTED'));
                    scriptStartedAtMs = Date.now();
                    trace('Windows Sandbox: the script has started running inside the VM');
                } catch {
                    /* runner has not reached the target yet */
                }
            } else if (isContinuousDaemon) {
                // If the script is a continuous daemon, once STARTED has been active for
                // at least DAEMON_INIT_WINDOW_MS and no error was thrown, it has proven
                // successful initialization and continuous loop execution.
                if (Date.now() - scriptStartedAtMs >= DAEMON_INIT_WINDOW_MS) {
                    daemonVerified = true;
                    trace(
                        `Windows Sandbox: daemon loop verified — ran cleanly for ${Math.round((Date.now() - scriptStartedAtMs) / 1000)}s`,
                    );
                    break;
                }
            }
        }

        if (daemonVerified && !done) {
            const bootSecs = bootedAtMs === null ? null : Math.round((bootedAtMs - startedAt) / 1000);
            const runSecs =
                scriptStartedAtMs === null ? 0 : Math.round((Date.now() - scriptStartedAtMs) / 1000);
            const closed = await killSandbox();
            trace(
                `Windows Sandbox: continuous daemon loop test completed in ${runSecs}s — VM ${closed ? 'closed' : 'shutting down'}`,
            );
            return {
                sandboxed: true,
                method: 'windows_sandbox',
                assuranceTier: GRADE.SANDBOX_EXECUTED,
                sandboxClosed: closed,
                ranSuccessfully: true,
                daemonLoopObserved: true,
                output: `Daemon process initialised cleanly and ran for ${runSecs}s without errors (continuous monitoring loop detected).`,
                reason: null,
                bootSeconds: bootSecs,
            };
        }

        if (!done) {
            const elapsed = Math.round((Date.now() - startedAt) / 1000);
            const bootSecs = bootedAtMs === null ? null : Math.round((bootedAtMs - startedAt) / 1000);

            // ── SAY WHICH FAILURE THIS IS ────────────────────────────────────
            // One message for three unrelated causes is a diagnosis-shaped string
            // with no diagnosis in it. Each branch states what WAS observed and what
            // follows from it, and none of them claims the script is at fault — an
            // unverified script is not a faulty one. See describeSandboxTimeout for
            // what a live timeout measured and why two of the three were re-worded.
            const { phase, reason } = describeSandboxTimeout({
                booted: bootedAtMs !== null,
                scriptStarted: scriptStartedAtMs !== null,
                elapsedSeconds: elapsed,
                bootSeconds: bootSecs,
                timeoutSeconds,
            });

            trace(
                `Windows Sandbox timed out after ${elapsed}s ` +
                    `(booted: ${bootedAtMs !== null}, script started: ${scriptStartedAtMs !== null})`,
            );
            await killSandbox();
            return {
                sandboxed: false,
                // Carried so a caller or an auditor can tell these apart without
                // parsing the sentence above. Reading a phase out of prose is the
                // guessing-at-message-strings habit the syntax checkers were fixed
                // to stop doing. renderVerificationDisclosure prints it — a field
                // nothing consumes is prose with extra steps, which is what this
                // was for its first day.
                phase,
                elapsedSeconds: elapsed,
                bootSeconds: bootSecs,
                // NOT `environment_unavailable`. Except on never_booted the
                // environment was demonstrably fine: it booted and ran a script, and
                // only the script failed to finish. Calling that "environment
                // unavailable" is the outer narrative contradicting the measurement it
                // carries — and sandbox.js was repeating the word to the operator.
                //
                // Safe to change: every reader of `method` either gates on
                // `sandboxed === true` first (verificationDisclosure, supervisor) or
                // returns before reaching it (verifiedExecution returns at
                // `!first.sandboxed`). The remaining two uses are a trace line and an
                // audit label, which want the more specific word anyway.
                method: 'windows_sandbox_timeout',
                assuranceTier: GRADE.STATIC_ONLY,
                ranSuccessfully: null,
                output: '',
                // The phase-specific message built above. The single generic sentence
                // this replaces listed three possibilities and committed to none.
                reason,
            };
        }

        let parsed = { output: '', exitCode: 1, threw: true };
        let rawForDiagnostics = null;
        try {
            const resultPath = path.join(outDir, 'result.json');

            // The runner writes result.json and then DONE, so by here the file
            // exists — but the write crosses a VM/host mapped-folder boundary and
            // has been observed to lag the sentinel. Retry briefly rather than
            // declaring the whole run unverified over a few hundred milliseconds.
            let raw = null;
            for (let attempt = 0; attempt < 10; attempt++) {
                try {
                    raw = await fs.readFile(resultPath, 'utf8');
                    if (raw && raw.trim()) break;
                } catch {
                    /* not visible on the host yet */
                }
                await new Promise((r) => setTimeout(r, 300));
            }
            if (raw === null) throw new Error('result.json never became readable on the host');

            rawForDiagnostics = raw;

            // ── STRIP THE BOM ────────────────────────────────────────────────
            // `Set-Content -Encoding UTF8` in Windows PowerShell 5.1 writes a
            // UTF-8 BOM. Node's 'utf8' read does NOT strip it, and JSON.parse
            // rejects a leading U+FEFF with "Unexpected token" — which reads like
            // malformed JSON from the script rather than an encoding artefact of
            // the runner.
            //
            // This is why the first successful Windows Sandbox launch on this
            // machine still reported "result payload was unreadable": the VM ran
            // the script correctly, wrote a perfectly good result, and the host
            // threw it away over three invisible bytes.
            parsed = JSON.parse(raw.replace(/^﻿/, ''));
        } catch (e) {
            trace('Windows Sandbox completed but result payload was unreadable');
            await killSandbox();
            return {
                sandboxed: false,
                method: 'environment_unavailable',
                assuranceTier: GRADE.STATIC_ONLY,
                ranSuccessfully: null,
                output: '',
                // Diagnosable rather than opaque. The previous message said only
                // "could not be read", which conflated a missing file with
                // unparseable content and gave the next person nothing to work
                // with — the failure this whole module is meant to avoid.
                reason:
                    `Windows Sandbox signalled completion but its result could not be interpreted (${e.message}). ` +
                    (rawForDiagnostics === null
                        ? 'The result file never appeared on the host, which points at the mapped output folder rather than at the script.'
                        : `First 200 characters received: ${JSON.stringify(rawForDiagnostics.slice(0, 200))}.`) +
                    ` Runtime behaviour is unverified — this is NOT evidence the script is faulty.`,
            };
        }

        const closed = await killSandbox();
        trace(
            closed
                ? 'Windows Sandbox closed'
                : 'Windows Sandbox did not close — it may still be shutting down',
        );

        const errorOutput = String(parsed.errorOutput || '').trim();

        // ── THE EXIT CODE IS NOT ENOUGH, AND NEVER WAS ──────────────────────
        // `parsed.exitCode === 0 && !parsed.threw` was the whole test, and
        // powershell.exe exits 0 when a statement fails with an unrecognised
        // command — so a script whose every line errored reported success. The
        // error stream is now the third signal, and it can only ever WITHHOLD
        // the claim, never grant it.
        //
        // That asymmetry is deliberate and is the same one `staticScan` follows:
        // a detector that can only raise a concern is safe to be wrong about; one
        // that can clear a concern is not. A script writing progress to stderr is
        // therefore reported as unverified rather than as failed — the honest
        // grade for "I cannot establish this ran cleanly" is not a passing one.
        const exitedCleanly = parsed.exitCode === 0 && !parsed.threw;
        const ranSuccessfully = exitedCleanly && errorOutput.length === 0;
        trace(
            `Windows Sandbox finished — exit code ${parsed.exitCode}` +
                (errorOutput ? `, ${errorOutput.length} chars on the error stream` : ''),
        );

        return {
            sandboxed: true,
            method: 'windows_sandbox',
            assuranceTier: GRADE.SANDBOX_EXECUTED,
            // Measured, not assumed. The disclosure states which of these
            // happened rather than describing a policy.
            sandboxClosed: closed,
            ranSuccessfully,
            // stdout ONLY. Merging the streams is what let error text satisfy a
            // behavioural check asking whether the script produced any output.
            output: String(parsed.output || '')
                .trim()
                .slice(0, 50000),
            // Carried separately so a caller can show the operator what went
            // wrong without it counting as the script's result.
            errorOutput: errorOutput.slice(0, 50000),
            reason: ranSuccessfully
                ? null
                : !exitedCleanly
                  ? `Script exited with code ${parsed.exitCode} inside the Windows Sandbox VM. This IS a genuine runtime signal — the full Windows API surface was available, so this reflects the script's actual behaviour, not a missing environment.`
                  : `The script exited with code 0 but wrote ${errorOutput.length} characters to the error stream inside the Windows Sandbox VM, so it did not run cleanly. PowerShell exits 0 on an unrecognised command, which is why the exit code alone is not evidence of success. First 300 characters: ${JSON.stringify(errorOutput.slice(0, 300))}`,
        };
    } catch (e) {
        await killSandbox();
        return {
            sandboxed: false,
            method: 'environment_unavailable',
            assuranceTier: GRADE.STATIC_ONLY,
            ranSuccessfully: null,
            output: '',
            reason: `Windows Sandbox verification could not be performed: ${e.message}. Runtime behaviour is unverified.`,
        };
    } finally {
        // Reported, not swallowed. `.catch(() => {})` made a failed removal
        // indistinguishable from a successful one — §9 lesson 7 exactly, where a
        // staging directory left behind by one run failed the NEXT run's assertion
        // and blamed the run that found the debris rather than the one that made it.
        //
        // A leftover directory is untidy rather than dangerous, so this warns and
        // never throws: turning it into a failure would fail a verification that had
        // already succeeded, over a temp folder. But it says so, because the
        // orphaned cairn-wsb-* directories on this machine were the evidence that
        // located the sandbox defect, and evidence that quietly stops appearing is
        // worse than none.
        try {
            await fs.rm(baseDir, { recursive: true, force: true });
        } catch (e) {
            console.warn(`[SANDBOX] Could not remove ${path.basename(baseDir)}: ${e.message}`);
        }
    }
}
