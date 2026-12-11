# ADR-0006: Honest Disclosure Over Absolute Claims

## Status
Accepted

## Context
An early framing of CAIRN's trust goal was "never provide an insecure, non-compliant, or wrong answer." This project's own history shows that standard cannot be met by any LLM-based system — the SpaceX Starship response fabricated a model designation and misdated an event after citation and date-anchoring rules were already in place; the original FORGE verification pipeline claimed "Zero-Failure" while only checking syntax validity and four regex patterns, never actually observing runtime behaviour; `run_python_sandbox` claimed isolation while running unsandboxed on the host behind a regex filter over four import statements. In each case the gap wasn't a missing feature to build until "never wrong" was reached — it was a claim stronger than the mechanism underneath it could support.

## Decision
Replace "never wrong" as a design target with: **when we are wrong, we are provably, immediately, and auditably wrong, caught before it causes harm, and disclosed rather than hidden.**

Concretely, this means:
- A verification or safety mechanism that cannot deliver what it claims must say so in its actual output, not just in a code comment. `runInSandbox` returns `sandboxed: false` with a plain-language reason when Docker isn't available, rather than silently falling back to unsandboxed execution or skipping the check quietly.
- Naming must match capability. "Strix Security Audit" implied a full security audit; the actual mechanism is four regex patterns. It is now named and documented as a static pattern pre-filter, with its known bypasses tracked as executable tests (`tests/forge_verifier.test.js`) rather than left as an unstated limitation.
- A limitation, once known, gets a test that proves it, not just a comment that mentions it. This is what "demonstrable" means in practice — a claim about what a system does or doesn't catch should be checkable by running a test, not just trusted.
- Defense-in-depth, not a single claimed guarantee. FORGE verification is now three independent stages (syntax, pattern pre-filter, real sandboxed execution) precisely because no single stage can carry the weight "verified" implies alone.
- **7-Pillar Fleet Transparency**: Sharing physical models across pillars (e.g., a single SOTA coding model serving both FORGE code synthesis and CRUCIBLE sandbox repair) is a valid, hardware-efficient optimization. However, hiding this mapping behind a simplified "3-bucket" abstraction (Planner/Synthesiser/Chat) creates an architectural illusion. Fleet intelligence, setup wizards, and audit reports must explicitly disclose all 7 Pillars (CAIRN, PATH, BEACON, COMPASS, ATLAS, FORGE, CRUCIBLE) and disclose the exact physical model and embedding engine assigned to each pillar.

## Consequences

### Pros
- Claims made to users and to enterprise customers are ones the system can actually back with evidence (audit log, citation trail, test suite) rather than marketing language that the first sufficiently-motivated failure disproves.
- Failure modes become inventory (tracked, tested, visible) instead of surprises.
- Forces every "verified" or "audited" label in the codebase to be checked against what actually happens underneath it — this ADR is itself the result of doing that check on FORGE and the sandbox.

### Cons
- Less impressive-sounding in isolation than an absolute guarantee. "We catch it fast and tell you" is a harder sell in a single sentence than "never wrong."
- Requires ongoing discipline — every new "verified"-sounding feature needs the same scrutiny this ADR applied to FORGE and the sandbox, or the gap between claim and mechanism reopens elsewhere.

### Mitigation
Treat any function or tool whose name implies a guarantee (verify, audit, sandbox, secure) as requiring an explicit review of what it actually checks before it ships, following the same pattern as ADR-0001's tool classification review.
