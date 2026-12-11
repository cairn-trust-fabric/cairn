# ADR-0005: Absolute Observability & Audit Provenance

## Status
Accepted

## Context
Commercial platform trust demands absolute auditability. Every decision, pillar execution, model inference, tool invocation, and verification pass must be traceable end-to-end without silent log drops or uncaptured exceptions.

## Decision

### 1. End-to-End Trace ID Propagation
- Every user prompt or daemon trigger generates a globally unique `traceId` (UUID v4).
- The `traceId` is propagated down through the Orchestrator, Cloud Librarian, Pillar Contracts, FORGE Verifier, Tool Gatekeeper (`CAIRN`), and Local Fleet execution.

### 2. Immutable Audit Provenance Logging (`vault/audit.jsonl`)
- Every execution event is appended to an append-only JSON Lines audit file (`vault/audit.jsonl`).
- Each audit entry captures:
  - `traceId`: Execution session identifier.
  - `timestamp`: ISO-8601 UTC timestamp.
  - `pillar`: Targeted pillar (`CAIRN`, `PATH`, `BEACON`, `COMPASS`, `ATLAS`, `FORGE`).
  - `model`: Exact model tag used for inference.
  - `contractCompliant`: Boolean indicator of schema compliance.
  - `strixAuditPass`: Boolean indicator of Strix security check.
  - `executionTimeMs`: Total execution duration.
  - `telemetry`: Tokens per second, prompt tokens, completion tokens.

### 3. Non-Swallowable Error Logging
- Errors occurring during tool execution, model inference, or schema validation MUST NOT be silently caught or swallowed.
- Unhandled exceptions are formatted into structured error objects, logged to audit provenance, and surfaced to telemetry dashboards.

## Consequences

### Pros
- **Commercial Audit Compliance:** Full forensic audit log available for enterprise security compliance.
- **Observability:** Simplifies debugging and latency profiling across complex multi-agent flows.

### Cons
- **Disk Usage:** `vault/audit.jsonl` grows continuously and requires periodic log rotation.
