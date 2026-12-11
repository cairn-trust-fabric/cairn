# CAIRN Aggregate

Read the evidence bundles from many CAIRN nodes and report across them.

```bash
node cairn-aggregate.mjs ./collected-bundles --pub issuer-public.pem --expect estate.txt
```

No install, no dependencies, no network. Node 20+ and the directory of bundles.

**Where to find it.** From a source checkout it is this file's directory. In an
installed build it is unpacked beside the app rather than sealed in the archive:

```
<install dir>esourcespp.asar.unpacked	ools\cairn-aggregate\cairn-aggregate.mjs
```

Copy it wherever the bundles are collected — it needs nothing from CAIRN, and the
machine reading the evidence does not have to be a machine running it.

---

## What it is

Each CAIRN node exports its own **signed, self-verifying** evidence bundle. This
reads a directory of them, **verifies every one independently**, and reports per
node and across the estate.

It is not a server. It holds no ledger, accepts no connection, and stores nothing
a node cannot reproduce. That is the whole design, and ADR-0023 explains why:
CAIRN's proposition is that its records can be checked _without trusting CAIRN_,
and a pooled ledger would make every record's integrity depend on the collector
instead. **The aggregate is only ever as trustworthy as its parts.**

You can re-verify any bundle it read without this tool existing — the steps are
in that bundle's own `VERIFY.md`, and this runs the same ones.

## Usage

```
node cairn-aggregate.mjs <directory-of-bundles> [options]

  --pub <key.pem>      public key to check each bundle's seal against
  --expect <file>      one expected node name per line, so a node that sent
                       nothing is reported rather than silently absent
  --stale-after <days> name a node whose newest evidence is older than this
  --json               emit the report as JSON
```

Exit codes: `0` clean, `1` something was excluded, an expected node did not
report, or a node has gone stale, `2` the directory could not be read.

The directory should contain one subdirectory per bundle. Anything without a
`manifest.json` is skipped rather than counted as a failure — a `notes/` folder
next to the bundles is not a problem.

### The expected-node roster

Plain text, one node name per line, `#` starts a comment:

```
# the estate, as of 2026-09-05
edge-01
edge-02
accounts-01   # off-site
```

Without it, "no bundle from `accounts-01`" and "`accounts-01` does not exist" are
the same silence. Only you can supply the difference.

### Getting the bundles here in the first place

**Two machines to one report, without a server.** On each node, in
`vault/evidenceExport.json`:

```json
{
    "enabled": true,
    "everyDays": 7,
    "destination": "\\\\fileserver\\cairn-evidence"
}
```

CAIRN then writes a signed bundle every seven days, into the vault first and to
that directory second. Point this tool at the directory:

```bash
node cairn-aggregate.mjs \\fileserver\cairn-evidence --pub issuer-public.pem --expect estate.txt --stale-after 14
```

**The destination is a directory and nothing else** — a UNC share, a synced
folder, a mount your S3 agent watches. Whatever you already use to move files
moves these. A URL there is refused on purpose: CAIRN does not build a transport,
because that would put it on the delivery path where a lost bundle becomes
CAIRN's word rather than your infrastructure's. See ADR-0023 §6.

Three things worth knowing about the schedule:

- **The local copy is always written first.** A share that is offline costs you a
  copy on the share; it never costs the node its evidence.
- **It asks whether it is due**, from a timestamp in the vault, rather than
  firing on a clock. A machine that was switched off for a fortnight exports when
  it next runs, instead of silently skipping.
- **A failed delivery is not quiet.** It is recorded, written to the audit trail
  and warned about at startup — because a share with no new bundles in it looks
  exactly like a machine with nothing to report.

### Knowing a node has gone quiet

`--stale-after 14` names any node whose newest evidence is more than a fortnight
old. **This is the age of an artefact, not a heartbeat.** It cannot tell you a
machine is switched off, and its resolution is days.

What it can do that a heartbeat cannot: a heartbeat can be sent by a process that
is running while CAIRN is not recording anything. This cannot — the only thing
that refreshes it is evidence, and the date is inside the signature.

A node that has gone stale and a node that never reported are listed separately,
because a broken collection and a machine nobody set up are different problems
that look identical from this end.

## Reading the report

```
CAIRN — evidence across 1 reporting node(s)
  ./collected-bundles

  edge-01 / edge-02
    fingerprint   0e9ddc9f0fa3b1d9614675caea4cf0c9
    bundles       2 counted of 3 read
    decisions     5 verified
    EXCLUDED      edge-02-w1 — TAMPERED: contents do not match the signed manifest: ledger.jsonl

  NOT REPORTED: 1 expected node(s) sent nothing:
    accounts-01
    A node that sent nothing is NOT a node with nothing to report.

  Counted:     2 bundle(s)
  Verified:    5 distinct decision(s)
  EXCLUDED:    1 bundle(s), named above. They are NOT in any count.
```

**Two names on one node** is not a bug. Nodes are grouped by the machine
fingerprint, which is derived, and labelled with the node name, which the
operator declares. One machine that was renamed shows both names; two machines
somebody called the same thing stay two rows. Hiding either would be the more
flattering answer and the wrong one.

**EXCLUDED bundles are named, and are in no count.** Not moved to a lower-grade
tally — "this bundle was edited" is not weaker evidence, it is none. The node
still appears, because you need to know the machine exists and its evidence is
unusable; silence would look like a machine with nothing to say.

**Verified and unverified are separate numbers, always.** A decision is verified
if it appears in at least one bundle whose seal this run checked. Bundles
exported without a signing key still detect corruption and still prove nothing
about origin, so they are counted in their own figure. There is deliberately no
combined total.

**Overlapping windows do not double-count.** Decisions are deduplicated on the
ledger record `id`, so weekly exports converge on the truth rather than
accumulating. Summing each manifest's `counts.decisions` would inflate the
figure in proportion to how carefully you export.

## What it does not do

Stated plainly so the absence is not read as coverage:

- It does not distribute anything to nodes. Getting a signed policy out is still
  your channel — a file, MDM, a share.
- It does not know whether a node is running. No heartbeat, no agent, no inbound
  connection.
- It cannot revoke, disable or reconfigure a node.
- It does not say anyone is compliant. It says what a node recorded and whether
  the record verifies.
- It cannot see a node that never exported. Absence here is absence of evidence,
  not evidence of absence — which is what `--expect` is for.

## See also

- `docs/adr/ADR-0023-aggregate-never-pool.md` — the decision and its reasoning
- `docs/D1-CONTROL-PLANE-PLAN.md` — the task-level record
- Each bundle's own `VERIFY.md` — how to check one without this tool
