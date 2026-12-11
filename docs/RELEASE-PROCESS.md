# Releasing CAIRN

**Written:** 2026-08-16, for the first public download build (2.1.0).

Four commands, in this order. Each of the first three refuses to continue if the
one before it left something inconsistent, which is the point.

```
node scripts/version.js minor      # or patch / major / an explicit 2.1.0
# fill in the CHANGELOG.md section it opens
npm test
npm run build:win
npm run release:sign
```

One-time, before the first release ever:

```
npm run release:keygen
```

## What each step enforces

**`scripts/version.js`** is the only thing that sets a version. It writes
`package.json`, regenerates `src/version.js` with the commit and build time, and
opens a `CHANGELOG.md` section. Never edit a version by hand in either file.

**`npm run build:win`** runs `verify-deps`, `verify-styles` and `check-version`
before electron-builder. `check-version` fails the build if `src/version.js`
disagrees with `package.json`, if the changelog section is missing or empty, or if
a second copy of the version literal has appeared under `src/`. That last check
exists because `/api/health` served a hardcoded `'2.0.0'` for the entire life of
2.0.0 and nothing compared it to anything.

**`npm run release:sign`** writes `dist/SHA256SUMS.txt` and `dist/RELEASE.md`,
then signs the manifest and copies the public key and the verifier beside the
installers. It warns if the build came from a tree with uncommitted changes,
because a hash that cannot be tied to a commit is much weaker evidence than one
that can.

## Code signing — no certificate yet, but the pipeline is built

`electron-builder.json` carries `verifyUpdateCodeSignature: false` and mac
`notarize: false`. Windows will show "Windows protected your PC" on every download
and macOS Gatekeeper will refuse the first launch. A CA certificate is a recurring
cost, and buying one is a purchase and an identity check only the operator can
make — so it stays on `docs/V3-EXECUTION-PLAN.md` A1 as `BLOCKED (operator)`.

**Changed 2026-09-01.** `win.sign` is no longer `null`; it names
`scripts/sign-windows.js`, which does nothing while no certificate is configured
and therefore produces exactly the artefact it produced before. Turning signing on
is environment variables and no edit to this repository:

| Mechanism | Variables |
| --------- | --------- |
| A certificate Windows already holds (token or HSM) | `CAIRN_SIGN_CERT_SHA1` — a thumbprint, preferred, because a subject string can match two certificates. `CAIRN_SIGN_CERT_SUBJECT` is the alternative. |
| Microsoft Trusted Signing | `AZURE_CODE_SIGNING_ENDPOINT`, `AZURE_CODE_SIGNING_ACCOUNT`, `AZURE_CODE_SIGNING_PROFILE`, all three |
| Either | `CAIRN_SIGN_TIMESTAMP_URL` overrides the default timestamping authority |

**Setting some of them is a build failure, not a fallback.** An operator who sets
two of the three Trusted Signing variables gets a refusal naming the third. The
alternative — a build that succeeds and ships unsigned installers to someone who
believes they configured signing — is the exact defect this project keeps finding
in itself, and it would be worst here because nobody looks at an installer's
signature after a green build.

`npm run check:signature` asks the operating system what a built artefact actually
carries. It exits 2 rather than 0 for anything it could not read, and its
strictness is derived from the variables above rather than from a flag: the first
build that turns signing on is the first build where an unsigned artefact fails.
`npm run build:win` runs it automatically over what it just produced.

Note for whoever reads a signature check: `Status: Valid` is not sufficient
evidence. Windows returns it for a file whose hash appears in a system catalogue,
which is a statement about that machine and not about the bytes. The check
requires `SignatureType: Authenticode`.

**That decision is not reversible by wishing, so the response is to give users
something real to check instead — and to say exactly what it is worth.**

### What ships instead

`npm run release:keygen` creates an Ed25519 key **once**, outside the repository.
`npm run release:sign` signs the hash manifest with it and places four files
beside the installers:

| File | Purpose |
| --- | --- |
| `SHA256SUMS.txt` | one line per installer |
| `SHA256SUMS.txt.sig` | Ed25519 signature over that file |
| `release-pubkey.pem` | the public key (also committed at `build/release-pubkey.pem`) |
| `verify-release.cjs` | dependency-free verifier the user runs |

A user runs `node verify-release.cjs` and gets both checks: every file matches its
recorded hash, and the manifest carries a valid signature.

### What this is worth, stated precisely

**It gives:** tamper evidence (a bad download, an altered mirror, disk rot all
fail), continuity of publisher (release N+1 is signed by the key that signed
release N — trust-on-first-use, the SSH host key model), and verification that
does not require installing or trusting CAIRN.

**It does not give:** proof of who holds the key. Anyone can generate an Ed25519
keypair. It does **not** suppress the SmartScreen or Gatekeeper warning, and
`dist/RELEASE.md` says so in the first paragraph rather than burying it.

### What an unsigned download actually looks like — measured 2026-09-18

Walked in Windows Sandbox against the published 2.10.2, downloading through Edge
so the file carried Mark-of-the-Web. **There are two SmartScreen gates, and every
document here described only the second.**

1. **The download gate, which is the one users actually meet.** Edge shows
   *"CAIRN-Trust-Fabric-Setup-X.Y.Z.exe isn't commonly downloaded"*, then a dialog:
   *"Microsoft Defender SmartScreen couldn't verify if this file is safe…"* with
   **Publisher: Unknown**. Its primary button is **Delete**; *Keep anyway* is a
   secondary item inside that button's dropdown. The default action on the dialog
   is to destroy the download.
2. **The launch gate** — *"Windows protected your PC"*. **It did not appear**,
   because clicking through the first one marks the file trusted. A user who
   downloads with a different browser will likely meet this one instead; that path
   has not been walked.

Two things follow. **The friction is front-loaded and worse than described** — a
buyer's first encounter is a dialog whose recommended action is to delete the
file, beside the words *Publisher: Unknown*. And the release notes' line about
*"Windows protected your PC"* names a warning most downloaders will never see, so
it should describe the download dialog instead.

The one thing that makes first-download trust meaningful: **publish the key
fingerprint somewhere the download page cannot change** — the repository README,
a pinned post, a DNS TXT record. The verifier prints the fingerprint so a user can
compare. A public key served only from the same page as the installer is worth
exactly as much as that page.

### Key handling

- Generated outside the repository; `release-sign.js` **refuses** to write a
  private key to any path inside it, and `.gitignore` covers a key copied in by
  hand.
- It is a **separate key from the licence issuer key**. One compromise must not
  forge both licences and releases.
- Back it up. Losing it ends continuity for every user who has verified before;
  leaking it ends the guarantee entirely.
- `--init` refuses to overwrite an existing key, because silently rotating breaks
  continuity for everyone who already verified a download.

### If a certificate is bought later

Set the environment variables in the table above — nothing in this repository
needs editing for Windows. Two things still do:

1. `verifyUpdateCodeSignature` back to `true`. `check:signature` **refuses** a
   build that signs while leaving it false, so this cannot be forgotten silently.
2. `mac.notarize`, which needs an Apple Developer ID and is a separate purchase.

Keep the Ed25519 manifest signing either way — it costs nothing and still covers
the mirror and transit cases a certificate does not.

## Auto-update — deliberately unbuilt

There is no `electron-updater` and no `publish` block. `electron-builder` emits
`dist/latest.yml` and nothing reads it, so a user who downloads 2.1.0 stays on
2.1.0 until they download again. `dist/RELEASE.md` tells them that plainly.

Two reasons, and the first is sufficient on its own:

1. **An updater with no signature to check is a remote code execution channel.**
   With `verifyUpdateCodeSignature: false`, anything that can answer for the
   update URL can install arbitrary code on every user's machine. That is worse
   than having no updater.
2. The delivery model has not been designed. Where the feed is hosted, whether
   updates are opt-in, what an air-gapped operator does, and how a governed
   product should behave when it wants to change itself are all open questions
   that deserve an ADR rather than a default.

**When this is picked up, it needs its own decision record.** At minimum:
signature verification against the release key above, an operator-visible prompt
rather than a silent install, and a documented answer for the air-gapped case.

## Before you publish

- [ ] `npm test` green, and the count recorded in `docs/HANDOVER.md`
- [ ] `npm run verify:styles` green
- [ ] `CHANGELOG.md` section is real content, not the empty headings
- [ ] `docs/CLAIMS.md` reconciled, with the date moved whether or not rows changed
- [ ] Working tree committed, so the build's commit hash means something
- [ ] A live pass on the packaged `.exe`, not only on `npm run server`
- [ ] `dist/RELEASE.md` reviewed — it is user-facing
