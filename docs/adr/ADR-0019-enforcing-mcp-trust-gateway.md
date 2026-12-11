# ADR-0019: The Enforcing MCP Trust Gateway

## Status

**Accepted** (2026-08-16). **Partially built — see the per-section table below.**

> This header said *"Proposed. Not built."* until 2026-08-31, by which point §1
> (stdio), §2 and §3 had shipped. Two separate sittings read the header instead
> of the code and concluded the gateway did not exist; the second one overwrote a
> working `bin/cairn-mcp.js` before reading it. **The state of this decision is
> the table below, and the table is checked against the code.** Handover §83.1.

| § | | Status |
| --- | --- | --- |
| 1 | stdio transport | **Built** (2.4.0) — `bin/cairn-mcp.js` |
| 1 | HTTP/SSE transport | Not built |
| 2 | every call through `executeTool` | **Built** (2.4.0) — `/api/mcp/inbound/call` |
| 3 | structured refusals | **Built** (2026-08-31) — seven denial codes, classified server-side |
| 4 | transparent sandbox redirection | Not built |
| 5 | ledger gap marker | **Built** (2026-08-31) — `src/trust/ledgerCoverage.js` |
| 6 | egress gate on served tools | **Built** (2026-08-31) — `src/gateway/mcp/inboundEgress.js` |

## Context

CAIRN speaks MCP in one direction only. `src/gateway/mcp/mcpServerClient.js`
imports `Client` and `StdioClientTransport` — CAIRN is a **consumer** of MCP
servers, discovering their tools and exposing them through its own registry.

To govern Claude Code, Cursor, LangGraph or any other agent runtime, the arrow
has to reverse: CAIRN must **serve** MCP, so that those runtimes call it and
their tool calls arrive at `ToolRegistry.executeTool()` — the choke point ADR-0001
established and everything since has protected.

This is the commercially decisive piece of v3.0. The agent framework layer is
crowded and commoditising; the enforcement substrate underneath it is neither,
and CAIRN already has the substrate. Every other v3.0 deliverable is worth less
without this one, because without it CAIRN governs only agents that chose to be
governed.

## Decision

### 1. CAIRN exposes an MCP server, over stdio and HTTP

- **stdio** for desktop runtimes launched as a subprocess (`claude_desktop_config.json`).
- **HTTP/SSE** bound to loopback by default, for runtimes that connect over a socket.

Both transports terminate in the same handler. Two transports with two
authorisation paths is how the stricter one becomes the one nobody takes — the
lesson of the four PowerShell spawn sites in handover §1.

### 2. Every served tool goes through the existing gate

No new execution path. The MCP handler resolves the calling agent (ADR-0018),
then calls `executeTool()` exactly as the orchestrator does.

This is the constraint that must survive every future change to this module.
`/api/trust/status` was deliberately narrowed to one allow-listed tool for the
same reason: a generic runner reachable from outside is a second way in, and
ADR-0001 forbids it. An MCP server is by definition reachable from outside, so
the discipline matters more here than anywhere else in the product.

### 3. A refusal is a structured MCP result, not a transport error

```jsonc
{
  "isError": true,
  "content": [{ "type": "text", "text": "GOVERNANCE BLOCK: …" }],
  "_meta": {
    "cairn": {
      "denial": "DENIAL_AGENT_UNDECLARED_CAPABILITY",
      "decisionId": "dec-…",
      "reasons": ["…"],
      "overridable": false
    }
  }
}
```

The calling model must be able to read the refusal and adapt — try a narrower
action, or explain to the user — rather than seeing a broken connection. A
transport error teaches an agent that CAIRN is unreliable; a structured refusal
teaches it what it may do. `formatDenial()` already produces the human half.

`overridable: false` is stated because it is true: a governance denial cannot be
cleared by approving it, and an agent that retries with an approval prompt is
wasting the operator's attention.

### 4. Transparent sandbox redirection

An external agent requesting `execute_command` with a high-risk payload has its
execution routed into CRUCIBLE — Windows Sandbox or Docker — without the agent
implementing any container logic. It asked to run a command; it gets the result
of the command having been run somewhere it could not damage.

The result must **disclose where it ran**. Returning sandbox output as though it
were host output is the exact defect §4 documents: a VM's environment reported as
the host's, on the same page, about the same run. `renderVerificationDisclosure`
already solves this for CAIRN's own surfaces and the same disclosure travels in
`_meta`.

### 5. When CAIRN is unavailable, the gap is recorded

A mandatory chokepoint that fails closed stops the developer's agent, and people
route around what stops them. The honest answer is not to fail open; it is to
make the hole visible.

- **Fail closed** on the tool path. An unavailable gate is not permission.
- The runtime's own configuration decides whether it proceeds ungoverned — CAIRN
  cannot prevent that and must not claim to.
- On restart, CAIRN writes a **gap marker** into the ledger: an interval during
  which it was not running, and therefore a period whose activity it cannot speak
  for.

Without the marker, a quiet ledger means "nothing happened" and "CAIRN was off"
identically. That is the §1 pattern applied to the audit trail as a whole, and it
is the single most dangerous form it could take: the evidence bundle's silence
would be indistinguishable from a clean run.

<!-- INVARIANT: ADR-0019-5-fail-closed-not-permission -->

**Built 2026-08-31** — `src/trust/ledgerCoverage.js`. Three record types go into
the same hash chain as everything else: `LEDGER_COVERAGE_OPEN`,
`LEDGER_COVERAGE_CLOSE`, `LEDGER_GAP`. The bundle carries `coverage.json`, the
gap count sits inside the signed manifest, and `VERIFY.md` §4 states the intervals
to the auditor.

Two things this decision did not anticipate and the implementation had to settle:

**A clean-shutdown record is not enough on its own.** The terminations that matter
most — SIGKILL, a panic, a power cut — run no shutdown code. Deriving the gap from
the last *decision* record instead would start it too late and silently absorb the
dead run's final idle minutes into "observed", which is this same §1 pattern one
layer in. So a running instance writes a **liveness beacon** once a minute, and an
unclean stop's gap begins at the last beat. That over-states the gap by up to one
interval. Over-stating is the only safe direction, and every gap record carries
which boundary produced it and how precise that boundary is.

**The beacon is deliberately outside the chain**, because it is mutable by design
and a chain append per heartbeat would write ~1,440 records a day saying "still
here". The consequence is stated rather than buried: host write access can shrink
a gap **not yet computed**. It cannot alter a gap already written — that is in the
chain — so the exposure is bounded, under the same threat model that makes the
ledger tamper-evident and never tamper-proof (ADR-0006).

A gap is a **fact about coverage, not a failure**. An operator shutting a laptop
overnight produces one. Nothing reconstructs the interval: replacing a known
unknown with a plausible fiction would be the failure this marker exists to
prevent, wearing a helpful expression.

### 6. Egress is governed, not only execution

For an enterprise the larger fear with autonomous agents is **exfiltration**, not
host damage. `src/trust/egressGate.js` exists and is currently applied to CAIRN's
own cloud calls.

Served tools that reach the network — `fetch_url`, HTTP MCP passthrough, any
tool matching `net:*` — go through the egress gate with the agent's declared
domain scopes enforced. The evidence bundle answers *what left this machine, to
where, at whose request* with the same prominence as *what ran*.

<!-- INVARIANT: ADR-0019-6-egress-scope-absence-is-not-grant -->

**Built 2026-08-31** — `src/gateway/mcp/inboundEgress.js`, checked before
`executeTool` so a denied call never reaches the network first.

A client declares `domains` in `vault/mcpInboundClients.json`. **The default when
that key is absent is deny**, matching the position `clientMayCall` already takes
for capabilities: *"a client declared with no capabilities may call nothing.
Absence is not a grant."* `["*"]` is available and means what it says — an
operator may have an unrestricted agent, but not by forgetting.

Host matching is on a dot boundary, not a string suffix: `example.com` admits
`api.example.com` and refuses `evil-example.com`. A suffix match is how an
allow-list gets walked through on the first attempt.

**It fails closed**, unlike the rate limiter beside it. That is availability
protection in front of a control that still runs; this *is* the control, and a
check that could not run has established nothing about what would leave.

**What it cannot see**, stated so a pass is not read as more than it is: a tool
that reaches the network without naming a destination in its arguments (the
destination is CAIRN's, not the agent's); anything a sandboxed process does, which
has its own network posture; and the response, since this asks whether the call may
be made rather than what came back.

### 7. How an agent says who it is, and what the claim is worth

**Added 2026-09-04.** ADR-0018 was built and its delegation chain could not be
reached, because nothing on the wire carried an agent identity. This is that
answer, and it rests on one asymmetry.

#### 7.1 A chain claim can only narrow, so it is accepted unauthenticated

The effective capability set is

```
operator ∩ client-grant ∩ ⋂ { manifest(a) : a ∈ chain }
```

and every term is an intersection. **Naming more agents can only ever remove**,
so the most permissive thing a caller can do is claim *no* chain — which is
precisely what every caller does today. A liar gains nothing by lying about the
chain; they can only lie themselves into a smaller set.

That is why `agentChain` arrives as ordinary data on the call, is **graded
`asserted`** like every other unverified attribute (ADR-0021 §1), and is accepted
without authentication. It buys **attribution, not authorisation**: the ledger
can say which chain claimed to be acting, and says in the same record that
nobody checked.

Spending effort authenticating it would be spending it on the term that cannot
be abused.

#### 7.2 The client NAME does not narrow only, so it must be authenticated

`client: "claude-code"` does not add a constraint — it **selects** one, and one
client's grant may be wider than another's. That makes the name a privilege
vector in a way the chain is not.

Today it has no authentication at all on the transport that matters. The middleware
trusts localhost without a token, and the name is a string in the request body, so
**any local process can claim to be `claude-code` and receive its grant.** On a
single-operator desktop that is a small window; on the headless hub it is the
whole gateway.

So the register gains a per-client `token`, required alongside the name:

- a client declared **with** a token must present it, or it resolves as
  **undeclared** — holding nothing, which is the existing shape for an unknown
  name and not a new refusal path;
- a client declared **without** one keeps working and is recorded
  `nameVerified: false`, because breaking every existing integration on upgrade is
  the product-breaking change inside a governance feature that `vaultOwner` rule 2
  and B2's grace window both refuse to ship;
- `CAIRN_GATEWAY_REQUIRE_CLIENT_TOKEN=1` makes the second case a refusal, for an
  operator who wants the window shut. The posture is the deployment's, and the
  grade is on every decision record either way — the same shape as ADR-0018 §5's
  revocation posture, deliberately, because it is the same question.

**This is what C4 was waiting for.** ADR-0019 §1 says HTTP/SSE terminates in the
same handler as stdio, and the execution plan sequences C4 after B5 because *"a
loopback bind is not an identity"*. A per-client token is the identity a socket
transport lacks, and it is the same one stdio now carries.

#### 7.3 What none of this establishes, stated rather than discovered

**That the process is the agent it claims to be.** A signed manifest says what an
agent's publisher declared it needs. A token says the operator gave this
connection that name. Neither says the code now running is that agent, and no
mechanism reachable from inside CAIRN can, because the runtime is not CAIRN's to
attest. A stolen token is a stolen identity here exactly as everywhere else.

And the unbypassability limit in this ADR's Consequences is unchanged: an agent
process with raw OS shell access outside CAIRN's proxy never reaches any of it.

## Consequences

**Gained.** Any MCP-speaking runtime becomes governable without modification.
CAIRN's audit trail spans tools it does not implement and agents it did not
write. Sandboxing becomes available to agent frameworks that have no sandbox of
their own, which is a capability they cannot easily build and a genuine reason to
adopt.

**Accepted costs.** Latency on every tool call, on the interactive path of a
developer's editor. The budget has to be real and measured, because a gateway
that makes Claude Code feel slow will be removed from the config — and a
disabled gate governs nothing. The ledger write volume this produces is what
ADR-0020 exists to keep verifiable.

**The unbypassability limit, stated plainly.** CAIRN governs what is routed
through it. An agent process holding raw shell access outside the proxy is
outside CAIRN entirely. This is a deployment property — a locked service account,
restricted host terminal access — not a software guarantee, and it must be
described that way in every enterprise conversation. Claiming otherwise would be
the largest overclaim the product could make.

**Open questions.**

- Authenticating the agent on the HTTP transport. stdio inherits the parent
  process's identity; a socket does not, and a loopback bind is not an identity.
- Whether a denied call should be retryable after an operator approves in the
  CAIRN UI, and how an agent learns that without polling.
- Per-agent rate limiting, which is a denial-of-service concern the moment the
  gateway is reachable.

## Related

- ADR-0001 — the single choke point; the rule this module must not break.
- ADR-0007 — CRUCIBLE, which does the isolation being offered transparently.
- ADR-0018 — where a third-party agent's identity and capabilities come from.
- ADR-0020 — ledger checkpointing, made necessary by this decision's volume.
- Handover §4 — sandbox disclosure, and why output must name where it ran.
