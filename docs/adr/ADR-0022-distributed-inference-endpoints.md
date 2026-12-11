# ADR-0022: Distributed Inference Endpoints

## Status

**Accepted** (2026-08-24). Built, and **re-assessed the same day** — see
"Re-assessment" below, which corrects two things this document originally got
wrong, one of which would have stopped containers working entirely.

**All of it is built** — §1 through §7. §8 (the model index) was added when the
fleet learned to enumerate more than one host.

> **§9 is the correction, and read it before trusting anything above.** Hours
> after this document was marked complete — the same day — an operator ran the
> packaged build and reported that a declared accelerator was never used. All of §1–§8 existed and
> was correct; **none of it was wired to the path a turn takes.** §9 is the
> account and the fix.

Prompted by a DGX Spark on the operator's LAN at `192.168.68.115:11434` serving
`qwen3.5:35b-a3b`, a 36B MoE at Q4_K_M with a **262,144-token context**, tools,
vision and thinking, on Ollama 0.32.4.

## Context

### It already works, and that is the problem

`OLLAMA_URL` is read once at import (`config/index.js:52`) and used at 27 sites,
each a direct `fetch(\`${OLLAMA_URL}/api/…\`)`. Pointing it at the Spark works
today, measured rather than assumed:

```
config resolved OLLAMA_URL = http://192.168.68.115:11434
generate ok: true | 8 tokens in 202ms once loaded
```

So the transport is not the work. **What is missing is everything CAIRN normally
insists on**, and one item on that list is an active defect rather than an absent
feature.

### The defect: CAIRN would say inference is local while it crosses the network

`src/trust/privacyPosture.js` computes its posture from whether a **cloud
provider** is configured. It never consults `OLLAMA_URL`. So with the Spark
configured it still reports:

> *"No cloud provider is configured, so routing, conversation and every pillar run
> on local models."*
> *"Every pillar — including conversation, governance, memory and code generation —
> runs on local models."*

Both sentences would be false, in the module written specifically to stop CAIRN
over-claiming about privacy. **This is §56.13's "zero exfiltration to cloud
endpoints" defect in a new location** — a true-sounding statement that stopped
being true when a capability moved underneath it.

That makes remote inference a **correctness prerequisite, not only a feature**:
the capability half-exists today via an environment variable, and the disclosure
does not follow it.

### What the codebase already decided, and encodes

This is the part that makes the work cheap and the argument sound. `egressGate.js`
already has:

```js
export const BOUNDARY = { LOCAL: 'local', LAN: 'lan', CLOUD: 'cloud' };
```

and `DEFAULT_POLICY` gives `lan` **exactly the same allow/ask/deny sets as
`local`** — conversation, vault index, file content, vault content and memory all
permitted; `secret_like` denied at every boundary including local. `boundaryOf()`
reads `vault/endpoints.json` and **defaults an undeclared endpoint to CLOUD**,
because an unlabelled endpoint silently inheriting local-class policy would be an
undetectable leak.

ADR-0010 §2 and §8 settled the position: **LAN-boundary endpoints are treated as
local.** So a LAN DGX does not need a new trust argument. It needs the existing
one wired to inference, which never went through the egress gate at all.

## Decision

### 1. An inference endpoint is a declared endpoint, not a URL

`vault/inferenceEndpoints.json`, in the same trust class as the other
operator-declared registers, reusing the boundary vocabulary that already exists:

```jsonc
{
  "endpoints": [
    { "id": "local",     "url": "http://127.0.0.1:11434", "boundary": "local" },
    { "id": "dgx-spark", "url": "http://192.168.68.115:11434", "boundary": "lan",
      "label": "DGX Spark (lab)" }
  ],
  "default": "local"
}
```

**An endpoint with no declared boundary is CLOUD**, inheriting `boundaryOf()`'s
existing rule rather than inventing a second one. An operator who adds a host and
forgets to classify it gets the most restrictive reading, not the most convenient.

### 2. `OLLAMA_URL` becomes a resolver, and the constant goes

One module — `src/fleet/inferenceEndpoint.js` — exporting
`resolveEndpoint({ pillar })`. All 27 call sites route through it. The environment
variable is still honoured for one release, resolved to a synthetic endpoint whose
boundary is inferred from the address (loopback → `local`, RFC1918 → `lan`,
anything else → `cloud`) and **marked as inferred rather than declared**, because
an inferred classification is a weaker fact than an operator's declaration and the
two must not read alike.

A module-level constant cannot be switched at runtime, which is the whole reason
this is a resolver: today changing the endpoint means editing the environment and
restarting.

### 3. The switch is per pillar, and CAIRN's gate is pinned local

The fleet already assigns a **model** per pillar. This adds an **endpoint** per
pillar, which is the same shape and the same UI.

**`CAIRN` — the governance pillar — may not be assigned a remote endpoint**, for
the reason ADR-0010 §1 already gives for cloud: the gate, the ledger and every
verification stay local unconditionally. A governance decision that depends on a
reachable third party is not a governance decision. `FORGE`, `CRUCIBLE`, `COMPASS`
and `PATH` are where a 36B model at 262k context earns its keep.

### 4. Inference to a non-local endpoint goes through the egress gate

`checkEgress({ payload, endpointId, pillar, purpose: 'generation' })` before the
request leaves. At `lan` this **denies nothing that is permitted today** — the
policy is identical to `local` — so the change is not a new restriction. What it
adds is a record: the ledger gains an entry saying which endpoint a generation
went to, at which boundary, under which policy line.

`secret_like` is denied at every boundary including `local`, and that already
holds. It becomes materially more valuable when the destination is another
machine.

> **BUILT 2026-08-24.** Wired into `runLocalModel`, the one entry point every
> pillar's generation passes through.
>
> **Local inference is deliberately NOT recorded.** Loopback is not egress, and a
> DATA_EGRESS row per local turn would inflate the ledger with non-events —
> exactly what opening the Trust & Audit tab once did to the record it was
> reporting on. So the number of egress records is proportional to how often data
> actually LEFT, not to how busy the node was, and a local-only installation gains
> nothing here at all.
>
> Measured across three generations: one to the accelerator (recorded,
> PERMITTED), one on this machine (**no record**), and one carrying a private key
> to the accelerator (**refused**, recorded DENIED, tagged `secret_like`). Two
> records for three generations, which is the honest count.
>
> **A credential in a conversation now cannot reach your own rack.** That is the
> concrete thing this section buys beyond the audit trail.
>
> **Two test-design findings, and the second is the more useful.** A mutation that
> DELETED the gate from `runLocalModel` passed all nine of the first tests,
> because they exercised `checkEgress` directly — proving the gate worked while
> proving nothing about whether anything reached it. Standing lesson 4 exactly. A
> test that drives the real entry point and asserts the stubbed `fetch` was never
> called now catches it.
>
> And a second mutation — treating `'ask'` as permission, the truthy trap the
> egress gate's own documentation names — passed everything, because the DEFAULT
> policy has empty `ask` lists and no test could produce that verdict. **The guard
> was defending against a verdict nothing could emit, which is a guard nobody had
> checked.** A fixture writing an operator policy with an `ask` rule makes it
> observable, and the mutation now fails.

### 5. Disclosure follows placement — this is the fix, not a nicety

`privacyPosture.js` gains inference placement as an input. Its statements become,
for example:

> *Conversation, governance and memory run on this machine. Code generation and
> verification run on `dgx-spark` at `192.168.68.115`, a LAN endpoint you
> declared. Nothing is sent to a cloud provider.*

**A posture that says "local" while tokens cross a network is the exact failure
this module exists to prevent.** No endpoint may be selected before the posture
can describe it.

### 6. Failure is disclosed, never silently absorbed

An unreachable endpoint falls back to `local` **and says so** — in the UI, and in
the decision record for every turn that fell back. Silent failover would mean an
operator believing a 36B model answered when a 2B one did, which is the
handover's §1 pattern with model quality as its subject. A fallback that changes
which model answered is a fact about that answer.

## Consequences

### What this makes possible, and why it is a different product

**The economics inverts.** Today every CAIRN installation needs a capable GPU in
the machine it runs on, so the model quality is capped by the operator's laptop.
One accelerator serving a team collapses the marginal cost of the Nth seat — and
CAIRN's per-seat licensing suddenly describes something an organisation would
actually buy, because seat N costs a licence rather than a workstation.

**It removes the single largest quality ceiling.** The local fleet here runs
`gemma2:2b` and `qwen2.5-coder:14b`. The Spark runs a 36B MoE at a 262k context
window. That is not a faster CAIRN; it is a CAIRN that can hold an entire
codebase or evidence corpus in one context.

**The governance/compute split is the enterprise argument, and it is the opposite
of the usual cloud trade.** The gate, the ledger, the vault, the policy registers
and every verification stay on the operator's machine. Only inference moves.
A CISO is being asked to centralise *compute*, not *control* — and the audit trail
that proves it stays local by construction, because ADR-0010 §1 pins it there.

**It is the missing piece under v3.0 V4.** The roadmap's multi-node control plane
assumes many nodes; without shared inference, every one of them needs its own
accelerator. V4 without this is a dashboard over a rack of underpowered laptops.

**And it strengthens the sovereignty claim rather than weakening it.** A LAN
accelerator inside the operator's own network is *more* sovereign than per-laptop
cloud API keys, which is what teams otherwise reach for when local models
disappoint. The realistic alternative to this decision is not "everything stays
local" — it is "everyone quietly uses a cloud key".

### Accepted costs

Latency and reliability now depend on a network, which §6 discloses rather than
hides. `vault/inferenceEndpoints.json` is another file an operator can get wrong,
and it must fail closed — an unparseable registry falls back to `local`, never to
the last-used remote. Twenty-seven call sites change, mechanically but not
trivially. And the model registry currently assumes one host's model list, so
`/api/tags` must become per-endpoint or a pillar can be assigned a model its
endpoint does not have.

### Not solved, and stated rather than discovered later

**This is not authentication and not transport security.** Ollama's API has no
auth, and the traffic is plain HTTP. On a trusted LAN that matches the threat
model ADR-0010 already accepts; over anything else it does not, and the registry
must therefore refuse a non-loopback `http://` endpoint declared as `cloud`
rather than quietly carrying conversation over the open internet in clear text.
Bearer tokens and TLS are a follow-on, and until they exist the honest boundary
for a remote endpoint is `lan` — meaning *a network you control*.

**It does not make the remote host's execution governed.** CAIRN governs what it
sends and records what came back. It has no visibility into what else the DGX is
running, and must not imply otherwise.

## Re-assessment, 2026-08-24

Prompted by the operator's objection, which was right on both counts:

> *A local endpoint must be allowed to be utilised by CAIRN and treated as local —
> for a user or enterprise, being on a private IP within the org/domain is an
> acceptable and valuable proposition. One that will expand and consider if we use
> containers for models — they will be addressable similarly also.*

### 1. A private host is a first-class deployment, not a degraded local

The policy treatment was already right: `lan` and `local` have identical
allow/deny sets, and ADR-0010 §2/§8 settled that years of argument. **The
DISCLOSURE was not.** The first build named the state `remote_inference` and its
headline read *"Reasoning runs on X, **not on this machine**"* — which is
literally true and frames a supported, valuable arrangement as a loss.

An organisation putting an accelerator on its own network and pointing every
workstation at it has given nothing up: no third party is involved, and the data
stays inside a boundary they control. Renamed `private_inference`, and the
headline now reads *"Reasoning runs on X, **inside your own network**"*.

The disclosure itself stays, and that is not a compromise: *"nothing leaves this
machine"* and *"nothing leaves your network"* are different sentences, only the
second is true, and the module exists to stop CAIRN saying the first when it means
the second. What changed is that it no longer implies something is wrong.

### 2. The bigger error: two arrangements were being reported identically

Found while acting on the above. The first build routed **every** off-machine
endpoint into one state — so an Ollama instance the operator declared `cloud`,
meaning somebody else's hosted GPU, reported exactly as an accelerator in their
own rack.

Those are not the same disclosure. Collapsing them fails in the over-promising
direction, which is the objection this module already makes to a single privacy
badge. A `cloud`-boundary inference host now reaches a cloud posture state even
with no API key configured, because that is what it is.

### 3. Containers would not have worked at all

The operator's forward-looking point turned out to be a live defect rather than a
future one. `inferBoundary` handled RFC1918 IPv4 and nothing else, so **every**
container and orchestrator address classified as `cloud` — and because a `cloud`
endpoint over plain http is refused, `http://ollama:11434` in a docker-compose
deployment **would not have worked at all.**

Measured before the fix:

```
cloud   http://ollama:11434
cloud   http://ollama.default.svc.cluster.local:11434
cloud   http://spark.local:11434
cloud   http://gpu01.corp.internal:11434
cloud   http://[fd00::1]:11434
```

All now `lan`, with each form named rather than pattern-guessed: a name with no
dots cannot be public (no TLD); `.local` is RFC 6762 and covers every Kubernetes
`*.svc.cluster.local`; `.internal`, `.lan` and `.home.arpa` (RFC 8375) are
reserved or conventional private zones; `fc00::/7` is RFC 4193 unique-local and
`fe80::/10` link-local.

**One range deliberately stays `cloud`: 100.64.0.0/10.** It is carrier-grade NAT
space that overlay networks such as Tailscale repurpose, so an address there may
be a private mesh the operator controls or may be their ISP — indistinguishable
from the address alone. Guessing "private" is the one direction that silently
widens what is permitted, so it is left to be declared.

**And the general rule this exposed:** a classifier can be conservative and still
be wrong in a way that blocks a legitimate deployment. Defaulting to the most
restrictive reading is right for an *undeclared* endpoint and is not a substitute
for understanding the address space.

## 7. Finding an accelerator, added on re-assessment

An operator should not have to know an IP address to use hardware they already
own.

**Discovery sweeps the local private subnets** for hosts answering `/api/tags`,
and returns **candidates**. It never adds an endpoint. Finding a host that speaks
Ollama says nothing about whether the operator controls it — on a corporate
network it might be a colleague's workstation — and auto-adopting would take the
boundary decision away from the person this ADR gives it to.

It is **operator-initiated and never runs on a timer**. Sweeping a /24 is normal
traffic on your own network and looks like scanning on somebody else's, so it
happens when a person presses a button. Only subnets this machine is on AND which
classify as private are swept: sweeping a public range the host happens to sit on
would be scanning the internet.

**Typed addresses are verified before they are saved.** A bare `192.168.68.115`
is normalised to `http://192.168.68.115:11434`, checked for an actual Ollama model
list, and the boundary it worked out is proposed back to the operator. A typo
caught here is a message; the same typo caught after saving is a permanently
unreachable registry entry. Verification **warns rather than refuses** — an
operator may legitimately declare a host that is currently switched off.

## 9. The whole of §1–§8 was built and not connected

Added 2026-08-24, **hours after this ADR was marked Accepted and complete**, on an
operator report from the packaged build:

> *"after restart, CAIRN loads the desktop models into ollama and then uses
> those, it doesn't route to the spark"*
> *"the model ran locally even though I'd set the spark to be used"*

Every mechanism this document specifies existed, was correct, and was covered by
70 passing tests. **None of it was on the path a turn takes.**

### 9.1 Four defects, one sentence

| | |
| --- | --- |
| `baseForModel()` never read `reg.defaultId` | It consulted the pillar assignment and then the model index. `refreshModels()` enumerates this machine first — deliberately, §8 — so `holders[0]` is `local` for any model present in both places. The operator's default was not outranked; **it was not consulted anywhere in the function.** |
| The pillar argument was omitted at the call site | `baseForModel(modelName)`, in `runLocalModel`. `reg.pillars` was therefore matched against `null` and **a per-pillar pin could never take effect either**, while the settings panel showed it as saved. |
| `resolveForPillar()` was called by nothing | The disclosed-failover chain, the "the model that answered is not the one that was assigned" sentence, and eleven tests. Grep found it in its own module and its own test file. **§5 of this document described a behaviour the product did not have.** |
| Boot pre-warmed this machine | The two best models by `getBestLocalModel()` — scored against *this* machine's memory — loaded into *this* machine's VRAM with `keep_alive: '24h'`, before anything had been asked. Even a corrected router would have found the desktop warm and the accelerator cold. |

A fifth, adjacent: the memory limiter in `getBestLocalModel()` and the warning in
`/api/system/health` both measured every model against this desktop's RAM,
including models that live on the accelerator. `-10000` is the disqualification
score, so **a model too large for this machine was unselectable no matter which
machine it was on** — and the health panel explained why in a sentence about the
operator's desktop.

### 9.2 The resolution order, stated once

`resolveForPillar()` is now the single expression of it, and `baseForModel()` is
its probe-free form for housekeeping calls:

1. the pillar's assignment, or the operator's **default** when it has none
2. every host the model index records as holding the model, local first
3. this machine, always last and always present

and a candidate is accepted in three grades, in order: the probe **listed** the
model; the index **records** the host as a holder but the probe could not confirm
it; the host is merely **reachable**. Only the first short-circuits.

The middle grade is not decoration. A single pass with a strict inventory check
would take the only host that can serve a turn out of the running whenever an
inventory was stale or a probe answered 200 with a body it could not read — **a
stricter check that turns a working install into an outage is not stricter.** The
pass that preceded it had the opposite defect: `p.models.length && !p.models.includes(model)`
skips the check entirely when the list is empty, so a host that answered with
nothing in it satisfied a request for a specific model.

### 9.3 Models load on first use, not at boot

A pre-warm has to guess two things before the operator has said anything: WHICH
model and WHERE. **Boot is the moment it knows least about both.** After the
first turn it guesses neither — the pillar is known, the allocation is resolved,
and the host follows from the registry.

So boot RESOLVES and loads nothing: it enumerates every declared endpoint,
publishes the model index, assigns the pillar roles, probes each host, and
reports where inference will run. The load moves to the first turn, where it is a
fact rather than a prediction, and **the same path covers this machine, a LAN
accelerator and a container without any of them being special-cased** — which is
the property that matters for the deployments this ADR exists to enable.

Two consequences worth stating:

- **Warmth is now per (host, model).** It was keyed by model name, which was true
  while inference could only happen here. A model resident in an accelerator's
  VRAM read as warm when the next turn was about to load it from cold on this
  machine, and the other way round.
- **The VRAM flush is scoped to the hosts a call will use.** It swept every
  declared endpoint, which is defensible when CAIRN owns all the VRAM there is
  and is not defensible against a shared accelerator: "flush stale models from
  previous sessions" becomes "evict whatever a colleague is using". An
  accelerator is a first-class deployment and CAIRN is a guest on it.

### 9.3a Two more, found only by running the server

The splash pre-warm was removed and the boot log still warmed five models.
**`applyFleetState()` was a second boot warm-load**, and it rationed every host's
models against this desktop's memory: the accelerator's own 23.9GB model was
*deferred* because a budget describing a different computer was full. Its unload
sweep also sent `keep_alive: 0` to the accelerator for anything outside this
node's active set, at every boot.

It now resolves the allocation, reports it per host, and reclaims VRAM on this
machine only. `warmModel()` consequently has no callers, which is recorded in its
own docstring rather than left to be found.

And `isHardwareFeasible()` in the harness was the **third** independent copy of
"measure this against the machine we are on" — after `getBestLocalModel()` and
`/api/system/health`. It refused to benchmark a model that lives on the
accelerator, at every start, while the lifecycle check kept re-queueing it: an
unbenchmarkable model in a loop.

**The transferable form:** when a capability gains a dimension — one host becomes
many — every comparison written before it is now under-specified, and they do not
announce themselves. Three were found here; the fourth was found by reading the
boot log rather than the code, which is the only reason any of them were.

### 9.3b Wiring it in made two of its own lines reachable, and both were wrong

Neither could have been found by reading, because neither had ever executed.

**The failover sentence conflated two facts.** `settle()` produced *"X did not
answer ... The model that answered is not the one that was assigned"* whenever
the chosen host was not the assigned one — including when the assigned host had
answered in 19ms and simply does not hold a 122B model, which is the arrangement
the operator bought the accelerator for. Degradation and routing now read
differently, and only a host that was *tried and failed* carries the warning.

**`meta.role` is not a pillar key.** `_assignPillarRoles` writes
`roles.join(', ')`, so a model backing two pillars carries `"forge, crucible"`
and one backing none carries `"unassigned"`. Passed to `resolveForPillar()`, both
miss the pillar table and fall through to the default — so a FORGE pin had no
effect whenever the FORGE model also backed another pillar. `pillarForRouting()`
splits the list and **prefers a role that is actually pinned**, because the
alternative is choosing by list order.

### 9.3c Making the check correct started something enormous

Reported the next morning as **"CAIRN does not start"**. It had: `/api/health`
answered in 4.9s and the window loaded. What had changed is that §9.3a's harness
fix made the accelerator's 122B feasible for the first time, so the boot
staleness check began benchmarking **81GB over the LAN**, silently, at every app
start — because it had never been able to get that far before, nothing had ever
run that path.

The benchmark being possible is right. Starting it unprompted is not: it is the
argument §7 already makes about discovery, and §9.3a about the VRAM flush.
`untestedModels()` splits by host — this machine's models are still benchmarked
at boot, a model on another host is **deferred and named**, in the log and in
`/api/system/health`. The naming is load-bearing: a silent skip is exactly what
this replaced.

**Un-blocking something is a behavioural change and needs the same live pass as
writing it.** Two server runs and two log reads in the previous sitting did not
catch it, because the operator's config had changed in between — they had marked
the accelerator as default, which is what the whole ADR is for.

### 9.4 What the test suites could not see, and why

`fleet_multi_endpoint.test.js` proved `baseForModel` resolved correctly.
`inference_failover.test.js` proved `resolveForPillar` fell back correctly. Both
were green for the entire period the product misrouted every turn, because
**neither drives the entry point generation uses.** That is standing lesson 4 in
its purest form, and §58.5 recorded the same finding about the egress gate eight
hours earlier — a mutation deleting the gate from `runLocalModel` passed all nine
egress tests because they called `checkEgress` directly.

`tests/inference_routing.test.js` (20) therefore asserts on the URL the stubbed
`fetch` was handed, from `runLocalModel`, for every routing rule. **Fourteen
mutations** were run against it and the suites it joins, and **two passed on the
first attempt**, and both were assertions about something that was never going to
happen:

- The **memory-limiter** test put the oversized model in the registry alone. The
  selector starts at `-Infinity`, so a model scoring -10000 still wins when it is
  the only candidate — the disqualification was total and completely invisible.
  It has a competitor now.
- The **unload-sweep** test named a specific remote model and asserted it was
  never unloaded. `getBestLocalModel` had picked that model for a pillar, so it
  was in the active set and no sweep touched it either way. The fixture now
  computes the active set and **fails if it does not contain an inactive model on
  each host**, so it cannot go hollow again without saying so.

Both are the same error: asserting the absence of an event that the fixture had
already made impossible. A test that cannot fail is worth less than no test,
because it is counted.

## Related

- ADR-0010 §1, §2, §8 — cloud-backed pillars, the LAN-as-local decision, and the
  rule that the gate and ledger never leave the machine. This is that ADR applied
  to the local-model path, which was never covered because it was assumed local.
- ADR-0012 — one resolved vault path. `inferenceEndpoints.json` resolves through it.
- ADR-0014 — pluggable inference engines. Orthogonal: that is *which engine*, this
  is *which host*. Doing this one first is deliberate — it needs no new engine.
- `src/trust/egressGate.js` — the boundary model and the endpoint registry this
  reuses rather than duplicates.
- `src/trust/privacyPosture.js` — the module whose statements are currently wrong
  the moment `OLLAMA_URL` leaves loopback.
