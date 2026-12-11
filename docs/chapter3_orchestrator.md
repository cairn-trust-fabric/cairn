# Chapter 3: The Orchestrator & Intent Router

## 3.1 Orchestrator Architectural Overview

The **Orchestrator** ([src/orchestrator/index.js](../src/orchestrator/index.js)) is the operational heart of **PATH** (Pillar 2). It transforms natural language user requests into precise, auditable tool operations or multi-agent execution plans.

```
User Prompt ──► Scripted Matcher? ──(YES)──► _handleScriptedCommand ──► Tool Output (Deterministic)
                    │
                  (NO)
                    ▼
          PATH Router Prompt Engine (Gemini / Local Qwen)
                    │
         ┌──────────┴──────────┐
         ▼                     ▼
Single Tool Action      spawn_agents Plan (Multi-Agent Loop)
         │                     │
         ▼                     ▼
toolRegistry.executeTool  Planner -> agentRunner -> Supervisor
         │                     │
         └──────────┬──────────┘
                    ▼
        Governance Gate (Default-Deny) ──► Tool Execution / Sandbox
```

---

## 3.2 Key Orchestration Principles

### 1. Mandatory Governance Choke Point
All tool executions — whether triggered by single tool calls, multi-agent runs, or deterministic handlers — funnel through `toolRegistry.executeTool()` in [src/gateway/toolRegistry.js](../src/gateway/toolRegistry.js). No tool call can bypass governance checks or harness mocks by calling `tools/executor.js` directly.

### 2. Deterministic Scripted Commands (`_handleScriptedCommand`)
To eliminate LLM latency for standard system operations (such as checking status or diagnostics), the Orchestrator checks for pre-defined command patterns.
- **Example**: Requests like *"what is cairn status?"* or *"show me system memory"* route directly to `_handleScriptedCommand`, running native tools with 0 model latency and returning verbatim machine output.

### 3. Freshness Date Anchoring
Any question concerning live facts, sports scores, market prices, software releases, or current news is anchored with the current ISO date (`${currentDate}`). The Orchestrator strictly enforces that live queries MUST route to `search_web` rather than guessing from static training cutoff data.

### 4. Anti-Hallucination & Fuzzy Tool Matching
When local LLMs hallucinate tool names (e.g. calling `search` instead of `search_web`, or `get_memory` instead of `search_memory`), [src/agents/agentRunner.js](../src/agents/agentRunner.js) fuzzy-matches the intent to valid registered tool definitions in `tools/definitions.js`.

---

## 3.3 Multi-Agent Execution Pipeline

When a user request requires multi-step workflow execution (e.g., searching documentation, drafting a script, verifying it in a sandbox, and saving it), the Orchestrator decomposes the request via the **Multi-Agent Planner**:

1. **Planner (`src/agents/planner.js`)**:
   - Decomposes the goal into a DAG (Directed Acyclic Graph) of distinct agent tasks (`researcher`, `coder`, `executor`, `reviewer`).
   - Assigns explicit tool subsets (`tools: ["search_web", "web_extract"]`) to each sub-task.

2. **Agent Runner (`src/agents/agentRunner.js`)**:
   - Executes each task in a ReAct (Reason + Act) loop.
   - Enforces a **Progress Budget** (`src/agents/progressBudget.js`) to prevent infinite loop recursion or runaway token generation.

3. **Supervisor (`src/agents/supervisor.js`)**:
   - Inspects sub-agent outputs, validates code formatting, delegates syntax checks to `detectLanguage.js`, and synthesizes final responses for the user.

---

## 3.4 Response Styling & Output Normalization

Before sending final text to the UI, responses pass through `normaliseResponse()` ([src/utils/responseStyle.js](../src/utils/responseStyle.js)):
- **Raw Emoji Stripping**: Automatically strips raw emojis to enforce enterprise branding standards (`AGENTS.md` rule).
- **IBM Carbon Markdown Formatting**: Ensures clean headers, code blocks, tables, and structured lists.
