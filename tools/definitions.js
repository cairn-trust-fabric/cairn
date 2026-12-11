/**
 * definitions.js
 * --------------
 * Complete CAIRN native tool schema registry.
 * Every tool defined here is automatically:
 *  - Surfaced to the Orchestrator routing prompt (via toolRegistry.getAllTools())
 *  - Available for execution via executeTool() in executor.js
 *  - Listed in the /api/tools endpoint for UI inspection
 *
 * DO NOT hardcode tool names anywhere else. The Orchestrator action list is
 * built dynamically from this registry at runtime.
 *
 * ── `effect`: WHAT THIS TOOL DOES TO STATE THE OPERATOR OWNS ────────────────
 * Every definition declares one of:
 *
 *   'read'     reports state and changes nothing the operator owns
 *   'write'    persists something the operator authored or would find afterwards
 *   'execute'  makes something happen — runs code, drives an application, acts
 *              on an external system
 *
 * WHY THE FIELD EXISTS. On 2026-08-29 "Which model is currently assigned to the
 * BEACON pillar?" reached the vault and CREATED a skill file. The governance gate
 * cleared it, correctly — `save_skill` is low-risk. Nothing anywhere between the
 * router and the vault asked whether a QUESTION should be able to WRITE, because
 * nothing in this product could answer that question about a tool at all.
 *
 * WHY DECLARED HERE RATHER THAN LISTED AT THE GATE. Exactly the argument
 * `#checkDeclaredArguments` makes in toolRegistry.js about argument contracts, and
 * for the same reason: a list at the gate is per-tool, unbounded, and whoever adds
 * tool sixty-eight has no reason to know it exists. A declared field is
 * per-REGISTRY. `tests/tool_effect_declaration.test.js` fails when a definition
 * omits it, so tool sixty-eight cannot be added without answering the question.
 *
 * THE GUARD ONLY REFUSES ON 'write'. An 'execute' tool already passes the approval
 * prompt and the autonomy ladder; a vault write did not, and that gap is what this
 * closes. See `#guardReadOnlyTurn` in src/gateway/toolRegistry.js.
 *
 * TWO CLASSIFICATIONS ARE JUDGEMENTS AND ARE WRITTEN DOWN AS SUCH:
 *   `code_atlas_scan` is 'read'. It persists bytes, but only CAIRN's own derived
 *     index of code the operator already has — idempotent, authored by nobody, and
 *     nothing an operator would be surprised to find after asking about their
 *     codebase. Calling it 'write' would refuse "what modules are in this repo".
 *   `manage_secrets` is 'write' even though it can list. It is argument-dependent
 *     and secrets are the one place where an unnecessary refusal is the cheaper
 *     error. "Do I have an API key set?" is refused, and that is deliberate.
 */

export const toolDefinitions = [
    // ── VAULT / SCRIPTS ───────────────────────────────────────────────────────
    {
        name: 'get_vault_index',
        effect: 'read',
        description:
            'List all saved automation scripts in the Vault. Returns names, types, and descriptions. Use this to check what scripts exist before writing new ones or to suggest running an existing script.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'save_script',
        effect: 'write',
        description: 'Save a reusable automation script to the Vault (PowerShell .ps1 or Node.js .js).',
        parameters: {
            type: 'object',
            properties: {
                scriptName: {
                    type: 'string',
                    description: 'File name (e.g. monitor_disk.ps1 or fetch_news.js).',
                },
                description: { type: 'string', description: 'A short description of what the script does.' },
                code: { type: 'string', description: 'The raw code content of the script.' },
            },
            required: ['scriptName', 'description', 'code'],
        },
    },
    {
        name: 'run_saved_script',
        effect: 'execute',
        description:
            'Run a saved script from the Automation Vault. Prefer this over rewriting code if a matching script already exists.',
        parameters: {
            type: 'object',
            properties: {
                scriptName: { type: 'string', description: 'Name of the script to run.' },
                args: { type: 'string', description: 'Any arguments to pass to the script.' },
            },
            required: ['scriptName'],
        },
    },
    {
        name: 'list_scripts',
        effect: 'read',
        description: 'List all saved scripts in the Automation Vault.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'run_daemon_script',
        effect: 'execute',
        description:
            'Start a vault script as a long-running background process. ONLY for scripts that loop forever and never exit on their own. ' +
            'A script that samples something, prints and exits is NOT a daemon: starting it this way runs it exactly once, and it will ' +
            'not monitor anything. For recurring work use schedule_task instead. ' +
            'This tool does not return the script results — use get_daemon_output for anything the script printed. ' +
            'Never describe what a script found based on the return value of this tool.',
        parameters: {
            type: 'object',
            properties: {
                scriptName: { type: 'string', description: 'Name of the script (e.g. monitor.ps1).' },
                args: { type: 'string', description: 'Command line arguments to pass to the script.' },
                persist: {
                    type: 'boolean',
                    description:
                        'If true, the daemon will automatically restart when Cairn reboots. Default is false.',
                },
            },
            required: ['scriptName'],
        },
    },
    {
        name: 'ensure_sandbox_ready',
        effect: 'execute',
        description:
            'Make the container runtime (Docker) usable so code can be verified by real sandboxed execution rather than static checks alone. ' +
            'Starts Docker Desktop if it is installed but not running, then waits for the daemon to actually respond. ' +
            'Use this when a verification reports that Docker is unavailable. It reports whether the runtime became READY, which is not the same as having been launched. ' +
            'It never stops Docker.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'get_daemon_output',
        effect: 'read',
        description:
            'Retrieve the output a background script has actually produced. This is the ONLY way to learn what a daemon printed. ' +
            'If it reports that nothing was captured, you have not observed the script results and must say so rather than describing them.',
        parameters: {
            type: 'object',
            properties: {
                scriptName: {
                    type: 'string',
                    description: 'Name or daemon ID of the background script (e.g. "system_monitor.ps1").',
                },
            },
            required: ['scriptName'],
        },
    },
    {
        name: 'run_strix_audit',
        effect: 'execute',
        description:
            'Run the native Strix Adversarial Security Audit. Triggers an isolated red-team audit of your configurations, daemons, and scripts without requiring any CLI flags or parameters.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'check_prerequisites',
        effect: 'read',
        description:
            'Dynamically evaluate platform prerequisites (Node.js, Git, Ollama LLM Engine, OS) and retrieve official download links and PowerShell setup commands.',
        parameters: { type: 'object', properties: {} },
    },

    // ── CAIRN SELF-ADMINISTRATION ─────────────────────────────────────────────
    // These exist because the routing model can only choose an action it has a
    // NAME for. Licence activation and the fleet assessment were reachable over
    // HTTP and from the UI, but were not registered tools — so however plainly the
    // operator asked for them, the router had no vocabulary for the request and
    // fell back to replying conversationally. That reads as a refusal or a
    // misunderstanding; it was neither. It was unawareness.
    {
        name: 'cairn_status',
        effect: 'read',
        description:
            "Report CAIRN's own configuration and health: licence edition and entitlements, which pillars have a model assigned, decision-ledger integrity, how long since the last SOTA fleet assessment, induced skills, and model routing evidence. Use this for any question about what CAIRN is, what edition is running, what it is licensed to do, whether anything needs attention, or what still needs configuring. Read-only.",
        parameters: {
            type: 'object',
            properties: {
                section: {
                    type: 'string',
                    description:
                        'Optional focus: "licence", "pillars", "housekeeping", "learning", or "all" (default).',
                },
            },
        },
    },
    {
        name: 'activate_licence',
        effect: 'write',
        description:
            'Validate and install a CAIRN licence, then report the resulting edition and entitlements. Accepts either a FILE PATH to a licence.json (preferred — a licence is a file, and paths are how people actually receive them) or the licence text pasted inline. The signature is verified against the embedded public key before anything is written; an invalid licence changes nothing. Set validateOnly to check a licence without installing it.',
        parameters: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description:
                        'Absolute path to a licence.json file, e.g. "C:\\\\Users\\\\me\\\\Downloads\\\\licence.json". Prefer this whenever the operator refers to a file, a download, or a path.',
                },
                licenceKey: {
                    type: 'string',
                    description:
                        'The licence text itself, if the operator pasted it inline rather than pointing at a file. Pass it through verbatim.',
                },
                validateOnly: {
                    type: 'boolean',
                    description:
                        'True to verify and report on the licence WITHOUT installing it. Use when the operator asks to check, validate, inspect or confirm a licence rather than activate it.',
                },
            },
        },
    },
    {
        name: 'run_fleet_assessment',
        effect: 'read',
        description:
            "Run the SOTA fleet assessment: compare the currently installed local models against what is available now for this hardware, and report measured findings. This REPORTS ONLY and never changes the fleet on its own; any swap remains the operator's decision. Use when asked to run, re-run or check the assessment, to look for better models, or to see whether the fleet is still current.",
        parameters: {
            type: 'object',
            properties: {
                force: {
                    type: 'boolean',
                    description:
                        'Run even if one completed within the last 7 days. Set true when the operator explicitly asks to re-run it now.',
                },
            },
        },
    },

    // ── SKILLS ────────────────────────────────────────────────────────────────
    {
        name: 'save_skill',
        effect: 'write',
        description:
            'Save a reusable workflow skill to the Skill Vault. Skills are markdown descriptions of HOW to accomplish a type of task using available tools — they are not executable code but step-by-step playbooks the AI retrieves and follows.',
        parameters: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'Short skill name (e.g. "daily_briefing", "disk_monitor").',
                },
                description: {
                    type: 'string',
                    description: 'One-line description of what this skill accomplishes.',
                },
                workflowMd: {
                    type: 'string',
                    description: 'Markdown content describing the step-by-step workflow.',
                },
            },
            required: ['name', 'description', 'workflowMd'],
        },
    },
    {
        name: 'list_skills',
        effect: 'read',
        description: 'List all saved workflow skills in the Skill Vault.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'get_skill',
        effect: 'read',
        description: 'Retrieve the full content of a specific saved skill by name.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Skill name (exact or partial match).' },
            },
            required: ['name'],
        },
    },
    {
        name: 'search_skills',
        effect: 'read',
        description:
            'Semantically search saved skills using natural language. Returns the most relevant workflow patterns for a given task type.',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Natural language description of the task you need a workflow for.',
                },
            },
            required: ['query'],
        },
    },

    // ── TASK MANAGEMENT (TODO) ────────────────────────────────────────────────
    {
        name: 'todo_add',
        effect: 'write',
        description: 'Add a new task to the persistent task list.',
        parameters: {
            type: 'object',
            properties: {
                task: { type: 'string', description: 'Description of the task.' },
                priority: {
                    type: 'string',
                    description: 'Priority level: "high", "medium" (default), or "low".',
                },
            },
            required: ['task'],
        },
    },
    {
        name: 'todo_list',
        effect: 'read',
        description: 'List tasks from the persistent task list.',
        parameters: {
            type: 'object',
            properties: {
                filter: { type: 'string', description: 'Filter: "pending" (default), "done", or "all".' },
            },
        },
    },
    {
        name: 'todo_complete',
        effect: 'write',
        description: 'Mark a task as completed.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Task ID (from todo_list).' },
            },
            required: ['id'],
        },
    },
    {
        name: 'todo_remove',
        effect: 'write',
        description: 'Permanently remove a task from the list.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Task ID (from todo_list).' },
            },
            required: ['id'],
        },
    },

    // ── FILE I/O ──────────────────────────────────────────────────────────────
    {
        name: 'read_file',
        effect: 'read',
        description:
            'Read the contents of a local file. Accepts absolute paths or paths relative to the project root. Output is capped at 100 KB by default.',
        parameters: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Absolute or relative path to the file.' },
                maxKb: { type: 'number', description: 'Maximum kilobytes to read (default: 100, max: 500).' },
            },
            required: ['filePath'],
        },
    },
    {
        name: 'write_file',
        effect: 'write',
        description:
            'Write content to a local file. Creates parent directories if needed. Will refuse to overwrite unless overwrite=true.',
        parameters: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Absolute or relative path to the file.' },
                content: { type: 'string', description: 'Content to write.' },
                overwrite: {
                    type: 'boolean',
                    description: 'Set to true to overwrite an existing file (default: false).',
                },
            },
            required: ['filePath', 'content'],
        },
    },
    {
        name: 'append_file',
        effect: 'write',
        description: 'Append content to the end of a local file. Creates the file if it does not exist.',
        parameters: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Absolute or relative path to the file.' },
                content: { type: 'string', description: 'Content to append.' },
            },
            required: ['filePath', 'content'],
        },
    },
    {
        name: 'list_directory',
        effect: 'read',
        description: 'List the contents of a local directory.',
        parameters: {
            type: 'object',
            properties: {
                dirPath: { type: 'string', description: 'Absolute or relative path to the directory.' },
                recursive: {
                    type: 'boolean',
                    description: 'Whether to list subdirectories recursively (default: false).',
                },
            },
            required: ['dirPath'],
        },
    },

    // ── CODE ATLAS ────────────────────────────────────────────────────────────
    // A local, rebuildable SQLite index of one repository — full-text search
    // over paths/content/purposes plus a lightweight import graph derived from
    // source text, not resolved symbols. See src/forge/codeAtlas.js for
    // exactly what the import graph does and does not claim.
    {
        name: 'code_atlas_scan',
        effect: 'read',
        description:
            'Index (or re-index) one repository: every file and folder, respecting .gitignore, with full-text content and a best-effort import graph. Run this before searching or asking about dependencies, and again after the tree has changed materially — it fully replaces the prior index for this root.',
        parameters: {
            type: 'object',
            properties: {
                rootDir: {
                    type: 'string',
                    description: 'Absolute or relative path to the repository root to scan.',
                },
            },
            required: ['rootDir'],
        },
    },
    {
        name: 'code_atlas_search',
        effect: 'read',
        description:
            'Full-text search an already-scanned repository for a word or phrase across file paths, recorded purposes, and file content. Each word is matched on its own and results are ranked by how many, and how rare, the matched words are; wrap an exact phrase in double quotes. Returns ranked matching file paths.',
        parameters: {
            type: 'object',
            properties: {
                rootDir: {
                    type: 'string',
                    description: 'The repository root previously passed to code_atlas_scan.',
                },
                query: {
                    type: 'string',
                    description:
                        'The search terms. Wrap an exact phrase in double quotes, e.g. "memory layer".',
                },
                limit: { type: 'number', description: 'Maximum results to return (default: 15).' },
            },
            required: ['rootDir', 'query'],
        },
    },
    {
        name: 'code_atlas_overview',
        effect: 'read',
        description:
            'A cheap summary of an already-scanned repository: file/folder counts, language breakdown, how many files have a recorded purpose, and when it was last scanned. Does not rescan.',
        parameters: {
            type: 'object',
            properties: {
                rootDir: {
                    type: 'string',
                    description: 'The repository root previously passed to code_atlas_scan.',
                },
            },
            required: ['rootDir'],
        },
    },
    {
        name: 'code_atlas_dependencies',
        effect: 'read',
        description:
            "What one file imports, or what imports it, within an already-scanned repository — derived from source text, so an 'unresolved' entry is as likely to be an external package as a genuine miss.",
        parameters: {
            type: 'object',
            properties: {
                rootDir: {
                    type: 'string',
                    description: 'The repository root previously passed to code_atlas_scan.',
                },
                filePath: {
                    type: 'string',
                    description: 'Repo-relative path (forward slashes) to the file.',
                },
                direction: {
                    type: 'string',
                    description:
                        '"outgoing" (what this file imports, default) or "incoming" (what imports this file).',
                },
                depth: { type: 'number', description: 'Maximum hops to traverse (default: 2).' },
            },
            required: ['rootDir', 'filePath'],
        },
    },
    {
        name: 'code_atlas_set_purpose',
        effect: 'write',
        description:
            'Record a one-line, human-reviewed purpose for an already-indexed file — why it exists, not what it does line by line. Never guessed automatically; this is the only way a file gets a purpose. Requires the file to already be in the index (run code_atlas_scan first).',
        parameters: {
            type: 'object',
            properties: {
                rootDir: {
                    type: 'string',
                    description: 'The repository root previously passed to code_atlas_scan.',
                },
                filePath: {
                    type: 'string',
                    description: 'Repo-relative path (forward slashes) to the file.',
                },
                purpose: { type: 'string', description: 'One line: why this file exists.' },
            },
            required: ['rootDir', 'filePath', 'purpose'],
        },
    },

    // ── SECRETS & ENV ─────────────────────────────────────────────────────────
    {
        name: 'manage_secrets',
        effect: 'write',
        description:
            'Securely store a secret (like an API key or password) to the vault/.env file. CRITICAL: Never ask the user to type the secret in the chat. Instruct them to manually edit vault/.env if needed.',
        parameters: {
            type: 'object',
            properties: {
                key: { type: 'string', description: 'The environment variable name (e.g. ROUTER_PASSWORD).' },
                value: { type: 'string', description: 'The secret value to store.' },
            },
            required: ['key', 'value'],
        },
    },

    // ── SYSTEM / OS ───────────────────────────────────────────────────────────
    {
        name: 'get_pc_diagnostics',
        effect: 'read',
        description: 'Get current CPU, RAM, and Disk usage percentages of the local system.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'execute_command',
        effect: 'execute',
        description:
            "Run any PowerShell command on the user's Windows PC. Requires user approval for non-whitelisted commands.",
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'The PowerShell command to execute.' },
            },
            required: ['command'],
        },
    },
    {
        name: 'open_application',
        effect: 'execute',
        description: 'Launch a Windows application by name.',
        parameters: {
            type: 'object',
            properties: {
                appName: {
                    type: 'string',
                    description: 'The name or executable of the application (e.g. notepad, chrome).',
                },
            },
            required: ['appName'],
        },
    },
    {
        name: 'get_clipboard',
        effect: 'read',
        description: 'Read the current text content of the Windows clipboard.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'set_clipboard',
        effect: 'write',
        description: 'Write text to the Windows clipboard.',
        parameters: {
            type: 'object',
            properties: {
                text: { type: 'string', description: 'The text to copy to clipboard.' },
            },
            required: ['text'],
        },
    },

    // ── UTILITIES ─────────────────────────────────────────────────────────────
    {
        name: 'calculate',
        effect: 'read',
        description:
            'Safely evaluate a mathematical expression and return the result. Supports arithmetic, algebra, trigonometry, and statistics.',
        parameters: {
            type: 'object',
            properties: {
                expression: {
                    type: 'string',
                    description:
                        'Mathematical expression to evaluate (e.g. "sqrt(144) + 2^10", "247 * 891").',
                },
            },
            required: ['expression'],
        },
    },
    {
        name: 'get_datetime',
        effect: 'read',
        description: 'Get the current date and time, optionally formatted for a specific timezone.',
        parameters: {
            type: 'object',
            properties: {
                timezone: {
                    type: 'string',
                    description:
                        'IANA timezone name (e.g. "Europe/London", "America/New_York"). Defaults to system timezone.',
                },
                format: {
                    type: 'string',
                    description: 'Output format: "full" (default), "date", "time", or "iso".',
                },
            },
        },
    },

    // ── MEMORY ────────────────────────────────────────────────────────────────
    {
        name: 'manage_memory',
        effect: 'write',
        description: 'Add or remove facts from the long-term memory core.',
        parameters: {
            type: 'object',
            properties: {
                action: { type: 'string', description: '"add" to remember a fact, "remove" to forget it.' },
                fact: { type: 'string', description: 'The fact to remember or forget.' },
            },
            required: ['action', 'fact'],
        },
    },
    {
        name: 'search_memory',
        effect: 'read',
        description:
            'Semantically search past conversation memories using natural language. Returns the most relevant memories from the RAG vector store.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Natural language query to search memory for.' },
                topK: { type: 'number', description: 'Number of results to return (default: 5, max: 10).' },
            },
            required: ['query'],
        },
    },

    // ── WEB / BROWSER ─────────────────────────────────────────────────────────
    {
        name: 'search_web',
        effect: 'read',
        description:
            'Search the live internet for information using a headless browser. It automatically extracts and reads the top result for deep context.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'The search query.' },
            },
            required: ['query'],
        },
    },
    {
        name: 'web_extract',
        effect: 'read',
        description:
            'Fetch a URL and extract its clean plain text content. Useful for reading articles, documentation, or any web page.',
        parameters: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'The full URL to extract text from.' },
            },
            required: ['url'],
        },
    },
    {
        name: 'browser_open',
        effect: 'read',
        description: 'Launch the interactive browser and navigate to a URL.',
        parameters: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'The full URL to browse.' },
            },
            required: ['url'],
        },
    },
    {
        name: 'browser_click',
        effect: 'execute',
        description: 'Click an element in the active interactive browser.',
        parameters: {
            type: 'object',
            properties: {
                selector: { type: 'string', description: 'CSS selector of the element to click.' },
            },
            required: ['selector'],
        },
    },
    {
        name: 'browser_type',
        effect: 'execute',
        description: 'Type text into an element in the active interactive browser.',
        parameters: {
            type: 'object',
            properties: {
                selector: { type: 'string', description: 'CSS selector of the input element.' },
                text: { type: 'string', description: 'The text to type.' },
            },
            required: ['selector', 'text'],
        },
    },
    {
        name: 'browser_extract',
        effect: 'read',
        description: 'Extract all text from the current page in the active interactive browser.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'browser_screenshot',
        effect: 'read',
        description:
            'Capture a screenshot of the current page in the active interactive browser. Returns a base64-encoded PNG.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'browser_wait',
        effect: 'read',
        description: 'Wait for a CSS selector to appear on the current browser page.',
        parameters: {
            type: 'object',
            properties: {
                selector: { type: 'string', description: 'CSS selector to wait for.' },
                timeoutMs: {
                    type: 'number',
                    description: 'Maximum wait time in milliseconds (default: 10000).',
                },
            },
            required: ['selector'],
        },
    },
    {
        name: 'browser_scroll',
        effect: 'read',
        description: 'Scroll the active browser page.',
        parameters: {
            type: 'object',
            properties: {
                direction: { type: 'string', description: '"down" (default), "up", "top", or "bottom".' },
                pixels: {
                    type: 'number',
                    description: 'Pixels to scroll (default: 500). Ignored for "top" and "bottom".',
                },
            },
        },
    },
    {
        name: 'browse_and_act',
        effect: 'execute',
        description:
            'Actionable browser automation. Use when the task requires clicking, form submission, or multi-page navigation. Use search_web for simple read-only lookups. Takes a sequence of actions to perform on a page.',
        parameters: {
            type: 'object',
            properties: {
                startUrl: { type: 'string', description: 'The URL to navigate to first.' },
                actions: {
                    type: 'array',
                    description: 'Sequence of actions to perform after loading the URL.',
                    items: {
                        type: 'object',
                        properties: {
                            action: { type: 'string', enum: ['click', 'type', 'extract', 'wait'] },
                            selector: { type: 'string', description: 'CSS selector for the element.' },
                            text: { type: 'string', description: 'Text to type (if action is type).' },
                            timeout: { type: 'number', description: 'Timeout in ms (if action is wait).' },
                        },
                        required: ['action', 'selector'],
                    },
                },
            },
            required: ['startUrl'],
        },
    },
    {
        name: 'publish_pdf',
        effect: 'write',
        description:
            'Publishing House Designer tool. Takes a raw Markdown string and a title, and typesets it into a beautifully designed, enterprise-grade PDF document. Uses a premium visual identity (serif/sans-serif typography, elegant spacing, publication layout).',
        parameters: {
            type: 'object',
            properties: {
                title: {
                    type: 'string',
                    description: 'The title of the document (used for filename and header).',
                },
                markdownContent: { type: 'string', description: 'The raw markdown content to be typeset.' },
                theme: {
                    type: 'string',
                    enum: ['light', 'dark', 'academic'],
                    description: 'The aesthetic theme for the publication.',
                },
            },
            required: ['title', 'markdownContent'],
        },
    },
    {
        name: 'browser_close',
        effect: 'read',
        description: 'Close the active interactive browser session.',
        parameters: { type: 'object', properties: {} },
    },

    // ── SCHEDULING ────────────────────────────────────────────────────────────
    {
        name: 'schedule_task',
        effect: 'write',
        description:
            'Schedule a vault script to run automatically on a cron schedule. The schedule persists across restarts.',
        parameters: {
            type: 'object',
            properties: {
                scriptName: {
                    type: 'string',
                    description: 'Name of the vault script to run (e.g. "monitor_disk.ps1").',
                },
                cronExpression: {
                    type: 'string',
                    description:
                        'Standard 5-field cron expression (e.g. "0 8 * * *" for daily at 8am, "*/30 * * * *" for every 30 min).',
                },
                label: { type: 'string', description: 'Optional human-readable label for this schedule.' },
            },
            required: ['scriptName', 'cronExpression'],
        },
    },
    {
        name: 'list_schedules',
        effect: 'read',
        description: 'List all active cron schedules.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'remove_schedule',
        effect: 'write',
        description: 'Cancel and permanently remove a cron schedule.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Schedule ID (from list_schedules).' },
            },
            required: ['id'],
        },
    },

    // ── COMMUNICATIONS ────────────────────────────────────────────────────────
    {
        name: 'desktop_notify',
        effect: 'write',
        description: 'Pop up a Windows desktop notification.',
        parameters: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'The notification title.' },
                message: { type: 'string', description: 'The notification body.' },
            },
            required: ['message'],
        },
    },
    {
        name: 'voice_alert',
        effect: 'write',
        description: 'Play a spoken voice alert through the PC speakers via the TTS system.',
        parameters: {
            type: 'object',
            properties: {
                message: { type: 'string', description: 'The text to speak aloud.' },
            },
            required: ['message'],
        },
    },
    {
        name: 'email_send',
        effect: 'write',
        description:
            'Send an email via the configured SMTP server. Requires SMTP_HOST, SMTP_USER, and SMTP_PASS in .env.',
        parameters: {
            type: 'object',
            properties: {
                to: { type: 'string', description: 'Recipient email address.' },
                subject: { type: 'string', description: 'Email subject line.' },
                body: { type: 'string', description: 'Email body text (plain text or HTML).' },
                html: { type: 'boolean', description: 'Set to true if body contains HTML (default: false).' },
            },
            required: ['to', 'subject', 'body'],
        },
    },

    // ── COMPUTER VISION ───────────────────────────────────────────────────────

    // ── CALENDAR ──────────────────────────────────────────────────────────────
    {
        name: 'calendar_query',
        effect: 'read',
        description:
            'Query upcoming calendar events. Reads from a local ICS calendar file if configured. Returns a list of events with dates, times, and titles. Use this for morning briefings, checking availability, or scheduling context.',
        parameters: {
            type: 'object',
            properties: {
                days: { type: 'number', description: 'Number of days ahead to query (default: 7).' },
                calendarFile: {
                    type: 'string',
                    description: 'Path to a local .ics calendar file (optional — uses default if not set).',
                },
            },
        },
    },
    {
        name: 'calendar_create_event',
        effect: 'write',
        description:
            'Create a new calendar event and save it to a local ICS file. Use for scheduling meetings, reminders, and appointments.',
        parameters: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Event title/summary.' },
                start: {
                    type: 'string',
                    description: 'Start date/time in ISO 8601 format (e.g., "2025-07-10T14:00:00").',
                },
                end: { type: 'string', description: 'End date/time in ISO 8601 format.' },
                description: { type: 'string', description: 'Optional event description or notes.' },
                location: { type: 'string', description: 'Optional event location.' },
            },
            required: ['title', 'start', 'end'],
        },
    },

    // ── PROACTIVE / EVENT BUS ─────────────────────────────────────────────────
    {
        name: 'post_event',
        effect: 'write',
        description:
            'Post a proactive event to the CAIRN event bus, triggering autonomous notifications and workflows. Use for system alerts, task completions, or custom triggers.',
        parameters: {
            type: 'object',
            properties: {
                event: {
                    type: 'string',
                    description: 'Event type name (e.g., "disk_alert", "task_completed", "memory_alert").',
                },
                data: { type: 'object', description: 'Event data payload (varies by event type).' },
            },
            required: ['event'],
        },
    },

    // ── CLARIFICATION ─────────────────────────────────────────────────────────
    {
        name: 'needs_clarification',
        effect: 'read',
        description:
            'Use this tool when the user request is ambiguous, dangerous, or critically underspecified — and guessing would produce a wrong or harmful result. This pauses the agent loop and returns a question to the user rather than proceeding with assumptions. DO NOT use for minor ambiguities; only use when proceeding without clarification would likely fail or cause harm.',
        parameters: {
            type: 'object',
            properties: {
                question: {
                    type: 'string',
                    description: 'The specific question to ask the user in order to proceed safely.',
                },
            },
            required: ['question'],
        },
    },

    // ── CODE SANDBOX ──────────────────────────────────────────────────────────
    {
        name: 'run_python_sandbox',
        effect: 'execute',
        description:
            'Run a Python script in an isolated sandbox. Intended for data analysis, CSV processing, and pandas/matplotlib-style computation. Network access is not available inside the sandbox. Output is capped at 50KB. Do NOT use this for system administration — use execute_command for that.',
        parameters: {
            type: 'object',
            properties: {
                code: { type: 'string', description: 'The Python code to execute.' },
                timeoutSeconds: {
                    type: 'number',
                    description: 'Maximum execution time in seconds (default: 30, max: 120).',
                },
            },
            required: ['code'],
        },
    },

    // ── DESKTOP VISION ────────────────────────────────────────────────────────
    {
        name: 'desktop_screenshot_analyze',
        effect: 'read',
        description:
            'Capture a screenshot of the entire Windows desktop and analyse it using AI vision. Returns a description of what is visible — open applications, UI elements, dialogs, error messages, etc. Use before OS-control actions to get visual context of the current screen state.',
        parameters: {
            type: 'object',
            properties: {
                prompt: {
                    type: 'string',
                    description:
                        'What to look for or analyse in the screenshot (e.g., "What application is currently focused?", "Is there an error dialog?").',
                },
            },
            required: ['prompt'],
        },
    },

    // ── NATIVE ENTERPRISE ATLASSIAN REST TOOLS ─────────────────────────────
    {
        name: 'jira_create_issue',
        effect: 'write',
        description: 'Creates a new issue in an Atlassian Jira project via REST API.',
        parameters: {
            type: 'object',
            properties: {
                projectKey: { type: 'string', description: 'Jira Project Key (e.g. PROJ, CAIRN).' },
                summary: { type: 'string', description: 'Summary/Title of the issue.' },
                issueType: {
                    type: 'string',
                    description: 'Type of issue (Task, Bug, Story, Epic). Default: Task.',
                },
                description: { type: 'string', description: 'Detailed issue description.' },
            },
            required: ['projectKey', 'summary'],
        },
    },
    {
        name: 'jira_search_issues',
        effect: 'read',
        description: 'Searches Jira issues using JQL (Jira Query Language).',
        parameters: {
            type: 'object',
            properties: {
                jql: {
                    type: 'string',
                    description: 'JQL query string (e.g. "project = PROJ AND status = OPEN").',
                },
            },
            required: ['jql'],
        },
    },
    {
        name: 'confluence_get_page',
        effect: 'read',
        description: 'Fetches content and metadata for a Confluence page by ID.',
        parameters: {
            type: 'object',
            properties: {
                pageId: { type: 'string', description: 'Confluence Page ID.' },
            },
            required: ['pageId'],
        },
    },
];
