# Checking CAIRN's numbers yourself

**Written:** 2026-09-16 · **Revised:** 2026-12-29 · **Applies to:** CAIRN Trust Fabric 2.12.0

This directory exists so that a figure CAIRN publishes is something you can
re-take, not something you have to believe. It uses only what is public: the
release you download, the script in this directory, and Node.

It is the first rung of an independent-validation ladder, and it is honest about
being the first rung. Nobody outside the project has yet run it and reported back.
If you do, open an issue with your results — including the ones that disagree.

---

## What is published here, and what is not yet

| | |
| --- | --- | --- | --- |
| **Gate cost** — what one governance decision takes | **Published, reproducible.** Method, script and raw results below |
| **Evidence verification** — that a record is what it says | **Published, reproducible** in a browser at [cairnetp.com/receipt.html](https://cairnetp.com/receipt.html), and by hand with the `VERIFY.md` inside every exported bundle |
| **Release integrity** — that a download is unaltered | **Published, reproducible.** `verify-release.cjs` ships beside the 2.12.0 installers |
| **Detection rates** — false positives and false negatives of the static scanners | **Not published, because not measured.** No labelled corpus has been run against the scanners. The scanners are advisory, and the product says so; a detection rate will be published when one has been taken, not estimated |
| **A threat model for the chain** | Stated where it applies: an unsigned, unanchored hash chain can be rewritten intact by anyone with write access who recomputes every later hash. [The receipt page](https://cairnetp.com/receipt.html#check) does it in front of you |

---

## Re-taking the gate-cost figure against the code you download

The figure on cairnetp.com comes from `measure-gate.mjs` in this directory. It
imports nothing but Node. Point it at a CAIRN tree with `--src` and it measures that
tree — including one extracted from a published installer, which is the point.

### 1. Get and verify a release

Download an installer, `SHA256SUMS.txt`, `SHA256SUMS.txt.sig`, `release-pubkey.pem`
and `verify-release.cjs` from the
[2.12.0 release](https://github.com/cairn-trust-fabric/cairn/releases/tag/2.12.0),
then:

```bash
node verify-release.cjs
```

The `.deb` used for the published result below has SHA-256
`3bc82a9d626215a2282e774a812ce7bc6a0a776d7544240e7f45ee499956d77d`.

### 2. Extract the application code

The JavaScript that makes every decision ships inside `app.asar`.

```bash
# Linux, from the .deb
ar x cairn-trust-fabric_2.12.0_amd64.deb && tar -xf data.tar.xz

# Windows 10/11 — the BUILT-IN tar reads .deb archives; call it by full path.
# In Git Bash or MSYS, plain `tar` is GNU tar and fails with
# "This does not look like a tar archive". Found by following these steps, 2026-09-18.
/c/Windows/System32/tar.exe -xf cairn-trust-fabric_2.12.0_amd64.deb
/c/Windows/System32/tar.exe -xf data.tar.xz

# then, on either
npx @electron/asar extract "opt/CAIRN Trust Fabric/resources/app.asar" cairn-2.12.0
```

### 3. Measure

Node 22.5 or later (the ledger uses Node's built-in SQLite).

```bash
node measure-gate.mjs --src cairn-2.12.0 --n 500 --json my-result.json
```

It creates a temporary vault, writes nothing outside it except the `--json` file
you name, and deletes the vault when it finishes. The five scenarios take different paths through the gate on
purpose; the header of the script explains each.

---

## What we measured, and what it found

Host: Intel Core i9-12900K, 24 logical cores, 31.7 GB, Windows 11, Node 24.2.0.
500 iterations per scenario after 20 warm-up. p50 in milliseconds.

| Scenario | 2.10.1 as shipped | 2.10.2 as shipped | 2.10.7 as shipped | **2.10.8 as shipped, under load** | 2.10.7, same load | **2.10.9 as shipped, idle** | 2.10.8, re-taken idle | **2.10.10 as shipped, idle** | 2.10.9, same idle session | **2.10.11 as shipped, idle** | 2.10.10, same session | **2.10.12 as shipped, idle** | 2.10.10, same session | 2.10.11, same session | **2.10.13 as shipped, idle, two runs** | 2.10.10, same session | 2.10.12, same session | **2.10.14 as shipped, light load, three runs** | 2.10.13, same session | **2.10.15 as shipped, light load, three runs** | 2.10.14, same session | **2.10.16 as shipped, light load, three runs** | 2.10.15, same session | **2.10.17 as shipped, light load, three runs** | 2.10.16, same session | **2.10.18 as shipped, light load, one run of 500** | 2.10.17, same session, runs of 100 / 200 | **2.11.0 as shipped, one run of 500** | 2.10.18, same session, run of 200 | **2.11.1 as shipped, quiet, one run of 500** | 2.11.0, same session, run of 500 | **2.12.0 as shipped, two runs of 500** | 2.11.1, same session, two runs of 500 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Read, no payload | 0.227 | 0.225 | 0.201 | **0.223** | 0.235 | **0.222** | 0.222 | **0.218** | 0.216 | **0.249** | 0.217 | **0.230** | 0.218 | 0.245 | **0.222 / 0.222** | 0.214 / 0.221 | 0.224 / 0.231 | **0.218 / 0.221 / 0.221** | 0.226 / 0.218 / 0.224 | **0.220 / 0.227 / 0.225** | 0.221 / 0.225 / 0.224 | **0.226 / 0.226 / 0.221** | 0.224 / 0.227 / 0.225 | **0.219 / 0.222 / 0.216** | 0.217 / 0.215 / 0.218 | **0.223** | 0.264 / 0.228 | **0.216** | 0.220 | **0.248** | 0.230 | **0.239 / 0.234** | 0.213 / 0.210 |
| Write, with a path argument | **1.870** | 0.258 | 0.236 | **0.255** | 0.262 | **0.241** | 0.256 | **0.246** | 0.243 | **0.270** | 0.248 | **0.258** | 0.246 | 0.271 | **0.249 / 0.251** | 0.248 / 0.254 | 0.253 / 0.257 | **0.250 / 0.256 / 0.250** | 0.257 / 0.246 / 0.248 | **0.257 / 0.258 / 0.255** | 0.250 / 0.259 / 0.249 | **0.260 / 0.254 / 0.259** | 0.260 / 0.254 / 0.256 | **0.246 / 0.242 / 0.247** | 0.246 / 0.244 / 0.254 | **0.255** | 0.222 / 0.205 | **0.236** | 0.210 | **0.250** | 0.250 | **0.253 / 0.267** | 0.234 / 0.240 |
| Execute, already CRITICAL | **1.888** | 0.285 | 0.262 | **0.277** | 0.317 | **0.276** | 0.274 | **0.276** | 0.273 | **0.299** | 0.279 | **0.276** | 0.275 | 0.301 | **0.281 / 0.280** | 0.271 / 0.281 | 0.290 / 0.279 | **0.274 / 0.278 / 0.279** | 0.281 / 0.277 / 0.274 | **0.285 / 0.287 / 0.285** | 0.280 / 0.290 / 0.291 | **0.285 / 0.293 / 0.277** | 0.289 / 0.285 / 0.290 | **0.278 / 0.274 / 0.275** | 0.286 / 0.280 / 0.275 | **0.292** | 0.325 / 0.295 | **0.283** | 0.281 | **0.300** | 0.285 | **0.305 / 0.289** | 0.262 / 0.293 |
| Denied, unclassified tool | 0.234 | 0.240 | 0.204 | **0.219** | 0.251 | **0.224** | 0.230 | **0.228** | 0.225 | **0.244** | 0.218 | **0.229** | 0.226 | 0.242 | **0.239 / 0.235** | 0.224 / 0.237 | 0.227 / 0.234 | **0.224 / 0.227 / 0.225** | 0.228 / 0.222 / 0.223 | **0.224 / 0.227 / 0.228** | 0.228 / 0.236 / 0.233 | **0.228 / 0.235 / 0.230** | 0.228 / 0.225 / 0.230 | **0.222 / 0.221 / 0.221** | 0.222 / 0.226 / 0.216 | **0.225** | 0.259 / 0.258 | **0.215** | 0.243 | **0.232** | 0.220 | **0.248 / 0.246** | 0.206 / 0.230 |
| Execute with a payload (PowerShell analysed) | 331 | 344 | 313 | **325** | 332 | **336** | 335 | **335** | 335 | **343** | 340 | **339** | 337 | 336 | **343 / 347** | 339 / 344 | 345 / 343 | **339 / 337 / 335** | 339 / 340 / 335 | **345 / 345 / 351** | 346 / 352 / 354 | **347 / 346 / 345** | 346 / 345 / 348 | **333 / 331 / 332** | 333 / 332 / 331 | **888** | 893 / 881 | **383** | 375 | **414** | 428 | **362 / 361** | 362 / 366 |

Every column was taken from the published `.deb` on the same host and Node version, so they
compare directly. **p99 is not in this table and matters:** 2.1–2.4 ms for the cheap scenarios
in the 2.10.7 run, because a ledger checkpoint is real work that has to happen somewhere. The
headline figure on cairnetp.com is a p50 and says so.

**The 2.10.8 column was taken on a machine that was NOT idle, and says so.** Two other development sessions were running tests on the same host, so every figure in it is higher than it would be at rest, and it does not compare directly with the three columns to its left. To separate load from any real change, 2.10.7 was re-measured immediately before it under the same load: that is the last column. **Against its paired control, 2.10.8 is no slower in any scenario.** 2.10.8 changed the gate path (the desktop screenshot tool moved from the read class to the write class, and the egress gate now recognises recalled memory), so the figure had to be taken again rather than carried forward. What the paired run establishes is that those changes did not regress the gate; an idle re-take would be expected to land near the 2.10.7 column. p99 under load reached about 3.2 to 3.5 ms.

**2.12.0 makes a decision slightly slower, and the headline moves to 0.23–0.31 ms.** Each release was
measured twice, 500 iterations a time, in the order 2.12.0, 2.11.1, 2.11.1, 2.12.0, so that neither
always ran first. Reads, writes and refusals were slower on 2.12.0 in both pairs, by about 0.01 to
0.04 ms. The already-CRITICAL scenario was slower in one pair and level in the other. A likely cause
is the index that 2.12.0 adds to the ledger, which every write updates; that was not isolated.
**p99 is higher in some runs too:** mostly 2.1 to 2.3 ms, but 6.1 and 6.5 ms for writes in the two runs
and 7.1 ms for already-CRITICAL in one, against 2.1 to 3.3 ms for 2.11.1. The PowerShell scenario took
about 0.36 s in both.

**This figure is the decision only.** From 2.12.0 CAIRN also records how each call ended, after the call.
That is a second ledger write, about 0.13 ms at the median and 2.6 ms at the 99th percentile when
measured separately from the source tree over 400 calls, and it is not in the table.

CPU was between 1 and 12 per cent before each run, with Docker Desktop running and one container idle. Taken
on the development host above, never in the Windows Sandbox used to walk installers. Raw:
[`gate-2.12.0-shipped-2026-12-29-a.json`](results/gate-2.12.0-shipped-2026-12-29-a.json),
[`-b.json`](results/gate-2.12.0-shipped-2026-12-29-b.json),
[`gate-2.11.1-control-2026-12-29-a.json`](results/gate-2.11.1-control-2026-12-29-a.json),
[`-b.json`](results/gate-2.11.1-control-2026-12-29-b.json).

**2.11.1 changes nothing the gate runs. Its own quiet run is 0.23–0.30 ms, so the headline moves
to that range; 2.11.0 measured alongside is level within the variation between runs.** 2.11.1
changed three labels (the licence panel's wording, the processor name and the graphics adapter
name), none of them on the decision path. Two pairs were taken from the published `.deb` files,
2.11.0 re-extracted from its own release and checked against its published SHA256. The first pair
overlapped other work on this host and is not in the table: 2.11.1 0.224 / 0.252 / 0.307 / 0.232,
2.11.0 (run of 200) 0.252 / 0.243 / 0.324 / 0.272. The second pair was taken with the host otherwise
idle (CPU 4 per cent before the runs) and is the two columns above. Between 2.11.0's own two runs
the already-CRITICAL scenario moved by 0.039 ms, more than the 0.015 ms between the two releases in
the quiet pair, so the difference is not attributable to the release. The headline is this
release's own quiet run: read, write and denied 0.23 to 0.25 ms, already-CRITICAL 0.30 ms. p99 was
2.2 to 3.1 ms. The PowerShell scenario took about 0.41 s, level with 2.11.0's 0.43 s. Taken on the
development host above, never in the Windows Sandbox used to walk installers, which has no internet
access and no GPU and is not representative of a machine running CAIRN. Raw:
[`results/gate-2.11.1-shipped-2026-12-14.json`](results/gate-2.11.1-shipped-2026-12-14.json),
[`results/gate-2.11.0-control-n500-2026-12-14.json`](results/gate-2.11.0-control-n500-2026-12-14.json).

**2.11.0 changes nothing the gate runs, and is level with 2.10.18 measured alongside.** It
changed what the free edition includes and the licence, not the decision path. One run of 500
iterations for 2.11.0 and one of 200 for 2.10.18, both extracted from their published `.deb`
(2.10.18 re-downloaded and checked against its published SHA256). This release's own run falls
between 0.215 and 0.283 ms, so the headline stays 0.22–0.29 ms. p99 was 2.3 to 2.7 ms for
2.11.0. The 2.10.18 run of 200 reads lower at p99 in some scenarios (0.67 to 2.16 ms), probably
because a shorter run contains fewer ledger checkpoints; it does not compare directly. **The PowerShell scenario took about 0.38 s in
both releases, back from 0.89 s on 2026-12-11** and close to the 0.33 to 0.35 s of earlier
columns. Nothing in either release changed that path, which fits the earlier finding that the
slowdown was on the host. Host load was not recorded this session (Docker Desktop running).
Taken on the development host above, never in the Windows Sandbox used to walk the installer,
which has no internet access and no GPU and is not representative of a machine running CAIRN.
Raw: [`results/gate-2.11.0-shipped-2026-12-14.json`](results/gate-2.11.0-shipped-2026-12-14.json),
[`results/gate-2.10.18-control-n200-2026-12-14.json`](results/gate-2.10.18-control-n200-2026-12-14.json).

**2.10.18 changes nothing the gate runs, and no scenario is slower than 2.10.17 measured
alongside. Fewer runs than for earlier releases, said plainly:** one run of 500 iterations for
2.10.18, and runs of 100 and 200 iterations for 2.10.17 (re-downloaded from its own release and
checked against its published SHA256), because each run now takes several minutes: **the
PowerShell scenario took about 0.89 s in BOTH releases this session, against 0.33 to 0.35 s in
every earlier column.** Nothing in either release changed that path, so the cause is on the
host; it is being investigated, and it stays out of the headline as before. The no-code
headline stays 0.22–0.29 ms: 2.10.18's own run falls between 0.223 and 0.292 ms. p99 was 2.2 to
2.6 ms. Light load (CPU about 4 per cent before the runs; Docker Desktop running, idle). Taken on
the development host above, never in the Windows Sandbox used to walk the installer, which has
no internet access and no GPU and is not representative of a machine running CAIRN. Raw:
[`results/gate-2.10.18-shipped-2026-12-11.json`](results/gate-2.10.18-shipped-2026-12-11.json),
[`results/gate-2.10.17-control-n200-2026-12-11.json`](results/gate-2.10.17-control-n200-2026-12-11.json).

**2.10.17 changes nothing the gate runs, and is level with 2.10.16.** It turned off the Electron
switches that let the installed program run as Node.js, and fixed two fleet defects; re-taken
because the headline names the release, with 2.10.17 and 2.10.16 run in turn, three times each,
under light load (CPU averaged 4 to 6 per cent before the runs, peaks to 11; Docker Desktop running, idle). Every difference is inside
2.10.16's own three-run spread: read +0.002 ms (spread 0.003), write -0.003 (0.010),
already-CRITICAL -0.005 (0.011), denied 0.000 (0.010). This release's own runs fall between 0.216
and 0.278 ms; the headline stays 0.22–0.29 ms because 2.10.16 alongside reached 0.286. p99 was
2.2 to 2.4 ms in every scenario except already-CRITICAL, which reached 2.6 to 3.4 ms in some runs of
BOTH releases, so it is the host, not the release. Taken on the development host above, never in
the Windows Sandbox used to walk the installer, which has no internet access and no GPU and is not
representative of a machine running CAIRN.

**2.10.16 changes nothing the gate runs, and is level with 2.10.15.** It changed the memory
compiler and how episodes are shown; re-taken because the headline names the release, with
2.10.16 and 2.10.15 run in turn, three times each, under light load (CPU 3 to 12 per cent).
Every difference is inside 2.10.15's own three-run spread: read -0.002 ms (spread 0.003),
write +0.001 (0.006), already-CRITICAL -0.003 (0.005), denied +0.003 (0.005). Headline
unchanged at 0.22–0.29 ms. Taken on the development host above, never in the Windows
Sandbox used to walk the installer, which has no internet access and no GPU and is not
representative of a machine running CAIRN.

**2.10.15 is level with 2.10.14; the headline moves to 0.22–0.29 ms because the host was
busier, not because the release is slower.** 2.10.15 changed the memory module the ledger
shares a database with (one more table is created at start), so the figure was re-taken
rather than carried forward: 2.10.15 and 2.10.14 run in turn, three times each, under light
load (CPU 2 to 10 per cent). Every difference is inside 2.10.14's own three-run spread: read
+0.001 ms (spread 0.004), write +0.004 (0.010), already-CRITICAL -0.002 (0.011), denied
-0.007 (0.008). The already-CRITICAL runs reach 0.285 to 0.287 ms for 2.10.15 and 0.280 to
0.291 ms for 2.10.14 in the same session, which is why the upper end is 0.29 today. Taken on
the development host above, never in the Windows Sandbox used to walk the installer, which
has no internet access and no GPU and is not representative of a machine running CAIRN.

**2.10.14 changes nothing the gate runs, and the re-take says so.** Only the setup
wizard and the version stamp differ from 2.10.13. Re-taken because the headline names
the release, with 2.10.14 and 2.10.13 run in turn, three times each. **The host was under
light load, not idle** (CPU 5 to 11 per cent with one spike; the operator was using the
machine), so these columns compare with each other and not directly with the idle ones.
Every difference between the two is inside 2.10.13's own three-run spread: read -0.003 ms
on average (spread 0.007), write +0.002 (0.011), already-CRITICAL -0.001 (0.008), denied
+0.001 (0.005). Level, as identical code should be. These figures were taken on the
development host above, never in the Windows Sandbox used to walk the installer, which
has no internet access and no GPU and is not representative of a machine running CAIRN.

**2.10.13 recovers the rest.** 2.10.12 left read and write about 0.012 ms slower than
2.10.10. Instrumented inside real decisions, half of what the self-protection check still
cost was looking up the settings folder's location from the environment on every decision;
it is now looked up once. Measured idle (CPU 0 to 4 per cent; Docker stopped; an idle
Windows Sandbox memory process still resident) with 2.10.13, 2.10.10 and 2.10.12 run in
turn, twice each, so every figure above in these three columns is one run. Every
difference between 2.10.13 and 2.10.10 is smaller than the difference between 2.10.10's
own two runs: read +0.0045 ms on average against a 0.007 spread, write -0.001 against
0.006, already-CRITICAL +0.0045 against 0.010, denied +0.0065 against 0.013. That is level
within the variation, not faster; two runs each cannot resolve differences that small.

**2.10.12 recovers most of 2.10.11's cost, not all of it.** The check that 2.10.11
added repeated its setup work on every decision; it now does it once. Measured idle (CPU
3.3 per cent) beside both 2.10.10 and 2.10.11 in the same session: 5 to 8 per cent faster
than 2.10.11 in every scenario that runs no code; level with 2.10.10 for already-CRITICAL
and denied, and about 0.012 ms (under 6 per cent) slower for read and write. Runs taken
before the build, interleaved in the source tree, suggested the gap had closed within
noise; this measurement, on the published `.deb`, is the one that counts, and write sits
outside the range of 2.10.10's own runs.

**2.10.11 is slower, and this is why.** It adds a check to every decision: the gate
refuses an action that names CAIRN's own settings folder, so it now serialises each
action's arguments and tests them against a list of names. Measured idle (CPU 5.5 per
cent) beside 2.10.10 in the same session, that costs about 0.02 to 0.03 ms at p50 —
7 to 15 per cent — in every scenario that runs no code. The 2.10.10 control reproduced
its earlier figures to within a few per cent, so the difference is the release, not the
host. p99 and the PowerShell path are essentially unchanged. It is a security fix and it
ships with the cost stated; making the check cheaper is follow-up work.

**The 2.10.10 column was taken idle, beside a 2.10.9 re-take in the same session.** CPU
averaged 3.5 per cent over ten seconds before the runs. 2.10.10 changed nothing the gate
imports apart from the version stamp, so the figure could have been carried forward; it
was re-taken because the headline names the release. The two agree within about one per
cent at p50 in every scenario.

**The 2.10.9 column was taken idle, beside a 2.10.8 re-take on the same idle machine.**
CPU averaged 3.4 per cent over ten seconds before the runs; nothing else was building or
testing. 2.10.9 changed a module the gate imports (the memory search), so the figure was
re-taken rather than carried forward. It is no slower than 2.10.8 in any scenario.

**What the idle 2.10.8 re-take says about the under-load column.** At p50 the load barely
showed: 2.10.8 idle reads 0.222 / 0.256 / 0.274 / 0.230 against 0.223 / 0.255 / 0.277 / 0.219
under load. It showed at p99: about 2.2 to 2.4 ms idle, against 3.2 to 3.5 ms under load. The
2.10.8 column stays as published, labelled as what it was.

**Why 2.10.7 was re-measured rather than carried forward.** 2.10.3 through 2.10.6 reused the
2.10.2 column, on the stated grounds that the gate path was untouched. 2.10.7 touched it: the
security fix in that release added the application-name argument to the payload the gate
reads, so the reasoning expired and the number had to be taken again.

**The 2.10.7 column sits about 10 per cent below 2.10.2, and that is not claimed as an
improvement.** The gap is within what host state explains, and nothing in 2.10.7 targets gate
cost. What the re-take establishes is that changing the gate path did not regress it. If you
re-take it and get the 2.10.2 numbers instead, that is a consistent result, not a conflicting
one.

Raw: [`results/gate-2.10.1-shipped-2026-09-16.json`](results/gate-2.10.1-shipped-2026-09-16.json),
[`results/gate-unreleased-after-fix-2026-09-16.json`](results/gate-unreleased-after-fix-2026-09-16.json)
[`results/gate-2.10.2-shipped-2026-09-18.json`](results/gate-2.10.2-shipped-2026-09-18.json)
[`results/gate-2.10.7-shipped-2026-09-21.json`](results/gate-2.10.7-shipped-2026-09-21.json), [`results/gate-2.10.8-shipped-2026-09-21.json`](results/gate-2.10.8-shipped-2026-09-21.json), [`results/gate-2.10.9-shipped-2026-09-28.json`](results/gate-2.10.9-shipped-2026-09-28.json) and its idle control [`results/gate-2.10.8-shipped-idle-2026-09-28.json`](results/gate-2.10.8-shipped-idle-2026-09-28.json), [`results/gate-2.10.10-shipped-2026-09-28.json`](results/gate-2.10.10-shipped-2026-09-28.json) and its control [`results/gate-2.10.9-control-2026-09-28.json`](results/gate-2.10.9-control-2026-09-28.json), [`results/gate-2.10.11-shipped-2026-09-28.json`](results/gate-2.10.11-shipped-2026-09-28.json) and its control [`results/gate-2.10.10-control-2026-09-28.json`](results/gate-2.10.10-control-2026-09-28.json), [`results/gate-2.10.12-shipped-2026-09-29.json`](results/gate-2.10.12-shipped-2026-09-29.json) with controls [`results/gate-2.10.10-control-2026-09-29.json`](results/gate-2.10.10-control-2026-09-29.json) and [`results/gate-2.10.11-control-2026-09-29.json`](results/gate-2.10.11-control-2026-09-29.json), [`results/gate-2.10.13-shipped-2026-09-29-a.json`](results/gate-2.10.13-shipped-2026-09-29-a.json) and [`-b`](results/gate-2.10.13-shipped-2026-09-29-b.json) with controls [`results/gate-2.10.10-control-2026-09-29-13a.json`](results/gate-2.10.10-control-2026-09-29-13a.json), [`-13b`](results/gate-2.10.10-control-2026-09-29-13b.json), [`results/gate-2.10.12-control-2026-09-29-13a.json`](results/gate-2.10.12-control-2026-09-29-13a.json) and [`-13b`](results/gate-2.10.12-control-2026-09-29-13b.json), [`results/gate-2.10.14-shipped-2026-09-29-a.json`](results/gate-2.10.14-shipped-2026-09-29-a.json), [`-b`](results/gate-2.10.14-shipped-2026-09-29-b.json) and [`-c`](results/gate-2.10.14-shipped-2026-09-29-c.json) with controls [`results/gate-2.10.13-control-2026-09-29-a.json`](results/gate-2.10.13-control-2026-09-29-a.json), [`-b`](results/gate-2.10.13-control-2026-09-29-b.json) and [`-c`](results/gate-2.10.13-control-2026-09-29-c.json), [`results/gate-2.10.15-shipped-2026-09-30-a.json`](results/gate-2.10.15-shipped-2026-09-30-a.json), [`-b`](results/gate-2.10.15-shipped-2026-09-30-b.json) and [`-c`](results/gate-2.10.15-shipped-2026-09-30-c.json) with controls [`results/gate-2.10.14-control-2026-09-30-a.json`](results/gate-2.10.14-control-2026-09-30-a.json), [`-b`](results/gate-2.10.14-control-2026-09-30-b.json) and [`-c`](results/gate-2.10.14-control-2026-09-30-c.json), [`results/gate-2.10.16-shipped-2026-09-30-a.json`](results/gate-2.10.16-shipped-2026-09-30-a.json), [`-b`](results/gate-2.10.16-shipped-2026-09-30-b.json) and [`-c`](results/gate-2.10.16-shipped-2026-09-30-c.json) with controls [`results/gate-2.10.15-control-2026-09-30-a.json`](results/gate-2.10.15-control-2026-09-30-a.json), [`-b`](results/gate-2.10.15-control-2026-09-30-b.json) and [`-c`](results/gate-2.10.15-control-2026-09-30-c.json), [`results/gate-2.10.17-shipped-2026-10-10-a.json`](results/gate-2.10.17-shipped-2026-10-10-a.json), [`-b`](results/gate-2.10.17-shipped-2026-10-10-b.json) and [`-c`](results/gate-2.10.17-shipped-2026-10-10-c.json) with controls [`results/gate-2.10.16-control-2026-10-10-a.json`](results/gate-2.10.16-control-2026-10-10-a.json), [`-b`](results/gate-2.10.16-control-2026-10-10-b.json) and [`-c`](results/gate-2.10.16-control-2026-10-10-c.json), and 2.10.8's paired control [`results/gate-2.10.7-control-under-load-2026-09-21.json`](results/gate-2.10.7-control-under-load-2026-09-21.json).

### The published figure did not hold for 2.10.1, and this is how that was found

The site said **0.20–0.26 ms** for a decision that does not run code. That figure
was taken on 2026-08-22 against earlier code, and was labelled as measured against
2.10.1. **Re-taking it against the shipped 2.10.1 with this directory's method
disagreed** for every decision that writes more than a read does: about **1.9 ms**,
not 0.25.

The cost was not constant. It was **0.22 ms for the first ~500 decisions after a
ledger checkpoint, then stepped to 1.4 ms and climbed to 2.1 ms by the 1,000th**,
resetting at each checkpoint. Every append counts the records written since the
last checkpoint — a count bounded at 1,000 by design — and a real decision record
is about 2 KB, so that tail is about 2 MB: all of SQLite's default page cache,
shared with every other table in the database. The same count took 1.59 ms at the
default cache and 0.058 ms at 16 MB.

**What changes and when:** the cache is 16 MB in CAIRN's source from 2026-09-16,
with a test that fails if the cache cannot hold the tail of real-sized records
twice over.

**It has now shipped, and the third column is that fix as downloaded.** Writes went
from 1.870 ms to 0.258 ms against the published `.deb`, and the sawtooth across each
checkpoint cycle is gone at the median. **2.10.1 as downloaded still behaves as the
middle column** — the fix is in 2.10.2 and there is no automatic update, so an
install that has not been replaced still has it.

The point of this directory is that you did not have to take either number from us,
and did not have to take the correction from us either.

### Things these numbers are not

- **Not throughput.** One sequential caller. The gate has never been measured
  under concurrency, and "per second" in the script's output is 1/latency.
- **Not the approval path.** A decision that waits for a person costs the
  person's time; the scenarios avoid it and the script reports if one slips in.
- **Not portable across operating systems for code execution.** The ~330 ms row is
  Windows spawning `powershell.exe` to parse a script. On Linux, PowerShell
  analysis is unavailable and CAIRN says so; that row will measure a different
  path, and the difference is itself a result worth reporting.
- **Not a promise about your hardware.** Re-take it. That is what this directory
  is for.
