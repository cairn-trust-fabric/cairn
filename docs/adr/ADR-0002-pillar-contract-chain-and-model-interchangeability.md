# ADR-0002: Pillar Contract Chain & Model Interchangeability

## Status
Accepted

## Context
As CAIRN scales toward a commercial product, system execution must maintain absolute consistency, accuracy, and repeatability regardless of model hallucinations, parameter updates, or model provider swaps (cloud vs local). 

Previously, inter-module communication relied on informal prompt conventions or unstructured outputs. If an underlying model hallucinated missing fields or altered its response format, downstream execution steps could crash or fail silently.

## Decision
Establish the **7 Enterprise Pillar Contract Chain** with strict JSON Schema validation and typed input/output invariants across all pillar boundaries:

1. **CAIRN (Enterprise Trust & Security Gate):** Enforces Default-Deny tool gating, permission validation, and execution sandboxing.
2. **PATH (Workflow Intelligence & Router):** Decomposes user intent into validated task execution graphs.
3. **BEACON (Operational Awareness & Live Interaction):** Manages user-facing conversational telemetry and real-time streaming updates.
4. **COMPASS (Governance Intelligence & Audit Provenance):** Computes Chain-of-Thought (CoT) justifications and verifies immutable audit log entries.
5. **ATLAS (Knowledge Infrastructure & RAG Memory Vault):** Manages contextual knowledge vectors and fact retrieval within strict security boundaries.
6. **FORGE (Integration Platform & Autonomous Coder):** Generates and verifies code artifacts, operating within an automated test and repair cycle.
7. **CRUCIBLE (Isolated Execution & Sandbox Verification Engine):** Enforces isolated runtime containment, sandboxed code execution, and defect repair verification (see ADR-0007).

### Key Guarantees:
- **Contract Boundary Enforcement:** At every pillar boundary (`runLocalModel` or cloud adapter), response payloads are parsed and validated against strict schemas (`src/contracts/pillarContracts.js`).
- **Model Interchangeability:** Models can be swapped, upgraded, or re-routed at runtime without code changes or platform disruption, provided their outputs satisfy pillar contract invariants.
- **Fail-Fast Schema Retries:** Malformed model responses automatically trigger a single structural retry with schema context before escalating to fallback models.

## Consequences

### Pros
- **Commercial Reliability:** Eradicates platform crashes caused by model hallucination or structural output drift.
- **Vendor & Scale Independence:** Local Ollama models (3B to 70B+) and Cloud LLMs can be swapped transparently.
- **Strict Provenance:** Every pillar contract execution emits a traceable audit log entry.

### Cons
- **Schema Overhead:** Requires continuous maintenance of JSON schema definitions when expanding pillar capabilities.
