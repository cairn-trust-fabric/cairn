# Chapter 2: Setup, Prerequisites & Vault Discipline

## 2.1 System Prerequisites

Before initializing **CAIRN Trust Fabric**, ensure the host system meets the following software and hardware requirements:

### Software Requirements
- **Node.js**: v18.0.0 or higher (v20+ recommended).
- **Git**: Required for repository management and skill versioning.
- **Ollama Engine**: Local LLM runner installed and listening on `http://127.0.0.1:11434`.
- **Docker Desktop** — *optional for one use and **required** for another; read both lines.*
  - **For CRUCIBLE — optional.** Without it, FORGE falls back to syntax-only checking. That is a materially weaker guarantee, it is honestly disclosed, and the product works.
  - **For the MCP gateway — REQUIRED, from v3 B5.** If any inbound client is declared with `execute`, that means `exec:sandbox` and never the host: an agent arriving through the gateway may not run commands on this machine (ADR-0018 §3), so its `execute_command` calls are **routed** into a sandbox and **refused outright when none is available**. In that configuration a missing sandbox is not a weaker guarantee — it is a tool that does not run.
  - `check_prerequisites` reads `vault/mcpInboundClients.json` and grades this conditionally, so the report says which of the two applies to *your* install rather than leaving you to work it out.
  - `ensure_sandbox_ready` checks Docker daemon readiness and can launch Docker Desktop on demand.
- **Windows Sandbox** (Windows 10/11 Pro/Enterprise) — *the same two uses, and either engine satisfies the gateway requirement.*
  - Required for disposable VM verification of the Windows-only PowerShell surface (CIM/WMI, registry, Windows services), which Docker cannot verify — a Linux container has no Windows API surface.
  - Also satisfies the gateway routing above. **Docker or Windows Sandbox: one of the two, not both.**
- **PowerShell Execution Policy** (Windows):
  - Set execution policy to allow script running: `Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser`.

### Hardware Capacity Matrix & Dynamic Scaling
CAIRN Trust Fabric dynamically profiles host hardware on startup ([src/hardware/index.js](../src/hardware/index.js)) to scale model fleet allocation:

| Host Memory (RAM / Unified VRAM) | Recommended Ollama Models | Allocation Profile |
|---|---|---|
| **8 GB – 16 GB** | `llama3.2:1b`, `qwen2.5-coder:7b`, `gemma2:9b` | Compact Fleet (Lightweight security gate & single coder) |
| **16 GB – 32 GB** | `qwen2.5-coder:14b`, `gemma2:9b`, `deepseek-r1:8b` | Standard Enterprise Fleet (Dedicated coder, router & CoT model) |
| **32 GB+ / Workstation GPU** | `qwen2.5-coder:32b`, `gemma2:27b`, `qwen2.5:32b` | High-Precision Sovereign Fleet (Full 32B specialized models per pillar) |

---

## 2.2 Vault Path Discipline (ADR-0012)

All persistent application state, scripts, decision ledgers, certificates, and license tokens **must** reside inside the `vault/` directory.

### The Single Vault Path Rule
To prevent path divergence between development checkouts (`npm start`) and packaged Electron desktop builds (`.exe`), all components must resolve vault assets using `VAULT_DIR` from [config/index.js](../config/index.js):
- **Development Mode**: Resolves to `./vault/` in the workspace root.
- **Packaged Build Mode**: Resolves to `%APPDATA%\cairn-trust-fabric\vault\`.

### Vault Directory Layout
```
vault/
├── fleet_config.json      # Model fleet benchmarks & pillar assignments
├── connectors.json        # Enterprise connector configurations (GitHub, Jira, etc.)
├── daemons.json           # Persistent background daemon registry
├── mcp_servers.json       # User-registered MCP server endpoints
├── licence.json           # Active Ed25519 customer license file
├── audit.jsonl            # Cryptographic hash-chained audit decision ledger
├── memory.db              # SQLite episodic & semantic vector memory database
├── scripts/               # Saved PowerShell (.ps1), Node.js (.js), and Python (.py) scripts
└── skills/                # Workflow playbooks and induced skills (.md)
```

---

## 2.3 Environment Configuration (`.env`)

Create or update `vault/.env` (or project root `.env`) with the following environment configuration:

```env
# Host Configuration
PORT=3000
HOST=127.0.0.1
NODE_ENV=development

# Personalization (No hardcoded personal names in codebase)
OWNER_NAME=Administrator
AGENT_NAME=CAIRN

# Cloud Reasoning Adapter (Optional - for planning & web recommendations)
CLOUD_API_KEY=your_gemini_api_key_here
CLOUD_MODEL=gemini-1.5-flash

# Local Inference Engine
OLLAMA_HOST=http://127.0.0.1:11434

# Enterprise SMTP Configuration (Optional - for email_send tool)
SMTP_HOST=smtp.office365.com
SMTP_PORT=587
SMTP_USER=alerts@company.com
SMTP_PASS=your_smtp_password
```

---

## 2.4 Offline License Key Activation

CAIRN Trust Fabric uses **offline Ed25519 signature validation** ([docs/LICENSING.md](../docs/LICENSING.md)).

1. Obtain your `licence.json` file from your license issuer.
2. Drop `licence.json` directly into your `vault/` directory.
3. On startup, CAIRN verifies the signature against embedded `config/licence-public.pem` with Node's built-in `crypto`.
4. If valid, your edition entitlements (`community`, `developer`, `professional`, `enterprise`, `sovereign`, `oem`) are activated instantly without contacting any remote server.
5. If missing or invalid, CAIRN degrades deterministically to **Community Edition** with an explicit diagnostic reason code (`describeLicence()`).

---

## 2.5 Mandatory Windows Executable Build Step

Per project standards in `AGENTS.md`, after modifying code, dependencies, or configuration, execute the mandatory Windows packaging script:

```powershell
npm run build:win
```

This automatically runs `node scripts/clean.js` to purge legacy build artifacts, verify package integrity via `electron-builder`, and compile the Windows executable installer.
