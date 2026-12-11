# CAIRN Licence Minter

A single file that mints signed CAIRN licences. **No dependencies, no install, no
network** — copy `cairn-licence-minter.mjs` and the issuer private key onto a
machine with Node 18+ and it works.

```bash
node cairn-licence-minter.mjs --serve          # local console on 127.0.0.1:7801
node cairn-licence-minter.mjs --licensee "Acme Ltd" --days 30
```

---

## Why it is separate from CAIRN

The issuer private key is the one secret in this product whose loss cannot be
repaired: anyone holding it can mint any edition, for anyone, for ever. There is
no revocation for licences — only for agent manifests.

`licenseManager.js` already refuses to sign in a packaged build for that reason,
and `docs/CLAIMS.md` records that the key never belongs on a customer machine.
**The natural next step is that it should not have to live on a development
checkout either.** This file is the whole application, so the key can sit on a
machine that has nothing else on it.

## Why it stays a `.mjs` and not an executable

**Decided 2026-09-05.** Node 20+ can bundle this into a single `.exe` (Single
Executable Applications), which would remove the need for Node on the key
machine. It was considered and declined.

The file is ~350 lines you can read end to end before trusting it with a signing
key, and `tests/licence_minter_agrees.test.js` checks it against CAIRN itself. An
executable is ~100 MB of bundled runtime you would have to take on faith or
rebuild yourself, and — since code signing is deferred — it would raise a
SmartScreen warning on first run anyway.

**The auditable artefact is the better one for the job this tool has.** Revisit
only if the key machine genuinely cannot have Node.

## The duplication, and why it is safe

Being standalone means carrying its own copy of two rules CAIRN also has: the
canonicalisation a signature is computed over, and the list of editions that may
be issued.

**Two implementations of one rule is the defect this codebase has hit five
times** — the fleet table, `detectLanguage`, the model advisor, the version
string, the ledger actor. So the copies are not trusted to stay in step by
anybody remembering:

> `tests/licence_minter_agrees.test.js` signs the same payloads with both
> implementations and requires **byte-identical signatures**, checks both edition
> lists match, and loads a standalone-minted licence through CAIRN's own verifier.

If they drift, that test fails. Without it, a drifted canonicalisation would
produce licences that verify on the minting machine and fail at the customer —
and that failure reads as **tampering**, which is the worst way for this
particular defect to present.

## What it refuses to do

- **Mint an edition that is not sellable.** On 2026-08-23 the live mint endpoint
  was probed with `edition: "banana"`. It signed it, saved it, and reported
  `valid: true` — because the inspector checks the _signature_, not whether the
  edition means anything. The customer would have fallen back to Community. **A
  typo in one field produced a cryptographically valid licence that granted
  nothing, and both sides saw a licence that verified.**
- **Mint a retired edition.** Sovereign is honoured where held and never issued
  anew.
- **Take the key as an argument.** A path on a command line lands in a shell
  history; a key _value_ lands in the process table, where every other user on the
  machine can read it. It is read from a file, and only from a file.
- **Bind anything but loopback.** A minter reachable from the network is a signing
  key reachable from the network. It says so at startup rather than leaving you to
  check.
- **Write a licence it has not verified.** Signed, then checked against the public
  half — derived from the private key, not read from a file that may have drifted
  — before it touches the disk.
- **Issue a perpetual licence casually.** `--perpetual` also requires
  `--i-mean-it`.

## Options

|                     |                                                                         |
| ------------------- | ----------------------------------------------------------------------- |
| `--licensee`        | required for a one-shot mint                                            |
| `--edition`         | `enterprise` (default), `team`, `partner`, `developer`, `community`, `oem`. `professional` and `sovereign` are retired: honoured where held, refused here |
| `--days`            | 30 by default. Sets `trial: true` and the expiry                        |
| `--seats`           | recorded and, from v3 B2, **enforced** — see `docs/B2-SEATS-PLAN.md`    |
| `--node-lock`       | bind to one machine's fingerprint                                       |
| `--key`             | issuer private key. Default `./ISSUER-PRIVATE-KEY.pem`                  |
| `--pub`             | public key to verify against. Derived from the private key when omitted |
| `--out`             | output directory. Default `./minted`                                    |
| `--serve`, `--port` | local console instead of one-shot                                       |
| `--perpetual`       | no expiry, and not a trial. Needs `--i-mean-it`                         |

## What the customer does

Send them the **file**. They install it as `licence.json` in their vault, or with
the `activate_licence` tool, which reads a path as well as pasted text.

**A dated licence ends when it says it does.** Expiry is re-checked on every read
rather than once at startup — so it lapses on a node that has been running for a
month, and CAIRN names it as an evaluation when it does. Nothing recorded is
lost: the governance gate, the hash-chained ledger, the policy engine and the
audit trail are in every edition, including the free one.

## Why the default is Enterprise

`developer` grants `gateway.inbound` — routing Claude Code or Cursor through
the gate — but **not** `audit.export`. Those are the two surfaces most likely to
convince an evaluator, and the second is the auditor-ready evidence bundle: the
artefact a buyer's compliance function asks for.

A trial exists so somebody can see the value before spending. One that withholds
half of it is asking them to imagine the half they cannot see. **So a trial is
Enterprise unless you say otherwise** — `--edition team` is the same evaluation without priority support, and `--edition developer` narrows it.

It is still a dated licence: it ends when it says it does, and expiry is
re-checked on every read rather than once at startup.
