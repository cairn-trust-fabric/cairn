# ADR-0012: One Resolved Vault Path

## Status

Accepted

## Context

The vault does not live in one place. Its location depends on how CAIRN is running:

| Situation | Vault location |
| --------- | -------------- |
| Development, from the repo | `<repo>/vault` |
| Packaged Electron build | `%APPDATA%\cairn-trust-fabric\vault` |
| Explicitly configured | `$CAIRN_VAULT_DIR` |
| Under test | a temporary directory set by the suite |

`config/index.js` resolves this once, at import, into the exported constant
`VAULT_DIR`, and writes it back to `process.env.CAIRN_VAULT_DIR` so child
processes agree.

Code that ignores that constant and rebuilds the path itself — typically as
`path.join(ROOT_DIR, 'vault', …)` or `path.join(__dirname, '..', '..', 'vault')` —
appears to work in development, because in development the two happen to be the
same directory. It diverges silently the moment the product is packaged, which is
the only configuration an operator ever runs.

**This has now been found five separate times, in four files.** Every instance was
introduced by someone who tested in development and saw it work:

- `src/orchestrator/outcomeAssertion.js` — four wrong paths (scripts, daemons,
  schedules, and the snapshot). The scripts check reported "the Automation Vault
  script directory could not be read" for a save that had succeeded, producing a
  response that confirmed the script was saved AND warned that it had not been.
- `src/orchestrator/index.js` — the check deciding whether a referenced script
  exists. On a packaged build every existing script looked missing, so
  `run_saved_script` was re-routed to `save_script`: asking CAIRN to run a script
  you already had would quietly regenerate it.
- `scripts/autonomous/fleet_updater.js` — its "last run" timestamp, written where
  nothing else reads, so the updater could believe it had never run.

The failure mode is consistent and it is the one this project keeps meeting: **the
code does not error.** It reads an empty or absent directory, draws a confident
conclusion from nothing, and reports it. A checker looking in the wrong place is
indistinguishable from a checker that looked in the right place and found nothing.

## Decision

**Every read or write of anything inside the vault MUST resolve its path from the
exported `VAULT_DIR`.** No module may construct a vault path from `ROOT_DIR`,
`__dirname`, `process.cwd()`, or a literal.

```js
// correct
import { VAULT_DIR } from '../../config/index.js';
const scripts = path.join(VAULT_DIR, 'scripts');

// wrong — works in dev, silently wrong when packaged
const scripts = path.join(ROOT_DIR, 'vault', 'scripts');
const scripts = path.join(__dirname, '..', '..', 'vault', 'scripts');
```

Exactly **two** places are permitted to compute a vault location from first
principles, because something has to:

1. `config/index.js` — `resolveVaultDir()`, the single resolver.
2. `src/desktop/main.js` — `getVaultDir()`, which runs before `config` is loaded
   and sets `CAIRN_VAULT_DIR` for everything downstream. It must stay consistent
   with the resolver.

Both are marked in code as sanctioned exceptions. A third would mean there is no
longer a single answer to "where is the vault".

`scripts/diagnose-cloud.js` may also probe candidate locations, because diagnosing
a misconfigured vault is precisely the case where you cannot trust the resolver —
but it must not be imitated by ordinary code.

### Enforcement

`tests/vault_path_discipline.test.js` scans `src/`, `tools/` and `scripts/` for
vault paths built from anything other than `VAULT_DIR`, and fails on any it finds
outside the sanctioned list. The rule is checked mechanically because it was
already written down informally, in comments, and still recurred.

The test asserts a property that is invisible in development. That is the point:
the whole class of bug only appears in the configuration hardest to test by hand.

## Consequences

### Pros

- The class closes. A new instance fails the suite rather than shipping and being
  discovered by an operator whose script silently regenerated.
- The sanctioned exceptions become explicit and countable, so "where does the
  vault live" has one answer and two implementations of it, both marked.
- Tests can point `CAIRN_VAULT_DIR` at a temporary directory and be confident the
  code under test follows it — several suites already rely on this and were
  relying on it unevenly.

### Cons

- `VAULT_DIR` is resolved at import, so a module that sets `CAIRN_VAULT_DIR` after
  importing `config` gets the earlier value. Tests must set the environment
  variable before the first import, which the existing suites already do but which
  is easy to get wrong.
- A standalone script now has to import `config`, pulling in more than it strictly
  needs, in exchange for agreeing with the rest of the product about where it is
  writing.

### Mitigation

The test names the offending file and line, and states the correct form, so the
fix is mechanical rather than a research exercise.

## Related

- ADR-0005 (observability and provenance) — an audit record written to a directory
  nobody reads is not a record.
- ADR-0006 (honest disclosure) — a check that reads the wrong location and reports
  a confident verdict is a claim stronger than its mechanism supports, which is the
  failure this project exists to avoid.
