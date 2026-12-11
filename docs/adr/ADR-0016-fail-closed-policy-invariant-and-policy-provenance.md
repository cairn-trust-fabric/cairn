# ADR-0016: The Fail-Closed Policy Invariant and Policy Provenance in the Ledger

## Status

Accepted (2026-08-16).

## Context

`PolicyEngine.evaluatePolicyCompliance()` decided compliance with one expression:

```js
compliant: violations.length === 0
```

With zero registered rules that is trivially true. Nothing runs, nothing
objects, and the caller receives a pass **structurally indistinguishable** from
one earned by five rules examining the action. This is the defect shape in
handover §1 — a failure that returns something a caller cannot tell from
success — arriving in the component whose entire job is to detect exactly that.

Three findings shaped this decision, and the second and third were not in the
original problem statement.

### 1. The vacuous pass was latent, not live — and the ledger stated the tell

`this.policies` is a hardcoded five-entry `Map` built in the constructor. There
is no loader and no removal path, so `size === 0` was not reachable in normal
operation; reaching it required mutating the exported `defaultPolicyEngine`
singleton from inside the process, which presupposes code execution.

That lowers the severity and does not change the decision, for two reasons.
The shape was one refactor away from being live — any move to load policy from
a file makes an empty or unreadable file a permitting condition. And the
consequence was already written into the audit record. The gate composed:

```js
reasoning: `Capability '${capability}' held; ${policyResult.passed.length} policy check(s) passed; ...`
```

An empty engine would have recorded **"0 policy check(s) passed"** as the stated
justification for permitting the action — a success-shaped sentence carrying the
number that proves nothing was checked.

### 2. The corporate policy cache never re-checked expiry — a live fail-open

`verifyCorporatePolicy()` checks `expiresAt`, but only at verification time. The
verdict was then cached in a module-level variable that nothing in `src/` ever
cleared: `clearCorporatePolicyCache()` had no caller outside the tests, and
`authorizeAction` calls `loadCorporatePolicy()` without `force`.

Expiry was therefore evaluated **once per process**. An instance that loaded a
valid policy kept reporting `valid: true, lockdown: false` for the life of that
process, past the expiry date, with no attacker and no tampering — only time.
CAIRN runs persistent daemons for weeks, so that window is not theoretical.

This was the only genuinely live fail-open of the three and is fixed first.

### 3. A digest over rule metadata would not detect a gutted rule

The natural policy digest covers rule ids, names, categories and priorities.
Those are precisely the fields an attacker weakening a control leaves alone.
Replacing

```js
rule: (action) => action.trustScore === undefined || action.trustScore >= 0.5
```

with `rule: () => true` changes none of them. A metadata digest would certify
"unchanged" for a policy stripped of its enforcement — reproducing the failure
pattern inside the control built to detect it. `pol-ops-01` was
`rule: () => true` at one point in this repository's history, so this is an
observed edit, not a hypothetical.

## Decision

### 1. A pass must be positively established

`evaluatePolicyCompliance` returns `compliant: false` with an explicit
`POLICY_EMPTY` violation when no rules are registered, and otherwise requires
**both** that no rule objected **and** that every registered rule was evaluated:

```js
compliant: violations.length === 0 && passed.length === ruleCount
```

Either half alone is insufficient. `violations.length === 0` is the original

<!-- INVARIANT: ADR-0016-1-pass-positively-established -->
vacuous pass; `passed.length === ruleCount` alone is satisfied by the empty set.
A rule that throws is now neither a pass nor a clean breach and cannot be
skipped past.

The governance gate independently refuses `ruleCount === 0`. The duplication is
deliberate: the engine's guard protects every caller, and the gate's states the
invariant at the choke point, so a future engine that grew a lenient path could
not silently become an authorisation for tool execution.

### 2. The digest covers rule source

`getPolicyDigest()` hashes each rule's id, category, name, priority **and the
source text of its predicate**, whitespace-normalised so reformatting is not
reported as a policy change while any change to the logic is. Electron ships
this file unminified inside the asar, so the text is stable across builds of the
same source.

It is computed fresh on every call rather than memoised. It costs microseconds
against a sub-30ms gate budget, and caching the value whose purpose is to notice
a change would defeat it.

### 3. Policy provenance is bound inside `payload`, not as a new body field

The ledger recorded *which rules* passed, by id, but never *what those rules
were*. A rule weakened later leaves every historical record looking identical.
`policyContext` — engine, digest, rule count, rules evaluated and passed,
corporate policy status and expiry, and the verdict — is now recorded with every
decision.

It is nested inside the existing `payload`, following the `cairnBuild` precedent
in `ledgerStore.js`. **This is a correctness requirement, not a style choice.**
`payload` is already inside the hashed body, so the provenance is chain-
protected with no schema migration — and, critically, rows written before this
change still rehydrate to the exact bytes they were hashed over.

Adding `policyContext` as a new top-level field of the hashed body was the
obvious approach and would have been a serious self-inflicted failure. It
changes `rowToBody()` for **every** historical row, so `verifyChain()` would
report *"the row was modified after it was written"* across the entire existing
ledger. Measured before the approach was chosen: `undefined`, `null` and `{}`
all break the chain; nesting inside `payload` does not. The Trust & Audit
evidence card would have gone red, the compliance bundle would have failed, and
the product's flagship tamper-evidence claim would have been crying wolf about
its own history.

### 4. An empty corporate policy is reported, never refused

A validly signed corporate policy carrying no enforceable rules is **not**
treated as a fault. An organisation may sign a policy to assert its identity, an
expiry date, or a single isolation flag. Refusing to operate under it would
brick a correct deployment over a choice that organisation deliberately made and
cryptographically signed.

The signature establishes intent; emptiness is a fact worth surfacing. The count
is recorded in the decision record and shown on the Trust & Audit policy card.
This follows handover §17: *guidance belongs in what the interface says, not in
which controls it withholds.*

### 5. Cached corporate policy re-checks expiry on every read

`loadCorporatePolicy()` re-evaluates `expiresAt` against a cached verdict before
returning it, and rewrites the verdict to `lockdown: true` when it has passed.
The cache is retained — this is on the path of every tool call and re-verifying
an Ed25519 signature per call is real cost. What was wrong was caching a verdict
whose truth has an expiry date without re-checking the field that expires it.

## Consequences

**Gained.** An authorisation cannot be produced by an absent policy. Every
decision record names the ruleset that produced it, so a rule weakened after the
fact is visible as a digest change rather than invisible. An expired corporate
policy fails closed on a long-running instance. The Trust & Audit policy card
reports what is being enforced, not only how often it refused something —
"nothing refused" and "nothing enforced" are no longer displayed identically.

**Accepted costs.** The digest is recomputed per authorisation. Records written
before this change carry no `policyContext`; they are honestly absent rather
than backfilled, because inventing provenance for a decision made under an
unknown ruleset would be precisely the fabrication this ADR exists to prevent.

**Not done.** The digest binds the *built-in* ruleset. Third-party or
file-loaded policy sets, if introduced, must extend `getPolicyDigest()` — a
digest that silently covers only part of what is enforced would be worse than
none. The in-memory `src/trust/decisionLedger.js`, still imported by
`reasonerRouter.js`, is unchanged and outside this chain; it is an archive of
reasoning results, not a governance record, and consolidating it is separate
work.

## Related

- ADR-0001 — the default-deny tool gate this invariant hardens.
- ADR-0005 — observability and audit provenance.
- ADR-0006 — honest disclosure over absolute claims.
- `docs/SIGNED_CORPORATE_POLICY_ENGINE.md` — the corporate policy lifecycle.
- Handover §1 — the failure-indistinguishable-from-success pattern.
