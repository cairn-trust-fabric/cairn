# Chapter 7: Native Tool Registry & Capabilities

## 7.1 Dynamic Tool Registry Architecture

Every native tool in **CAIRN Trust Fabric** is registered centrally in [tools/definitions.js](../tools/definitions.js).

```
tools/definitions.js (Single Source of Truth)
          │
          ├── Orchestrator Routing Prompt (Dynamic Tool Schema List)
          ├── toolRegistry.executeTool (Governance Choke Point)
          └── /api/tools (UI & Integration Endpoint)
```

The Orchestrator's action list is constructed dynamically from this registry at runtime. Tools are never hardcoded in model prompts.

---

## 7.2 Complete Native Tool Categorization

### 1. Vault & Automation Scripts
- **`get_vault_index`**: Lists all saved automation scripts in the Vault (`vault/scripts/`).
- **`save_script`**: Persists PowerShell (`.ps1`), Node.js (`.js`), or Python (`.py`) scripts.
- **`run_saved_script`**: Synchronously executes a saved vault script.
- **`run_daemon_script`**: Spawns a background daemon process.
- **`get_daemon_output`**: Retrieves captured stdout/stderr from a background daemon.
- **`run_strix_audit`**: Triggers static adversarial pattern security scanning.
- **`check_prerequisites`**: Evaluates Node.js, Git, Ollama engines, and PowerShell policies.

### 2. CAIRN Self-Administration
- **`cairn_status`**: Reports configuration, license edition, active pillar models, decision ledger integrity, and Induced skills.
- **`activate_licence`**: Validates and installs Ed25519 license files (`licence.json`) or keys offline.
- **`run_fleet_assessment`**: Evaluates local model fleet performance against SOTA leaderboards and host hardware.

### 3. Skill Playbooks
- **`save_skill`**: Saves step-by-step markdown workflow playbooks to `vault/skills/`.
- **`list_skills` / `get_skill` / `search_skills`**: Lists, retrieves, and semantically searches skills.

### 4. File I/O & System Control
- **`read_file` / `write_file` / `append_file` / `list_directory`**: Direct file system operations.
- **`get_pc_diagnostics`**: Real-time CPU, RAM, VRAM, and Disk usage percentages.
- **`execute_command`**: Runs PowerShell commands under the default-deny approval gate.
- **`open_application`**: Launches Windows applications (`notepad`, `chrome`, executables).
- **`get_clipboard` / `set_clipboard`**: Reads and writes Windows OS clipboard text.
- **`manage_secrets`**: Encrypts and stores API keys in `vault/secrets.enc.json`,
  via `src/security/secretStore.js` — Windows DPAPI (CurrentUser) where available,
  AES-256-GCM with a local key file otherwise. **Not `vault/.env`**, which is the
  plaintext file this tool exists to replace: anything found there is migrated into
  the encrypted store and the cleartext is overwritten with a marker.

### 5. Web & Interactive Browser Automation
- **`search_web`**: Web search via DuckDuckGo Lite scraper and Jina Reader.
- **`web_extract`**: Plain-text markdown extraction from URLs.
- **`browse_and_act`**: Actionable Playwright browser automation (clicking, typing, form submission, waiting).
- **`browser_open` / `browser_click` / `browser_type` / `browser_screenshot` / `browser_close`**: Fine-grained interactive browser controls.

### 6. Vision & Screen Analysis
- **`desktop_screenshot_analyze`**: Captures full-screen desktop state and analyzes focused applications, UI dialogs, and error messages via AI vision.

### 7. Document Publishing
- **`publish_pdf`**: Publishing House Designer typesetting Markdown content into enterprise-grade PDF documents using serif/sans typography and light/dark/academic themes.

### 8. Communications & Alerting
- **`desktop_notify`**: Native Windows desktop toast notifications.
- **`voice_alert`**: Spoken text-to-speech alerts through host speakers.
- **`email_send`**: Plain-text or HTML emails dispatched via SMTP servers.

### 9. Calendar & Task Management
- **`calendar_query` / `calendar_create_event`**: Reads and writes local `.ics` calendar appointments.
- **`todo_add` / `todo_list` / `todo_complete` / `todo_remove`**: Task manager operations.

### 10. Code Sandboxing & Enterprise REST Tools
- **`run_python_sandbox`**: Isolated Python computational sandbox for pandas, matplotlib, and data math.
- **`jira_create_issue` / `jira_search_issues`**: Atlassian Jira issue creation and JQL search.
- **`confluence_get_page`**: Atlassian Confluence documentation retrieval.
