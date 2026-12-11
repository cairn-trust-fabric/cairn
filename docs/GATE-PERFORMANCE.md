# What one governance decision costs

**Measured:** 2026-08-22 · **Against:** `main` at the R3 commit ·
**Tool:** `scripts/measure-gate.js` · **Raw:** `data/gate-latency-2026-08-22.json`

`docs/ROADMAP-V3.md` R3. `docs/HANDOVER.md` PERF 3 carried a **5,000 decisions per
second** figure and §30.3 S6 recorded that nothing had ever measured it. This is
the measurement, and it is dated because a performance figure without a date and a
host is a rumour with a decimal point.

**Re-run it before quoting it.** One command, no arguments:

```bash
node scripts/measure-gate.js
```

---

## 0. Re-taken against the shipped 2.10.1 — 2026-09-16, and it did not hold

**Read this section before quoting anything below it.**

The figures in §1–§2 were taken on 2026-08-22 against the R3 commit. The website
then quoted them as *"measured against CAIRN Trust Fabric 2.10.1"*, which they
were not. Re-taking them for the execution-assurance plan's A3 — against code
extracted from the **published** 2.10.1 `.deb`, byte-identical to the release,
with `scripts/measure-gate.js --src` — disagreed:

| p50 ms, 500 iterations | 2026-08-22, R3 | 2.10.1 as shipped | Source after the fix |
| --- | --- | --- | --- |
| READ, no payload | 0.207 | 0.227 | 0.213 |
| WRITE with a path argument | 0.221 | **1.870** | 0.230 |
| EXECUTE already CRITICAL | 0.259 | **1.888** | 0.269 |
| Denied (unclassified tool) | 0.202 | 0.234 | 0.214 |
| `appendDecision` alone | 0.124 | **1.355** | 0.133 |

**It was not the packaging** — the source tree measured the same. It was run length.
In blocks of 100, a WRITE decision cost 0.22 ms for the first ~500 decisions after a
checkpoint, then **stepped to 1.4 ms and climbed to 2.1 ms by the 1,000th, resetting
at each checkpoint**. A CPU profile put 673 ms of a 1,000-decision run in
`chainedRowsSinceCheckpoint` — the bounded tail count that §3 describes as the fix
for the O(n) append.

The count is bounded, as intended. **What it counts had grown.** A gate record is
now ~2 KB — the policy context gained consequence, autonomy, structural-analysis and
actor-subject fields after 2026-08-22 — so 1,000 of them is ~2 MB of pages, which is
all of SQLite's default 2 MB page cache, shared with every table in `memory.db`.
The same query on the same file: **1.59 ms at the default, 0.058 ms at 16 MB.**

§2's measurement never saw it because it ran before the records were that size.
An isolated `appendDecision` with a 1.7 KB payload stayed flat, because nothing else
was competing for the cache — which is why this was found by re-taking the published
figure end to end and not by the component benchmark.

**Fixed** in `src/memory/db.js` (`PRAGMA cache_size = -16000`), pinned by
`tests/db_page_cache.test.js`, which measures a real gate record and fails if the
cache cannot hold the checkpoint tail of them twice over. It is a size assertion
rather than a latency one, so it cannot be relaxed into meaninglessness on a slow CI
runner. **2.10.1 as downloaded behaves as the middle column until the next release.**

The method, the script and both raw results are published in the distribution
repository under `validation/`, so the figure can be re-taken by someone who does
not have this repository.

---

## 1. The headline, with the caveat attached to it

| | |
| --- | --- |
| A decision that does **not** run code | **0.20–0.26 ms** (p50) |
| A decision that **does** run code | **311 ms** (p50) |
| The difference | **~1,400×**, and it is deliberate |

**There is no single number, and quoting one is the mistake this document
exists to prevent.** The gate has two populations, three orders of magnitude
apart, and which one an operator lives in depends entirely on whether they are
executing code.

**The old 5,000/s figure was accidentally close to right for one of those two
populations and wrong by three orders of magnitude for the other.** That is worth
stating plainly: it was unmeasured, and being approximately right about half of a
bimodal distribution is not the same as being right.

---

## 2. Measured

Host: **12th Gen Intel Core i9-12900K**, 24 logical cores, 31.7 GB RAM,
Windows 11 (10.0.26200), Node v24.2.0. 500 iterations per scenario after 20
warmup, single sequential caller, vault redirected to a temporary directory.

### End to end — `authorizeAction()`

| Scenario | p50 ms | p95 ms | p99 ms | per sec, 1 caller |
| --- | --- | --- | --- | --- |
| READ, no payload | 0.207 | 0.437 | 2.155 | 4,836 |
| WRITE with a path argument | 0.221 | 1.327 | 2.401 | 4,529 |
| **EXECUTE with a payload** | **310.805** | 352.932 | 374.885 | **3** |
| EXECUTE already CRITICAL | 0.259 | 1.394 | 2.540 | 3,855 |
| Denied (unclassified tool) | 0.202 | 0.334 | 2.064 | 4,941 |

### Components

| Component | p50 ms | p95 ms | p99 ms |
| --- | --- | --- | --- |
| `resolveIdentity` (warm) | 0.000 | 0.000 | 0.000 |
| `loadCorporatePolicy` (warm) | 0.000 | 0.000 | 0.000 |
| `loadCorporatePolicy` (forced re-read) | 0.044 | 0.061 | 0.074 |
| `assessRisk` (pure, no I/O) | 0.002 | 0.002 | 0.002 |
| **`scanPowerShellAst`** (spawns `powershell.exe`) | **309.424** | 332.081 | 385.268 |
| `scanJavaScriptAst` (parses in process) | 0.010 | 0.027 | 0.100 |
| `appendDecision` (ledger write) | 0.124 | 0.309 | 2.508 |

Cold, once each: `resolveIdentity` **17.62 ms**, `loadCorporatePolicy` **0.21 ms**.
Both are then cached for the life of the process, so they are start-up costs and
not per-decision ones.

---

## 3. What the measurement changed

### 3.1 The roadmap's cost model was wrong on two of its three points

R3 said the gate performs *"a synchronous vault read per execute call, a corporate
policy load, and a synchronous ledger write per decision."*

| Claimed per-decision cost | Measured |
| --- | --- |
| Vault read for identity | **Not per-decision.** Cached at module level; 0.000 ms warm, ~18 ms once |
| Corporate policy load | **Not per-decision.** Cached in `policyManager.js`; 0.000 ms warm |
| Synchronous ledger write | **Real**, 0.124 ms — and it is most of the cheap path |

Two of the three costs the roadmap worried about did not exist. They were written
from a reading of the code rather than a run of it, which is the same failure the
5,000/s figure was.

### 3.2 The gate's cost grew with the number of decisions it had already made

**This is the finding.** `appendDecision` decided whether it had hit a checkpoint
boundary by running

```sql
SELECT COUNT(*) FROM decision_ledger WHERE prev_hash != ?
```

on **every append**. `prev_hash` carries no index and the predicate is an
inequality, so that is a full table scan per decision — O(n) per append and O(n²)
over the life of a store that, being append-only, only ever grows.

| Rows already in the ledger | 0 | 1,000 | 4,000 | 8,000 |
| --- | --- | --- | --- | --- |
| `appendDecision` p50 ms — **before** | 0.096 | 0.130 | 1.561 | **3.283** |
| `appendDecision` p50 ms — **after** | 0.103 | 0.106 | 0.104 | **0.103** |

A node that had recorded 8,000 decisions was paying **34× per decision** what a
fresh one paid, for arithmetic. `getHeadHash()` — the hash-chain read, the part
that *looks* expensive — was measured beside it and is **flat at 0.006 ms** at
every size. The chain was never the cost.

**Why it survived.** The comment directly above the code said the work was
*"bounded — at most CHECKPOINT_EVERY rows, once per CHECKPOINT_EVERY appends, so
amortised O(1) per append."* That is true of the checkpoint verification and says
nothing about the count that gates it. The expensive-looking thing was reasoned
about carefully and the cheap-looking one beside it was not read at all.

**Fixed by asking a different question.** The first attempt cached the total and
incremented it per append — 0.067 ms, and **wrong**: a cache over a table other
statements can write needs an invalidation path, and it had none. Code review
reproduced the consequence: a `DELETE FROM decision_ledger` followed by 500
appends produced a checkpoint recording `ledger_count` 500, not a multiple of
`CHECKPOINT_EVERY` and *lower* than the checkpoint before it.

The shipped version has no cache. It asks what the checkpoint rule actually means
— *how many chained rows since the last checkpoint* — anchored on
`ledger_checkpoints.ledger_rowid` and counted with `rowid >`, which uses the rowid
index and reads only the tail. **Bounded by `CHECKPOINT_EVERY` rather than by the
ledger**, and self-correcting because it reads the table instead of remembering
it.

**It costs about 56 µs per decision more than the cache did**, and that is the
right trade: a 0.5% slice of a 0.21 ms decision, against a class of bug that
silently mis-places the checkpoints the ledger's own verification depends on.
`tests/ledger_append_cost.test.js` asserts the boundaries, reproduces the DELETE
scenario, and fails if either the scan or the cache is reintroduced.

---

## 4. Where the 311 ms goes, and why it stays

`scanPowerShellAst` spawns `powershell.exe` and is **309 ms of the 311 ms
scenario** — it is the entire cost. `scanJavaScriptAst` does the same job for
JavaScript in process, for **0.010 ms**: a 30,000× difference between analysing
code in-process and shelling out to do it.

**It is not a defect and it should not be optimised away yet.** The comment in
`governanceGate.js` already argued the trade before this measurement existed: the
analyser runs only on an EXECUTE capability with a payload not already at the
grade ceiling, and on that path it sits beside sandbox verification measured in
**tens of seconds**. 311 ms to decide whether code reaches the host is not the
bottleneck on a path that is about to boot a VM.

Confirmed by the `execute_critical` row: a payload already graded CRITICAL skips
both analysers and costs **0.259 ms**, the same as a read. The gate already pays
for the analysis only where it can change the answer.

---

## 5. The decision R3 existed to inform

**Do not build the policy cache.** PERF 3 proposed *SQLite WAL plus a policy
bitmap cache*. Both halves are answered by measurement:

- **WAL is already on** (`PRAGMA journal_mode = WAL`, `src/memory/db.js`) and was
  already recorded as such.
- **The policy load is already cached**, at 0.000 ms warm. A bitmap cache in front
  of a cache that costs nothing buys nothing, and would add an invalidation path
  to a control that decides whether code runs.

The optimisation worth doing was one nobody had proposed, because nobody had
measured: the accidental quadratic in §3.2. It is done, and it was a dozen lines.

---

## 6. What this measurement does NOT say

Stated because each of these is a claim someone will be tempted to derive from the
table above, and none of them follows from it.

- **These are not throughput figures.** Every "per sec" column is `1/latency` for
  **one sequential caller**. The gate has never been run concurrently and this
  script does not do so. A concurrency number requires a concurrency experiment,
  and the ledger's hash chain means that experiment has an answer worth knowing
  before anyone designs around it — see ROADMAP-V3 R7.
- **The approval path is excluded.** A mandatory approval blocks on a human. Its
  cost is the human's, and averaging it in would be measuring how fast someone
  reads. The script asserts no scenario reached it.
- **The audit append is not in these numbers.** `logAudit` is called without
  `await` on the decision path, so its cost lands on the event loop rather than in
  the caller's latency. Under sustained load that is deferred work, not free work.
- **One host, one disk, one OS.** These are figures for a fast desktop CPU with an
  NVMe-class disk. A container on shared storage will differ, and the ledger write
  is the part that will differ most.
- **The ledger was small.** The scenarios ran against a fresh ledger. §3.2 is the
  reason that used to matter and the reason it no longer does — but the *tail*
  (p99 ≈ 2.2 ms, max ≈ 34 ms) is SQLite checkpointing, and it will grow with the
  database whatever the mean does.

---

## 7. How this document stays honest

It is a measurement with a date, so it goes stale when the code on the decision
path changes — not on a schedule. Re-run `scripts/measure-gate.js`, replace the
tables, and move the date.

**If a figure from this page is quoted anywhere, quote the date with it.** The
5,000/s number that prompted this work had neither a date nor a host, and that is
the whole reason nobody could tell it was unmeasured.
