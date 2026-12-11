# The Linux desktop packages

**First built:** 2026-08-22 · **Verified on:** `debian:bookworm`, clean container ·
**Roadmap:** `docs/ROADMAP-V3.md` R5b

**Evaluating rather than installing?** `docs/EVALUATE.md` is a two-minute path
that needs neither of these artefacts, no licence and no model — it runs against
the headless service (`npm run server`) or the container and reports what CAIRN
can and cannot do on your host. Come back here when you want it on a desktop.

Two artefacts, both unsigned:

| | |
| --- | --- |
| `CAIRN Trust Fabric-2.5.0.AppImage` | ~205 MB. No install, no package manager |
| `cairn-trust-fabric_2.5.0_amd64.deb` | ~128 MB. Debian/Ubuntu, installs to `/opt/CAIRN Trust Fabric` |

**Which controls do not exist on Linux is the same list as the container**, and it
is not repeated here — see `docs/DEPLOY-CONTAINER.md` §2. In one line: no
PowerShell structural analysis, and secret protection is a key file rather than
DPAPI. The desktop packages **do** get sandboxed verification when the machine has
Docker, which the container does not.

---

## 1. Building them

```bash
npm run build:linux          # on a Linux host
npm run build:linux:docker   # on Windows or macOS
```

**`build:linux` cannot work on Windows**, and the failure is not subtle:

```
symlink ...\__appImage-x64\cairn-trust-fabric.png:
A required privilege is not held by the client.
```

AppImage lays out a Linux icon theme, which needs symlinks, and Windows will not
create one without elevation or Developer Mode. Both are changes to the
developer's machine rather than to this project, so the cross-build goes through a
container instead — `build/Dockerfile.linux`, driven by `scripts/build-linux.mjs`.

It **copies** the tree rather than mounting it. A bind mount would run a Linux
`npm ci` over the host's `node_modules`, replacing win32 native builds with
linux-x64 ones and breaking the developer's environment on the way to producing a
Linux package.

## 2. What the first build cost

The `linux` target had existed in `electron-builder.json` and had never been run.
`docs/ROADMAP-V3.md` R5b called it "AppImage/deb via the existing electron-builder
target", which reads like a one-line job. It was not.

| Failure | Cause |
| --- | --- |
| AppImage, on Windows | symlinks — see §1 |
| deb: *"Please specify project homepage"* | `package.json` had no `homepage` |
| deb: *"Please specify author 'email'"* | `author` was a bare string |
| deb: *"required to set Linux .deb package maintainer"* | follows from the above |
| **the installed deb would not start** | §3 |

## 3. The one that mattered: it installed, and it could not run

The first `.deb` installed into a clean `debian:bookworm` **without a single
warning**, reported itself correctly to `dpkg -s`, and then:

```
/opt/CAIRN Trust Fabric/cairn-trust-fabric: error while loading shared libraries:
libgbm.so.1: cannot open shared object file: No such file or directory
```

electron-builder generates a fixed dependency list that does not track the
Electron version being packaged. `ldd` against the installed binary named two
libraries it had never heard of:

```
libasound.so.2 => not found
libgbm.so.1    => not found
```

`electron-builder.json` now declares `deb.depends` explicitly, carrying the
generated list **plus `libgbm1` and `libasound2`**. Declaring `depends` *replaces*
the default rather than extending it, so the override has to include the originals
too — `tests/linux_packaging.test.js` holds that.

**Why this is the R1 defect in a different format.** It installs fine on a
developer's machine, because a developer's machine has those libraries for other
reasons. It fails on a user's. R1 pulled an MSI that had never been installed;
this is a `.deb` that had never been installed, found three items later, and the
only reason it was caught is that it was installed.

## 4. Verified, and how to re-verify

Run this before publishing Linux packages. It is the check that found §3, and no
unit test replaces it.

> **The command printed here until 2026-08-23 reported success when it had
> verified nothing.** `… | grep 'not found' || echo 'ALL LIBRARIES RESOLVED'`
> runs the `echo` whenever the left side is non-zero — and `grep` exits non-zero
> both when there are no unresolved libraries *and* when `ldd` failed outright
> because the binary is not there. Proven while preparing 2.5.1: the Docker mount
> silently resolved to nothing, `apt-get` refused a file it could not see, and the
> command printed **ALL LIBRARIES RESOLVED** over a container with no CAIRN in it.
>
> That is §45 exactly — the installer verifier that printed PASSED over a
> destroyed installation — reproduced inside the procedure written to prevent it.
> The version below asserts the binary is present **before** drawing any
> conclusion, and exits non-zero rather than printing a reassurance.
>
> **On Windows, run this from PowerShell, not Git Bash.** MSYS rewrites
> `/c/Users/...` on its way to `docker.exe` and the bind mount silently resolves
> to an empty directory. That is what produced the false pass above.

```bash
docker run --rm -v "$PWD/dist:/d:ro" debian:bookworm bash -c '
set -e
apt-get update -qq >/dev/null 2>&1
apt-get install -y --no-install-recommends /d/cairn-trust-fabric_*_amd64.deb xvfb xauth >/tmp/i.log 2>&1 \
  || { echo "INSTALL FAILED:"; tail -20 /tmp/i.log; exit 1; }

BIN="/opt/CAIRN Trust Fabric/cairn-trust-fabric"
test -x "$BIN" || { echo "BINARY ABSENT after install - nothing to check"; exit 1; }

dpkg -s cairn-trust-fabric | head -8
if ldd "$BIN" | grep "not found"; then
  echo "UNRESOLVED LIBRARIES ABOVE"; exit 1
else
  echo "ALL LIBRARIES RESOLVED (binary was present and ldd ran)"
fi

export DISPLAY=:99
Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &
sleep 3
timeout 120 "$BIN" --no-sandbox >/tmp/run.log 2>&1 || true
grep -E "SQLite|Server online|FLEET" /tmp/run.log | head
'
```

`dbus` and `gpu_process_host` errors in the launch log are expected: the container
has neither a session bus nor a GPU. What must appear is the SQLite line and
`Server online`.

> **The timeout was 45 seconds until 2026-09-01 and is no longer long enough.**
> On the 2.9.0 verification the container reached the SQLite line and then spent
> the rest of the window loading the Kokoro TTS engine, so the run was killed
> before the server bound and `Server online` never appeared. Nothing was wrong
> with the package — but the check's own success criterion was missing from a
> passing build, which reads as a failure and would send somebody looking for a
> defect that is not there. At 120 seconds it appears:
> `CAIRN Trust Fabric Hub running on http://localhost:3000`, then
> `[Electron] Server online — loading first-run setup wizard.`
>
> The GPU process then dies and the container aborts. That is expected here and
> is not a result: it happens *after* the two lines this check is looking for.

What was verified on 2026-08-22, with **nothing installed by hand** beyond the
package and a virtual display:

- `dpkg -s` reports the right version, maintainer and homepage
- `ldd` reports **no** unresolved libraries
- the application launches: Electron starts, the tray icon and the 512×512 window
  icon load, SQLite initialises, 62 tools register and the API server binds :3000
- the AppImage extracts and launches the same way

**This was the first clean-machine install of any CAIRN installer that had ever
been performed.** ~~The Windows NSIS installer still has not had one.~~
**Superseded 2026-08-23:** the Windows installer has now had a clean-machine
install AND uninstall inside Windows Sandbox via `scripts/clean-install-test.ps1`,
and `docs/CLAIMS.md` moved *Windows installer* from Partial to **Works** on that
evidence.

## 5. Known, and not fixed here

- **`icon.ico` cannot be decoded on Linux.** The log says so and falls through to
  `icon.png` correctly: `[ICON] icon.ico could not be decoded by either route;
  trying the next candidate.` Working as intended, and noisy.
- **The AppImage declares no dependencies**, because the format has none to
  declare. It needs the same libraries the `.deb` now names, and on a bare system
  it will fail the same way with no package manager to explain why. The `.deb` is
  the better choice where a package manager exists.
- **Nothing is signed.** There is no CA certificate for this project on any
  platform, and `docs/CLAIMS.md` has always said so.
- **arm64 is not built.** x64 only.
