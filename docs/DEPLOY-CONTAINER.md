# Running CAIRN in a container

**First run:** 2026-08-22 · **Verified on:** Docker 29.7.2, Linux daemon,
`node:24-slim` · **Roadmap:** `docs/ROADMAP-V3.md` R5a

```bash
docker compose up --build
```

Then `curl http://localhost:3000/api/health`. It should answer within about
fifteen seconds.

**If you are evaluating rather than deploying, stop here and run this instead:**

```bash
node scripts/evaluate.mjs
```

It probes the running container and prints what CAIRN can and cannot do on this
host, separating *licensed* from *absent* from *working* — which is the question
an evaluator has and which a health check does not answer. `docs/EVALUATE.md`
explains what it proves. The rest of this page is for deploying, and it is worth
reading before you do.

---

## 1. Read this before deploying it

**The container can govern. It cannot verify.**

That is not a limitation to find later. `CRUCIBLE` — the mechanism that grades
*how strongly* an action was checked — runs code in a sandbox, and its only Linux
sandbox backend is Docker. A container with no Docker socket has no sandbox, so
verified execution is **unavailable in this deployment**.

Measured inside the running container, not inferred:

```
checkDockerAvailable()        -> false
describeExecutionCapability() -> every language: state "docker-unavailable"
```

Everything else works: the governance gate, the policy engine, the autonomy
ladder, the hash-chained ledger, the egress gate, the audit log, the evidence
bundle, and 62 registered tools.

## 2. Controls that do not exist on Linux

`docs/ROADMAP-V3.md` R5 states the rule this section satisfies: **a non-Windows
release must state which controls are absent before it ships, not after.** All
four rows below were measured in the container on 2026-08-22.

| Control | Windows | This container |
| --- | --- | --- |
| **PowerShell structural analysis** | works | **absent.** `checked: false`, *"PowerShell AST analysis requires Windows"* |
| **JavaScript structural analysis** | works | **works.** Parses in process; graded `HIGH` on `exec(userInput)` |
| **Sandboxed verification (CRUCIBLE)** | Docker or Windows Sandbox | **absent.** No daemon reachable — see §1 and §3 |
| **Secret protection** | DPAPI, OS-bound | **weaker.** AES-256-GCM with a key file *in the same directory as the ciphertext* |

On the last row, the product says so itself rather than leaving it to this page:

```
downgradedBecause: "Not a Windows host (platform: linux); DPAPI does not exist here."
remediation:       "OS-bound protection requires Windows. On this platform the
                    key-file backend is the strongest option available."
```

**In a container that means the key sits beside the secrets on the same volume.**
Anyone who can read the vault can decrypt it. Injecting a key from Kubernetes
Secrets or a Key Vault CSI driver is **unbuilt work** — there is no
`CAIRN_MASTER_KEY` or equivalent anywhere in the repository.

Browser automation is also absent: puppeteer is installed without its Chrome
download, so the browser tools fail on use. That is a capability, not a control,
and it is a deliberate trade — see the Dockerfile.

## 3. The Docker socket, and why it is commented out

`docker-compose.yml` contains the line that would enable verified execution:

```yaml
# - /var/run/docker.sock:/var/run/docker.sock
```

**Mounting it gives the container root-equivalent control of the host.** A process
that can talk to the daemon can start a privileged container mounting `/`. That
trade may well be correct for a dedicated verification host and is certainly wrong
for a shared one — either way it is a decision for whoever runs the host, so it
ships commented, with this paragraph attached.

There is no third option today. `runInSandbox` is a hardcoded branch chain over a
Docker-image-shaped registry (ADR-0013), so adding rootless Podman, Kata or
gVisor is **an abstraction that does not exist**, plus a new assurance tier —
because adding a backend without one silently changes what an existing grade
means.

## 4. What is in the image, and what must never be

`Dockerfile` does `COPY . .`, so `.dockerignore` is a **security control**. Until
2026-08-22 it excluded neither `ISSUER-PRIVATE-KEY.pem` — the key that signs every
customer licence — nor `vault/`, the operator's live ledger and secrets. Both were
excluded by `.gitignore` and by `electron-builder.json`; the list existed in two
places and was never carried to the third.

`tests/docker_build_context.test.js` now fails the build if a path the desktop
packager refuses is missing from `.dockerignore`.

## 5. State

One volume, `cairn-vault`, mounted at `/app/vault`. The vault *is* the state:
ledger, memory database, audit log, secrets, policy.

The previous compose file also declared `cairn-memory:/app/memory_db` and
`cairn-logs:/app/logs`. **Nothing has ever written to either** — `memory.db` and
`cairn.log` both live in the vault. Empty volumes look like backups until someone
tries to restore from one, so they are gone.

`CAIRN_VAULT_DIR` is set in the image, so a run with no volume still writes
somewhere defined instead of into the container's writable layer by accident.

## 6. Ollama

`OLLAMA_URL` is read by `config/index.js` and defaults to `127.0.0.1:11434` —
which inside a container is the container. The compose file points it at the
`ollama` service.

The stack starts Ollama with **no models**. Pull one before expecting inference:

```bash
docker compose exec ollama ollama pull llama3
```

Until you do, CAIRN reports the shortfall rather than hiding it —
`Pre-warm complete: 1/2 ready, 1 FAILED` with the actual 404 from Ollama beside
it. That honesty is younger than this document: until 2026-08-22 the same
condition logged *"Model llama3:latest pre-warmed and ready"* and *"2/2 tasks
ready"*, and the desktop UI relabelled the failed row *"VRAM Loaded OK"*. See
`docs/HANDOVER.md` §49.

## 7. What the first build cost

The Dockerfile existed from 2.0.0 and had never been executed. It failed five
times before it produced an image, and each failure was a thing no reading had
caught:

| # | Failure | Cause |
| --- | --- | --- |
| 1 | `npm ci` — native build | `active-win`, a **desktop** dependency, has no linux-x64 prebuild and `-slim` has no toolchain |
| 2 | `npm ci` — Chrome download | puppeteer is a production dependency and fetches a browser at install |
| 3 | `npm ci` — `MODULE_NOT_FOUND` | `postinstall` runs `scripts/patch-nsis-crash.js`, and only `package*.json` had been copied |
| 4 | would not have run | `node:20-slim` has no `node:sqlite`; the code's own header says "Node 22 LTS+" |
| 5 | would not have written | `mkdir` ran as root, `USER node` came after it |

Numbers 4 and 5 were never reached, because the build died earlier. They are in
the list because they were found by reading the file *after* it started failing —
which is the argument for running a thing before believing it works, not for
reading it more carefully.
