# ADR-0010: Frontier Execution Under the Trust Plane, and Cost as a Governed Quantity

## Status

Proposed

## Context

CAIRN was built local-first: models execute on the operator's hardware, the cloud
orchestrates. The controls that constitute the product — the default-deny gate at
`ToolRegistry.executeTool` (ADR-0001), the hash-chained ledger (ADR-0005), the
assurance ladder whose grades are claims about what was observed (ADR-0006), sandboxed
execution (ADR-0007) — are architectural, and none of them examine which model produced
an artifact. ADR-0002 committed to model interchangeability. The question this ADR
answers is whether those foundations hold when execution itself moves to frontier cloud
models, and what new controls that move requires.

The answer to the first half is yes, with one non-negotiable carve-out, because the
trust plane governs the runtime rather than the model. The verification stance becomes
more valuable with frontier models, not less: every serious defect in this project's
history has been a model or component filling a gap with something success-shaped, and
frontier models fill gaps more convincingly. Grades derived from observation rather than
model self-report are exactly what a stronger generator needs wrapped around it.

The second half is that cloud execution introduces two things local-first made free:
**data leaves the machine**, and **inference costs money per token**. Neither is a
reason not to proceed. Both are unmanaged today only because they are invisible, and
the product's entire method is to make the invisible measured, ledgered and governed.

## Decision

### 0. Local-first is a default, not a restriction

Cloud execution is not disfavoured and must not be made awkward to choose. CAIRN grades
what it observed, whatever produced it; if a frontier model yields better-verified
outcomes, the assurance ladder will show that, and a design that blocked it would be
substituting the author's preference for the system's own evidence.

This matters most exactly where the product is most useful. On constrained hardware — the
operator's own machine runs Windows 11 Home with no Windows Sandbox and a 7b coder at
roughly 1 tok/s — local execution is not merely slower for some pillars; it is below the
capability floor. A local model producing unusable output is not a sovereignty win. It is
a failure with better data residency.

The control-plane pin in section 1 is therefore not a preference in disguise. It is what
makes unrestricted cloud execution safe to offer: because the gate, the ledger and
verification do not move, **choosing cloud does not lower the assurance floor**, and the
choice can be made on merit rather than on trust.

### 1. The control plane never leaves the machine

Three components are pinned local unconditionally and are not configurable to cloud:

- **The CAIRN gate.** Governance must fail closed when the network is down. A
  permission check that depends on a cloud round-trip is a permission check that can be
  outaged into permissiveness. It also has a sub-30ms latency budget no round-trip can
  meet.
- **The ledger.** The record of what was authorised and disclosed cannot itself be
  custodied by a party whose conduct it records.
- **All verification.** Canary-probed syntax checks, sandbox execution, acceptance
  criteria — these are observations about this machine and must run on it. A frontier
  model's claim that its code works is a claim, graded like any other.

<!-- INVARIANT: ADR-0010-1-verification-not-cloud -->

Everything else — planning, synthesis, FORGE generation, BEACON conversation — may be
backed per-pillar by a local model, a self-hosted endpoint, or a frontier provider, as
fleet configuration. Local execution, daemon management and the approval flow are
unchanged in every configuration.

### 2. Egress is a governed, ledgered action

Before any payload leaves the machine, it is classified (vault content, file contents,
memory, conversation, secrets) and checked against policy at the gate like any other
capability. The ledger records what left, to whom, and under which policy. The ledger
currently answers "what was authorised"; it must also answer "what was disclosed".
Secrets and the vault path never leave under any policy — existing mandates, now
enforced at a choke point rather than by convention.

Endpoints are classified by **trust boundary, not software**. A vLLM server on the
operator's own network inherits local-class data policy; a rented GPU running the same
vLLM is a cloud provider and passes the egress gate. Configuration declares the
boundary per endpoint; the ledger records which boundary each call crossed.

### 3. Cost is measured, attributed and disclosed — never estimated silently

- Every cloud call's actual usage (already returned by all three adapter paths) is
  converted to currency and written to the ledger, attributed to contract, pillar,
  session and model.
- Prices are **data, not constants**: a dated `pricing.json` the operator can read and
  edit. Every cost figure carries the price-sheet date it was computed from, and a
  figure computed from a stale sheet is disclosed as such.
- Cost is surfaced where the work is: a per-transaction line in the terminal feed as
  each cloud call completes, and cumulative rollups (by day, pillar, model) in
  Settings. The existing token counters are the seed of this surface.
- The comparison metric is **cost per accepted contract**, not cost per call. A cheap
  model that fails acceptance and triggers repair loops costs more than a frontier
  model that passes first time; only measurement against acceptance criteria makes that
  visible. Cross-provider token counts are not comparable (different tokenizers);
  comparison is in currency.
- A cost that was not measured is shown as **not measured** — the same rule the fleet
  panel applies to throughput. No figures interpolated from parameter counts or price
  sheets.

### 4. Budgets are enforced at the gate, and degradation is never silent

Per-task, per-day and per-pillar ceilings are checked in the default-deny gate before
dispatch. A soft threshold raises an alert through the standard dispatch path (Windows
notification plus `alerts.log`, reaching the operator with CAIRN closed). A hard
ceiling stops and states what was not done and why.

Two rules outrank the numbers:

- **Fail closed.** An unreachable meter means no frontier call, not a free one.
- **No silent downgrade.** Substituting a cheaper model to stay under budget is a
  legitimate decision made at the gate, ledgered, and visible in the output's
  provenance. Made invisibly, it is the operator asking for one model's quality and
  receiving another's — the same defect as a normalisation function rewriting an
  accepted `:14b` to `:7b`, wearing a finance justification.

### 4a. What the operator is told when a pillar is set to cloud

Disclosed at the point of choice, covering only what actually changes:

- **What leaves the machine** — the data classes for that pillar, and to whom.
- **What it costs** — measured per call once traffic exists; "no measured cost yet"
  before, never a projection dressed as a measurement.
- **Determinism: not established** — the provider does not guarantee reproducibility and
  may change the model behind a stable alias.
- **Offline is a cliff, not a slowdown** — the pillar becomes unavailable, not slow.
- **If the model is shared** — how many pillars use it, so it is clear that one rate
  limit degrades all of them at once.
- **What does not change** — governance, the ledger, sandboxed execution and
  verification remain local. Assurance grades are unaffected by the choice.

The last item is the purpose of the disclosure. Everything above it is a genuine
trade-off the operator should weigh; the assurance floor is not one of them.

### 5. Provenance and honest determinism

Every generated artifact records provider, model string and version fingerprint in its
evidence. Providers update models behind stable aliases; outcome routing statistics are
therefore keyed by model+fingerprint, and skill-library prior art keeps its existing
re-verification mandate, which was written for exactly this.

Cloud inference is not reproducible even at temperature 0, and the model can change
between calls. The assurance ladder already has the vocabulary: cloud-generated
artifacts carry `deterministic: not established`, with the reason. Local paths retain
the stronger grade. This is disclosure, not regression.

### 6. Failure classification extends to the cloud, including refusals

The `classifyEnvironmentFailure` discipline applies to API failures: rate limit, quota,
retired model, invalid key and network failure are each distinguished from "the request
was wrong", as the orchestrator's routing path already does. One class is new and
critical: **a safety refusal is a classified environment condition, never material to
synthesise into prose.** Frontier models refuse more often, differently, and mid-task;
a refusal wearing the costume of an answer is the `"status"` incident again, at
execution scale.

### 7. Prompt cost is engineered and regression-tested

Measured tokens are attributed per prompt section (rules, vault context, history) so
growth is visible. The existing RAG history compression is preferred over dumping
turns; provider prompt caching is used for the stable prefix with the saving measured
rather than assumed. A test fails when the routing prompt's token count grows
materially — prompt growth compounds across every call and is currently invisible in
exactly the way silent failures are. Skill reuse that skips planning is recorded as
tokens saved, giving Tier-1 learning a measurable economic value.

## Consequences

### Pros

- The USP sharpens. Competitors differentiate on model quality; CAIRN differentiates on
  a trust plane that is model-agnostic. "Bring any frontier model; the controls do not
  move" is a stronger claim than "local-first", and it is checkable.
- Spend becomes inventory: attributed, alertable, comparable per outcome — instead of a
  monthly surprise.
- The sovereignty story survives cloud adoption because egress is recorded per call
  against a declared policy, rather than assumed away.

### Cons

- Egress classification is genuinely new surface and must exist before the first
  cloud-backed execution pillar ships; retrofitting it after data has flowed is not
  recoverable.
- Cost attribution has real bookkeeping: retries, repair loops and synthesis calls are
  spend and must be attributed, or the headline call misstates the price of an outcome.
- Latency changes the character of tight loops. FORGE repair cycles that were free
  become slow and billable; repair must be bounded by cumulative cost as well as
  attempt count.
- Offline becomes a capability cliff for cloud-backed pillars rather than a degraded
  mode. `describeVerificationCapability` already discloses per-language limits; the
  same surface must disclose per-pillar execution availability.

### Mitigation

Build in the order that keeps every intermediate state honest: metering and surfacing
first (measurement with no behaviour change), then budgets (enforcement of measured
quantities), then egress (before any cloud-backed execution pillar), then per-pillar
providers, then cost-aware routing (which needs the accumulated observations). Each
phase ships with tests proving its failure cases, per the standing discipline.

## Related

- ADR-0001 (default-deny gate) — budgets and egress enforce at the same choke point.
- ADR-0002 (model interchangeability) — extended from local models to providers.
- ADR-0005 (observability and provenance) — the ledger gains disclosure and spend.
- ADR-0006 (honest disclosure) — "not measured", "not established", dated prices.
- ADR-0008 (tiered execution assurance) — grades unchanged; provenance added.
