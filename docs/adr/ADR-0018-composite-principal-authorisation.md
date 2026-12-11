# ADR-0018: Composite Principal Authorisation and Signed Agent Manifests

## Status

**Accepted** (2026-08-16). **Built 2026-09-03** (v3 B5). Target was v3.0 Alpha.

| § | | Status |
| --- | --- | --- |
| 1 | signed agent manifests | **Built 2026-09-03** — `src/trust/agentManifest.js`, Ed25519 over `canonicalPolicyJson`, expiry re-checked on every read |
| 1 | narrow capability scopes | **Built 2026-09-03** — `src/trust/agentScopes.js`, one mapping function to CAIRN's three |
| 2 | composite resolution | **Built.** Operator ∩ package ∩ inbound client ∩ chain, intersected at the one choke point |
| 2 | delegation chain and depth | **Built 2026-09-03** — `src/trust/agentChain.js`; intersection over the whole chain, depth is the minimum |
| 3 | `exec:host` withheld from inbound agents | **Built 2026-09-03.** Structural: `inboundScopeRequiredFor` has no input that answers `exec:host`, and the executor routes or refuses |
| 4 | denials name the failing principal | **Built 2026-09-03** — `src/trust/denialCodes.js`, plus a seventh code §4 did not have |
| 5 | revocation | **Built 2026-09-03** — `src/trust/agentRevocation.js`; an unavailable list is `null`, never empty |

> **This header was a paragraph reading "Not built", and it was wrong in both
> directions at once — checked on 2026-09-03 by B5's T0.** §2 is half-implemented
> and has been since before this ADR was written: `packageMayUse` was cited here
> as the precedent, and `inboundClients` had already generalised it. §3 was not
> merely unbuilt but had a live path through it. A table rather than a sentence,
> for ADR-0021's reason: a prose status line is how this project has now three
> times concluded that a built thing was unbuilt, or the reverse.

## Context

`authorizeAction()` resolves **one** principal: the OS user, via
`resolveIdentity()` — Windows SID, username, clearance, capabilities. Everything
else about the request is anonymous. When an autonomous agent runs a tool, the
ledger records the human who launched CAIRN, not the agent that chose the action.

> **CORRECTED 2026-09-03.** The paragraph above stopped being true before it was
> read. `authorizeAction()` takes `packageName` and `client`, and intersects both
> with the operator — so the request is not anonymous and the composite is not
> absent. What survives, and is the sentence this ADR should have written, is
> narrower: **the ledger's `actor` is the human, and the agent is in the payload.**
> Those are different queries, and an incident review runs the first one.

There is already one exception, and it is the seed of the right design.
`packageMayUse(packageName, capability)` refuses a marketplace package any
capability it did not declare at install time, at the same choke point, and its
refusal is explicit about what was declared. That is a second principal being
consulted, and it works.

v3.0 makes this the normal case rather than the exception: Claude Code, Cursor,
LangGraph, marketplace agents and internal specialists all acting through CAIRN,
each needing an identity of its own. Without one:

- The ledger cannot answer *which agent* did something, only which human was
  logged in.
- An agent can attempt anything the operator could, because the operator's
  clearance is the only ceiling.
- "Agent trust" has nothing to attach to.

## Decision

### 1. Signed agent manifests

`vault/agents/<agent-id>/agent-manifest.json`, Ed25519-signed by its publisher,
verified with the same canonicalisation `policyManager.js` already uses for
corporate policy — one implementation of canonical JSON, not a second one that
can drift.

```jsonc
{
  "agentId": "claude-code-dev",
  "publisher": "anthropic",
  "version": "1.4.0",
  "capabilities": ["fs:read", "fs:write:workspace", "exec:sandbox", "net:http:api.github.com"],
  "maxDelegationDepth": 1,
  "issuedAt": "…",
  "expiresAt": "…",
  "signature": "…"
}
```

Capability scopes are **narrower than CAIRN's internal three**
(`read`/`write`/`execute`), because `execute` is not one permission: running in a
container and running on the host are different risks and must be separately
declarable. The mapping from a scope to CAIRN's internal capability is one
function, so the gate keeps a single notion of what a tool needs.

Expiry is re-checked **on every read**, not at load — ADR-0016's finding, which
cost a live fail-open in the corporate policy path. The same cache shape will
otherwise reproduce the same bug.

### 2. Composite resolution, with delegation

The proposal's formula was:

```
Authorized = (Cap ∈ Operator) ∧ (Cap ∈ AgentManifest) ∧ (¬PolicyViolation)
```

It is missing a term, and the omission is the classic failure of capability
systems. If agent A holds `exec:sandbox` and invokes agent B, an intersection of
operator ∩ agent says nothing about what B receives, and the natural
implementation lets B inherit A's clearance. That is the confused deputy: the
privileged party is persuaded to act for the unprivileged one.

```
Authorized(cap, chain) =
      cap ∈ OperatorCapabilities
    ∧ cap ∈ ⋂ { manifest(a).capabilities : a ∈ chain }
    ∧ depth(chain) ≤ min { manifest(a).maxDelegationDepth : a ∈ chain }
    ∧ ¬CorporatePolicyViolation(cap)
```

**Clearance is monotonically non-increasing along the delegation chain.** The
intersection over the whole chain, not just the acting agent, is what enforces
it: a sub-agent can hold at most what every agent above it holds.

The chain itself is recorded in the decision record's `policyContext`, beside the
policy digest ADR-0016 put there. A ledger that says "agent B did this" without
saying who asked B cannot answer the question an incident review will actually
ask.

### 3. `exec:host` is not grantable to a third-party agent

It may appear in a manifest; it will never be granted to an agent arriving
through the MCP gateway (ADR-0019). Structurally unavailable, not
policy-refusable.

The reasoning is §4's, applied again. When Windows Sandbox is available,
PowerShell goes to it *always*, with no pattern matching, because the VM is a
strict superset of what the container can verify — there is no script the weaker
path handles better, only ones it happens not to fail on. The same holds here: if
containment is the product's proposition, an external agent that can request and
receive host execution dissolves it. First-party signed agents and the operator
retain host execution; that is a different trust relationship and it is stated.

### 4. Denials name which principal failed

```
DENIAL_OPERATOR_CLEARANCE          the human lacks it
DENIAL_AGENT_UNDECLARED_CAPABILITY the agent never declared it
DENIAL_DELEGATION_DEPTH            the chain is deeper than some link permits
DENIAL_AGENT_UNVERIFIED            manifest signature invalid, expired or revoked
DENIAL_CORPORATE_POLICY            enterprise rule
DENIAL_POLICY_EMPTY                no rules loaded (ADR-0016)
```

Distinct codes because the remedies are entirely different — grant the human a
role, reinstall the agent with a wider manifest, restructure the delegation, or
change corporate policy — and a single "denied" string sends an operator to
guess among four unrelated actions.

### 5. Revocation

A signature proves provenance **forever**, including for a version now known to
be malicious. Verifying it is necessary and not sufficient.

A signed revocation list distributes on the same channel as corporate policy,
listing `(publisher, agentId, version-range)` with a reason. Checked at the same
point as the manifest signature.

**A revocation list that cannot be fetched must not be treated as empty.** The
posture — refuse unverified agents, or run with the last known list and disclose
its age — is a deployment decision, and the age of the list travels with every
decision record either way. An unreachable list silently meaning "nothing is
revoked" is this project's recurring defect with a new subject.

## Consequences

**Gained.** The ledger answers *which agent*, under *whose* authority, through
*what* delegation chain. An agent cannot exceed its declared capabilities even
when the operator has more. Over-declaration becomes visible and measurable —
capabilities declared but never exercised is a real risk signal, and unlike a
"policy interception rate" it has one interpretation.

**Accepted costs.** Every agent needs a publisher key and a signing step, which
is friction for internal development; a development mode with unsigned manifests
must therefore mark every resulting decision record as unverified rather than
loosening the check. Manifest verification is on the hot path — it is cached, and
the ADR-0016 rule applies: expiry and revocation are re-checked on every read,
never once per process.

**Not solved.** A signed manifest says what an agent *declared*, not what its
model will attempt. Runtime gating on every turn remains necessary; this decision
reduces blast radius, it does not make an agent trustworthy. And an agent process
with raw OS shell access outside CAIRN's proxy bypasses all of it — the
unbypassability limit stated in ADR-0019 and in the v3.0 proposal's threat model.

## Related

- ADR-0001 — the single choke point this extends.
- ADR-0016 — policy provenance; expiry re-checking and the `policyContext` record.
- ADR-0019 — the MCP gateway, which is where third-party agents acquire an identity.
- `src/marketplace/packageManifest.js` — `packageMayUse`, the working precedent.
