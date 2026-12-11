# ADR-0024: No Learned Model in the Authorisation Path — Not Yet, and Only One Way

## Status

**Accepted** (2026-09-28). **Deferred by decision** — nothing is built, and two
things that are already true are now held by tests so that "not yet" cannot
lapse quietly.

| §   |                                                                | Status                                                                                                                                          |
| --- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | no probability on a governance artefact                        | **Held** for the decision record — `tests/decision_evidence_fidelity.test.js`, `tests/idr_lifecycle.test.js`. **Open** on the ledger — see §1.1 |
| 2   | no learned model in the authorisation path                     | **Held** — `tests/authorisation_path_has_no_model.test.js`                                                                                      |
| 3   | if one is ever added, it may only add friction                 | **Condition** on any future build. Nothing to test until something exists                                                                       |
| 4   | no training on decisions the model influenced                  | **Condition** on any future build                                                                                                               |
| 5   | when this is revisited, and the one form permitted before then | **Standing**                                                                                                                                    |
| 6   | what the proposal got right                                    | **Kept** — most of it is already how CAIRN works                                                                                                |

## Context

### The proposal

On 2026-09-28 the operator brought an external assessment, _"Laya is genuinely
interesting for CAIRN"_, proposing a small learned decision model inside CAIRN's
execution boundary. It is not in this repository; the original is a Word
document the operator holds. It is summarised here closely enough that this
record stands without it.

Laya, as the document describes it, is not a generative model. It answers typed
questions about a supplied state with a probability distribution: **choice**
("which of these?"), **score** ("how much?") and **noul** ("how likely is this
proposition true?"). The document places it between deterministic policy and the
LLM:

- **Level 0** — hard rules that must never be probabilistic: identity,
  permissions, credential scope, mandatory approvals, protected resources.
- **Level 1** — Laya: classification, risk estimation, routing, escalation,
  anomaly detection, whether approval or a sandbox is required, tool selection,
  policy interpretation.
- **Level 2** — the frontier or local LLM, for reasoning.

It is careful in the right places. It says CAIRN must remain the authority, that
"probability ≠ truth", that a false allow matters far more than a false deny,
that the published benchmarks are immature, and that the product should never
say "Powered by Laya". It proposes an immutable Decision Record carrying the
model's identity and output, and a three-phase plan: evaluate un-tuned against a
synthetic suite, measure, then **fine-tune on CAIRN's own execution history**.

**The document's figures are its own and were not verified for this record:** a
421M-parameter ModernBERT-large model of roughly 808 MB, an ONNX Runtime route
for Node with no Python at runtime, 0.766 on a typed-decision benchmark against a
published 0.727 for the comparator, and 0.362 for the same checkpoint before
fine-tuning. The argument below does not rest on any of them being exact.

### What CAIRN is, measured on the day

- **The authorisation path calls no model.** The transitive import closure of
  `src/trust/governanceGate.js`, `src/trust/policyEngine.js` and
  `src/trust/egressGate.js` is **35 files**. None imports a model runtime or SDK,
  and none calls a model endpoint. The only mention of one anywhere in it is
  `config/index.js` _defining_ the Ollama URL.

    The first measurement said 27. The walker saw `import` only at the start of a
    statement, so every module the gate loads lazily — `const m = await
import('…')`, eight of them, including `src/api/approvals.js` and the three SSO
    modules — went unread. The test's self-check on synthetic input found it on its
    first run. The 35 is the corrected figure.

- **Confidence scores were already refused, after an incident.** On 2026-08-18
  CAIRN asserted, filed under _Facts_, that evidence was missing which the prompt
  had supplied. `src/trust/decision.js` and `HANDOVER.md` §29.3 ("What not to
  build") record the response: _`Confidence: 0.87` on a governance artefact is
  fabricated precision_. Provenance is a **count** — how many figures traced to
  supplied evidence — never a score.

- **The Decision Record the document proposes already exists.**
  `src/trust/idr.js` (§29 Phase 4) writes identified decision records to
  `src/trust/ledgerStore.js`: SHA-256 chained over SQLite, verified by
  `verifyChain()`, checkpointed, and exported in the compliance evidence bundle,
  where an auditor can re-derive every hash with tools CAIRN did not write.

- **The installer is 146.2 MB** (`CAIRN-Trust-Fabric-Setup-2.10.8.exe`, 146,170,310
  bytes). A model of the stated size would multiply the download by roughly five
  and a half for a local-first product.

- **There is no execution corpus.** CAIRN does not collect one, and the nearest
  indicator of how much use there has been is small: on 2026-09-27 the release
  pages recorded 26 binary downloads across every version ever published.

## Decision

### §1 No probability on a governance artefact

<!-- INVARIANT: ADR-0024-1-no-probability-on-a-decision-record -->

Nothing a model produces is shown to a customer or written to an auditor-facing
artefact as a probability or a confidence. This restates §29.3 and extends it to
**any** model, not only the one being governed.

**What is held, precisely.** The invariant is named for the decision record, not
for every governance artefact, because only the decision record is true to it
today: `decision.js`'s fidelity summary and the IDR payload carry counts and no
score, and two tests assert it. The ledger is a governance artefact too, and it
does carry a confidence — §1.1. Naming the invariant for the wider rule would
have made the enforcement register claim something the vault disproves.

The document's own product mock-up is the case in point:

> CAIRN Trust Decision · Decision: REQUIRES APPROVAL · **Confidence: 94%**

That line is the artefact §29.3 removed. The document's number would be
differently sourced — a calibrated classifier, not the governed model grading
itself — and that is a fair distinction. **It is not one a reader of the record
can see.** On the page, a classifier's 94% and a model's self-assessed 94% are the
same glyphs, and both invite the same misreading: that something measured the
decision's correctness. Nothing did.

#### §1.1 The ledger already has the slot, and it is already wrong

This was found while writing this record, and it corrects `HANDOVER.md`, which
places the `confidence: 1.0` default only in `schemas.js` and the unchained
`/api/v2` archive and says nothing on the chained path carries the field.

The chained ledger does. `decision_ledger` declares `confidence REAL NOT NULL
DEFAULT 1.0`, `appendDecision()` defaults it to `1.0`, the field is **inside the
hashed body**, and `src/compliance/evidenceBundle.js` exports it to the auditor.
In the operator's own vault on 2026-09-28:

| `confidence` | records | what wrote it                                                                                               |
| ------------ | ------- | ----------------------------------------------------------------------------------------------------------- |
| `1`          | 2,039   | the default. Nothing computed it                                                                            |
| `0.5`        | 14      | `ledgerCoverage.js`: a `LEDGER_GAP` whose start is only a lower bound. A two-valued flag, not a probability |

Neither is learned, so §2 is not breached. But it matters here for two reasons.
Every auditor-facing record currently carries a confidence of 1.0 that nobody
computed, which is the fabricated precision §29.3 forbids, on the one artefact
whose proposition is that it need not be trusted. And **it is exactly the column
a learned model's output would be written into** — inside the hash chain, where
nothing written can ever be taken back.

Removing the field changes the hashed body and needs a versioned record format;
that is its own piece of work and is not done here. Until it is done, no learned
component may be proposed under §5, because the obvious integration would put its
output in that column.

### §2 No learned model in the authorisation path

<!-- INVARIANT: ADR-0024-2-no-learned-model-in-the-authorisation-path -->

Whether an action proceeds is decided by code that can be read, and asserted
over, by a test. No module in the import closure of the three gate modules may
import a model runtime or SDK, or call a model endpoint.

This is true today and was true before this record. It is written as an
invariant because a decision _not_ to build something is the easiest kind to
lose. The day before this record, the build was found shipping the licence minter
to every customer while `licenseManager.js` said, in a sentence nobody had
re-read, that it ran "on the mint machine, not the product". Intent written down
is not intent held.

**Scope.** The closure of `governanceGate.js`, `policyEngine.js` and
`egressGate.js`. `tools/executor.js` is not in it: it runs what the gate has
already authorised, and some of its tools call models. The test cannot see an
import whose path is computed at runtime, or a model reached through a channel
outside the closure; neither exists today, and a change that introduces one to
evade this rule is a change that needed this ADR amended first.

### §3 If a learned model is ever added, it may only add friction

"The model advises and CAIRN decides" is true only if CAIRN's rules already
determine the outcome — in which case the model changed nothing. The moment
policy reads `if p(approval) > 0.5 then require_approval`, the model **is** the
authority, wearing a deterministic wrapper. The determinism is in the threshold,
not in the decision.

There is one arrangement in which the claim is true and stays true:

> **The model's output may raise the requirement on an action — to logging, to
> a sandbox, to approval, to refusal — and may never lower it.** It cannot
> authorise, downgrade, skip a check, or satisfy one.

A false "this looks risky" costs an interruption. A false "this looks fine" is
the incident the proposal itself warns about, so a "fine" must have **no effect
at all**. Under that rule the model is not a decision engine; it is a detector
that can only add caution. That is narrower than the proposal, and it is the
part worth having: every rules engine has a gap for what nobody anticipated, and
a learned detector is a reasonable thing to point at that gap.

It is also the only version whose central property **can be tested**, which is
the only kind of property `docs/CLAIMS.md` accepts. "Calibrated" is a statistical
statement about a sample. "Never less strict than the rules alone" is an
assertion over every input: for any state, the outcome with the model present is
at least as strict as the outcome with it absent. Any build under §5 declares
that as an invariant in this ADR, with its test, before it merges.

### §4 No training on decisions the model influenced

The proposal's third phase — fine-tune on CAIRN's own execution history — is its
most dangerous idea, presented as its most exciting.

If the model shapes which actions are approved, and is then trained on which
actions were approved, it is trained on its own output. It converges on its own
priors while the record shows rising agreement between the model and the
decisions, and that agreement means nothing. It is automation bias with a hash
chain around it, and in a governance product it is the failure that ends the
product.

Permissible training labels are only those the model could not have influenced:
decisions taken while it ran in shadow (§5), or adjudication by someone who did
not see its output.

This is also, today, hypothetical. There is no execution corpus to train on.

### §5 When this is revisited, and the one form permitted before then

**Revisit when all three hold:**

1. The outside review has been done. A second opinion on the deterministic
   product comes before a probabilistic layer is added to it.
2. A real execution corpus exists, from use CAIRN did not generate itself.
3. **There is at least one recorded case where the deterministic gate allowed
   something it should not have, and a learned detector would plausibly have
   caught it.** Without that, the model would be added to solve a failure nobody
   can name — and this is the condition most likely to be skipped, because the
   architecture is appealing without it.

And §1.1 is closed.

**Before then, one form is permitted without amending this ADR: shadow
evaluation outside the authorisation path.** A separate process reads ledger
records _after_ the gate has decided and logs where a model would have
disagreed. It cannot affect a decision because it runs after the decision is
chained, and §2 enforces that it is not in the gate's closure — which makes "the
shadow cannot influence the outcome" a structural fact rather than a promise. Its
output is written to its own log and **never to the ledger**: not to the
`confidence` column of §1.1, and not to a payload, because a hashed record cannot
be corrected once a shadow's guess is in it.

This is a deliberate departure from the proposal's first phase, which runs the
model _inline_ ("CAIRN → Laya → decision → CAIRN policy"). Inline evaluation is
already integration; reading the ledger afterwards is measurement. The only
question worth answering first is **"does it catch anything the rules do not?"**,
and the shadow answers it without touching the product.

It is not prioritised. None of the current blockers — pilots, the outside
review, the v3 route decision — is blocked on decision quality, and nobody has
reported that the gate is not clever enough.

### §6 What the proposal got right, and is kept

- **Level 0 is not probabilistic.** Already how CAIRN works; §2 now holds it.
- **Not every decision made by an AI system needs a model.** The gate already
  embodies this — it calls none — and §2 is that principle as a test. The
  proposal would, at this layer, add a model where there is currently none.
- **A false allow outweighs a false deny.** Any future evaluation reports false
  allows first and separately, never folded into an accuracy figure.
- **Components are not the product.** Nothing would be branded by its supplier.
- **Decision provenance in the execution fabric.** Already built as `idr.js` over
  `ledgerStore.js`.
- **Calibration under distribution shift is the number that matters.** The
  proposal notes the benchmarks are immature. The sharper version: a detector is
  needed most when an action is novel, which is precisely where its calibration
  has not been measured.

## Consequences

- If a learned detector would have caught something the rules miss, CAIRN does
  not have it. There is no evidence yet that such a case exists; §5.3 is the
  condition that would supply it.
- "How do you know?" keeps its current answer for every authorisation decision:
  _here is the test_. A model in the path would change that answer, for the
  decisions that matter most, to a benchmark figure.
- A future contributor who wires a model into the gate meets a failing test that
  names this record, rather than a sentence they did not read.
- §1.1 is recorded as open and blocks any §5 proposal until it is closed.

## Alternatives considered

- **Adopt as proposed, inline at Level 1.** Rejected: §3. Inline advice with a
  threshold is authority with a deterministic wrapper.
- **Reject outright.** Rejected: the anomaly gap is real, the one-directional
  form is testable, and the shadow form costs nothing to the product. The door is
  kept open under stated conditions rather than closed by default.
- **Shadow evaluation now.** Permitted (§5) but not scheduled.
- **Fix §1.1 in this change.** Not done: it alters the hashed body of every new
  ledger record and needs a versioned record format, `VERIFY.md` and the evidence
  bundle to move together. Recorded here so it is not lost, and made a
  precondition of §5 so it cannot be skipped.
