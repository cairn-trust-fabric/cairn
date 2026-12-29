# CAIRN Release Checklist — dev to public download

**Status:** mandatory for every public release. Adopted 2026-08-16.

This is the procedure. `docs/RELEASE-PROCESS.md` explains *why* the signing
position is what it is and how the key is handled; this file is what you actually
do, in order, every time.

## The rule

> **No change reaches the public repository without first being validated in dev,
> approved by the operator, and cut as a numbered build.**

There is no path from a working tree to a download. Not for a one-line fix, not
for a typo in a label. The reason is the same one behind the assurance ladder: a
change that skipped verification is indistinguishable, on the download page, from
one that passed it — and the download page is the only thing a stranger sees.

## THREE repositories, three jobs

**Corrected 2026-08-24: this section said "two" and there are three.** The third
publishes claims about the product on the open web, and until that date nothing
had ever checked it against `docs/CLAIMS.md`. Two of its pages advertised macOS
support in their schema.org metadata; `build:mac` has never been executed.

| | Repository | Holds | Visibility |
| --- | --- | --- | --- |
| **Source** | `cairn-trust-fabric/cairn` | All code, tests, ADRs, handover, plans, keys policy | **Private. Keep it private.** |
| **Distribution** | `cairn-trust-fabric/cairn` | **Since 2026-12-11 also the Apache 2.0 source** (a curated export of this repository, fresh history), plus README, CHANGELOG, SECURITY, CONTRIBUTING, LICENSE, NOTICE, `validation/`, brand assets, issue templates, and the **Releases** carrying the installers | Public |
| **Website** | `cyarwood80/CAIRNETP` | `cairnetp.com` — marketing pages, compliance mappings, licensing tiers, and the **schema.org metadata every crawler reads** | Public, deployed on Vercel |

**The website is a claims surface and is now checked like one.**

```bash
npm run check:site -- --dir <cairnetp checkout>   # the website source
npm run check:site -- --live                      # the deployment
npm run check:dist                                # the DOWNLOAD repository
npm run check:releases                            # the published RELEASE NOTES
npm run check:versions                            # they all name the SAME release
```

> **There are four claims surfaces, and the count has been wrong in this file
> twice.** They are declared as `CLAIM_SURFACES` in `scripts/check-site-claims.js`
> and `tests/site_claims_rules.test.js` asserts that `.github/workflows/claims.yml`
> runs every one — so a fifth surface cannot be added without being checked. That
> is the guard; this list is the reminder. **Release notes were the fourth, added
> 2026-09-05**, and the first run found 10 statements the register does not
> support across four historical releases.

> **The third command was added 2026-09-01 (E4), and the surface it reads had
> never been checked.** `check-site-claims.js` read only `.html`, so the
> distribution repository — the page most people actually land on — was outside
> every rule. It now reads `.md` too, recursively, through the same rules rather
> than a second copy of them. `check:dist` looks for a sibling checkout at
> `../cairn-dist`; pass `--dir` for anywhere else. **It was `../cairn` until
> 2026-09-05, and on a case-insensitive filesystem that resolves to the SOURCE
> checkout** — so on Windows the check had been reading this repository rather
> than the published one. It now refuses a target that looks like the source
> repository, exit 2, because a pass over the wrong tree is worse than no check. **The first run found six published
> statements the register does not support.** Three were corrected; three were
> honest denials the rules could not tell from claims, and widened the permits.

`scripts/check-site-claims.js` holds every page to `docs/CLAIMS.md`. Each rule is
**pinned to a register row and the status that row holds**, so when a capability
ships — RBAC in v3.0 V2, say — the pin fails and the rule must be deleted
deliberately rather than left blocking copy that has become true. Metadata is in
scope, because that is where the macOS claim and two of the four *immutable*
claims lived.

**Run both.** The source can be correct while the deployment is stale: on the
check's first live run the fix for the DORA card was committed and not yet
deployed, and only `--live` saw it. Where it cannot look it reports **UNCHECKED**
and exits 2, never a pass.

CI runs all of this daily and on any change to the register or the rules —
`.github/workflows/claims.yml`, the first CI this project has had. **It does not
gate pull requests on the website repository**, which cannot read this private
register; the schedule closes that gap within a day rather than instantly.

**Source reaches the public repository only through the export — superseded
2026-12-11 (open core).** This said "no source code goes to the public
repository". It now holds the Apache 2.0 source, written ONLY by
`scripts/export-public-source.mjs`, which takes committed content from an allowlist,
scrubs personal identifiers and refuses if any survive or a private key appears.
Never copy files there by hand, never push this repository's history there, and
never make this repository public.

### Releases are cut from `main`

Decided 2026-08-16. A release is built, tagged and published from `main`, never
from a working branch.

2.1.1 was very nearly shipped from a branch called `pre-release/2.1.0` — a
branch whose name had been wrong since the version bump, while `main` sat nine
commits behind. Nothing would have broken. The tag, the build identity and the
installers would all have been internally consistent, and the default branch a
reader lands on would have shown neither the code that was released nor a
version matching it. That is the same shape as everything in §1: correct in
every part, wrong as a whole, and nothing surfaces it.

So: merge to `main` first, confirm the build still verifies against the merged
tree, then tag. Tags are `vX.Y.Z` in this repository, matching `v2.0.0`.

**What must never leave the private repository**, and is enforced by
`.gitignore`, `electron-builder.json`'s exclusion list, or both: `.env`,
`ISSUER-PRIVATE-KEY.pem`, `config/key_backups/`, `vault/`, `*.private.pem`, and
the Ed25519 release **private** key — which lives outside the repository
entirely, because `release-sign.js` refuses to write one inside it.

---

## Stage 1 — Validate in dev

Nothing below is optional, and none of it is a substitute for the last item.

> **CI runs most of this now** — `.github/workflows/ci.yml`, on every push and
> daily. It does **not** replace this stage: it cannot run the product and look at
> it, and it cannot run the clean-machine install test, because GitHub's Windows
> runners do not provide Windows Sandbox. Two checks are deliberately release-time
> only and run under `workflow_dispatch`: `check:version` check 5 (build
> provenance) and `check:release` for the current version. See the notes at the
> top of that file.

```bash
npm test
```

Record the counts. They are a measurement of that run, never a target — a green
suite has repeatedly been green while the product was visibly wrong on screen.

```bash
npm run check:version
npm run check:en-gb
npm run verify:styles
npm run check:handover
npm run check:parity
```

`check:parity` compares every file in `examples/` **and `docs/user/`** against the copies published
in the distribution repository. It is here rather than in Stage 5 because the fix
is a push, and finding that out after the installers are signed is finding it out
too late.

Three outcomes, and only one of them is a pass:

| Exit | Meaning | What to do |
| --- | --- | --- |
| `0` | The published copies match | Continue |
| `1` | They differ | Push `examples/` to `cairn-trust-fabric/cairn` and re-run. **Never edit the published copy by hand** — this repository is the source of truth, and `tests/example_configs.test.js` is what proves the examples still load and still apply |
| `2` | Could not be fetched | **Not a pass.** Nothing was established. Re-run when the network is available |

The reason this matters more than it looks: the published copies are what an
evaluator reads *before* downloading anything. A drift means somebody forms a
view of what CAIRN enforces and then installs something else — and because both
registers ship empty, these examples are the whole account of what the
protected-target and autonomy controls actually do.

> **Found on the first run, 2026-08-21:** `examples/README.md` had already
> drifted. The local copy documents three controls including the signed corporate
> policy; the published copy described two, in different words, and stated the
> empty default differently. The JSON examples matched.

Then **run the product and look at it.** Every operator-facing change gets a live
pass in a running build, on the screens it touched.

> This project's most transferable finding, now four for four: the defects found
> by looking at a running screen are not the ones its tests are shaped to find. A
> suite proves the property it was given. It cannot notice that two correct
> strings contradict each other on one page, that a correct number is displayed
> nowhere, or that a value is known but never sent.

Update `docs/HANDOVER.md`. This is a step, not a courtesy — see §13.

## Stage 2 — Operator approval

**Stop here and get an explicit yes.** Present:

1. What changed, in the words a user would use.
2. The test counts from *this* run.
3. What was checked live, and on which screens.
4. Anything you could not verify, named as unverified.

Approval is per release. It does not carry forward from the previous one.

## Stage 3 — Version and changelog

Semantic versioning against **what is already published**, not against the
working tree. Check the public repository's latest release before choosing.

```bash
node scripts/version.js patch     # bug fixes, interface corrections
node scripts/version.js minor     # new capability, backwards compatible
node scripts/version.js major     # breaking change to config, licences or API
```

This is the only thing that sets a version. It rewrites `package.json`,
regenerates `src/version.js`, and opens a `CHANGELOG.md` section — `npm run
build` refuses to package a version with no section, so fill it in now.

Two changelogs, two audiences, and the distinction is the whole point:

- **`CHANGELOG.md` in the private repo** — full engineering detail, root causes,
  the reasoning. Internal.
- **`CHANGELOG.md` in the public repo** — what changed *for the user*. See the
  standard below.

Commit, then re-stamp so the build identity names a real commit:

```bash
git add -A && git commit -m "chore(release): X.Y.Z — <summary>"
node scripts/version.js --stamp
git add -A && git commit -m "chore(release): stamp build identity against the X.Y.Z commit"
git push origin <branch>
```

### The public changelog standard

Most vendors write "bug fixes and enhancements". We do not, and the reason is
commercial rather than sentimental: the product's claim is that it tells you what
it did and did not establish. A vague changelog on a trust product is an argument
against the product.

**Include:**
- What behaves differently, in the user's vocabulary.
- What was **wrong** and is now fixed, stated plainly. If a previous version
  reported something incorrectly, say so — a user who relied on that number is
  entitled to know.
- Anything deliberately not built, and why, where a user would otherwise expect
  it. Auto-update is the standing example.

**Exclude:**
- File paths, function names, internal module structure.
- Refactors with no user-visible effect.
- Test counts, coverage, or internal metrics. They are not the user's business
  and invite being read as a readiness claim.
- Root-cause detail that reads as an attack surface map.

**Never:** describe a fix in a way that overstates what is now guaranteed.
"Now reports measured state" is honest; "now fully accurate" is not.

## Stage 4 — Build, hash, sign

**Quit CAIRN first if it runs on the build machine.** `scripts/clean.js` refuses
while it is running. Until 2026-12-29 it closed it without asking, and closed the
operator's own during the 2.12.0 build.

**Build Windows first, then Linux, then sign. The order is not arbitrary.**

```bash
npm run build:win            # runs scripts/clean.js first — this EMPTIES dist/
npm run build:linux:docker   # adds the AppImage and .deb alongside it
npm run release:sign         # hashes whatever is in dist/ at that moment
```

> **`build:win` ends with `check:signature` as of 2.9.0.** It asks Windows what
> the installer it just produced actually carries and prints the answer. While
> there is no certificate it reports UNSIGNED and exits 0, because that is the
> declared state — see `docs/RELEASE-PROCESS.md`. It is **not** a flag to set once
> a certificate exists: strictness is derived from the signing variables, so the
> first build that turns signing on is the first build where an unsigned artefact
> fails. Run `npm run check:signature` by hand against `dist/` at any time.

> **`build:win` then ends with `check:fuses` — added 2026-09-30.** Up to 2.10.15
> every Electron fuse shipped at its default, so `ELECTRON_RUN_AS_NODE=1` turned
> the installed `CAIRN Trust Fabric.exe` into a Node interpreter. The afterPack
> hook `scripts/electron-fuses.cjs` now sets every fuse and reads it back;
> `check:fuses` reads `dist/win-unpacked` independently and exits 1 if RunAsNode,
> `NODE_OPTIONS` or `--inspect` is on (2 if there is nothing to read). For Linux,
> extract the `.deb` and run `node scripts/verify-fuses.js --app <extracted>/opt/CAIRN\
> Trust\ Fabric/cairn-trust-fabric --platform linux`. The packaged-start step
> below also proves the asar integrity fuse accepts what was built. **What the
> fuse does, measured on 2.10.17 (2026-10-09):** Electron checks each file's
> hash *when that file is read*, not the archive at start. A byte changed in
> `src/desktop/main.js` stopped the exe at once ("ASAR Integrity Violation: got
> a hash mismatch", exit 1); a byte changed elsewhere in `app.asar` did not stop
> it starting, and the server came up. Describe it as per-file, on load.

> **Corrected 2026-08-24, having been wrong since this file was written.** Stage 4
> listed `build:win` then `release:sign` and **never mentioned building Linux at
> all**, while Stage 5's asset list requires an AppImage and a `.deb`. Because
> `build:win` cleans `dist/`, building Linux first silently loses it — and
> `release:sign` hashes what it finds without complaining about what is absent.
>
> On the 2.6.0 cut this produced a signing run that reported
> **"Hashed 1 installer(s)"** and looked entirely successful. A release published
> from that state would have carried a manifest and a signature that were both
> internally valid and covered a third of the release.

The builds run their own guards first — dependencies, styles, version, en-GB,
typography — and refuse rather than producing a package that fails one. **A build
from a dirty tree is refused**, which includes a tree dirtied by a background
metrics harvest between the two builds; commit and re-stamp, then build BOTH
again, or the two platforms will report different commits (§56.2, and §57.9 where
it happened again).

```bash
npm run release:sign
```

This writes `SHA256SUMS.txt`, signs it as `SHA256SUMS.txt.sig`, and copies
`release-pubkey.pem` and `verify-release.cjs` into `dist/`. It also regenerates
`dist/RELEASE.md`.

**A build from a dirty tree cannot be published.** `release-hashes.js` warns; take
the warning literally. Hashes of a tree nobody can reconstruct prove nothing.

Then verify it as a stranger would, from `dist/`, before anyone else does:

```bash
node dist/verify-release.cjs
```

### Launch the packaged binary — added 2026-08-17

```bash
"dist/win-unpacked/CAIRN Trust Fabric.exe"
```

> **Check nothing is already running on port 3000 first — added 2026-08-26.**
> `freePort()` in `src/api/server.js` unconditionally `taskkill /F`s whatever is
> already listening there, with no warning printed before it does. On the
> 2.7.0 release this silently killed an operator's own CAIRN instance that had
> been running for nearly six hours. Check `curl http://127.0.0.1:3000/api/health`
> before launching the packaged binary — if something answers and it isn't
> yours to kill, stop and ask before proceeding.

**Start it with `--hidden`, as the login entry does, and open Trust & Audit —
added 2026-12-29.** Started that way, the first 2.12.0 build answered
`/api/agent-traces` with a 500 that no source run showed. Read the console's
network log for anything that is not a 2xx.

Confirm it serves, and that `/api/health` reports the version being released.

Added because 2.1.0, 2.1.1 and 2.2.0 all shipped without anyone starting the
packaged application. **A build that verifies is not a build that starts** — the
hashes and the dev server say nothing about whether the asar bundle, the native
dependencies and the desktop main process work together. It needs no install and
takes under a minute.

Expect the packaged build to report a **different ledger row count** from the dev
server. That is ADR-0012 working: the repo vault and the packaged vault are the
same directory in development and different directories in production. A
packaged build reporting the repo's numbers would be the fault.

This is not a substitute for running the installer. The next step is.

### Walk the wizard on a clean machine — added 2026-09-21

```bash
npm run walk:wizard
```

Installs the new build **with its UI** in Windows Sandbox, then you drive every
screen a person meets from the host. `scripts/wizard-walk/README.md` has the
method and the four things to check on every walk.

**This is the highest-yield test the project has, and until 2026-09-21 this file
did not mention it.** It lived in one numbered step of one HANDOVER section. Its
first run found a shipped blocker that ended first-run setup in 2.10.2; its
second found Model Fleet contradicting its own measurement on screen in 2.10.7.
`scripts/clean-install-test.ps1` installs with `/S`, so without this walk no
screen a stranger sees is verified by anyone.

It **refuses a build that is behind the tree**: it reads the commit `dist/RELEASE.md`
records and fails if shipped code has changed since. A walk is evidence about the
commit the installer was built from, and §143 is what happens when that is
forgotten. So run it after `release:sign`, which writes `RELEASE.md`, and before
Stage 5.

The tooling is committed in `scripts/wizard-walk/` because the first copy was in
`scratch/`, which is gitignored, and was lost.

## Stage 5 — Publish

Update the public repository first, so the download page is correct at the moment
the files appear rather than shortly after.

**Re-export the source first — added 2026-12-14 (2.11.0, the first Apache
release).** The public repository carries the source the release is built from,
so each release re-runs `scripts/export-public-source.mjs` at the stamped commit
and lays it over the public clone, keeping that repository's README, CHANGELOG,
CONTRIBUTING and SECURITY. Then commit, run `node scripts/version.js --stamp`
*in the public clone* and commit that (the exported stamp names a commit of this
repository), and push. The procedure is in the export script's header. Create the
release with `--target <full sha of that public stamp commit>`: a short sha is
refused ("target_commitish is invalid"). Its "Published releases" job is red from
that push until the release is published, like `check:versions`.

```bash
gh repo clone cairn-trust-fabric/cairn <tmp> && cd <tmp>
# update CHANGELOG.md, the README version badge, anything else user-facing
git commit -am "docs: X.Y.Z" && git push
```

Then cut the release:

```bash
gh release create X.Y.Z \
  --repo cairn-trust-fabric/cairn \
  --title "CAIRN Trust Fabric vX.Y.Z" \
  --notes-file <release notes> \
  dist/CAIRN-Trust-Fabric-Setup-X.Y.Z.exe \
  dist/CAIRN-Trust-Fabric-X.Y.Z.AppImage \
  dist/cairn-trust-fabric_X.Y.Z_amd64.deb \
  dist/RELEASE.md \
  dist/SHA256SUMS.txt \
  dist/SHA256SUMS.txt.sig \
  dist/release-pubkey.pem \
  dist/verify-release.cjs \
  dist/evaluate.mjs
```

That list is exhaustive. `dist/` contains more than this, and the extras are not
oversights to be swept in.

**Upload with `scripts/release-upload.sh`, not with the assets on `gh release
create`.** Create the release as a `--draft` with notes only, find its numeric id
(`gh api repos/cairn-trust-fabric/cairn/releases`), then run
`bash scripts/release-upload.sh X.Y.Z <id>` detached. It uploads the list above
by curl, sequentially, skips what is already there at the right size, refuses a
release that is not a draft, and ends by checking every name and size. `gh`
measured 4.3 KB/s on this link against curl's 45 KB/s (HANDOVER §146.4); 2.10.9
went up in 73 seconds. Then download every asset back and run the downloaded
`verify-release.cjs` over them before publishing the draft.

**`evaluate.mjs` ships from 2.10.5**, and the list above is now version-aware. It
is still derived from this block — one source of truth — but `INTRODUCED_IN` in
`scripts/check-release-assets.js` records when each artefact first shipped, so a
release published before it is not failed for lacking it. **2.1.0 does not carry a
file invented in 2026-09-19 and never will.** Without that, adding any artefact
would have turned `check:release:all` red across the whole archive, and the honest
choice would have been not to ship it at all.

Adding an artefact is therefore two edits: this block, and one line in
`INTRODUCED_IN`. `tests/release_asset_versions.test.js` holds them together.

It ships because `docs/EVALUATE.md` promised a two-minute evaluation and opened
with `docker compose up --build` / `npm ci` — both needing a source checkout
**nobody outside this project has**, which `docs/CLAIMS.md` admits in as many
words. The page could not be followed by the reader it was written for.

`verify-release.cjs` and `SHA256SUMS.txt.sig` are **not optional attachments.**
Without them the README tells the user to run a verification they cannot run, and
an instruction that cannot be followed is worse than no instruction.

### Then the WEBSITE — mandatory, and it was missing from this file until 2026-09-18

**Stage 5 named two repositories and there are three.** The website is a declared
claims surface, it is checked against the register on every push, and **nothing in
this checklist ever told you to update it when a version shipped.** So the register
gate passed a site that described a release nobody could download any more — a
supported claim about the wrong version, which is not a claim the register gate is
shaped to catch.

Update the website LAST, after the release exists, so it never names a version
that cannot be downloaded:

| Where | What |
| --- | --- |
| `data/site-metrics.json` | `measuredAgainst`, and any figure whose basis names a version. **Re-measure — do not edit the number.** `validation/` is the published method and the point is that you did not have to be believed |
| `index.html` | the hero figure (`check-metrics.mjs` fails if it disagrees with the file above), the prose that names the version, and the verifier sample block's filenames |
| `llms-full.txt` | the `describing release` header and the performance section. This is the file an assistant repeats to a buyer verbatim |
| distribution `validation/README.md` | `Applies to:`, the release link, the `.deb` hash, and a column for the new result beside the old one. **The hash is checked:** `npm run check:releases` compares it with the named release's own `SHA256SUMS.txt` and fails on an `Applies to:` older than the latest published release. It quoted 2.10.17's `.deb` through 2.10.18 and 2.11.0 before that check existed |

**Do not restamp a record so it matches a later release.** `receipt.html` and
`evidence/` carry a real exported bundle; `check-receipt.mjs` holds the page to
those bytes. They name the version they were produced by and that is correct.

Then, from the CAIRNETP checkout:

```bash
npm run check          # metrics, typography, icons, footer, deployable, receipt
```

### Then read back what you actually published — MANDATORY

```bash
npm run check:release
npm run check:versions
```

`check:versions` is the one that would have caught the gap above. It asks GitHub
what the latest release IS, then reads five **published** surfaces — the site over
HTTPS and the distribution repository over `raw.githubusercontent` — and fails if
any of them names a different version. It reads what is deployed rather than what
is committed, because a working copy can be correct while the deployment is stale.
Where it cannot look it reports UNCHECKED and exits 2, never a pass.

Run it after the deploy has landed, not before; Vercel takes a few minutes.

After any retrospective change across the archive, sweep everything:

```bash
npm run check:release:all
```

It asks GitHub which releases exist rather than being told. Withdrawing the MSI
from "all nine historical releases" on 2026-08-23 worked from a hardcoded tag
list built by reading `gh release list`, **which pages at ten** — 2.1.0 was below
the fold, carried an MSI, and was missed. The sweep that found it paginated.

### Withdrawing a release

Applied to every release below 2.5.0 on 2026-08-24. **Remove the installer; keep
everything that lets a holder verify what they already have.**

| Delete | Keep |
| --- | --- |
| The installer, in every format | `SHA256SUMS.txt`, `SHA256SUMS.txt.sig`, `release-pubkey.pem`, `verify-release.cjs` |
| | The release entry and its original notes |

Attach `WITHDRAWN.md` saying what was withdrawn and why, and put a notice at the
top of the release body. The marker is an **asset**, not a phrase in the notes:
prose gets reworded, an attached file is a fact.

`check-release-assets.js` then checks that release against **inverted** rules —
no installer of any format may be served, and all four verification files must
still be present. A withdrawal that leaves the binary up is a note rather than a
withdrawal; one that removes the manifest has stranded whoever holds the binary.

**Do not delete the release itself.** An archive with visible gaps and stated
reasons is better evidence than one with no gaps, and a trust product that
quietly deletes its own history has made the argument against itself.

**Do not skip this because the upload command succeeded.** It reads the live
release from GitHub and compares the asset list against the block above, which
this document calls exhaustive. It fails on an artefact that is missing, on an
artefact that is present and undocumented, and on a `SHA256SUMS.txt` that
advertises a file nobody can download. Where it cannot look — no network, no
`gh`, no such tag — it reports **UNCHECKED** and exits 2, never a pass.

**Why it exists.** On 2026-08-22 the MSI was removed from `electron-builder.json`
at 18:29 and a test was added asserting it is not shipped. 2.5.0 had gone out at
14:57 carrying `CAIRN-Trust-Fabric-2.5.0.msi`, signed into `SHA256SUMS.txt`. For
the next day the build config, the suite, `docs/CLAIMS.md` and `docs/HANDOVER.md`
all said *the MSI is withdrawn*, and `/releases/latest` served it. Every one of
those statements was true about the repository and false about the artefact a
user would download.

Nothing in this project had ever looked at the download page. `installer_targets.test.js`
checks the build config against this list; this checks this list against reality.

### Never upload — decided 2026-08-16

| File | Why not |
| --- | --- |
| `latest.yml` | The electron-updater feed. **There is no auto-update**, by an explicit decision recorded below, so publishing this advertises an update channel that does not exist. The 2.1.1 copy also named `CAIRN-Trust-Fabric-Setup-2.1.1.exe`, which is a third spelling of a file the build calls with spaces and GitHub serves with dots — it was already wrong when it shipped. |
| `*.exe.blockmap` | Differential-download data, read only by the updater that does not exist. |
| `builder-debug.yml`, `builder-effective-config.yaml` | Build-machine internals. Nothing a user can act on. |
| `win-unpacked/` | The unpacked application tree. The installer is the deliverable. |
| `*.msi` | **The build no longer emits one, as of 2026-08-22, and `npm run check:release` fails if one is ever served again.** Removed from **every** published release on 2026-08-23 - 2.5.0 first, then 2.1.1-2.4.1 by the same procedure. No `.msi` exists anywhere on the repository. The MSI and the NSIS `.exe` both installed to `%ProgramFiles%\CAIRN Trust Fabric`, so uninstalling either destroyed the other, and the MSI had never been installed or tested in any version. `tests/installer_targets.test.js` fails the build if a second Windows target reappears without a distinct install directory. |
| ~~`*.AppImage`, `*.deb`~~ | **MOVED TO THE UPLOAD LIST, 2026-08-23.** They were built and verified in a clean `debian:bookworm` on 2026-08-22 and then published nowhere, because publishing them was a separate decision nobody had taken — a verified artefact withheld by omission rather than by choice. **`docs/DEPLOY-LINUX-DESKTOP.md` §4 must still be run against the built `.deb` before every release**; it is the check that caught the missing `libgbm1`/`libasound2`, and no unit test replaces it. The old warning still applies in one respect: `dist/` accumulates, so a Linux package sitting there from an earlier version must be rebuilt, never swept in. |
| Linux artefacts from a **previous** version | `npm run build:linux:docker` writes into the same `dist/` and does not clean it, so a stale `.AppImage` or `.deb` will sit beside the current one. `npm run check:release` fails on any published artefact the checklist does not name, which catches this after the fact; `node scripts/clean.js` before building catches it before. |

The reasoning behind the first row is worth keeping, because it is the one that
is more than clutter: the documented reason auto-update is not built is that an
updater running with `verifyUpdateCodeSignature: false` is a mechanism for
silently installing unsigned code. Shipping the feed it would read, on the same
page as the unsigned installers, is the first half of exactly that.

**Sequenced for the next build, not retrofitted under a published one:** stop
emitting these at all — `nsis.differentialPackage: false` suppresses the
blockmap — and drop spaces from `artifactName` so one filename is correct in the
manifest, on disk and on the download page.

### Auto-generated source archives

GitHub attaches `Source code (zip)` and `(tar.gz)` to every release, built from
the tag. **They cannot be disabled.** Up to 2.10.18 they contained no code. **From
2.11.0 they are the Apache 2.0 source of the release**, so the tag must point at
the public commit that holds the export of the stamped commit, never at an
earlier export. Two things follow:

- **Tag after the public repository is updated, not before.** The archive is a
  snapshot of the tagged commit. 2.1.1 was tagged at the pre-fix commit, so its
  source archive shipped the README still carrying the signing claims this
  release existed to remove — under the 2.1.1 label.
- Check the archive if user-facing copy changed. It is the one release asset
  nobody uploads and therefore the one nobody looks at.

## Stage 6 — Verify the published release

From a clean directory, as a user with nothing installed:

1. Download the installer, `SHA256SUMS.txt`, `SHA256SUMS.txt.sig` and
   `verify-release.cjs` from the release page.
2. Run `node verify-release.cjs`. It must pass.
3. Compare the fingerprint it prints against the one in the public README. They
   must match. **If they differ, pull the release.**
4. Check the README's version badge and the changelog entry are live.

Only now is the release done.

---

## Standing constraints

- **The signing position is honest, and stays honest.** There is no CA
  certificate; Windows will warn. Every public surface says so. If a certificate
  is bought later, that is a change to make deliberately — not by quietly
  deleting the paragraph.
- **No auto-update** until releases are signed. An updater running with
  `verifyUpdateCodeSignature: false` is a mechanism for silently installing
  unsigned code. It needs its own ADR when it is picked up.
- **The fingerprint lives in the public repository**, not only on the release
  page. A key served from the same page as the installer is worth exactly as much
  as that page.
- **A withdrawn release is withdrawn loudly.** If a published build is found
  defective, mark the release, say what was wrong, and ship the correction as a
  new version. Never replace an asset in place: someone has already downloaded
  the old one and verified its hash. 2.1.0 carries a superseded banner on this
  basis — it predates the signed verification bundle, so the README's
  instruction cannot be completed against it, and the banner says so rather than
  the release being quietly deleted.
