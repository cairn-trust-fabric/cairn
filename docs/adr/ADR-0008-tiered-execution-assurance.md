# ADR-0008: Tiered Execution Assurance (Docker, Windows Sandbox, Static)

## Status
Accepted — **amended**, see "Amendment: tier renamed to `sandbox_executed`" below.
The decision stands unchanged; one tier is now spelled differently.

## Context
CRUCIBLE originally supported only Docker-based verification for `python` and `javascript`. Two gaps followed from that:

1. PowerShell was excluded entirely, on the stated grounds that "PowerShell has no practical cross-platform Docker story." That was true of Windows PowerShell 5.1 and **wrong** for PowerShell 7 — Microsoft publishes an official Linux `pwsh` image (`mcr.microsoft.com/powershell`). A real capability was closed off by an incorrect assumption.

2. Even with `pwsh` supported, a Linux container has no Windows API surface. Windows-only scripts — CIM/WMI, registry drives, service and scheduled-task cmdlets — cannot execute there. For a platform whose primary enterprise use case is Windows administration, the single most important class of script was permanently unverifiable.

A live example exposed both: an agent produced a Windows monitoring script, FORGE's syntax stage failed it, and CRUCIBLE never ran. Even had syntax passed, CRUCIBLE would have silently reported `sandboxed: false`. Nothing in the user-facing response disclosed that runtime verification had not occurred.

The naive fix — run Windows scripts in the Linux container anyway — is worse than not verifying. The container fails on missing cmdlets, and the platform reports "your code is broken" when the code is fine and the *environment* was wrong. A confidently incorrect verdict is a more serious failure than an honest absence of one.

## Decision
Verification assurance is explicit and tiered, not binary. Every CRUCIBLE result declares the strength of its own verification via a **required** `assuranceTier` contract field.

**Tier: `sandbox_verified`** — the code actually executed in a disposable isolated environment.
- `method: 'docker'` — portable code (python, javascript, portable pwsh). Network disabled, read-only mount, memory/CPU/PID limits.
- `method: 'windows_sandbox'` — Windows-only PowerShell, executed in a disposable Windows Sandbox VM with the full Windows API surface, networking disabled, discarded on completion.

**Tier: `static_only`** — syntax and pattern checks passed; nothing was executed.
- `method: 'unavailable'` — no execution path exists for this language, or Docker is absent.
- `method: 'environment_unavailable'` — an execution path exists in principle but not on this host (Windows Sandbox not enabled, already running, or timed out).

Three rules follow:

1. **Language/environment mismatch is detected before execution, never after.** `detectWindowsOnlySurface()` scans for Windows-only constructs and routes to Windows Sandbox rather than letting a Linux container fail misleadingly. This check precedes the Docker availability check so the outcome is a deterministic property of the *code*, not of the host.

2. **`environment_unavailable` is never phrased as a code defect.** Every such reason string states explicitly that it is not evidence the script is faulty.

3. **Assurance tier is surfaced in the user-facing answer**, not just logged. A response involving generated code states either "SANDBOX-EXECUTED — really executed in an isolated environment, which confirms it runs and is not a check that the output is correct" or "STATIC ONLY — NOT runtime-verified" with the reason. (Wording amended below.)

## Amendment: tier renamed to `sandbox_executed`

The tier this ADR named `sandbox_verified` is now spelled **`sandbox_executed`**. Everything
above still holds; only the string changed. Two reasons, in order of severity.

**It collided with a second ladder.** `src/forge/verifiedExecution.js` was added later with
its own strictly-ordered grades — `unverified → static_only → sandbox_executed →
behaviour_checked → deterministic → idempotent` — in which `sandbox_executed` names exactly
the rung this ADR called `sandbox_verified`. Two vocabularies for one fact, neither aware of
the other. The consequence was not cosmetic: `gradeAtLeast('sandbox_verified',
'sandbox_executed')` evaluated to `false`, because `indexOf` returns `-1` for a grade absent
from the ladder. A policy requiring sandboxed execution would have rejected genuine
sandboxed execution and reported nothing, since `-1 >= 2` is an ordinary `false`. The
operator test plan, written against the second vocabulary, told the operator to look for a
grade the CRUCIBLE path could never emit.

**`verified` was the weaker name.** Rule 3 above surfaces the tier to the user, so the word
carries real weight. Running once without throwing does not verify that code does what was
asked — a script returning the wrong answer earns this tier — and the rungs above it are
precisely the ones that establish correctness. Naming the weakest executed tier "verified"
over-claims in the user-facing string, which is the failure mode ADR-0006 exists to prevent.
`executed` states what happened.

**Enforcement.** `src/forge/assuranceGrades.js` is now the single definition, imported by
CRUCIBLE, FORGE and the pillar contract; the contract enum is the shared `CRUCIBLE_TIERS`
array rather than a private copy, and `gradeAtLeast` throws on an unrecognised grade instead
of silently answering "not good enough". `tests/assurance_vocabulary.test.js` scans `src/`
and `tools/` and fails if the retired spelling reappears, so a third ladder cannot be
introduced quietly.

Historical COMPASS entries and audit logs written before this change still contain
`sandbox_verified`. They are not migrated: they are accurate records of what the system said
at the time, and rewriting them to agree with present vocabulary would make the audit trail
less trustworthy, not more.

## Consequences

### Pros
- Windows administration — the dominant enterprise use case — can reach the top assurance tier instead of being permanently unverifiable.
- The difference between "we ran it and watched it" and "we checked it parses" is visible to the user, auditable in COMPASS, and enforced by contract validation.
- Each verification path degrades to an explicit, actionable reason rather than a generic failure.

### Cons
- Windows Sandbox is available only on Windows Pro/Enterprise/Education, requires firmware virtualization, permits only one instance system-wide (so verifications cannot run concurrently), and boots in tens of seconds rather than the ~1s of a container. These are real constraints, surfaced in the prerequisite check rather than discovered at failure time.
- `detectWindowsOnlySurface()` is a heuristic pattern list. A false positive routes a portable script to the slower VM path; a false negative lets a Windows-dependent script fail in the Linux container. The former is merely slow; the latter is the misleading case, so the pattern list should be extended whenever such a case is found.

### Policy implication
Because `static_only` is a materially weaker guarantee, a **state-modifying** script at `static_only` should require explicit human approval and must never be eligible for whitelist auto-approval. Read-only diagnostics at `static_only` are proportionate; destructive operations are not.
