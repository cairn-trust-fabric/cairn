# Licensing — how it works, what is actually enforced, and how CAIRN gets paid

> **Software licence: Apache 2.0 from 2026-12-11** (open core, decided by the
> operator). Releases up to 2.10.18 were distributed under BSL 1.1. The editions
> below are commercial agreements layered on top; see `NOTICE`.

**Last reconciled: 2026-08-14.** The edition table in this document previously
described tier separations the code does not implement. That is corrected below,
and the correction is the point of this revision: *a paywall in front of a feature
that does not exist converts no one and burns the trial.*

Two audiences, kept apart deliberately:

- **§1–§5** — operator and issuer reference. How to mint, rotate, node-lock and ship.
- **§6–§8** — the commercial spine. What is sellable today, what is not, and the
  ordered work to make each tier real.

---

## 1. The short answer to "can this lock me out?"

**No.** Three independent reasons, any one of which is sufficient:

1. **You hold the private key.** `ISSUER-PRIVATE-KEY.pem` is in your repo root
   (gitignored — verified). Whoever holds it can mint any licence, for any edition,
   for ever. That is you.
2. **You already have a perpetual OEM licence.** `vault/licence.json` — edition
   `oem`, features `*`, `expiresAt: null`, not node-locked. Never expires, works on
   any machine.
3. **Deleting everything still leaves a working product.** No licence file →
   Community edition, which includes all the core capability: chat, memory, tools,
   governance, ledger, sandbox, audit. Nothing phones home. Nothing can revoke it
   remotely, because there is no server to revoke it from.

To remove licensing entirely: delete `src/licensing/` and the `requireFeature`
call sites. Nothing else depends on it.

---

## 2. How it works

Ed25519 signatures over a canonical JSON payload, verified with Node's built-in
`crypto`. No dependency, no activation server, **no network call on any path** —
which is precisely what makes air-gapped and sovereign deployment work on day one
rather than being retrofitted. This is a genuine competitive asset: see §7.

```
licence.json  →  canonical(payload)  →  verify(signature, config/licence-public.pem)
                                              │
                        ┌─────────────────────┴─────────────────────┐
                     valid                                       invalid
                        │                                            │
              edition entitlements                    Community + a stated reason
```

**Every failure path degrades to Community with an explicit reason** — missing
file, absent public key, bad signature, expiry, wrong machine, unknown edition. It
never fails open to full functionality, and it never bricks the app. The reason is
always retrievable via `describeLicence()`, because a silent downgrade is the
pattern this codebase spent a remediation cycle removing.

**One enforcement point.** Everything gated calls `requireFeature(name)`; nothing
gates inline. Scattered checks are both easy to patch out and easy to forget — a
single gate is auditable and testable. **See §6: the gate is sound, but it is
currently called from only two places.**

**What is deliberately NOT gated, ever:** governance, the decision ledger,
sandboxed execution, static scanning, and honest disclosure ship in every edition
including Community. Selling safety as an upsell would contradict the product's
entire thesis — *"provably wrong when we are"* cannot be a paid add-on. What is
gated is scale, integration breadth, operational convenience, and **evidence
production for third parties** (§7).

Covered by `tests/licensing.test.js`: tampered payload, expired licence,
wrong-machine node-lock, keypair mismatch, expired trial degradation, and
Community isolation from unentitled features.

---

## 3. Generating licences

The private key must never be on a customer machine, in the repository, or on a
build agent that ships artefacts.

### One-off: create the issuer keypair

Already done (2026-08-01). To rotate:

```bash
node -e "const l=await import('./src/licensing/licenseManager.js');const fs=require('fs');const k=l.generateIssuerKeypair();fs.writeFileSync('config/licence-public.pem',k.publicKey);fs.writeFileSync('ISSUER-PRIVATE-KEY.pem',k.privateKey)" --input-type=module
```

Commit **only** `config/licence-public.pem`. Rotating invalidates every previously
issued licence, so treat it as a breaking change.

### The three surfaces that mint, and the one guard they share

Licences can be issued three ways. They are three implementations, not three
front-ends, which is why they drifted:

| Surface | What it is |
| --- | --- |
| `node tools/license-cli.js` | Interactive. Hardest to get wrong |
| `npm run licence:serve` | Standalone web console (`tools/licence-server.js`) |
| `POST /api/licensing/generate` | The in-app API, served by `src/api/licensingRouter.js` |

**All three now call `assertMintable(edition)`**, and it refuses three things:

- an **unrecognised** edition — which used to be signed happily. Probed
  2026-08-23: `{"edition":"banana"}` returned `valid: true`, because
  `inspectLicence` checks the SIGNATURE and the signature was fine. At the
  customer site `loadLicence` meets an edition it does not know and falls back to
  **Community**, so a typo produced a valid licence granting nothing;
- a **retired** edition — Sovereign. The error names what to issue instead;
- an **empty** one. There is no default: minting is a deliberate act.

The API additionally requires a `licensee` (it used to default to the string
`Acme Corp`) and checks the minted licence verifies **before** saving it, rather
than returning the verdict unread.

> **Honoured and mintable are different lists.** `FEATURES` says what may be
> HONOURED — a retired edition stays in it forever, or existing customers get
> silently downgraded. `SELLABLE_EDITIONS` says what may be ISSUED. Every minting
> surface derived its choices from the first list, which is why retiring Sovereign
> on the tier pages left all three still issuing it.

### Issue a customer licence

Use the CLI — it is interactive and harder to get wrong than a one-liner:

```bash
node tools/license-cli.js
```

Minted customer licences are written automatically to
`CUSTOMER_LICENSE_OUTPUT_DIR` — on Windows, `D:\CAIRN Customer License`;
elsewhere, `./customer_licenses`. Override with the `CAIRN_CUSTOMER_LICENSE_DIR`
environment variable. Filename is derived from the licensee
(`acme-ltd-licence.json`).

Programmatic equivalent:

```bash
node -e "
const l = await import('./src/licensing/licenseManager.js');
const fs = require('fs');
const key = fs.readFileSync('ISSUER-PRIVATE-KEY.pem','utf8');

const licence = l.signLicence({
  edition:   'professional',               // see §6 for what each tier ACTUALLY gates
  licensee:  'Acme Ltd',
  seats:     25,
  issuedAt:  new Date().toISOString(),
  expiresAt: '2027-08-01T00:00:00.000Z',   // null = perpetual
  nodeLock:  null                          // or a fingerprint, see below
}, key);

await l.saveMintedCustomerLicense(licence);
" --input-type=module
```

The customer drops the file in their vault directory as `licence.json`. That is
the whole activation process — no portal, no callback, works offline.

> **`seats` is recorded, signed, and enforced NOWHERE.** It is written into the
> payload, displayed on inspection, and never consulted: a licence saying
> `seats: 50` grants exactly what `seats: 1` grants. Nothing counts installs,
> because nothing knows about other installs — CAIRN is a single-user desktop
> product and `docs/ROADMAP-V3.md` V1 is the work that would make the field mean
> something. **Do not quote a per-seat price against a field that is decorative**;
> the honest sale today is per-licence, and node-locking below is the only
> mechanism that actually constrains where a licence works.

### Trial licences

```bash
node -e "const l=await import('./src/licensing/licenseManager.js');const fs=require('fs');const key=fs.readFileSync('ISSUER-PRIVATE-KEY.pem','utf8');const t=l.issueTrialLicense({licensee:'Acme Ltd',edition:'professional',days:30},key);await l.saveMintedCustomerLicense(t);" --input-type=module
```

An expired trial degrades to Community with a stated reason. It does not brick,
nag-screen, or disable saved work — the operator keeps every artefact CAIRN
produced during the trial. That is deliberate and it is a selling point: §8.

### Node-locking (sovereign / per-node deals)

Ask the customer to run:

```bash
node -e "const l=await import('./src/licensing/licenseManager.js');console.log(await l.machineFingerprint())" --input-type=module
```

Put the returned value in `nodeLock`. The fingerprint is a SHA-256 of platform,
arch, hostname and total memory — stable, and carries no personal data. Worth
saying to a privacy-sensitive buyer explicitly, because "node-locked" usually
means telemetry and here it does not.

---

## 4. Packaged (.exe) vs development

Licensing has two sides, and only one belongs on a customer machine.

| | Customer — packaged `.exe` | You — dev checkout |
|---|---|---|
| Read & verify `licence.json` | ✅ | ✅ |
| Machine fingerprint (for node-lock) | ✅ | ✅ |
| Install a licence via Settings | ✅ | ✅ |
| **Mint / rotate / restore keys** | ❌ refused, `404` | ✅ |
| Issuer console (`/licensing.html`) | ❌ endpoints return 404 | ✅ |

`isPackagedBuild()` detects Electron plus a packaged resources path. All five
issuer operations call `assertIssuerAllowed()` and throw
`ISSUER_OPERATION_UNAVAILABLE`; the HTTP layer returns **404, not 403**, so a
distributed build does not advertise an admin surface it will never grant.

### Where files live in each mode

| | Packaged `.exe` | Dev (`npm start`) |
|---|---|---|
| `licence.json` | `%APPDATA%\cairn-trust-fabric\vault\` | `./vault/` |
| `licence-public.pem` | inside `app.asar` (read-only, shipped) | `./config/` |
| `ISSUER-PRIVATE-KEY.pem` | **never shipped** | repo root, gitignored |
| Minted customer licences | n/a | `D:\CAIRN Customer License` |

The Settings → Licence panel prints the exact path it reads. If a licence appears
not to install, that line is the first thing to check: a licence written to the
source tree is invisible to the packaged app, which reads `%APPDATA%`.

---

## 5. Key hygiene

### The private key must never ship

`electron-builder.json` excludes it explicitly:

```
"!ISSUER-PRIVATE-KEY.pem", "!**/ISSUER-PRIVATE-KEY.pem", "!**/*.private.pem",
"!config/key_backups/**/*", "!vault/**/*"
```

Root-level files were already outside the `files` include list, so it was not
shipping — but that was implicit, and a later `"**/*"` would have leaked the
signing key to every customer silently. Verify after any build:

```bash
npx asar list "dist\win-unpacked\resources\app.asar" | Select-String "PRIVATE|licence.json"
```

Expect **no** matches for `ISSUER-PRIVATE-KEY.pem`. A match means every customer
can mint their own licences, and the key must be rotated immediately.

Also confirm the customer-licence output directory is outside the repo and outside
any build context. `D:\CAIRN Customer License` satisfies both; if you change it,
re-check.

### Keypair consistency

`getKeyStatus()` derives the public key from the private key and compares them,
returning `keypairMatches` and a plain-English `keypairIssue`.

This exists because the failure is silent and expensive: with a mismatched pair,
minting appears to succeed and every licence produced is unverifiable — discovered
only when a customer reports an invalid licence. It happened during development
when a test overwrote `config/licence-public.pem`.

Recovery, if `keypairMatches` is ever `false`:

```bash
node -e "const l=await import('./src/licensing/licenseManager.js');console.log(await l.repairPublicKeyFromPrivate())" --input-type=module
```

The private key is authoritative — it is the artefact you back up, and the public
key can always be re-derived from it. Licences signed under a *previous* key will
still not verify; re-mint them.

### Backup checklist

- [ ] `ISSUER-PRIVATE-KEY.pem` copied to offline storage (password manager, encrypted USB, safe).
- [ ] Confirmed gitignored: `git check-ignore ISSUER-PRIVATE-KEY.pem` — verified 2026-08-14.
- [ ] `vault/licence.json` (your OEM licence) backed up.
- [ ] Public key committed so builds can verify.
- [ ] `D:\CAIRN Customer License` included in your backup set — it is your record of who holds what.

Losing the private key means you cannot issue **new** licences and must rotate,
invalidating existing ones. Existing installs keep working until then. Leaking it
means anyone can mint licences — treat it like a code-signing key.

---

## 6. Editions — declared vs enforced

**This is the table that was wrong.** It previously listed what each tier "adds"
without distinguishing entitlements the code enforces from strings in a map. Both
columns matter commercially: the first is what you can invoice for today, the
second is what you must build before you can.

`requireFeature()` is currently called from exactly **two** sites, both in
`src/api/server.js`: `skills.authoring` (line ~2196) and `audit.export`
(line ~2249). Every other entitlement below is declared and unenforced — a
Community install reaches it.

| Feature key | Tier | Implemented? | Enforced? | Note |
|---|---|---|---|---|
| `core.chat` `core.memory` `core.tools` | Community | ✅ | n/a — never gated | Thesis-bound, free for ever |
| `core.governance` `core.ledger` `core.sandbox` `core.audit` | Community | ✅ | n/a — never gated | Thesis-bound, free for ever |
| `connectors.local` | Community | ✅ | ❌ | Free anyway |
| `skills.authoring` | Community (Developer until 2026-12-11) | ✅ | ✅ gate kept | Free since open core |
| `audit.export` | Team | ✅ | ✅ | **Enforced. Sellable today.** |
| `connectors.github` | Community (Developer until 2026-12-11) | ✅ | ✅ gate kept | Free since open core |
| `mcp.unlimited` | Community (Developer until 2026-12-11) | ✅ | ✅ gate kept | Free since open core; the 2-server ceiling now applies to no current edition |
| `gateway.inbound` | Community (Developer until 2026-12-11) | ✅ | ✅ gate kept | Free since open core: the gateway is how a new user puts CAIRN in front of the agents they already run |
| `policy.distribution` | Team | ✅ | ✅ | **Enforced. Sellable today.** |
| `support.priority` | Enterprise | n/a | n/a — contractual | Not a code capability. One of two permitted unenforced paid entitlements |
| `service.managed` | Partner | n/a | n/a — contractual | Permission to offer a managed service under the CAIRN name. The code is Apache 2.0 from 2026-12-11, so running CAIRN for clients needs no permission; using the marks to sell it does (Apache 2.0 §6). Until then this was the right the BSL Additional Use Grant withheld. Signed into the licence so a partner can show it holds the right (2026-10-30) |
| `*` | OEM | ✅ | ✅ | Bypasses all checks |

### Removed from the sold tiers on 2026-08-22

This table said *"Must not be sold"* against `connectors.enterprise`, and said
`airgap.activation` was "not a differentiator to gate". **Both were sold anyway,
for the whole life of the licensing layer.** The analysis was right and sat here
while the code shipped the opposite — which is why the rule is now a test rather
than a paragraph.

| Feature key | Was in | Why it is gone |
|---|---|---|
| `connectors.enterprise` | Professional+ | Nothing implements it. Jira / ServiceNow / SharePoint are `NOT_IMPLEMENTED` |
| `rbac.local` | Enterprise+ | Nothing implements it; `docs/CLAIMS.md` said so explicitly |
| `airgap.activation` | Sovereign | Offline activation is how licensing works for **every** edition, by design |
| `compliance.reporting` | Sovereign | The evidence bundle is gated by `audit.export`. This sat beside the real gate and did nothing |
| `fleet.management` | Enterprise+ | Real, and **currently free** — `src/fleet/*` has no entitlement check |
| `observability.metrics` | Professional+ | Real, and currently free — `src/observability/telemetry.js` likewise |

The last two are a product decision that has not been taken: **gate them, or do
not sell them.** They are removed rather than wired because retroactively taking
a working feature away from Community users is a choice somebody should make
deliberately, whereas listing them as paid today is simply untrue. Re-adding
either is one line once its gate exists.

`tests/entitlements_enforced.test.js` fails the build if a paid-only entitlement
has no enforcement site, if a tier stops being a superset of the one below, or if
two tiers become identical without that being recorded as a known pricing finding.

> **RESOLVED 2026-08-23: Sovereign is retired.** Removing the six left
> **Enterprise and Sovereign with identical entitlements** — Sovereign's entire
> differentiation was `airgap.activation` and `compliance.reporting`, and both
> were false. The choice was to give it a real capability or stop selling it, and
> **stopping was taken**: inventing a differentiator to satisfy a price list is
> how this started.
>
> **It is retired, not deleted, and the distinction is a customer's money.**
> `loadLicence` falls back to COMMUNITY when it meets an edition it does not
> recognise, so removing the tier outright would have silently downgraded anyone
> already holding a Sovereign licence from 15 entitlements to 8.
> `FEATURES[EDITION.SOVEREIGN]` is now the Enterprise set **by reference**, so the
> two cannot drift; `SELLABLE_EDITIONS` omits it so nothing offers it to anyone
> new; and `RETIRED_EDITIONS` records what it is equivalent to and why.
>
> **The purchase surfaces were also wrong, and by more than this.**
> `public/licensingApp.js` — the page where money changes hands — still advertised
> **all six** removed entitlements, twelve mentions across its tier lists and
> descriptions, while omitting `gateway.inbound`, which is real and paid. R2
> corrected the entitlement map and left every surface that describes it.
> `tests/licence_copy_honesty.test.js` now derives those surfaces from `FEATURES`.

`FEATURES` in `src/licensing/licenseManager.js` is the source of truth. Edit there;
mirror here in the same commit.

### The immediate commercial consequence

**Today CAIRN can honestly invoice for exactly two gated capabilities**, and
neither is what the tier names imply. Everything a buyer would upgrade *for* —
enterprise connectors, RBAC, policy distribution, compliance reports — is either
unenforced or unbuilt.

That is not a reason to gate more aggressively. It is a reason to fix the sequence:
build the thing, enforce the thing, then sell the thing. In that order, because a
trial user who pays for `connectors.enterprise` and finds `NOT_IMPLEMENTED` does
not ask for a refund — they tell their network.

---

## 7. What CAIRN should actually charge for

The tier structure inherited from generic open-core templates (seats → connectors
→ RBAC) does not fit this product. It gates convenience while giving away the only
thing CAIRN does that nobody else does.

**The monetisation line that fits the thesis:**

> Community: CAIRN tells **you** how well it verified each action.
> Paid: CAIRN produces the artefact you hand to **someone else** — an auditor, a
> regulator, a prime contractor, a customer's security review.

This works because it is consistent with ADR-0006 (safety is never gated — the
grading, the disclosure, the ledger, the refusal to overstate all stay free), while
the *evidence product* built on top of that grading is exactly what a regulated
buyer has budget for and no consumer has any use for. It also cannot be replicated
by Microsoft Agent 365, which attributes identity rather than evidence strength
(see `MARKET_RESEARCH_AND_SWOT.md` §3).

### Build order to make tiers real

Ranked by revenue-unlocked per unit of work, not by difficulty.

| # | Work | Unlocks | Effort |
|---|---|---|---|
| 1 | Enforce the entitlements that already exist — add `requireFeature()` at the `connectors.github`, `mcp.unlimited` and `fleet.management` call sites | Makes Developer and Enterprise tiers real rather than nominal. Pure wiring; the gate and the map both already exist | S |
| 2 | **Signed compliance/attestation export** — take the ledger + assurance grades that already exist and emit a signed, verifiable PDF/JSON bundle: what ran, under whose OS principal, at what assurance tier, what was refused and why | `compliance.reporting`. This is the highest-willingness-to-pay item in the product and the data is already being collected | M |
| 3 | Ledger retention + export in auditor-friendly formats, with chain verification the auditor can run independently | Strengthens #2 from "a report we generated" to "evidence you can check without trusting us" — the ADR-0006 thesis made invoiceable | M |
| 4 | Remove `connectors.enterprise` from the sold tier table until Jira/ServiceNow/SharePoint exist, **or** build one of them | Stops selling vapour. Deleting the row is a legitimate and immediate fix | S |
| 5 | Multi-seat identity + local RBAC | `rbac.local`, and unblocks the enterprise-pilot gate identified in the market assessment | L |
| 6 | Policy distribution (signed policy packs across machines) | `policy.distribution`; also the strongest fork defence | L |

Items 1–4 are the near-term paid-usage path. Items 5–6 are the enterprise-pilot
path and should not be started until a design partner is holding the other end.

### Pricing — accepted by the operator, 2026-10-30

> **Open core, decided by the operator 2026-12-11.** Community now includes the
> GitHub connector, skills authoring, the inbound gateway and unlimited MCP
> servers, and Developer is retired. Paid editions carry evidence and
> organisation: `audit.export`, `policy.distribution`, support and the
> managed-service right. Every other price below is unchanged.

Researched against Microsoft Agent 365 ($15/user/month), Microsoft Purview (~$12/user/month),
SME AI-governance tools (~$8–11/user/month), shadow-AI tools sold through IT providers
($2–5/device/month) and what IT providers charge their clients for AI governance ($10–30/user/month).
The research and the reasoning are in the operator's local `docs/AUDIENCES-2026-10-30.md`.

GBP, excluding VAT, annual unless stated.

| Edition | Shape | Price |
|---|---|---|
| Community | Free, perpetual, inside your own organisation | £0 |
| Developer | **Retired 2026-12-11.** Every entitlement it had is now in Community; honoured where held, not offered | — |
| **Team** | Bands of machines, annual, counted by agreement | Team 10 £1,200 · Team 25 £2,700 · Team 50 £4,800 · Team 100 £8,400 |
| Enterprise | Site licence + priority support and SLA | From £12,000 / year for up to 250 machines, then £40 / machine / year |
| **Partner** | Per client machine, monthly in arrears from the partner's count | £4 / machine / month (1–249) · £3 (250–999) · £2.50 (1,000+); 25 machines free for the partner's own estate |
| Professional | **Retired 2026-10-30.** Honoured where held, not offered; Team replaces it for a smaller organisation | — |
| Sovereign | **Retired 2026-08-23.** Honoured where held, not offered | — |
| OEM | Bespoke | Quoted |

Charities, schools, academy trusts and universities: 25% off. Monthly billing: +20%.

**How a multi-machine licence is counted, stated plainly.** A licence is either node-locked to one
machine or unlocked. Team and Enterprise are sold as unlocked licences for a number of machines
agreed in the contract; the count is honoured by agreement and visible through the cross-node
evidence report, not enforced by the licence file (§8: enforcement, not copy protection).
`seats` is counted only at the SSO login route, so no tier is priced per user.

**Not on the website until a release carries these editions.** `loadLicence` falls back to
COMMUNITY for an edition it does not recognise, so a Team or Partner licence loaded by 2.10.17
or earlier would grant nothing. Publish prices for Team and Partner only after the release that
adds them.

Sovereign was retired rather than repriced. Its only two differentiators were
removed by R2 as false, and the certification and key-person-continuity gaps in
`MARKET_RESEARCH_AND_SWOT.md` §5 are unchanged — neither is code, and neither
closes by pricing around it. Inventing a differentiator to satisfy a price list is
how this started.

---

## 8. Honest limitation

This is licence **enforcement**, not copy protection.

> **Since 2026-12-11 the code is Apache 2.0** (`LICENSE`, `NOTICE`). Removing the
> licence check is now something the licence permits, not only something a
> determined party can do. Nothing below changes because of that: it was already
> true in practice, and the editions were already meant to sell on contract,
> support, the CAIRN name and a signed record of entitlement. The check stays in
> the official builds so an honest customer is provisioned correctly.

The public key sits in a file the user controls, on hardware they own, running
interpreted JavaScript. A determined party can patch it out in minutes, and no
local-only scheme changes that — obfuscation raises the effort slightly and the
maintenance cost considerably.

What this genuinely provides: honest customers are correctly provisioned,
entitlement is tamper-evident and auditable, overage is visible, and circumvention
requires deliberate modification rather than editing a config value. Sovereign and
enterprise deals should be carried by **contract and support relationship**, not
by DRM. Anyone selling you unbreakable local licensing is selling something that
does not exist.

**Why this is the right trade for this product specifically.** CAIRN's buyer is a
regulated organisation that cannot deploy unlicensed software as a matter of
policy, and whose procurement is the enforcement mechanism. Aggressive DRM buys
nothing from that buyer and costs something real: every obfuscation layer is
another thing a security review has to understand and another reason to fail it.
An air-gapped, no-callback, inspectable licence check is a **feature** in the
sovereign sale. Say so in the sales conversation rather than apologising for it.

**And the graceful-expiry rule stays.** An expired trial degrades to Community
with a stated reason and leaves every artefact intact. Hostage-taking on expiry
would contradict ADR-0006 as directly as gating the safety features would, and it
converts worse: the trial user who keeps a working product and their generated
work is the one who comes back with a purchase order.
