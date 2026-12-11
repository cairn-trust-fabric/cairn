# ADR-0001: Default-Deny Native Tool Execution Gate

## Status
Accepted

## Context
As CAIRN expands its capabilities (browser automation, emails, SMS push), each new tool introduces security risks. Previously, new tools were implicitly allowed unless explicitly wrapped with an approval check. This created a systemic vulnerability where newly added features were "unapproved-by-default" and could perform side-effects autonomously without explicit governance. 

## Decision
Implement a Default-Deny Approval Gate in `src/tools/executor.js` for all native tool invocations. 
- All tools must explicitly be classified into `READ_ONLY_TOOLS`, `LOW_RISK_AUTO_TOOLS`, or `SELF_GATED_TOOLS` to bypass the overarching gate.
- Any tool not present in an explicit allowlist will automatically trigger an approval request (`requestApproval`), blocking execution until a human explicitly authorizes it or the request times out.

<!-- INVARIANT: ADR-0001-default-deny -->

## Consequences

### Pros
- **Secure by Default:** Any future tool added to the registry is automatically sandboxed.
- **Traceable Trust:** Enforces the principle of "Least privilege by default".
- **Centralized Security Logic:** Eliminates scattered inline checks, centralizing risk assessment.

### Cons
- **Alert Fatigue:** Misclassification of safe, high-frequency tools could annoy users.
- **Maintenance Overhead:** The allowlists must be manually updated when introducing new core tools.

### Mitigation
- Maintain a carefully curated `LOW_RISK_AUTO_TOOLS` list for notifications and local, reversible state mutations to balance security and usability.
