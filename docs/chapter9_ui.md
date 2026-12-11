# Chapter 9: User Interface & Experience Architecture

## 9.1 Desktop App & Web Architecture

**CAIRN Trust Fabric** provides a dual-interface architecture: an Electron desktop application ([src/desktop/main.js](../src/desktop/main.js)) and a web application interface (`public/index.html`).

```
Electron Desktop Main (src/desktop/main.js)
                 │
                 ▼
Express HTTP Server & WebSocket Broadcaster (src/api/server.js:3000)
                 │
                 ├── Real-Time Event Stream (broadcastMsg)
                 └── HTML / Component Views (public/index.html, public/components/)
```

---

## 9.2 Design System & Iconography Standards

CAIRN adheres to enterprise design aesthetics:

- **Typography & Color Palette**: Built on IBM Carbon Design tokens, featuring dark-mode styling, sleek glassmorphism panels, and modern sans-serif typography.
- **Vector Iconography Discipline (`AGENTS.md` Rule)**:
  - **No raw emojis** are permitted in the user interface, markdown artifacts, or agent responses.
  - All icons are rendered via IBM Carbon vector icons or FontAwesome vector elements (`<i class="fas fa-..."></i>`).
- **Response Normalization**: All model outputs pass through `normaliseResponse()` ([src/utils/responseStyle.js](../src/utils/responseStyle.js)) to strip extraneous emojis and format clean GitHub Markdown tables and headers.

---

## 9.3 Core Interface Panels

### 1. Live Agent Stream & Telemetry Panel
- **Real-Time WebSockets**: Streams live execution events, ReAct agent thoughts, tool invocation parameters, and sandbox output tracebacks (`broadcastMsg`).
- **Trace Context**: Displays session `traceId` linking all 7 pillar audit evaluations visually.

### 2. Fleet & Model Overrides Panel
- **Hardware Profile Card**: Displays effective host RAM, VRAM, and CPU core counts.
- **Pillar Role Assignments**: Allows operators to view and override model allocations for the 7 Enterprise Pillars (`cairn`, `path`, `beacon`, `compass`, `atlas`, `forge`, `crucible`).
- **Benchmark Trigger**: Provides a manual "Run Capability Benchmark" button to trigger `runFleetHarness`.

### 3. Settings & License Management Panel (`public/licensing.html`)
- **Status & Entitlements**: Displays active license edition (`community`, `developer`, `professional`, `enterprise`, `sovereign`, `oem`), seat count, and expiry dates.
- **Offline License Installation**: Allows operators to drag-and-drop or paste `licence.json` tokens for instant Ed25519 offline activation.
- **Machine Fingerprint Display**: Generates and displays the SHA-256 host fingerprint for node-locked enterprise deployments.

### 4. Interactive Approval Dialogs
- When an agent invokes a tool requiring human authorization (e.g. `execute_command` with non-whitelisted arguments or `SELF_GATED_TOOLS`), the UI pauses the agent loop and pops an interactive modal requesting operator approval or rejection.
