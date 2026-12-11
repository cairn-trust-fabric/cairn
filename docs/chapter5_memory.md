# Chapter 5: Knowledge Infrastructure & RAG Memory (`ATLAS`)

## 5.1 Memory Architecture Overview

**ATLAS** (Pillar 5) provides long-term knowledge infrastructure and Retrieval-Augmented Generation (RAG) memory for **CAIRN Trust Fabric**.

It is implemented via a **Hybrid Memory System** ([src/memory/providers/HybridMemory.js](../src/memory/providers/HybridMemory.js)) backed by SQLite (`vault/memory.db`).

```
                              User Input / System Event
                                         │
                                         ▼
                               HybridMemory Provider
                                         │
         ┌───────────────────┬───────────┴───────────┬───────────────────┐
         ▼                   ▼                       ▼                   ▼
  Episodic Memory     Semantic RAG            Knowledge Graph     Working Memory
 (Conversation Turns) (nomic-embed-text)     (Entity Triples)    (Turn Context)
         │                   │                       │                   │
         └───────────────────┴───────────┬───────────┴───────────────────┘
                                         ▼
                              SQLite Store (vault/memory.db)
```

---

## 5.2 The 4 Memory Subsystems

### 1. Episodic Memory (`src/memory/episodic.js`)
- Records chronologically ordered conversation turns, agent thoughts, tool execution results, and system error events.
- Allows CAIRN to recall past interactions across restarts (`searchEpisodes`).

### 2. Semantic RAG Memory (`src/memory/semantic.js` / `src/memory/rag.js`)
- Converts plain-text facts, user preferences, and uploaded documentation chunks into dense vector embeddings using local `nomic-embed-text`.
- Computes cosine similarity scores to retrieve the top-K most relevant facts for incoming prompts (`search_memory`).

### 3. Knowledge Graph Memory (`src/memory/graph.js`)
- Stores structural entity-relation triples (`Subject ──[Predicate]──► Object`).
- Enables relational queries (e.g. `Owner ──[prefersLanguage]──► Python`, `Server ──[hostsService]──► Postgres`).

### 4. Working Memory (`src/memory/working.js`)
- Short-term volatile context buffer managing prompt tokens for the active turn.
- Implements context truncation ([src/agents/agentRunner.js](../src/agents/agentRunner.js)) to keep large MCP tool outputs from overwhelming LLM context windows.

---

## 5.3 Vault Synchronization & Session Briefings

- **Vault Sync (`src/memory/vaultSync.js`)**: Automatically indexes saved scripts (`vault/scripts/`) and playbooks (`vault/skills/`) into semantic memory so ATLAS can suggest existing scripts before writing new code.
- **Session Briefings (`src/memory/sessionBriefing.js`)**: Aggregates recent system events, calendar appointments (`calendar_query`), and pending tasks (`todo_list`) into morning briefing context payloads.

---

## 5.4 Memory Tools

- **`manage_memory`**: Native tool to store (`action: "add"`) or remove (`action: "remove"`) long-term user facts.
- **`search_memory`**: Semantic search tool retrieving natural language facts and past conversation context via RAG vector search.
