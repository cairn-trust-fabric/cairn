# Chapter 4: Fleet Management & Model Assessment

## 4.1 Fleet Architecture Overview

The **Model Fleet Engine** ([src/fleet/index.js](../src/fleet/index.js)) manages local Ollama models and allocates them to the **7 Enterprise Pillars** based on empirical benchmark performance and host hardware constraints.

```
Installed Ollama Models (REST API:11434)
                    │
                    ▼
runFleetHarness (src/fleet/harness.js)
  ├── 1. Speed Probe (1-Word TPS Benchmark)
  ├── 2. Core Correctness Suite (Domain Pass-Rates)
  └── 3. Hermetic Tool Mocking (0ms Network Latency)
                    │
                    ▼
Incremental Merge ──► vault/fleet_config.json
                    │
                    ▼
getBestModelForCapability() Allocation
  ├── CAIRN:    Sub-30ms policy gatekeeper (e.g. llama3.2:1b)
  ├── PATH:     Workflow router (e.g. qwen2.5-coder:14b)
  ├── BEACON:   Conversational awareness (e.g. gemma2:9b)
  ├── COMPASS:  Governance CoT reasoning (e.g. deepseek-r1:8b)
  ├── ATLAS:    Vector embedding engine (nomic-embed-text)
  ├── FORGE:    Autonomous coder (e.g. qwen2.5-coder:14b/32b)
  └── CRUCIBLE: Sandbox runtime defect repair (e.g. qwen2.5-coder:14b/32b)
```

---

## 4.2 The Canonical Evaluation Harness (`src/fleet/harness.js`)

All model capability evaluation logic is centralized in `runFleetHarness()`. There is deliberately no second benchmark implementation in the codebase.

### Four Core Design Rules
1. **Unified Speed + Correctness Evaluation**: Every benchmark run measures both Speed (tokens per second via `SPEED_PROBE` prompt `"Respond with exactly one word: ACKNOWLEDGE."`) and Correctness (domain task pass-rates in `tests/suites/core_benchmarks.json`).
2. **Incremental Merge (Rule 2)**: Benchmark results are merged per model into `vault/fleet_config.json`. Running the harness never overwrites or destroys historical benchmark metrics for other models.
3. **Immediate Disk Persistence (Rule 3)**: Benchmark scores are saved to disk immediately after each model completes, ensuring progress survives manual cancellations or system restarts.
4. **Hermetic Tool Isolation (Rule 4)**: Tool execution is unconditionally mocked (`toolRegistry.executeTool = mockExecuteTool`) during benchmarking. Benchmarks never trigger real network requests, web scrapers, command executions, or file modifications.

---

## 4.3 Tiered Suite Execution & Acceleration

To prevent long benchmark runtimes, `runFleetHarness` supports tiered evaluation modes:

- **Rapid Benchmark Mode (`rapid: true`)**: Evaluates a lightweight 2-task subset per model (~10-15 seconds per model). Used for quick boot-time staleness checks when new models are pulled.
- **Core Standard Suite**: Evaluates a streamlined 5-task suite covering key capability domains (Coding, Tool Routing, Reasoning, Memory, OS/Filesystem), completing fleet evaluation in **~30-60 seconds total**.
- **Extended Full Suite (`--full`)**: Evaluates the full 17-task suite defined in `core_benchmarks.json` for deep manual benchmarks.

---

## 4.4 Ollama Tag Normalization (`normalizeOllamaTag`)

When operators accept recommended models or input display titles (e.g. *"Qwen 2.5 Coder 14B"*), `normalizeOllamaTag()` maps them onto official Ollama library tags while preserving explicit size suffixes:
- `"qwen2.5-coder:14b"` ──► `qwen2.5-coder:14b` (Explicit size preserved)
- `"gemma2:27b"` ──► `gemma2:27b` (Explicit size preserved)
- `"Qwen 2.5 Coder"` ──► `qwen2.5-coder:7b` (Fallback to default 7b family size)

---

## 4.5 Frontier Recommendation Assessor (`src/fleet/fleetAssessor.js`)

- **Weekly SOTA Cadence**: `fleetAssessor.js` manages a persisted 7-day decision timestamp in `vault/fleet_config.json`.
- **Gemini Web Grounding**: Queries Gemini (`CLOUD_API_KEY`) to search live open-weights leaderboards (LMSYS, EvalPlus) for newly released open models matched to host hardware capacity.
- **Hardware Matrix Fallback**: If offline or without an API key, broadcasts a hardware-aware recommendation matrix instantly.
