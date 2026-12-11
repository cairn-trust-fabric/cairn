# ADR-0004: Dynamic Hardware Assessment & Weekly Model Fleet Assessor

## Status
Accepted

## Context
Commercial AI platforms must provide accurate hardware sizing and optimal model allocation without relying on hardcoded static strings (e.g. `'llama3.1:8b'`) that may be obsolete or uninstalled. 

On first install and system boot, model capabilities and hardware constraints must be probed deterministically, and the platform must proactively adapt as new open-weight models are released.

## Decision

### 1. Deterministic Hardware Assessment & Ollama Probing
- On system initialization, `getHardwareProfile()` measures physical RAM, VRAM, CPU architecture, and unified memory bounds.
- System hardware is classified into Tiers: `S+` (>=128GB), `S` (>=64GB), `A` (>=32GB), `B` (>=16GB), `C` (<16GB).
- `probeOllamaModels()` polls `${OLLAMA_URL}/api/tags` and `ollama show` to construct the active `MODEL_REGISTRY` with context windows, tool support, and size parameters.
- Static model fallback strings are strictly prohibited across the codebase. Dropdowns and UI components reflect dynamic loading states (`"Probing Hardware & Fleet..."`) on boot.

### 2. Proactive Weekly Model Fleet Assessor (`src/fleet/fleetAssessor.js`)
- A background assessor job runs at least weekly (and on manual trigger).
- It measures live empirical metrics for every installed model: Tokens-Per-Second (TPS), VRAM footprint, context utilization, and capability pass-rates.
- It queries latest benchmark leaderboards via the Cloud Librarian adapter.
- If newer or higher-performing models exist for any pillar (`CAIRN`, `PATH`, `BEACON`, `COMPASS`, `ATLAS`, `FORGE`), it proactively initiates a user conversation:
  > *"Hey Alex, I'm going to assess the latest models for usage against our 6 pillars... Here is the empirical data (TPS, memory footprint, capability delta) so you can decide if we should update."*

### 3. VRAM Budgeting & Sequential JIT Warmth Lifecycle
- **VRAM Budget Cap:** Pre-warmed VRAM allocation is strictly capped at `75%` of total system memory (`EFFECTIVE_VRAM_BUDGET`).
- **Prevention of CPU Layer Offloading:** Loading multiple large 14B+ models simultaneously (e.g. 14B + 14B) forces Ollama to offload layers to CPU RAM, dropping generation speed from 40 TPS to 3 TPS.
- **JIT Hot-Swapping:** Heavy 14B/32B models that exceed the active pre-warm budget are kept in a Just-In-Time (JIT) warm state (`keep_alive: "10m"`). Unused models are dynamically unloaded prior to JIT execution to ensure 100% GPU VRAM execution without PCIe thrashing.

## Consequences

### Pros
- **Hardware Sizing Accuracy:** Prevents VRAM thrashing and Out-Of-Memory (OOM) GPU crashes.
- **Always Modern Fleet:** Proactively alerts users to state-of-the-art open-weight model releases without manual tracking.
- **Zero Splash Screen Deception:** UI accurate from first boot.

### Cons
- **Background API Usage:** Proactive model checking requires periodic Cloud Librarian queries (when configured).
