# Verification readiness — what runs, what cannot, and how to check

**Written 2026-08-13**, after the operator asked for a guarantee that the sandboxes
always run when required. This file exists because that guarantee has two halves: the
part CAIRN can now make structural, and the part that depends on the machine and can only
be *measured and disclosed*. Conflating them would be the §1 pattern applied to a promise.

Read `docs/HANDOVER.md` §4 first for why any of this is shaped the way it is.

---

## 1. What is now guaranteed by construction

These hold regardless of the machine, because they are decisions in code rather than
capabilities of the host.

| Guarantee | Where |
| --- | --- |
| PowerShell **never** goes to a Linux container when Windows Sandbox is available | `chooseSandboxForPowerShell` |
| A container runtime that is installed but stopped is **started automatically** before verification gives up | `ensureContainerRuntime` |
| A script CAIRN cannot verify is graded `static_only` and says so — never a grade it did not earn | ADR-0006, `assuranceGrades.js` |
| A daemon is never started against a script that is not in the vault | `startDaemon` |
| A daemon registration whose script is gone is pruned at launch, and the prune is announced | `initPersistentDaemons` |
| Deleting a vault script stops its daemon, removes its registration and prunes its metadata | `POST /api/scripts/delete` |
| A request for ongoing monitoring registers the daemon to survive a restart | `resolvePersistence` |
| An answer naming a file that does not exist is reconciled against the file that does | `filenameReconciliation.js` |
| CAIRN's own syntax harness cannot be saved as an operator script | `describeOwnMachinery` |

## 2. What cannot be guaranteed, and why

**Windows Sandbox** needs a Pro/Enterprise/Education edition, the
`Containers-DisposableClientVM` optional feature enabled, and virtualisation on in
firmware. Enabling the feature requires a reboot. CAIRN reads all three and reports them;
it cannot turn them on.

**Docker** can be absent, or present and unable to start. CAIRN will try for up to 90
seconds and then report that it tried. It **never stops Docker** — that is a settled
operator decision (handover §10), because Docker commonly hosts containers unrelated to
CAIRN.

**Sandbox images are never pulled silently.** `--pull=never` is passed deliberately:
downloading hundreds of megabytes during an operation described to the operator as local
would break the promise the check is making. A missing image is disclosed with the exact
`docker pull` to run.

The honest statement is therefore: **when a sandbox can run, it will; when it cannot, the
grade says so and names which door is shut.** Anything stronger would be a claim about a
machine rather than about CAIRN.

---

## 3. Readiness on this machine — measured 2026-08-13

| Capability | State | Evidence |
| --- | --- | --- |
| Windows edition | Pro | `checkWindowsSandboxAvailable()` |
| Windows Sandbox feature | **enabled** | `Containers-DisposableClientVM` InstallState 1 |
| `WindowsSandbox.exe` | present | `%windir%\System32` |
| Windows Sandbox round trip | **working** | booted 8s, exit 0, `sandbox_executed` |
| Docker daemon | **running**, 29.7.2 | `docker info` |
| `python:3.12-alpine` | **NOT PULLED** | `docker images` empty |
| `node:20-alpine` | **NOT PULLED** | `docker images` empty |
| `mcr.microsoft.com/powershell:latest` | **NOT PULLED** | `docker images` empty |

**PowerShell is fully covered — it goes to Windows Sandbox and does not need any image.**
Python and JavaScript will report `static_only` until their images exist locally. That is
correct behaviour, not a fault, but it means a Python test today measures the disclosure
rather than the sandbox.

To close it, once:

```bash
docker pull python:3.12-alpine && docker pull node:20-alpine
```

Roughly 60 MB and 45 MB. Do this before testing Python or JavaScript verification, or
expect `static_only` and read the reason.

---

## 4. Live checks to run, in order

Each states what to look for and what a failure looks like, so a wrong result is
recognisable rather than merely disappointing.

### R1 — PowerShell reaches a real VM

> create and execute a PowerShell script that lists the five largest files in my
> Downloads folder

**Expect:** `Assurance grade: sandbox_executed`, `Execution: ran in a disposable Windows
Sandbox VM`, and captured output. A Windows Sandbox window appears and closes itself.

**Failure shapes:** any mention of Docker (routing regression); `static_only` while §3
says the feature is enabled (availability probe regression); the VM staying open after
the answer (`killSandbox` regression).

### R2 — The script that broke it

> create and execute a script that will monitor my download folder and notify me when
> anything new downloads

This is the exact request from 2026-08-13. **Expect:** a script saved under a name the
answer also uses; `sandbox_executed`; a daemon or schedule established; and if a daemon,
the outcome line saying it is **registered to restart when CAIRN does**.

**Failure shapes:** the answer naming one file and the verification block naming another
without a reconciliation block between them; `Persist across restarts: false`; a daemon
reported as running that the Active Daemons panel shows exited.

Note the script may pop a message box inside the VM. A blocking dialog cannot complete, so
a `script_unfinished` timeout here is a property of the script, not of the sandbox — the
disclosure will say which.

### R3 — Docker starts itself

Stop Docker Desktop, then:

> write and run a Python script that prints the first 20 Fibonacci numbers

**Expect:** the trace shows CAIRN attempting to start Docker, and either a real grade with
`Environment: Docker was started by CAIRN for this run`, or an honest
`Docker could not be made available` — **not** the old "ask CAIRN to make the sandbox
ready", which now describes something already attempted.

**Requires the image from §3.** Without it you will get the image-missing disclosure
instead, which is a different (correct) message.

### R4 — Daemon persistence survives a restart

After R2 establishes a daemon, close CAIRN and reopen it. **Expect:** the log line
`Restored persistent daemon: <name> (PID …)` — with a PID, which is the part that proves
it was awaited rather than assumed — and the daemon visible in Active Daemons.

**Failure shape:** `Restored persistent daemon:` with no PID, or a daemon appearing as
exited immediately afterwards.

### R5 — Deleting a script cleans up after itself

Delete the R2 script from the Automation Vault panel, then restart CAIRN. **Expect:** no
mention of it at startup at all.

**Failure shape:** `[DAEMON EXITED]` naming a script the vault no longer contains. That is
the ghost, and it is the thing this whole session was about.

### R6 — The vault panel

Open the Automation Vault with at least six scripts present. **Expect:** every Delete
button on the bottom-right of its card, all on one baseline per row; long names wrapping
inside their card; no text under a button.

---

## 5. What to capture when something fails

The verification block and the outcome assertion are machine-rendered and are the useful
part — more so than the prose above them, which is a model's account. Copy the whole
answer including both blocks, plus the `[TRUST] CRUCIBLE ->` lines from the terminal,
which trace the routing decision and name the sandbox that was chosen and why.
