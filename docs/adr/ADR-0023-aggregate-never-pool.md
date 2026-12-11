# ADR-0023: Aggregate, Never Pool

## Status

**Accepted** (2026-09-05). Built.

| §   |                                                             | Status                                                      |
| --- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | evidence is aggregated, never pooled                        | **Built** — `tools/cairn-aggregate/`                        |
| 2   | a node names itself, and the name is sealed                 | **Built** — `src/trust/nodeIdentity.js`, in `manifest.json` |
| 3   | every bundle is verified independently before it is counted | **Built** — `tests/aggregate_reads_many_nodes.test.js`      |
| 4   | the three honesty rules                                     | **Built** — `tests/aggregate_honesty_rules.test.js`         |
| 5   | what is deliberately not built                              | **Standing** — see §5                                       |
| 6   | collection: CAIRN writes, the organisation moves            | **Built** 2026-09-05 — `src/compliance/scheduledExport.js` |

This is `docs/V3-EXECUTION-PLAN.md` §D1 and `docs/ROADMAP-V3.md` §30.3 W3. The
task-level record is `docs/D1-CONTROL-PLANE-PLAN.md`.

## Context

The plan gives this item one sentence and the roadmap gives it four. There was no
specification, so the first job was to decide what a control plane is **for this
product** — and the obvious answer is the wrong one.

### The obvious design

A server. Nodes report their decisions to it, an organisation gets one ledger,
and a dashboard reads it. Every vendor in this space is shaped that way, and a
buyer will expect it.

### Why it would destroy the product

CAIRN's proposition is not that it keeps good records. It is that **its records
can be checked without trusting CAIRN**. That is what the hash chain, the signed
manifest, the RFC 3161 anchors and `VERIFY.md` are all for: an auditor can
re-derive every claim from the artefact, using tools CAIRN did not write.

A pooled ledger inverts exactly that property. The moment records leave their
node and are merged into a collector's database, their integrity depends on the
collector — on it having received everything, dropped nothing, and preserved what
it received. The chain that made a single node's history verifiable is replaced
by a database somebody has to be trusted to have kept honestly. **The product
would then be asking for the trust it exists to make unnecessary.**

### The constraint that was actually the answer

`docs/CLAIMS.md` records the ledger as _single-writer by construction_, and both
the roadmap and this project's own notes treated that as the obstacle D1 had to
route around.

It is the opposite. Single-writer is **why** a node's evidence is verifiable on
its own, and therefore why an aggregate of many nodes' evidence can be honest.
A pooled design would have had to give that up first.

## Decision

### §1 Aggregate, never pool

The control plane reads artefacts **it does not have to be trusted with**. Each
node exports its own signed, self-verifying evidence bundle by the mechanism that
already existed; the aggregator reads a directory of them and reports across
them. It holds no ledger, accepts no inbound connection, and stores nothing a
node cannot reproduce.

An auditor can re-verify any constituent bundle independently, without the
aggregator existing — the same `VERIFY.md` steps, the same `sha256sum`, the same
`crypto.verify`. **The aggregate is only ever as trustworthy as its parts, which
is the honest amount.**

`tools/cairn-aggregate/` is standalone: node built-ins, no install, no
dependency on the product. It runs where the artefacts are, in the shape
`tools/licence-minter/` established.

### §2 A node names itself, and the name is inside the signature

Before this, `manifest.json` sealed the product, the window, the reason, the
decision and span and audit counts, the coverage gap count and the identity-era
counts — and **not which node produced it**. So an organisation collecting
bundles from twenty machines held twenty independently verifiable artefacts and
no signed statement of whose each one was. The filename might say. The filename
is not signed, and whoever collects the bundles can rename it.

**Aggregation without attribution is not evidence, it is a total.**

`vault/node.json` carries an operator-declared node name; the machine
fingerprint is derived by the same computation the licence node-lock uses. Both
go into the manifest, and therefore under the seal, **with their grades**
(ADR-0021 §1): the name is `vault`, the fingerprint is `os`. The grade travels
because an aggregate that joined on a name without knowing it was a convention
would be presenting one as an identity.

The aggregator therefore **groups on the fingerprint and labels with the name**.
Two machines an operator called the same thing stay two machines; one machine
that was renamed shows both names rather than hiding the rename.

An unnamed node still exports, and records `name: null` rather than omitting the
key. Refusing to export without a name would make a label a precondition of the
audit trail. The explicit null keeps _unnamed_, _predates D1_ and _the name was
stripped_ three distinguishable facts.

### §3 Every bundle is verified independently, before it is counted

The aggregator re-runs the auditor's own check on each bundle: every file hashed
against `manifest.files`, and the manifest's exact bytes checked against the
supplied public key. Only then are its decisions read.

Deliberately against `manifest.files` and not `integrity.json` — the latter
records whether the ledger **chain** verified at export time, which is a
different question and is itself one of the hashed files.

**Deduplication is on ledger record `id`, never on manifest counts.** Bundles
overlap: an operator exporting weekly produces windows that share decisions, and
summing `counts.decisions` would count those twice — inflating an estate's
activity in proportion to how carefully the operator exports.

### §4 The three honesty rules

Each was earned elsewhere in this codebase before it was written down here.

**A number is a claim.** Twenty nodes with three that do not verify is not
seventeen. It is seventeen counted and three named and excluded. The arithmetic
identity `read = counted + excluded` is asserted, because a bundle that vanishes
takes its decisions with it and leaves a smaller, cleaner, wrong total that
nobody reading the report can detect. Same shape as `seatRoster` answering
`used: null` rather than `0`, and `isRevoked` answering `null` rather than
`false` — a figure that cannot be computed is `null`, never zero.

An unchecked seal gets **its own number** rather than a share of the verified
one. A bundle exported without a signing key still detects corruption and still
proves nothing about origin; dropping those would show an operator who never
configured signing a zero, and folding them in would present unproven records as
proven. So `decisionsVerified` and `decisionsUnverified` are reported separately
and there is deliberately no single total to quote. A record seen in a verified
bundle is verified, whatever else also carried it — overlapping windows raise
confidence, never lower it.

**Absence is not compliance.** A node that sent nothing is not a node with
nothing to report. The aggregator cannot see a node that never exported, and
says so in every rendering. `--expect` lets the operator name the estate, which
turns a silent absence into a reported one — listed apart from the reporting
nodes, never as a row with zero decisions, because a zero row reads as a quiet
machine rather than a machine nobody has heard from.

**Nothing says "compliant".** `docs/CLAIMS.md` carries certification as
**Never**, and a cross-machine view is exactly where that line gets crossed by
accident. Asserted absent from every rendering in every state, and from the
tool's own string literals — a phrase is no less a claim for having reached a
customer through a template.

### §5 What is deliberately not built

Stated here so the absence is not later read as coverage:

- **Push distribution.** Getting a signed policy _to_ nodes remains the
  operator's channel — a file, MDM, a share. Nothing here fetches.
- **Live status.** No heartbeat, no agent, no inbound connection from a node.
  This is offline aggregation of artefacts somebody collected.
- **Remote action.** No revoking, disabling or reconfiguring a node from the
  centre. That is a second and much larger trust decision, and it needs its own
  ADR before any of it is written.
- **A hosted service.** Everything runs where the artefacts are.

### §6 Collection: CAIRN writes, the organisation moves

Added 2026-09-05, after the operator chose collection and staleness over a
console. **This is §1's reasoning one layer out, not a new decision** — which is
why it is a section here rather than an ADR of its own.

§5 listed push distribution among the things deliberately not built, and left
collection as the operator's problem: a bundle was produced only on request, only
by hand, and only into the local vault. That was honest, and it was the
difference between a capability and a demonstrable one.

**A destination is a directory, and that is the whole protocol.** CAIRN writes a
bundle to a path the operator declares — a share, a synced folder, a mount an
agent watches — and whatever the organisation already uses to move files moves
this one. A URL in that field is **refused**: `s3://`, `https://` or `ssh://`
there is somebody asking for a push client, and accepting it silently — then
writing a directory called `https:` — would be worse than refusing.

A push client would mean credentials, an endpoint, retry state and a network
trust decision, all to move a file the organisation can already move. And it
would put CAIRN on the delivery path, where a lost bundle becomes CAIRN's fault
and CAIRN's word — the same inversion §1 refused, at a smaller scale.

**One export path.** The schedule and `POST /api/compliance/export` call the same
function, which holds the licence gate, the signing key and the audit record. The
bundle an auditor checks and the bundle the estate collects must be the same
artefact; a second path written by hand would be the sixth time two routes in
this codebase drifted, and a test fails if anything outside it calls
`exportEvidenceBundle`.

**It asks whether it is due; it is not a cron job.** An in-process cron fires
only while the process runs, so a desktop that is off at 02:00 would simply never
export and nothing would say so. The timestamp lives in the vault — the shape
`priceWatch` uses and `fleetAssessor` paid for — so a machine that was off for a
fortnight exports when it next runs.

**And liveness is inferred from evidence, never asserted by a pingback.**
`generatedAt` is inside the signature, so the age of a node's newest bundle is a
sealed fact, and `--stale-after` names a node whose newest is older than a
threshold. A heartbeat can be sent by a process that is running while CAIRN is
not recording; this cannot, because the only thing that refreshes it is evidence.
Its resolution is days and never will be minutes, and **nothing may call it a
heartbeat** — held to the rule that every mention of up, down, alive, running or
a heartbeat must be a denial.

*Stale* and *not reported* stay separate lists. A machine whose collection has
broken and a machine nobody set up are different problems that look identical
from the far end of a share, which is the whole reason the aggregate has to tell
them apart.

## Consequences

**The aggregate cannot be better than its inputs, and now says so.** An operator
who collects nothing sees nothing, and reads a paragraph explaining that this is
absence of evidence rather than evidence of absence.

**Collection remains the operator's problem.** Copying bundles off twenty
machines is a job this does not do. That is a real gap against a buyer's
expectation of a fleet console, and it is a smaller gap than the credibility cost
of §1's alternative.

**The word "multi-node" stays governed by the site-claims rule.** This builds a
cross-node _report_, not a multi-node _deployment_. The register's
`Multi-tenant / RBAC` row is unchanged, and the two new rows added for this work
say what it does and does not do.

**A later session will be tempted to reverse §1**, because a collector service is
the shape the market recognises and it demos better. That is why this ADR exists
rather than a comment: reversing it is a decision about what the product is, and
it should be taken deliberately, in writing, by someone who has read this.
