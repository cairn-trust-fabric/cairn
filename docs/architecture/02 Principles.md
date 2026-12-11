# CAIRN Constitution
## The Principles of the CAIRN Trust Fabric

These are the immutable principles of the CAIRN platform. Every feature, PR, and architectural decision must be evaluated against these tenets. If a proposal does not strengthen these principles, it is rejected.

1. **Trust before autonomy.**
   Autonomy without verifiable trust is a liability. CAIRN must prove its trustworthiness before it is granted the authority to act independently.

2. **Least privilege always.**
   No component, agent, or tool should have more access than is strictly necessary to perform its immediate function. We default to deny.

3. **Every action is attributable.**
   There are no anonymous operations in CAIRN. Every state change, file modification, and external request must map back to a specific identity and intent.

4. **Every decision is explainable.**
   The chain of reasoning leading to an action must be visible, understandable, and preserved. Black-box execution is not permitted for critical operations.

5. **Memory must never fabricate.**
   Memory is evidence, not opinion. The memory subsystem must faithfully retrieve and present historical state without hallucination or subjective interpretation.

6. **Execution is deterministic.**
   Given the same state, policy, and intent, the Execution Engine must produce the same sequence of tool invocations.

7. **Identity precedes authority.**
   Before any policy is evaluated or action executed, the identity of the requester (human or agent) must be cryptographically or structurally verified.

8. **Human oversight can always intervene.**
   There must always be a mechanism for a human operator to halt, override, or rewind an autonomous process.

9. **Evidence is preserved.**
   Audit logs are not debug tools; they are the permanent, tamper-evident record of the system's behavior. They must be preserved securely.

10. **The system remains sovereign by default.**
    CAIRN prioritizes local execution, local models, and local data. External cloud dependencies are explicitly opt-in and bound by the same security policies as local execution.
