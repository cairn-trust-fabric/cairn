# ADR-0014: Local Inference Engines, and Model Discovery That Verifies

## Status

Proposed (2026-08-12). Nothing here is built. The provenance half of the discovery
problem shipped ahead of this ADR as commit `2ffdc80`; see `§ Discovery` for what
that closed and what it deliberately did not.

## Context

CAIRN runs local models through Ollama. That is a single assumption threaded through
27 references to `OLLAMA_URL` across a dozen modules, and it constrains the product in
two ways that have now both become concrete.

**Hardware has moved.** Machines with 128GB of unified memory are shipping to
consumers and to enterprises. On such a host, one large model resident for every
pillar is not a compromise — it is better than a fleet of small specialists, because
nothing swaps and nothing is chosen for its size. Ollama can serve that, but not every
model arrives in Ollama's registry on release day, and some do not arrive at all.

**Model releases have moved.** Meta released Muse Glimmer on 2026-08-10: a dense 30B
causal transformer, roughly 29.6B parameters over 52 layers, with a separate ~1.8B
ViT-G/14 perception encoder, 120K+ context, Apache 2.0, tuned specifically for tool
use, long-horizon tasks and failure recovery. That is close to a description of
CAIRN's own workload. It is the worked example throughout this ADR, and the honest
observation is that **CAIRN could not have told you about it**, for reasons this
document is mostly about.

### Two things that must be said plainly, because both were assumed otherwise

**MoE is not a routing mechanism.** The proposal that prompted this ADR described
"MoE subnetwork targeting across CAIRN pillars", the idea being that FORGE activates
a coding expert and BEACON a conversational one. Mixture-of-Experts gating is
per-token and per-layer, learned at training time, and shows no interpretable
specialisation by task domain. There is no prompt that targets an expert. What one
loaded MoE model buys is a sparse forward pass: a throughput and memory win, not an
architecture. Recorded here so it is not re-derived — and note that Muse Glimmer, the
model that motivated the whole discussion, is **dense**. The case for one resident
model never needed MoE.

**The pillar contract is not at risk, and was the wrong thing to worry about.**
`PILLAR_SCHEMAS` in `src/contracts/pillarContracts.js` constrains the *shape of what
each pillar produces*. Not one schema references a model, an engine or a backend;
`crucible` requires `sandboxed`/`method`/`assuranceTier`, `forge` requires
`code`/`language`/`crucibleResult`. One engine serving all seven pillars cannot
violate any of it. What *is* at risk is adjacent and specific:

| At risk                                                    | Why                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `logPillarContractAudit(…, modelUsed)` provenance          | Collapses to one constant, so COMPASS stops distinguishing producers  |
| Tier 2 routing (`model_outcomes`, `GROUP BY model`)        | One candidate per capability, scored and reported as `measured`       |
| The fleet panel's reason to exist                          | Seven role rows naming one model                                      |

The second is the serious one and is the subject of Decision 3.

## Decision

### 1. One engine adapter, and asymmetry stated rather than smoothed

`src/fleet/engineAdapter.js` becomes the only thing that talks to an inference
backend. Ollama moves behind it unchanged; llama.cpp arrives as a second
implementation. **This lands and ships on its own, with one backend, before any
second engine exists** — if the seam is wrong, that is discovered against known-good
behaviour rather than against a new binary.

The interface must not pretend the backends are alike. `listModels`, `pull`, `delete`
and `ps` are model-management operations that Ollama provides and `llama-server` does
not, because it is an inference server and not a package manager. On the llama.cpp
backend these return `{supported: false, reason}` — **never an empty array**, which
the fleet panel would render as "no models installed", and which is the §1 pattern
in one line of laziness.

`describeEngine()` reports capabilities as data, in the shape ADR-0013 requires of
`describeVerificationCapability()`: separate facts, never one "ready" badge, because
a single badge has to be wrong about one of them in the direction that over-promises.

### 2. CAIRN fetches weights. The engine never does.

`llama-server -hf <repo>:<quant>` is refused. It is convenient and it puts a
multi-gigabyte transfer outside `src/trust/egressGate.js`, which classifies what
leaves by content and sits immediately before provider dispatch. A component whose
purpose is that nothing leaves unclassified cannot sit beside a subprocess pulling
gigabytes past it.

The precedent is already decided in this repo and transfers without modification.
CRUCIBLE passes `--pull=never` and establishes image presence with `docker image
inspect`, because `--network none` constrains the container and not the fetch before
it, and without that "the first use of a new language would silently download
hundreds of megabytes during an operation described to the operator as local".
`-hf` is `docker run` without `--pull=never`.

So: `src/fleet/modelFetcher.js` downloads through the gate, verifies SHA-256 against
the published manifest, and stores under `VAULT_DIR` — imported, never rebuilt
(ADR-0012). The engine is launched against a local path.

`HF_TOKEN` is never passed. Gated repositories are out of scope until there is a
credential path that satisfies §2 of the handover, which denies `secret_like` at
**every** boundary including local, on the reasoning that a credential must never
move through a path that classifies and logs it. A token in a constructed argv is
also readable by any user on the box through `Win32_Process`. Muse Glimmer is Apache
2.0 and needs no token, so this restriction costs nothing today.

### 3. Attribution survives consolidation, and a sole candidate says so

Two changes, both small, both load-bearing:

- The identifier recorded in `model_outcomes` and in the contract audit becomes
  `engine:model` (`llamacpp:muse-glimmer-30b-q8`), so provenance still distinguishes
  backends even when the weights are shared.
- `chooseModel()` returns `basis: 'sole_candidate'` with a reason when it has one
  option, and **must not return `basis: 'measured'`**. Today, consolidating onto one
  engine would leave Tier 2 recording rows, computing scores, clearing
  `MIN_OBSERVATIONS = 5`, and reporting a measured choice it was structurally
  incapable of making differently.

That last outcome would be worse than the state before the learning loop was wired,
because `basis: 'heuristic'` at least announced itself. `model_outcomes` held 0 rows
against 302 ledger entries until 2026-08-11; returning it to meaninglessness while
every indicator stays green is the exact failure this project is organised against.

### 4. Headroom is measured, and unified memory is a distinct fact

`-ngl 999` is not a setting, it is a wish. Layer count is computed from measured free
memory minus a KV reserve derived from context and parallelism, and the headroom is
disclosed.

The hardware probe must report **unified versus discrete as its own fact** rather
than folding both into `effectiveMemoryGB`, because the failure mode inverts:

| Substrate       | Over-commit produces                                        |
| --------------- | ----------------------------------------------------------- |
| Discrete VRAM   | A hard OOM. Loud, immediate, obviously a failure.           |
| Unified memory  | Eviction and swap. Correct answers, 20x slower, nothing throws. |

The second is a failure wearing the costume of success, and it is the native failure
mode of the hardware this will first be tested on. Nothing detects it from inside, so
the engine records **t/s at load time as a baseline** and compares periodically. A
sustained collapse against a machine's own baseline is the only available signal that
separates "this model is slow" from "this model is thrashing".

Per-pillar context is `n_ctx / n_parallel`, not `n_ctx`. Concurrent pillars contend
for slots and share a KV budget. Verify the divisor against the build in use and
plan capacity from the quotient.

### 5. Discovery proposes, verifies, and never installs

Commit `2ffdc80` closed the provenance half of this. The built-in fallback had been
stamping `release_date: '2026 SOTA Release'` and clickable LMSYS and EvalPlus
citations onto a hardcoded list of 2024 models, which the panel rendered in green
under the heading "Web-Grounded Upgrade Recommendations" — a manufactured evidence
trail across four surfaces. `broadcastFallbackRecommendations` additionally threw
`ReferenceError` on every call it had ever received, so the guarantee that the panel
would not spin forever was unreachable code.

What that commit did **not** do is verify anything, and `RECOMMENDATION_PROVENANCE`
therefore has exactly two members — `static_matrix` and `model_asserted` — with a
test that fails if a `verified` member is added while nothing verifies.

This ADR adds the third. A proposed model is resolved against the source registry for
existence, licence, parameter count and file sizes before it is presented as a fact,
and only a resolved proposal may claim `registry_verified`. This is
`suggestModelId` in `publishedPrices.js` applied to a different noun: it returns
`confident: false` when it cannot key a marketing name to an API id, "because
attaching a real price to the wrong model is worse than having no price".

Feasibility is then computed from measured local headroom against real file sizes,
not from a claimed hardware tier. **Discovery never installs**, mirroring the rule
that `acceptProposal` is the sole writer of `vault/pricing.json`.

### 6. Multimodal input is an egress question before it is a feature

Muse Glimmer accepts interleaved text and images. `egressGate.js` classifies by
content, and an image is a content class it does not currently reason about. A
screenshot can carry `secret_like` material that a text classifier will never see.
Unclassifiable content **fails closed**, consistent with the existing treatment of an
unknown boundary or an unreadable policy, before any cloud-backed pillar is handed an
image.

## Alternatives rejected

**Replace Ollama.** Rejected. Ollama's registry, pull and lifecycle are genuinely
useful and the fleet panel is built on them. The adapter makes engines additive; a
replacement makes the fleet panel a rewrite and strands every installed model.

**Keep `-hf` for convenience and document the gap.** Rejected. The gap is the
product's central claim. A documented exception to "nothing leaves unclassified" is
not an exception, it is the end of the property.

**Target MoE experts per pillar.** Rejected as unimplementable; see Context.

**One "engine ready" indicator.** Rejected. Weights present, engine running and a
model actually loaded are three states, and collapsing them reproduces the
`open_application` defect, where a launch was reported as a readiness.

**Let a cloud model's recommendation stand unverified because it is only advisory.**
Rejected. It is advisory right up to the moment an operator clicks install, and a
model asked for a model name will always produce one.

## Consequences

**Accepted costs.** A meaningful adapter refactor before any user-visible benefit.
Model management degrades honestly rather than uniformly on the llama.cpp backend.
Downloads are slower than `-hf` because they are checked. The fleet panel needs a
deliberate answer for the one-engine case rather than rendering seven identical rows,
and that answer is a sentence above the rows stating that per-role comparison is
unavailable while one model serves all seven.

**What gets better.** Models outside Ollama's registry become usable on release day,
which is the Muse Glimmer case exactly. Local inference lands correctly in cost
metering as a real `cost: 0, measured: true`. Verification stays local and unchanged.
The assurance ladder is untouched, because CRUCIBLE verifies code and no engine
change touches a grade.

**What must not regress.** The governance gate stays the single execution choke
point: the launcher is a fleet lifecycle concern and gets no tool definition, on the
same reasoning ADR-0013 uses to keep the language registry out of `tools/`. Granting
an inference primitive is not a tool call at any approval level. Licensing never
gates this — local inference is in the same class as Ollama, and §2 is explicit that
the operator is never locked out of their own build.

## Execution order

1. `engineAdapter.js` with Ollama only. Suite green, no behaviour change.
2. Registry-verified discovery, adding `registry_verified` and the test that currently
   forbids it. **This is independently useful and is what makes a Muse Glimmer trial
   meaningful**, so it comes before any engine work.
3. `modelFetcher.js` — gated, checksummed, resumable.
4. Attribution: `engine:model`, and `sole_candidate` in `chooseModel()`.
5. Unified-memory headroom probe and the t/s baseline.
6. `llamaLauncher.js` — argv only, `'error'` plus immediate-exit listeners, readiness
   by HTTP round trip, teardown measured via a Job Object.
7. Fleet panel: the one-engine disclosure.

Steps 1, 2 and 4 are worth doing whether or not step 6 ever happens.
