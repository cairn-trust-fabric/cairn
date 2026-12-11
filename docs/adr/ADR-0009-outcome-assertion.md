# ADR-0009: Outcome Assertion — Routing Mistakes Must Not Look Like Success

## Status
Accepted

## Context
CAIRN's trust chain is gated on a single routing token:

```js
const CODE_GENERATION_ACTIONS = new Set(['save_script', 'execute_command']);
```

If PATH selects any action outside that set, FORGE never generates, CRUCIBLE never verifies, and nothing is persisted to the Automation Vault. None of that is reported. The user receives a fluent, confident chat reply while no artifact was produced and no verification occurred.

This was observed directly. A user asked to "create a script to monitor my system and alert me when appropriate." PATH produced a routing plan whose `instruction` read *"Create a script to monitor system performance"* but whose `action` was `run_saved_script` — a request to execute a script that had never existed. The trust chain was bypassed in full, the script appeared only as chat text, no schedule or daemon was created, and nothing in the response indicated any of this.

A targeted guard was added for that specific contradiction (create-intent paired with `run_saved_script` against a non-existent target). That closes one instance. It does not close the class.

The general defect is more fundamental: **a routing mistake is currently indistinguishable from a correct route that legitimately had nothing to do.** Both produce a plausible response and no signal. Enumerating contradictions case-by-case cannot fix that, because the failure is the absence of any check that the user's request was actually satisfied.

## Decision
The orchestrator asserts its own outcomes. From the user's request, derive what should be **true** after the turn completes, verify it against reality, and disclose any shortfall.

Implemented in `src/orchestrator/outcomeAssertion.js`:

- **Outcomes, not actions.** Assertions describe end states ("a script should now exist in the vault"), never actions ("save_script should have been called"). Asserting the action would merely restate the routing decision being audited.
- **Verified against reality, not self-report.** Checks read the filesystem and registry directly. The model asserting success is precisely what stopped being trustworthy.
- **Before/after snapshots.** `snapshotVaultState()` captures vault contents before execution so "this turn created something" is distinguishable from "something already existed."
- **Disclosure, never blocking.** Unmet outcomes append a plain-language block to the response, emit a `[TRUST] PATH -> outcome NOT met` trace, and log `OUTCOME_ASSERTION_FAILED` to COMPASS. They do not throw and do not suppress the answer — a false positive that silently blocked a good response would be a worse failure than the one being fixed.

Two outcome families are derived initially:

1. `artifact_persisted` — a create/build/write request naming a script implies a new file in `vault/scripts`.
2. `recurring_established` — a monitoring/alerting/continuous request implies an active schedule or daemon. This captures the half of the original request that was dropped entirely: creating a monitoring script does not satisfy "monitor my system *and alert me*."

## Consequences

### Pros
- Silent failure becomes visible failure. The user is told exactly which part of their request did not happen and why.
- Coverage is by outcome family rather than by contradiction pattern, so a novel routing mistake that produces no artifact is still caught.
- Provides an honest completion signal for COMPASS: the audit trail now distinguishes "answered" from "actually did the thing."

### Cons
- Outcome derivation is heuristic keyword matching. False negatives (a phrasing that implies an artifact but is not matched) fail open — no assertion, same as today's behaviour. False positives append an inaccurate "not completed" notice to an otherwise good answer, which is the more damaging direction; hence the deliberately conservative trigger conditions and the explicit test asserting that plain conversational questions derive no outcomes.
- The `artifact_persisted` check degrades to a weaker "vault is non-empty" test when no snapshot is available, which cannot confirm creation happened *this turn*. It is reported as such rather than overstated.

### Follow-on
The outcome families are deliberately few. Extend them as new categories of silent non-completion are found — the same discipline as the red-team corpus in `tests/forge_verifier.test.js`: when a gap is discovered, encode it as a test rather than a comment.
