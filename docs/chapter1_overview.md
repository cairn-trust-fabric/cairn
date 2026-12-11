# Chapter 1: Introduction & High-Level Architecture

## 1.1 What is CAIRN Trust Fabric?

**CAIRN Trust Fabric** is a local-first, hybrid AI agent architecture. It acts as an orchestration layer that seamlessly blends the advanced planning and reasoning capabilities of cloud-based Large Language Models (LLMs) with the absolute privacy, security, and execution containment of locally hosted LLM fleets.

The product branding is strictly **CAIRN Trust Fabric**.

### The Commercial & Security Thesis (ADR-0006)
The core operating thesis of CAIRN Trust Fabric is:
> *“The commercial thesis is not ‘never wrong’ — it’s provably, immediately, and auditably wrong when we are, caught before harm, disclosed rather than hidden.”*

CAIRN solves the fundamental "Privacy vs. Capability" tradeoff:
- **Cloud Models** (such as Google Gemini 3.6 Flash / 1.5 Pro) possess vast parameter counts, deep reasoning, and high-level task planning abilities. However, sending private company files, system telemetry, database credentials, or sensitive code to external APIs introduces severe compliance and privacy risks.
- **Local Model Fleets** (run via Ollama, e.g., Qwen 2.5 Coder, Llama 3.1, Gemma 2, DeepSeek-R1) guarantee absolute local data sovereignty and run directly on host hardware without external latency or network dependencies, but require structured governance to prevent hallucinated actions or malformed execution.

**The Solution:** CAIRN Trust Fabric uses the cloud model strictly for high-level intent routing and task planning. The cloud model never directly executes system tools or accesses private vault data. Instead, it converts user intent into a structured instruction set passed down to a local Ollama model fleet, which executes the task under an explicit **7-Pillar Trust Layer**.

---

## 1.2 The 7 Enterprise Pillars

CAIRN Trust Fabric structures all system capabilities and governance into 7 formal schema-enforced Enterprise Pillars ([src/contracts/pillarContracts.js](../src/contracts/pillarContracts.js)):

1. **CAIRN** — Enterprise Trust & Default-Deny Security Gate
   - Enforces default-deny tool authorization choking every tool call before execution.
2. **PATH** — Workflow Intelligence & Task Router
   - Analyzes intent, checks freshness dates, and routes prompts to single actions, multi-agent workflows, or scripted commands.
3. **BEACON** — Operational Awareness & Live Stream
   - Synthesizes operational progress and streams real-time status telemetry to the UI over WebSockets.
4. **COMPASS** — Governance Intelligence & Audit Provenance
   - Cryptographically logs every prompt, model decision, tool call, and sandbox outcome into an immutable audit chain.
5. **ATLAS** — Knowledge Infrastructure & RAG Memory
   - Manages SQLite episodic, semantic vector RAG memory (`nomic-embed-text`), knowledge graphs, and vault skill indexing.
6. **FORGE** — Integration Platform & Autonomous Code Engine
   - Synthesizes automation scripts (PowerShell, Node.js, Python), runs static syntax checks, and pre-filters destructive patterns.
7. **CRUCIBLE** — Isolated Execution Engine & Sandbox Verification
   - Evaluates code inside isolated zero-network Docker containers or disposable Windows Sandbox VMs, feeding runtime tracebacks back to FORGE for automatic defect repair.

---

## 1.3 End-to-End Execution Pipeline

The execution of a prompt through CAIRN Trust Fabric follows an 8-phase pipeline:

```
                       ┌────────────────────────┐
                       │ 1. USER PROMPT INGRESS │
                       └───────────┬────────────┘
                                   │
                                   ▼
                       ┌────────────────────────┐
                       │ 2. CAIRN TOOL GATE     │ (Default-Deny Approval Gate)
                       └───────────┬────────────┘
                                   │
                                   ▼
                       ┌────────────────────────┐
                       │ 3. PATH ROUTER         │ (Intent Routing & Task Plan)
                       └───────────┬────────────┘
                                   │
          ┌────────────────────────┼────────────────────────┐
          ▼                        ▼                        ▼
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│ 4. ATLAS MEMORY  │     │ 5. BEACON ENGINE │     │  6. FORGE CODER  │
│(RAG & Knowledge) │     │ (Live Telemetry) │     │(Syntax Check)    │
└──────────────────┘     └──────────────────┘     └────────┬─────────┘
                                                           │
                                                           ▼
                                                  ┌──────────────────┐
                                                  │7. CRUCIBLE ENGINE│
                                                  │(Sandbox & Repair)│
                                                  └────────┬─────────┘
                                                           │
                                                           ▼
                                                  ┌──────────────────┐
                                                  │8. COMPASS AUDIT  │
                                                  │ (Hash-Chained)   │
                                                  └──────────────────┘
```

### Phase-by-Phase Execution Breakdown

#### Phase 1: Gateway Ingress & Session Tracking
- Prompt arrives via Web UI (`http://localhost:3000`), Electron Desktop, CLI, or MCP Gateway.
- `server.js` assigns a unique `traceId` (e.g. `trace_174000...`) to link all 7 pillar audit logs across the session.

#### Phase 2: CAIRN (Enterprise Trust & Default-Deny Gate)
- Every requested tool invocation passes through `toolRegistry.executeTool()` in [src/gateway/toolRegistry.js](../src/gateway/toolRegistry.js).
- Operations are classified into `READ_ONLY_TOOLS`, `LOW_RISK_AUTO_TOOLS`, or `SELF_GATED_TOOLS`. Any unclassified tool automatically requires explicit user approval.

#### Phase 3: PATH (Workflow Intelligence & Router)
- `PATH` inspects user intent, date freshness requirements, and active Vault tools.
- Routes execution to deterministic scripted handlers (`_handleScriptedCommand`), single ReAct tool calls, or multi-agent planner workflows (`spawn_agents`).

#### Phase 4: ATLAS (Knowledge Infrastructure & RAG Memory)
- Queries SQLite memory databases (`searchEpisodes`, `searchKnowledge`, knowledge graph traversal).
- Hydrates context with relevant past user preferences and checks existing scripts in `vault/scripts/` to prevent redundant code generation.

#### Phase 5: BEACON (Operational Awareness & Live Telemetry)
- Streams intermediate progress updates and WebSocket status payloads (`broadcastMsg`) to the frontend UI.

#### Phase 6: FORGE (Autonomous Code Engine)
- Synthesizes candidate code (Python, JavaScript, PowerShell, etc.).
- **Stage 1 — Syntax Check**: Runs static parsing (`node -c`, `py_compile`, `PSParser`) using cryptographically isolated temp files. If syntax fails, FORGE automatically repairs it (up to 3 iterations).
- **Stage 2 — Pattern Pre-Filter**: Scans for unsafe command injection, hardcoded secrets, or privilege escalation.

#### Phase 7: CRUCIBLE (Isolated Sandbox Execution & Defect Repair)
- Evaluates candidate scripts inside locked containers (`--network none`, `--memory=128m`, `--read-only`, Argv execution hardening via `execFile('docker', argv)`).
- If runtime errors or timeouts occur, CRUCIBLE captures verbatim `stdout`/`stderr` tracebacks and feeds them to FORGE for automated defect repair.
- If Docker is unavailable, CRUCIBLE honestly reports `sandboxed: false` and logs a static-only verification tier audit.

#### Phase 8: COMPASS (Governance Intelligence & Audit Provenance)
- Collects `PILLAR_CONTRACT_EVALUATION` records across all 7 pillars.
- Writes an immutable cryptographic hash chain to `vault/audit.jsonl` certifying end-to-end governance compliance.

---

## 1.4 Technology Stack

- **Core Backend Engine:** Node.js (v18+ ESM) + Express.js + WebSocket (`ws`).
- **Desktop Application:** Electron wrapper with IBM Carbon vector typography/iconography.
- **Cloud Reasoning Adapter:** Google Generative AI SDK (`@google/generative-ai`) for Gemini planning.
- **Local Model Engine:** Ollama REST API serving local model fleets (Qwen 2.5 Coder, Llama 3.1, Gemma 2, DeepSeek-R1).
- **Isolated Sandbox Runtimes:** Docker (`python:3.12-alpine`, `node:20-alpine`, `mcr.microsoft.com/powershell`) and disposable Windows Sandbox VMs.
- **Offline Licensing:** Asymmetric Ed25519 offline signature verification (Node `crypto`).
- **Data & Vector Storage:** SQLite (`better-sqlite3` / `node:sqlite`) with `nomic-embed-text` vector embeddings.

---

## 1.5 Licensing & Edition Structure

CAIRN Trust Fabric operates an **offline-first licensing model** with Ed25519 signatures verified entirely on local hardware without phone-home endpoints.

> **This section was rewritten on 2026-08-23 and had been wrong in six ways.** It
> quoted per-seat prices against a field nothing enforces, sold `rbac.local` and
> `connectors.enterprise` after both were removed for implementing nothing, sold
> fleet metrics after they were found to be free, offered a retired tier, called
> the source MIT when it is BUSL 1.1, and used the phrase `docs/CLAIMS.md` bans
> outright. The list below is derived from `FEATURES` in
> `src/licensing/licenseManager.js` — **if it disagrees with that map, the map is
> right.**

Each tier is the one above it **plus** what is named, and nothing else:

1. **Community (free, perpetual; the source is Apache 2.0 from 2026-12-11)**: core
   chat, ATLAS memory, tools, the default-deny gate, the hash-chained decision
   ledger, CRUCIBLE sandbox verification, the audit trail, local connectors, the
   GitHub connector, skill and agent authoring, the inbound gateway and unlimited
   MCP tool servers (the last four were the Developer edition until 2.11.0).
   **All safety behaviour lives here and is never gated** — grading, refusal,
   disclosure and the ledger are free permanently (ADR-0006).
2. **Team**: evidence-bundle export (`audit.export`) and signed corporate policy
   distribution (`policy.distribution`), with standard support.
3. **Enterprise**: Team plus priority support (`support.priority`, contractual).
4. **Partner**: Enterprise plus permission to offer a managed service under the
   CAIRN name (`service.managed`, contractual).
5. **OEM / Embedded**: white-label runtime distribution.

**Sovereign, Professional and Developer are retired** and must not be offered to
anyone new. Existing licences are honoured in full: Sovereign resolves to
Enterprise and Developer to Community, by reference; Professional keeps exactly
the set it had (`RETIRED_EDITIONS`). `SELLABLE_EDITIONS` is the list that may be sold;
`FEATURES` is the list that must be honoured, and they are deliberately not the
same list.

**Not built, and not sellable until it is:** local RBAC and SAML/SSO are
`docs/ROADMAP-V3.md` V2 and V3. Identity today is the operating-system user.

> **`seats` is enforced from 2026-09-03 (v3 B2), and a price against it is now a
> statement the product supports — with its limits attached.** `SEATS_ENFORCED`
> in `src/licensing/licenseManager.js` is `true`: `seatRoster.js` counts distinct
> principals, `seatDecision.js` compares, and `seatAdmission.js` applies it where
> a new person arrives. It refuses a **new** principal over the limit, after a
> disclosed grace window — never the account running the node, never somebody who
> already holds a seat, and nobody at all when the roster cannot be read. A seat
> is released once idle, so the count follows use.
>
> **It is metering, not copy protection**, which `docs/CLAIMS.md` still carries as
> **Never**. Any document quoting a price against a seat must state the idle
> release and that limit on the same page; `tests/licence_copy_honesty.test.js`
> enforces that in the true direction. Price bands live in `docs/LICENSING.md`
> and remain shaped per-node until somebody decides otherwise.
