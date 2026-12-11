# Chapter 6: Background Daemons, Scheduling & Proactive Events

## 6.1 Background Daemon Manager (`src/daemon/manager.js`)

CAIRN Trust Fabric features a dedicated **Daemon Manager** allowing background scripts (PowerShell, Node.js, Python) to run continuously on the host workstation.

```
run_daemon_script (Tool Call)
          │
          ▼
src/daemon/manager.js ──► Spawns Background Process (node / powershell.exe)
          │
          ├── Output Buffering (MAX_OUTPUT_LINES = 500)
          ├── Reboot Persistence (vault/daemons.json)
          └── WebSocket Progress Stream (setDaemonBroadcaster)
          │
          ▼
get_daemon_output (Retrieves stdout/stderr trace)
```

### Key Capabilities
1. **Reboot Persistence (`vault/daemons.json`)**: When starting a daemon with `persist: true`, the script path and argument signature are written to `vault/daemons.json`. CAIRN automatically restores all persistent daemons on system startup (`initPersistentDaemons()`).
2. **Output Log Buffering (`MAX_OUTPUT_LINES = 500`)**: Daemon stdout and stderr streams are buffered into memory records. Even if a background script exits, its output is retained in `finishedDaemons` so agents can inspect what happened via `get_daemon_output`.
3. **Dedicated Output Inspection (`get_daemon_output`)**: `run_daemon_script` returns process registration details, while `get_daemon_output` fetches actual stdout/stderr text. Agents are strictly instructed to read daemon output before describing script results.

---

## 6.2 Cron Task Scheduler (`tools/scheduler.js`)

For recurring tasks that should run periodically rather than looping continuously, CAIRN provides a **Cron Task Scheduler**:

- **`schedule_task`**: Schedules a vault script to run on a standard 5-field cron expression (e.g. `0 8 * * *` for daily at 8am, `*/30 * * * *` for every 30 minutes).
- **`list_schedules`**: Lists all currently active cron tasks.
- **`remove_schedule`**: Cancels and permanently removes a cron schedule.
- **Persistence**: All schedules persist across application restarts in `vault/schedules.json`.

---

## 6.3 Proactive Event Bus (`src/daemon/proactive.js`)

CAIRN includes an autonomous **Proactive Event Bus**:

- **`post_event`**: Publishes proactive events (e.g. `disk_alert`, `memory_alert`, `task_completed`) to the event bus.
- **Autonomous Handlers**: Event listeners trigger automated desktop notifications (`desktop_notify`), spoken audio alerts (`voice_alert`), or email dispatches (`email_send`) when threshold events occur.
- **Interest Tracker (`scripts/interest_tracker.js`)**: Runs background web monitoring for user-defined topics of interest and compiles automated digest updates.
