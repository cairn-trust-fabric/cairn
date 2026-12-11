# Evaluating CAIRN in two minutes

**For:** somebody who has just found this and wants to know whether it does
anything, before reading 145 lines about deployment.
**Costs:** nothing. No licence, no model, no certificate, no account.
**Written:** 2026-09-04.

**Both routes below need only what is published.** The first needs a downloaded
installer and nothing else; the second needs a checkout.

### If you have downloaded CAIRN — start here

Install it and open it. The four properties described below are all visible in
the running product without the probe script:

| What to look at | Where |
| --- | --- |
| It says what it cannot do on this host | **Trust & Audit**, and the prerequisite screen during setup |
| The controls ship declaring nothing, and say what that costs | **Trust & Audit → policy** |
| What a policy WOULD have denied, before you adopt it | **Settings → policy preview** |
| The evidence is checkable without trusting CAIRN | Export a bundle and follow the `VERIFY.md` inside it |

**From 2.10.5, `evaluate.mjs` ships beside the installers**, next to
`verify-release.cjs`. Download it with the release and run it against a CAIRN that
is already running:

```bash
node evaluate.mjs
```

It imports nothing, probes the local CAIRN, and writes nothing.

> **It did not ship before 2.10.5, and this page briefly claimed it did.** The
> release asset list is deliberately exhaustive and `check:release:all` holds every
> PAST release to it, so a ninth artefact would have failed all 22 of them — 2.1.0
> does not carry a file invented in 2026-09-19. `INTRODUCED_IN` in
> `scripts/check-release-assets.js` now records when each artefact first shipped,
> which is what made shipping this one possible rather than a choice between an
> unfollowable page and a red archive.

> **Corrected 2026-09-18.** This page used to open with `docker compose up --build`
> / `npm ci`, **both of which need a source checkout nobody outside this project
> has** — `docs/CLAIMS.md` says so in as many words in the *"The source can be read
> by anyone who downloads CAIRN"* row. So the two-minute evaluation could not be
> followed by the reader it was written for, which is the same defect as an
> installation walkthrough naming a withdrawn release. Found while preparing a
> brief for the first outside reviewer.

### If you have a checkout

```bash
docker compose up --build          # or: npm ci && npm run server
node scripts/evaluate.mjs
```

Either way, that is the whole thing. The script probes a running CAIRN and prints what it
finds, in three categories it deliberately refuses to merge:

|             |                                                                               |
| ----------- | ----------------------------------------------------------------------------- |
| `[works]`   | the surface answered, and here is what it said                                |
| `[licence]` | it exists, and this edition does not include it — named, with the entitlement |
| `[absent]`  | the capability is genuinely not present on this host                          |

**A tool that printed green for all three would be the thing this product exists
to argue against**, so it does not. If CAIRN is not reachable the script exits
**2**, not 1: a check that could not run is `UNCHECKED`, which is not a pass.

---

## What you are actually being shown

Not a feature tour. Four properties, each of which is easier to claim than to
demonstrate, and each of which you can check yourself:

**1. It says what it cannot do, on this host, unprompted.** The probe reads
CAIRN's own status text and prints the shortfalls back. On a container with no
Docker socket that includes _verified execution is unavailable_; off Windows it
includes _PowerShell analysis requires Windows_. **CAIRN volunteers this** — the
script is repeating it, not discovering it. The reason that matters is in
`docs/HANDOVER.md` §49: until 2026-08-22 the same condition logged _"model
pre-warmed and ready"_ and the UI relabelled a failed row _"VRAM Loaded OK"_.

**2. The controls ship declaring nothing, and say what that costs.** Both
registers are empty on a fresh install, and CAIRN reports an absent control as
**absent** rather than as a pass — `assessed: false`, with a reason. That
distinction is the difference between an audit trail and a reassuring one. The
probe lists what each register would change if you adopted it; it adopts
nothing, because writing to your vault uninvited is not a demonstration.

**3. It can tell you what a policy WOULD have denied**, replayed against the
decisions actually recorded on that node — before you adopt it. On a fresh
install the answer is _nothing yet, because the ledger is empty_, and the probe
says so rather than producing a confident statement about no history.

**4. The evidence is checkable without trusting CAIRN.** The ledger is
hash-chained, an exported bundle ships a `VERIFY.md` with a runnable verifier,
and the chain is reproducible **from the exported files alone**. That was
measured rather than assumed — and it _failed_ the first time it was measured:
an auditor following the shipped instructions reproduced **0 of 3** records,
because three hashed fields were missing from the export. See A0 in
`docs/V3-EXECUTION-PLAN.md`. Verification is available on every edition;
producing a bundle is not.

---

## What the free edition does not include, said plainly

Two things you will hit, and neither is a fault:

- **`audit.export`** — producing an auditor-ready evidence bundle. The ledger and
  the audit trail are **not** licensed; every edition keeps its own records. What
  is licensed is the packaging.
- **`gateway.inbound`** — routing Claude Code, Cursor or another agent runtime
  _through_ CAIRN so their tool calls are governed. This is the demonstration
  most people actually want, and it is the one the free edition cannot show you.

**If you are evaluating seriously, ask the publisher for an evaluation licence.**
That is a shorter route than working around either, and it is a real one:
`npm run issue:trial -- --licensee "Your Company"` is the command they run, and
it produces a signed file you install with `activate_licence` or by copying it
into your vault as `licence.json`.

**It ends, and it says so.** A trial is Professional for the days it was issued
for, and expiry is re-checked on every read rather than once at startup — so it
lapses at the moment it lapses, on a node that has been running for a month, and
CAIRN names it as an evaluation licence when it does. **Nothing you recorded is
lost**: the governance gate, the hash-chained ledger, the policy engine and the
audit trail are in every edition, including the free one. What stops is the
packaging and the reach.

---

## Where to go next, in the order that answers questions

| Question                                     | Read                                   |
| -------------------------------------------- | -------------------------------------- |
| What can this deployment **not** do?         | `docs/DEPLOY-CONTAINER.md` §1–2        |
| On a Linux desktop instead?                  | `docs/DEPLOY-LINUX-DESKTOP.md`         |
| What does CAIRN claim, and on what evidence? | **`docs/CLAIMS.md`**                   |
| How do I check the evidence myself?          | `VERIFY.md` inside any exported bundle |
| What is it for?                              | `docs/chapter1_overview.md`            |

**`docs/CLAIMS.md` is the one to read if you only read one.** Every claim carries
its evidence and its limits, several are recorded as `Never`, and the register
outranks every other document in this repository — including this one.

---

## Two things this page will not do

**It will not tell you the binaries are code-signed.** There is no certificate, on any platform.
An unsigned Windows installer raises a SmartScreen warning. macOS is **not
built**, so Gatekeeper never arises. **Linux and the container have no such
gate**, which is why they are the evaluation path recommended here rather than a
second choice.

**It will not run the probe against a machine you did not point it at.** The
script writes nothing, adopts nothing, and sends nothing anywhere. Read it — it
is about 200 lines, and it was wrong the first time it ran, which is recorded in
its own header.
