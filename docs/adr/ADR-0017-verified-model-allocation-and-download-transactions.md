# ADR-0017: Verified Model Allocation and Server-Owned Download Transactions

## Status

Accepted (2026-08-16). Implemented; see handover §20.

## Context

Choosing a model in the Model Library and pressing **Download and assign**
reported *"<model> installed and assigned to PATH"* within milliseconds, and
pinned the pillar immediately. For a 30 GB model that sentence appeared before a
single byte had transferred.

Three independent causes, each of which is the handover §1 shape.

**1. An acknowledgement was shaped like a completion.**
`POST /api/fleet/pull-model` responds *before the download begins* — the pull
runs afterwards and reports over a WebSocket — and its response body was
`{ success: true, message: 'Pull started for …' }`. The field name is the whole
defect: the caller read `success` as "the model is installed", which is the one
reading the word invites, and acted on it.

**2. The assignment guard did not guard.**
`validateBacking(role, value)` opened with `if (!cloud) return { ok: true }`. It
validated cloud backings carefully — pinned pillars, malformed provider strings —
and waved every local tag through without asking whether the model existed.

**3. Progress was rendered somewhere the operator was not looking.**
`pull_progress` and `pull_complete` were handled only by the fleet assessment
panel's `#rec-pull-progress` container. A Model Library card the operator had
just clicked showed nothing at all while gigabytes moved.

### The damage had been accumulating

Measured on the machine where this was reported: **six of seven pillar overrides
pointed at models that were not installed** — `gemma2:27b`, `qwen2.5:32b`,
`qwen2.5-coder:32b`, `qwen3-embedding:8b-fp16`. Only `cairn` was real.

Every phantom pin was a *larger sibling* of what was actually running: `32b`
pinned against `14b` running, `32b` pinned against `7b` running. The operator had
been selecting models a 10 GB card cannot hold; the download never completed, the
assignment was written regardless, and `resolveBacking` fell back to the smaller
build and said nothing. The settings panel showed the choice, a different model
ran, and nothing reconciled the two.

That silence is why it went unnoticed for months, and it is the reason the
read-path change below is part of this decision rather than a follow-up.

## Decision

### 1. The acceptance response cannot be read as completion

`POST /api/fleet/pull-model` returns `{ accepted, started, complete: false, … }`
and carries **no `success` field at all**. A caller writing `if (res.success)` —
which is exactly what the Model Library did — now gets `undefined`.

Renaming rather than documenting is deliberate. The previous field was accurate
under one reading and catastrophic under another, and the defence against that is
a name with only one reading, not a comment.

### 2. Download, verification and assignment are one server-side transaction

The intended role travels with the pull (`assignRole`). On stream completion the
server refreshes the registry, **confirms the tag is actually present**, and only
then writes the override.

The alternative — deferring the assignment to the client's `pull_complete`
handler — fixes the ordering and leaves a thirty-minute transaction coordinated
by a browser tab. A refresh, a closed laptop or a dropped socket loses the intent,
and the operator is left with a downloaded model, an unchanged pillar, and a
promise that it would be assigned.

**The stream ending is not proof the model is there.** A stream can end because
the download finished, because Ollama gave up, or because the connection dropped
after the last chunk. `MODEL_REGISTRY` is asked rather than inferred, and a
missing tag raises rather than assigns.

### 3. The installation check is on by default

`validateBacking(role, value, { installedModels, skipInstallCheck })` refuses a
local tag absent from the supplied list.

The signature choice matters more than the check. The obvious form is
`{ installedModels = [] }` with "verify only if the caller passed a list", which
makes the guard **off by default** — every caller that forgets is silently
unguarded, and handover §4 is explicit that guards attached per caller always
miss a caller. So:

| Argument | Meaning |
| --- | --- |
| an array (incl. empty) | enforce; an empty list means nothing is installed, so nothing can be assigned |
| `null` / omitted | the caller had no registry to hand; skipped, and that is a recorded state |
| `skipInstallCheck: true` | a deliberate opt-out a reader can see |

An **empty registry skips** rather than refuses, because an unreachable Ollama is
not evidence that a model is missing — the same reasoning
`verifyAndRecoverFleetRoles` already applies when it preserves overrides on an
empty registry.

### 4. Existing dangling assignments are reported, not repaired

`resolveBacking` returns `basis: 'override-unavailable'` naming the requested
model, and `GET /api/fleet/dangling-overrides` lists them.

It does **not** repair them. Silently rewriting an operator's pillar assignments
is how this defect earned its reputation; a product that quietly substitutes its
own choice for theirs is the thing being fixed, not the fix.

### 5. Progress is aggregated across layers

Ollama reports `completed`/`total` for the blob currently being fetched, not for
the model, so a multi-layer download drives that ratio 0→100 once per layer.
Layers are tracked by digest and summed. The denominator grows as new layers are
announced — honest, being what is known so far, and the reason the figure is a
byte count rather than an ETA.

The previous guard `if (evt.total && evt.completed)` discarded the event that
establishes a layer's size, because `completed` is legitimately `0` on a layer
that has only just been announced.

## Consequences

**Gained.** A pillar cannot be pinned to a model that is not on the machine, by
either write path. The operator sees real progress on the card they clicked, and
the pillar keeps running its existing model until the new one is verifiably
present. Configurations that already drifted are visible instead of silent.

**Accepted costs.** The assignment now happens minutes after the click rather
than instantly, which is the honest duration of the operation. A download started
in one session and completing after a restart applies its assignment server-side
but reports it to nobody — the browser that asked is gone. `/api/fleet/pull-status`
restores in-flight state on reload; a completion missed entirely is visible only
in the fleet panel.

**Not done.** No cancel. `AbortController` on the Ollama fetch would work, but a
Cancel button that leaves a partial blob and no state reconciliation is worse than
no button, and it needs its own design. Downloads are not resumed across restarts.

## Verification

Verified end to end with a real 398 MB download rather than a fixture:

```
frames rendered      196     distinct bar widths  101
first -> last        0% -> 100%     monotonic: true
refresh on complete  1 call
final text           "qwen2.5:0.5b installed and assigned to BEACON."
server record        assigned: {ok: true, role: 'beacon', from: 'gemma2:2b'}
```

`monotonic: true` is the assertion that matters — it is the evidence the layer
aggregation works, since without it the bar resets at every blob.

**A test named this defect and blessed it.** `tests/model_advisor.test.js` had a
case called *"the assignment is written only after the download succeeds"*, whose
comment stated the failure precisely, and which asserted that the string
`pull-model` appears before `fleet-overrides` in the function source. That was
true of the defective code — text order cannot see that the first call returns
before the work starts — and the test was green for the entire life of the bug.
It now asserts the panel has no `fleet-overrides` call at all: capability rather
than ordering, because an ordering assertion can be satisfied by accident.

**The fix's own guard did nothing, and only running it showed that.** The install
check read the registry via `await import('../fleet/index.js')`, which does not
export `MODEL_REGISTRY` — it lives in `config/index.js` and was already imported
at the top of `server.js`. A dynamic import of a name a module does not export
does not throw; it yields `undefined`. The local binding shadowed the correct one,
the key list came out empty, the "registry unreadable, skip" path fired, and the
guard silently did nothing while every test passed. Caught by posting an
uninstalled model to a running server and watching it be accepted.

Two rules fall out. A `try/catch` around a guard's data source will swallow a
programming error and present it as an environmental one — "I could not establish
the input" must be distinguishable from "the input says fine". And a dynamic
import is not checked against the module's exports, where a static import fails
loudly on a wrong name.

## Related

- ADR-0001 — the default-deny gate this validation sits beside.
- ADR-0006 — honest disclosure over absolute claims.
- ADR-0016 — the fail-closed policy invariant, same session, same shape.
- Handover §1 — failure indistinguishable from success, with this instance added.
- Handover §20 — the full account, including the repair.
