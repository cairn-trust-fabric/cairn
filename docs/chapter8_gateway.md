# Chapter 8: Gateway, MCP & Enterprise Connectors

## 8.1 Gateway & Integration Layer Overview

**CAIRN Trust Fabric** connects to local developer tools, Model Context Protocol (MCP) servers, and enterprise SaaS environments through its **Gateway & Connector Manager** ([src/trust/connectorManager.js](../src/trust/connectorManager.js)).

```
                       CAIRN Core Engine (server.js)
                                     │
         ┌───────────────────────────┼───────────────────────────┐
         ▼                           ▼                           ▼
Model Context Protocol (MCP)   Enterprise Connectors      Local Workspace Glob
(mcpServerClient.js)          (connectorManager.js)      (vault/connectors.json)
  ├── Stdio / SSE Transports    ├── GitHub / GitLab        └── Workspace Docs (.md)
  └── vault/mcp_servers.json    ├── Atlassian Jira / Conf
                                ├── SharePoint / Azure AD
                                └── ServiceNow
```

---

## 8.2 Model Context Protocol (MCP) Client Integration

CAIRN natively acts as an **MCP Client** ([src/gateway/mcp/mcpServerClient.js](../src/gateway/mcp/mcpServerClient.js)), allowing agents to dynamically discover and invoke external tools provided by third-party MCP servers.

### Architectural Features
1. **Dynamic Server Discovery (`vault/mcp_servers.json`)**: On boot, CAIRN reads registered MCP server endpoints (stdio command binaries or SSE HTTP URLs) from `vault/mcp_servers.json`.
2. **Dynamic Tool Schema Ingestion**: Connects to active MCP servers, discovers exposed tool schemas, and registers them dynamically into `toolRegistry`.
3. **Governance Choke Point Enforcement**: All MCP tool invocations pass through `toolRegistry.executeTool()` to enforce default-deny governance checking before reaching the remote MCP server.
4. **Context Truncation Protection**: MCP tool outputs exceeding context limits are truncated to protect local model memory buffers from context overflow.

---

## 8.3 Enterprise Connectors (`src/trust/connectorManager.js`)

CAIRN features a dedicated **Connector Manager** supporting Enterprise evidence ingestion, documentation sync, and issue tracking across 6 major system types:

1. **GitHub / GitLab Enterprise**:
   - **Auth**: Personal Access Token (PAT) or OAuth2.
   - **Capabilities**: Issue tracking, commit evidence ingestion (`gitAdapter.js`), pull request reviews, repository globbing.
2. **Atlassian Jira**:
   - **Auth**: API Token / Basic Auth.
   - **Capabilities**: `jira_create_issue`, `jira_search_issues` via JQL, ticket evidence ingestion (`jiraAdapter.js`).
3. **Atlassian Confluence**:
   - **Auth**: API Token.
   - **Capabilities**: `confluence_get_page`, space indexing.
4. **Microsoft SharePoint / Azure AD**:
   - **Auth**: Client Credentials / App Registration Certificates.
   - **Capabilities**: Graph API v1.0 document indexing.
5. **ServiceNow**:
   - **Auth**: OAuth2 / Basic Auth.
   - **Capabilities**: Incident management and change request tracking.
6. **Local Workspace Connector**:
   - **Capabilities**: Local file system globbing (`docs/**/*.md`, `README.md`) for workspace RAG ingestion (`workspaceAdapter.js`).
