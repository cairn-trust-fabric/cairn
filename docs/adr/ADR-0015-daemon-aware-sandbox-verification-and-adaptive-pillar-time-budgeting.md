# ADR-0015: Daemon-Aware Sandbox Verification, Adaptive Pillar Time Budgeting, and Multi-Phase Compound Intent

## Status

Accepted (2026-08-14).

## Context

Operator interaction with CAIRN Trust Fabric on continuous automation tasks (e.g. *"create and execute a script that will monitor my download folder and notify me when anything new downloads"*) revealed three systemic friction points across **CRUCIBLE**, **FORGE**, **PATH**, and **ATLAS**:

1. **Continuous Monitoring Loops in Synchronous Sandboxes:**
   When FORGE generated a PowerShell or Python script with an infinite event loop (`while ($true) { Start-Sleep -Seconds 300 ... }` or `FileSystemWatcher`), CRUCIBLE launched Windows Sandbox. Because the script never exits, the host waited the full default timeout allowance (`180s`), killed the VM, and returned `phase: 'script_unfinished'`. This downgraded the assurance tier to `static_only` and wasted over 3 minutes of clock time on a script that was behaving as designed.

2. **Hardware-Constrained Model Latency & Rigid Turn Loops:**
   On local fleets running consumer CPU or low-VRAM GPU inference (e.g. Ollama 8B/14B models), token generation velocity drops to 10–20 tokens/sec. A fixed integer turn limit (`MAX_TURNS = 8`) without wall-clock budgeting allowed multi-turn ReAct loops in ATLAS or FORGE to hang for minutes before hitting turn exhaustion and forcing an abrupt fallback synthesis pass.

3. **Compound Intent Execution Truncation ("Create AND Execute"):**
   When a user asked to "create and execute a monitor", PATH's routing self-correction correctly re-routed `run_daemon_script` $\rightarrow$ `save_script` so the script would be verified and stored in the Automation Vault before running. However, once `save_script` completed, the turn ended. The second phase (starting the background daemon or schedule) was never dispatched, leaving `schedulingStillRequired: true` unfulfilled.

4. **Sampler vs. Daemon Architectural Ambiguity in Prompts:**
   The prompt in `buildLocalSystemPrompt` previously instructed the model to add `while ($true) { Start-Sleep 1 }` unconditionally for monitors, failing to distinguish between:
   - **Periodic Samplers (Scheduled via Cron):** Must check once, dispatch alerts if needed, and exit `0`.
   - **Continuous Daemons (Run via `run_daemon_script`):** Must stay resident as an event loop.

---

## Decision

### 1. Static Daemon Loop Detection & Short-Circuited Sandbox Initialization
- Added `detectDaemonLoop(code, language)` in `src/utils/windowsSandbox.js` and re-exported in `src/utils/sandbox.js`.
- Inspects code for infinite patterns (`while ($true)`, `do...while`, `Start-Sleep`, `FileSystemWatcher`, `while True:`, `setInterval`).
- In Windows Sandbox, when a continuous daemon is detected, the runner waits for a **10-second initialization test window** post-`STARTED`. If the script initializes and runs cleanly without throwing uncaught exceptions, the VM is cleanly shut down and awarded `GRADE.SANDBOX_EXECUTED` with `daemonLoopObserved: true`.
- In Docker containers, daemon scripts that reach the timeout without standard error are certified as successful daemon initializations.
- **Turnaround time reduced from 181s to $\sim$24s.**

### 2. Adaptive Wall-Clock Time Budgeting for Specialist Pillars
- Introduced `PILLAR_TIME_BUDGET_MS` (default 90,000ms, configurable via `TUNABLES.PILLAR_TIME_BUDGET_MS`) in `src/agents/agentRunner.js`.
- Emitted live progress telemetry over WebSocket:
  `Turn 2/8 — thinking... (Elapsed: 24s / Budget: 90s)`
- When elapsed time exceeds the budget, the agent exits with `trace.exit = 'time_budget_exhausted'`, emits a notification, and performs a graceful synthesis pass with captured observations.
- In `src/forge/verifier.js`, added `MAX_VERIFY_BUDGET_MS` (75s) to guard against multi-pass repair latency on constrained local hardware.

### 3. Multi-Phase Compound Intent Execution Pipeline
- In `src/orchestrator/index.js`, `#selfCorrectRouting` records `routingPlan.__followUpAction = original`.
- After `save_script` verifies and stores the script with an authoritative `savedAs` filename, PATH automatically invokes the follow-up tool (`run_daemon_script` or `schedule_task`).
- Tool outputs are merged, enabling the synthesiser and outcome assertions to confirm both the saved script and the running background daemon in a single turn.

### 4. Code Generation Discipline & Slug Refinement
- Clarified `buildLocalSystemPrompt`: scheduled cron tasks must be single-pass samplers; background daemons must be event loops.
- Expanded stopwords in `deriveScriptNameFromRequest` to filter auxiliary verbs (`will`, `would`, `can`, `could`, `should`, `when`, `then`, `anything`), preventing awkward script slugs like `will_monitor_...`.

---

## Consequences & Invariants

- **Assurance Vocabulary Integrity:** No new assurance rungs are introduced. Continuous daemons earn `sandbox_executed` with explicit disclosure in output and logs (`daemonLoopObserved: true`), adhering strictly to ADR-0006 and ADR-0008.
- **Test Hermeticity:** 64 test suites and 945 tests pass cleanly in `npm test`.
- **Packaging Integrity:** Confirmed via `npm run build:win`.
