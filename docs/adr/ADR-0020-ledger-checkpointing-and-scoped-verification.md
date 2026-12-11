# ADR-0020: Ledger Checkpointing and Scoped Verification

## Status

**Accepted** (2026-08-16). Implemented in v2.2.0. Sequenced ahead of v3.0 —
see "Why now".

Numbered 0020 because ADR-0018 (composite principal) and ADR-0019 (enforcing MCP
gateway) are reserved by `docs/PROPOSAL_V2.2_AND_V3.0_AGENT_TRUST_FABRIC.md`.

## Context

`verifyChain()` walks every chained record from genesis, recomputing each hash.
That is the correct definition of the guarantee and it is O(n). Measured on the
development machine:

| Chained rows | `verifyChain()` |
| --- | --- |
| 632 (today) | 19 ms |
| 100,000 | ~3 s |
| 1,000,000 | ~30 s |

`getHealthSummary()` calls it, and the Trust & Audit evidence card calls
`getHealthSummary()` **on every load**. Today that is 19 ms and invisible.

### Why now

v3.0 makes CAIRN the mandatory gate for every tool call from every agent —
Claude Code, Cursor, LangGraph, background daemons. A single active developer
session drives hundreds of tool calls; an enterprise with fifty of them
generates a million ledger rows in a quarter without anything unusual happening.

At that volume the evidence card takes thirty seconds to render. The predictable
consequence is not that someone optimises the verification: it is that someone
makes the check optional, or samples it, or moves it to a background job whose
result is cached and displayed without its age. Each of those quietly converts
"the chain is intact" into "the chain was intact at some point, probably".

**The cost of retrofitting this is not the code — it is that by then the product
has shipped a page that must not be slow, and the fix will be chosen for speed
rather than for honesty.** It is cheap now and it constrains a design decision
that has not yet been made.

## Decision

### 1. A separate, chained, signed checkpoint table

```sql
CREATE TABLE IF NOT EXISTS ledger_checkpoints (
  seq                  INTEGER PRIMARY KEY,   -- monotonic
  created_at           TEXT NOT NULL,         -- host clock; see §5
  ledger_rowid         INTEGER NOT NULL,      -- last chained row covered
  ledger_count         INTEGER NOT NULL,      -- chained records covered
  ledger_hash          TEXT NOT NULL,         -- chain head at that point
  prev_checkpoint_hash TEXT NOT NULL,
  hash                 TEXT NOT NULL UNIQUE,
  signature            TEXT NOT NULL,         -- Ed25519 over `hash`
  anchor               TEXT                   -- optional external attestation
);
```

**`decision_ledger` is not touched.** No new column, no change to `rowToBody()`,
no change to the hashed body. This is ADR-0016's lesson applied before the fact:
adding a field to the hashed body would change the bytes every historical row was
hashed over, and `verifyChain()` would report tampering across the entire
existing ledger. A new table is additive and the existing 632 rows continue to
verify unchanged.

Checkpoints **chain to each other**, so a checkpoint cannot be removed or
reordered without breaking the checkpoint chain. Written every `N` chained
appends (default 1000) — `appendDecision` already computes the head hash, so the
marginal cost is one insert per thousand rows.

### 2. Verification states its scope, and a fast pass is never reported as a full one

This is the whole of the decision. Everything else is mechanism.

```js
verifyChain({ mode = 'incremental' })  // 'incremental' | 'full'
→ {
    valid,
    scope: 'full' | 'since-checkpoint',
    verifiedFromRowid,
    rowsVerified,
    checkpointsTrusted: [seq, …],   // ACCEPTED, not re-derived
    lastFullVerification: iso | null,
    lastFullVerificationAgeDays: n | null,
    …
  }
```

**The failure this prevents.** Suppose a row at position 50 is altered and a
checkpoint exists at row 1000. Incremental verification starts at 1000, finds
everything after it consistent, and returns valid — **forever**. It will never
look at row 50 again. A verifier that returns a bare `{ valid: true }` in that
situation is not merely incomplete; it is asserting something it did not check,
which is the exact defect class this ledger exists to detect. The ledger would be
committing the §1 error about itself.

So three rules, and none is optional:

- **`valid` is never returned without `scope`.** Callers must render the scope.
- **`checkpointsTrusted` names what was accepted rather than derived.** An
  auditor can see precisely which assertions were taken on faith.
- **A full verification runs on a schedule** (default: on startup and nightly),
  its result and timestamp are recorded, and
  `lastFullVerificationAgeDays` travels with every incremental result. Beyond a
  threshold (default 7 days) the state is **`stale`, not `ok`** — the evidence
  card must not show green for a chain nobody has fully checked in a month.

The UI string becomes *"Chain intact from checkpoint 47 (1,000 rows unverified
since last full check, 2 days ago)"* rather than *"Chain intact"*.

### 3. Incremental verification still verifies the checkpoint

Trusting a checkpoint means checking it, not reading it:

1. Its Ed25519 signature is valid.
2. It chains correctly to the previous checkpoint.
3. Its `ledger_hash` equals the stored hash of the row at `ledger_rowid` — so a
   checkpoint cannot vouch for a chain it does not match.

Failing any of these falls back to full verification and **says so** rather than
reporting an error, because an unverifiable checkpoint is a reason to do more
work, not a reason to refuse to answer.

### 4. The signing key is not the licence issuer key

A dedicated ledger key, held outside the vault, distinct from both the licence
issuer key and the release signing key. One compromise must not forge licences,
releases and audit history.

### 5. Optional external anchoring — and the trusted-time gap it closes

`anchor` carries an optional RFC 3161 timestamp token, or a receipt from any
append-only external store, over the checkpoint hash.

This addresses a limitation that is currently undocumented anywhere:
**every timestamp in the ledger comes from `new Date()` on a host whose clock an
administrator can change.** For a tamper-evident trail sold to regulated buyers,
*when* is part of the evidence, and today CAIRN's answer is "the host said so".

Anchoring also raises the floor on retroactive forgery. Without it, an attacker
with host access and the ledger key can rewrite history and re-sign the
checkpoints that bless it — the same limitation the ledger already discloses.
With it, they must additionally defeat something not on the host.

**Until anchoring ships, `docs/CLAIMS.md` must state that ledger timestamps are
host-asserted rather than attested.** That entry is owed regardless of whether
this ADR is implemented.

## Consequences

**Gained.** Verification cost becomes proportional to rows written since the last
checkpoint rather than to the whole history, so the evidence card stays fast at
enterprise volume — and stays fast *without* anyone being tempted to weaken what
it checks. The scope field means a cheap check can never be mistaken for an
exhaustive one. Checkpoints give an auditor a small set of signed assertions to
examine instead of a million rows.

**This does not make the ledger more secure, and must not be described as
doing so.** The guarantee is unchanged: tamper-evident, not tamper-proof. What
changes is that the guarantee remains affordable to check at a volume where the
current implementation would not be. Claiming otherwise would be exactly the
inflation ADR-0006 exists to prevent.

**Accepted costs.** One additional table and one insert per N appends. A second
key to manage and back up. An incremental result is weaker than a full one by
construction — which is why the weakening is reported rather than hidden.

**Open questions for implementation.**

- `N = 1000` is a guess. It should be measured against the incremental
  verification cost actually observed, not chosen because it is a round number.
- Whether the nightly full verification should run inside the existing daemon
  scheduler or as its own process. It must not be able to fail silently: a full
  check that has not run for a month must surface as loudly as a broken chain,
  because "not checked" and "checked and fine" are the two states this whole ADR
  exists to keep apart.
- Behaviour when a full verification finds a break *before* a signed checkpoint.
  The checkpoint is then demonstrably false. The break, the checkpoint and its
  signature are all evidence and none of them should be deleted.

## As implemented — three divergences from the design above

Recorded rather than silently corrected, because an accepted ADR that does not
match the code is the drift this repository has been bitten by repeatedly.

**1. `signature` is nullable, and `signed_by` was added.**
The design said `NOT NULL`. Signing needs a writable `~/.cairn`, which a
read-only home, a locked service account or a container without a writable
`HOME` may not provide. Refusing to checkpoint in that case would make an
environment limitation look like a security failure, and forcing a placeholder
into the column would put something meaningless where a signature belongs. An
unsigned checkpoint is **weaker, not invalid**: it is written, recorded as
unsigned, and `checkCheckpoint` reports its state as `unsigned` rather than
treating absence as failure. `signed_by` carries the key fingerprint so a
checkpoint names the key that signed it.

**2. `verifyChain()` defaults to `mode: 'full'`, not `'incremental'`.**
The design had it the other way. Existing callers — the compliance evidence
bundle, the weekly digest — were written against a function that verifies
everything, and silently converting them to a weaker check by changing a default
would be precisely the substitution this ADR forbids. The fast path is opt-in and
`getHealthSummary()` opts in explicitly, at the one call site where the cost
matters. **A default that silently weakens every existing caller is not a
default, it is a downgrade.**

**3. `anchor` is not in the shipped table.**
External timestamp anchoring is not implemented, so the column would have been an
empty promise in the schema. It will be added with the feature. The CLAIMS.md
entry stating that ledger timestamps are host-asserted rather than attested
**has** been added, because that disclosure is owed whether or not anchoring ever
ships.

One addition not in the design: `writeCheckpoint()` **refuses** unless the caller
passes `verifiedUpToHere: true`. A checkpoint asserts the chain was intact up to
a point, and a function that will write one on request is a function that will
manufacture that assertion. Periodic checkpoints from `appendDecision` verify the
segment since the last checkpoint first — bounded work, amortised O(1) per
append — and skip the checkpoint if that segment does not verify.

## Related

- ADR-0005 — observability and audit provenance.
- ADR-0006 — honest disclosure over absolute claims; the scope field is this ADR
  applied to a verifier's own output.
- ADR-0016 — policy provenance; the source of the "never change the hashed body"
  constraint that shapes the table design here.
- `docs/PROPOSAL_V2.2_AND_V3.0_AGENT_TRUST_FABRIC.md` — the v3.0 volume
  assumptions that make this necessary.
