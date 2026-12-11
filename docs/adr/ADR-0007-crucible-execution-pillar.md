# ADR-0007: CRUCIBLE Execution Pillar & Runtime Containment Verification

## Status
Accepted

## Context
Prior to this decision, CAIRN defined 6 Enterprise Pillars (CAIRN, PATH, BEACON, COMPASS, ATLAS, FORGE). FORGE was responsible for autonomous code generation and verification. However, an architectural review revealed a critical separation of concerns gap:
- FORGE's contract (`code`, `language`, `targetPath`) validated code structure and synthesis, but had no contract requirement for reporting execution containment or runtime sandboxing status.
- Sandboxed code execution (`runInSandbox`) is a shared runtime capability invoked not only by FORGE, but also by general-purpose native tools (such as `run_python_sandbox`) and downstream audit services (COMPASS).
- Treating runtime containment as an uncontracted internal implementation detail of FORGE repeated the mistake identified in ADR-0006 — assuming "FORGE syntax check passed" implies the execution environment was safe and contained.

## Decision
Establish **CRUCIBLE** as CAIRN's 7th Enterprise Pillar, dedicated to isolated execution and runtime containment verification.

Concretely:
1. **Pillar Definition**: CRUCIBLE represents the Execution & Sandbox Containment boundary. It pairs with FORGE in the blacksmith register: FORGE shapes and synthesizes code; CRUCIBLE proves and tempers code under strict, controlled container isolation (Docker) before execution is trusted.

<!-- INVARIANT: ADR-0007-crucible-blocking-not-advisory -->
2. **Pillar Contract Schema**: The CRUCIBLE pillar schema is formally defined in `src/contracts/pillarContracts.js`:
   ```javascript
   crucible: {
       required: ['sandboxed', 'method'],
       types: {
           sandboxed: 'boolean',
           method: 'string',
           ranSuccessfully: 'boolean',
           reason: 'string'
       }
   }
   ```
3. **Pillar Contract Chaining**: FORGE's contract schema is updated to mandate a `crucibleResult` field referencing CRUCIBLE's execution result. A FORGE payload without an attached CRUCIBLE validation result cannot pass 7-pillar contract validation.
4. **Audit Logging Integration**: Every call to `runInSandbox` automatically evaluates against the CRUCIBLE contract schema and logs a `PILLAR_CONTRACT_EVALUATION` audit record for pillar `CRUCIBLE`. Downstream governance (COMPASS) audits CRUCIBLE's execution status directly.

## Consequences

### Pros
- Clear architectural separation of concerns between code generation (FORGE) and runtime containment (CRUCIBLE).
- Formal contract enforcement guarantees that callers and audit logs can programmatically distinguish between syntax validation, pattern filtering, and true containerized execution.
- Extends the 6-Pillar model cleanly into a 7-Pillar framework maintaining naming harmony across the ecosystem.

### Cons
- Expands the pillar contract validation suite from 6 to 7 schemas.

### Mitigation
Keep CRUCIBLE's contract schema lightweight and directly grounded in `runInSandbox`'s native output shape to eliminate translation layers and schema drift.
