# ADR-0021: The Authenticated Operator Principal

## Status

**Accepted** (2026-08-24). Built — §1, §2, §3, §4 and **§5**, plus all four V2
readiness findings. §6 (seats) remains, and is out of scope by argument rather
than by omission. Shipped in 2.6.0; §5 completed 2026-08-31.

| § | | Status |
| --- | --- | --- |
| 1 | provenance on every identity attribute | **Built** 2.6.0 |
| 2 | the ladder records what its match rested on | **Built** 2.6.0 |
| 3 | role and clearance in `vault/principal.json` | **Built** 2.6.0 |
| 4 | an owner on the vault | **Built** 2.6.0 |
| 5 | ledger `actor` discriminated by era | **Built** — reader in 2.6.0 (`src/trust/actorEra.js`), reached the evidence bundle 2026-08-31 |
| 6 | seats | Out of scope by argument — needs V2 |

> **§5 was reported as open in this header for a week after its reader shipped.**
> The module, its tests and `/api/trust/actor-eras` all existed in 2.6.0; what was
> genuinely missing was that none of it reached the **bundle**, which is the one
> reader the field exists for. Both halves are now done. This header is a table
> rather than a paragraph for the reason ADR-0019's is: a prose status line is how
> this project has twice concluded a built thing was unbuilt.

This is `docs/ROADMAP-V3.md` §3 V1. ADR-0018 (composite principal) is the agent
half of the same problem and depends on this one — see "Why 0018 cannot be built
first".

## Context

The roadmap and the handover both describe V1's identity work as populating an
**empty** axis: the autonomy ladder resolves (action class × target class ×
identity) → ceiling, two axes are populated, and "identity is the axis that is
currently a stub."

That is not what the code does, and the difference changes the work.

### The axis is populated. It is populated by assertion.

`resolveIdentity()` (`src/trust/governanceGate.js:477`) returns one flat object
that fuses four different grades of evidence and marks none of them:

| Attribute | Source | Can the operator's own machine forge it? |
| --- | --- | --- |
| `username` | `os.userInfo()` | No |
| `sid` | `whoami /user` (Windows) | No |
| `role` | `process.env.CAIRN_ROLE \|\| 'operator'` | **Yes, by setting a variable** |
| `clearance` | `process.env.CAIRN_CLEARANCE \|\| 'CONFIDENTIAL'` | **Yes, by setting a variable** |
| `capabilities` | hard-coded `[read, write, execute]` | n/a — it is a constant |
| `projects` | `createIdentityContext` defaults to `['*']` | n/a — it is a constant |

`autonomy.js:347` matches ladder rules against `identity.role`. The shipped
`examples/autonomyPolicy.example.json` documents this as supported — AL-004's
note reads *"identity matches the OS username or the role."* So the axis is not
awaiting an implementation; it is in use, and it is in use against a value
nothing verifies.

Measured, not reasoned. Against a policy whose only rule caps `execute` at
`RECOMMEND` for `identity: "contractor"`:

```
role=contractor  permitted=RECOMMEND             rules=[default,AL-CONTRACTOR]  permittedByPolicy=false
role=nobody      permitted=EXECUTE_AUTONOMOUSLY  rules=[default]                permittedByPolicy=true
```

Because the lowest matching ceiling wins, **declining to claim a role raises the
ceiling.** The evasion is not to assert a stronger attribute; it is to assert a
different one and match nothing.

### The variable does not have to come from the launcher

`config/index.js:49` loads `vault/.env` into `process.env`, and
`src/desktop/main.js:122` does so with `override: true`. Two lines written into a
file inside the vault are sufficient:

```
from vault/.env only -> role="nobody" clearance="TOP_SECRET"
```

The vault is the operator's trust root, so a party that can write it can also
rewrite `autonomyPolicy.json` — this is not a new blast radius. What is new is
the **launcher**: `CAIRN_ROLE` is equally settable by a shortcut, a shell, a
parent process or a scheduled task, none of which touch the vault at all. The set
of actors who can change the identity axis is strictly larger than the set who
can change the policy evaluated against it, and nothing anywhere records which
one did.

### Three comments assert the property the code lacks

`resolveIdentity()`'s own comment: *"Attribution must come from the operating
system, not from anything the model can influence."* `autonomy.js`'s resolver
header: *"the identity from the operating system."* `inboundClients.js`:
*"`resolveIdentity()` returns the real OS principal."* All three are true of
`username` and `sid` and false of `role` and `clearance`, which are the two
attributes the authorisation model actually consumes. This is the project's
standing lesson 2 — a comment asserting a property is not the property — with the
identity model as its subject.

### Why 0018 cannot be built first

ADR-0018's authorisation formula opens with `cap ∈ OperatorCapabilities`. Today
that set is the hard-coded constant in the table above, so the term is a
tautology and the formula reduces to the agent's manifest alone. The intersection
pattern is real and works twice already — `packageMayUse` for marketplace
packages, `inboundClients` for MCP clients — but both intersect against an
operator term that cannot vary. **0018's confused-deputy protection is sound and
currently rests on a constant.** Giving the operator a real principal is what
makes it mean something.

## Decision

### 1. Every identity attribute carries its provenance

`resolveIdentity()` returns the same flat fields it always has, plus a
`provenance` map naming where each attribute came from, from a closed set:

| Grade | Meaning |
| --- | --- |
| `os` | The operating system said so. Not forgeable from inside CAIRN |
| `vault` | The operator declared it in a file they govern |
| `asserted` | Claimed by whatever supplied it — today, the process environment. **Unverified** |
| `builtin` | A constant in the build. Not a statement about this principal |

Plus `identityAuthenticated`, true only when every attribute an authorisation
decision consumed was graded `os` or `vault`.

> **CORRECTED 2026-09-01, and the correction is worth reading.** That predicate
> answered *"is every attribute better than a claim"* and was named
> *authenticated*. So a node whose operator had written `vault/principal.json` —
> which §3 of this very ADR introduced — reported `identityAuthenticated: true`
> with nothing authenticated anywhere in the product. The behaviour was deliberate
> and tested; the **name** was the overclaim, and it is exactly the kind
> `docs/CLAIMS.md` exists to catch.
>
> A fifth grade `idp` now exists (SSO, v3 B4) and is the only one representing a
> check by a party other than the subject. `identityAuthenticated` requires it.
> The weaker property is still reported, as `identityBasisChecked`, under a name
> that says what it is. Handover §94.

This is deliberately the smallest possible first change: it alters no decision,
refuses nothing new, and cannot break an installation. What it does is make the
distinction **representable**, which is the precondition for every step below.
An unauthenticated attribute that no code can distinguish from an authenticated
one cannot be reasoned about, disclosed, or migrated away from.

### 2. The ladder records what its match rested on — it does not refuse the match

The tempting rule is: refuse to match rules keyed on an unauthenticated
attribute. **It is unsafe, and the direction is the reason.** Because the lowest
matching ceiling wins, a rule that stops matching stops *lowering* — refusing the
match silently raises every ceiling that a role-keyed rule was holding down. That
is a governance feature quietly widening autonomy on upgrade, which is the exact
failure the ladder's own header rejects when it argues against defaulting to
`RECOMMEND`.

So role-keyed rules keep applying, unchanged, and `resolveAutonomy()` reports
`identityBasis` per applied rule. A rule that matched on an `asserted`-graded
attribute is recorded as resting on a claim; one that matched on `os` or `vault` is
recorded as **authenticated**. The decision record carries it, so an auditor
reading a ledger can tell the difference between a ceiling that was enforced and
one that was merely honoured.

Nothing gets weaker and nothing gets stronger. The ledger stops overstating.

> **BUILT 2026-08-24.** `matchesIdentity` returns *what the match rested on* rather
> than a boolean, and every entry in `appliedRules` carries `matchedOn` (the
> attribute) and `identityBasis` (`authenticated` for `os`/`vault`, `asserted`
> otherwise). The decision record carries both, plus a one-word summary.
>
> Four decisions inside it are worth keeping:
>
> - **A wildcard rule names no attribute and gets no basis.** `null`, not
>   `authenticated`. It consulted no identity, so grading it would invent a
>   measurement — the same objection §55.4 raises about a zero nobody computed.
> - **A legacy bare selector that matches BOTH reports the username.** Reporting
>   the weaker of two available pieces of evidence understates it, which is the
>   same defect as overstating, pointed the other way.
> - **The basis tracks the matched attribute, not the whole identity.** A
>   `user:`-keyed match on an `os`-graded username is authenticated even when the
>   role beside it is a claim; grading the identity as a whole would drag good
>   evidence down to the level of an attribute the rule never read.
> - **The summary is the WORST basis among the rules that bound**, never the best
>   and never a majority. One asserted rule in a chain of authenticated ones is the
>   weak link.
>
> `tests/autonomy_basis.test.js`, 21 tests, mutation-tested in six directions —
> including one that makes the ladder start *refusing* on the grade, which fails 9
> tests. Every basis assertion is paired with a proof that the permitted LEVEL is
> unchanged, because §2's whole argument is that recording must not become
> refusing.
>
> **A test-design finding.** The summary test originally recomputed the
> worst-basis rule inline, so a mutation reversing it in the source **passed** — a
> test that reimplements what it checks cannot fail. `summariseIdentityBasis` is
> now exported and used by both the gate and the test: one definition, and the copy
> that would have been believed is gone.

### 3. Role and clearance move from the environment to the vault

`vault/principal.json`, operator-written, in the same trust class as
`protectedTargets.json` and `autonomyPolicy.json` — declared deliberately by the
person who governs the node, rather than inherited from whatever set a variable.
Graded `vault`, not `os`: an operator-declared attribute is still not an
authenticated one, and grading it `os` would relabel the problem rather than fix
it.

This does not close the gap. It narrows the actor set to exactly the set that can
already rewrite the policy, which removes the launcher, the shortcut, the parent
process and the scheduled task — and it puts the attribute in a file that
`check`-style guards and the protected-target register can see, which an
environment variable never was.

`CAIRN_ROLE` and `CAIRN_CLEARANCE` continue to be read for one release, graded
`asserted`, and every decision they influence says so. They are removed in
v3.1. Silent removal would change behaviour on upgrade for anyone relying on
them.

> **BUILT 2026-08-24.** `src/trust/principal.js`, `vault/principal.json`.
> Precedence is vault file → environment → build default, and the three are graded
> `vault` / `asserted` / `builtin` respectively — so a decision record names which
> of the three answered rather than showing one undifferentiated string. The
> build-default case was previously graded `asserted`, which overstated it: nobody
> claimed `operator`, it is a constant.
>
> **The file may not declare a username, an id or a SID.** Those come from the OS,
> and `username` is what the ledger records as `actor`. Accepting a declared one
> would downgrade the only unforgeable attribute to a declared one and hand anyone
> who can write the vault a way to attribute their actions to somebody else. A file
> naming one is **refused, not stripped** — silently ignoring it leaves an operator
> believing an impersonation took effect. `provenance`, `identityAuthenticated` and
> `capabilities` are refused on the same principle: all three are computed.
>
> **Roles are plural on day one** (finding 1). A scalar `role` is accepted and
> lifted so the obvious spelling works. A ladder rule matches ANY held role, which
> is safe under this ladder for a reason worth stating: more roles match more
> rules, and every matching rule can only LOWER the ceiling — so gaining a role can
> never widen what a principal may do. **That stops being true when V2 can grant.**
>
> A role containing a colon is refused, because the selector grammar is
> `role:<name>` and such a role could never be matched by any rule — an unmatchable
> role reads exactly like a governed one. An unrecognised clearance is refused
> rather than falling through `identityEngine.js`'s `|| 2`, which would silently
> make a typo mean INTERNAL.
>
> **A malformed file drops the grade to `asserted` and reports why** on
> `identity.principalState` / `principalReason`. There is no arrangement that makes
> an unreadable principal file *safe* — an unknown role matches fewer restrictive
> rules, and ceilings only lower, so every option leaves less restriction than the
> operator declared. Refusing to start is the one option not taken, for the reason
> `autonomy.js` gives for a malformed ladder.
>
> `tests/principal_declaration.test.js`, 37 tests, mutation-tested in five
> directions.
>
> **A finding from the mutation pass, worth more than the feature.** Two mutations
> initially passed. One was an ineffective mutation; the other revealed that the
> gate computed a `role` value that `createIdentityContext` then discarded, because
> it derives `role` from `roles[0]`. **A line that looked like it decided precedence
> and decided nothing** — §1's pattern in miniature, found only by mutating it and
> watching every test still pass. Removed, so one expression decides. The remaining
> redundant check (`principal.state === DECLARED`) is kept as defence in depth and
> is now *labelled* as redundant rather than silently believed to be doing the work.
>
> **Not shipped: `examples/principal.example.json`.** `check:examples` reads the
> directory and compares every file against `cairn-trust-fabric/cairn@main`, so a
> new example fails the build until the published copy exists. It batches with the
> AL-003 selector migration as one two-repository change.

### 4. The vault acquires an owner, adopted rather than assumed

A vault has no owner today. `OWNER_NAME` in `config/index.js` looks like one and
is not: it is a greeting string, used to address the operator in fleet
notifications, settable to anything, read by nothing that decides.

`vault/principal.json` records the owning principal, bound at first run. An
existing vault has none, and the migration must be **readable** — §43.2's scar is
a duplicate credential migration that would have encrypted and then discarded the
operator's settings. So: an unowned vault is adopted by the first principal to
open it, the adoption is written as a decision record naming the vault as
previously unowned, and the operator is told. Not assumed silently, and not
refused — refusing to open an existing vault on upgrade is a product-breaking
change shipped inside a governance feature.

> **BUILT 2026-08-24, and this paragraph was wrong about the file.**
> `src/trust/vaultOwner.js` writes `vault/owner.json`, **not** `principal.json`.
> Building §3 first showed why, and the correction is worth more than the original
> text: **the two files have opposite authorship.** `principal.json` is written by
> the operator and *refuses a declared username* — one of its load-bearing rules,
> because the username comes from the OS and is what the ledger records as `actor`.
> The owner record is written by CAIRN and is *about* a username. Nesting one
> inside the other would be a rule contradicting itself one level down, and the
> first person to hand-edit the file would have no way to know which halves were
> theirs. One file per author.
>
> Everything else in this section stands. Adoption is idempotent and **never
> overwrites** — not another principal's record, and not a damaged one, because a
> damaged record is evidence and replacing it destroys the only thing that could
> explain what happened. A vault owned by somebody else is **disclosed, not
> refused**, to the console at startup and through `GET /api/trust/vault-owner`,
> and the mismatch is written to the ledger as `VAULT_OPENED_BY_NON_OWNER`.
>
> **Matching prefers the SID and then the name, and the name comparison is
> platform-dependent**: case-insensitive on Windows, exact elsewhere, because that
> is what each platform means by an account name. The failure directions are not
> symmetric — a false MATCH tells the wrong person they own the vault, a false
> MISMATCH merely produces a spurious disclosure — so it is a real branch rather
> than a tidiness one.
>
> **Adoption runs at startup, not inside `resolveIdentity()`.** Identity is cached
> for the process lifetime, so an identity resolved before adoption would carry a
> stale answer for the rest of the run.
>
> **The honest claim is attribution, not access control.** Anyone who can write the
> vault can rewrite the record, so it cannot keep anybody out, and the written file
> says so in its own `_note`. What it buys is that *"this vault belongs to somebody
> else"* becomes a statement the product can make, where before there was nothing
> to compare against.
>
> `tests/vault_owner.test.js`, 20 tests, mutation-tested in five directions.
>
> **A test-design finding, and it is §56.16 recurring.** The platform-comparison
> test originally read `process.platform`, so exactly half the rule ran on any
> given machine — and a mutation making the comparison case-insensitive everywhere
> passed on Windows. `principalsMatch` now takes the platform as an argument, so
> both branches are driven on every host. **A Windows-only assumption, written the
> same week the project recorded that Linux CI exists to catch them.**

### 5. The ledger's `actor` is discriminated, never rewritten

`ledgerStore.js:297` writes `actor` into the hashed body. Every existing record's
actor is inside the chain, so it **cannot be restated** — rewriting it is
indistinguishable from tampering, and the chain is the product.

The migration is therefore by discrimination, not by rewriting. `appendDecision`
already stamps `payload.cairnBuild` with the version and commit that wrote each
record, chain-protected, for exactly this class of question. Records below the V1
version mean "the OS user"; records at or above it mean "the principal, at the
basis stated in the record". This is §29.5's precedent — pre-2026-08-20 records
carry a `ruleCount` that counted rule types nothing enforced, and the answer was
to state what the field means per era rather than to falsify the chain.

<!-- INVARIANT: ADR-0021-5-actor-never-rewritten -->

> **EXTENDED 2026-09-03, under the same rule, after the field was measured.**
> B2's T0 counted the column this section governs and found it holding **17
> distinct values on a desktop with one human** — and, among them, a live defect
> in a shipped artefact: `governanceGate.js` wrote `identity.sid ||
> identity.username`, the SID came from a PATH-resolved `whoami`, and one operator
> was therefore written under their SID from one shell and their username from
> another. 1,455 records against 46, interleaved, both at 2.9.0. **Not an era
> artefact this section already discriminates — one version writing two names.**
>
> The remedy is this section's own method applied twice more, and it rewrites
> nothing:
>
> - **Forward, the identifier is made stable.** `whoami.exe` is resolved
>   absolutely from `%SystemRoot%\System32` so PATH cannot choose the binary, and
>   the chosen name is pinned per machine in `vault/actor-anchor.json`. That file
>   follows §4's rules exactly — written once, never corrected, a disagreement
>   recorded as an alias, a damaged record left in place — and for §4's reason: an
>   anchor that "corrected itself" would commit the two-value defect deliberately.
>   It is CAIRN-authored, so it is its own file rather than a section of
>   `principal.json`, which is the operator's and refuses to name a username.
>
> - **Backward, the meaning is discriminated a second time.** The era says *when*
>   the field was written; it never said *what sort of thing* it names, so a 2.9.0
>   record naming `PATH` read as a principal. `payload.actorSubject` is stamped by
>   the writers going forward — inside the hashed body, like `cairnBuild` — and
>   `src/trust/actorSubject.js` reads it, falling back to inference for older
>   records and **reporting the inference as an inference**. The discriminator is
>   the presence of the stamp rather than a version constant, because a constant
>   would have to name a release that has not shipped.
>
> **A pillar stays in the column, and that is a decision.** Resolving "the
> operator" from a background spend or egress path would return the account the
> server runs as, which is the hub-attribution defect this ADR's §1 row in
> `docs/CLAIMS.md` narrows — the column would look uniform and would be lying. The
> record names what acted; the stamp says what kind of thing that is.
>
> **Nothing historical is repaired, and the reader says so.** A distinct-person
> count over pre-stamp records is reported as an upper bound, in the evidence
> bundle's signed manifest as well as in prose, because two of those actors are
> known to be one operator and no field in those records says so.
> `tests/actor_attribution.test.js`, 39 tests, including the ten-launch stability
> property and a control case proving two principals still yield two actors.

### 6. `seats` is out of scope, and stays guarded

V1 does not enforce seats. `SEATS_ENFORCED` stays `false` and
`tests/licence_copy_honesty.test.js` keeps failing any document that quotes a
per-seat price. Seat enforcement needs a principal to count and an install to
attribute it to; both are downstream of this ADR, and doing it here would produce
a count of OS logins wearing a new name — which is the defect, restated.

> ### SUPERSEDED 2026-09-03 by v3 B2. The paragraph above is left unedited.
>
> **Its condition has been met.** The two things it said were downstream were
> built: B3 gave the install signed ceilings against a resolved principal
> (2026-08-31), and B4 made `resolveIdentity({ sessionId })` return *that person*
> rather than the account the server runs as (2026-09-01). The section is
> superseded rather than rewritten for the reason §5 gives about the ledger — a
> record restated to match a later state stops being a record — and because its
> *reasoning* is still the thing that governs the design.
>
> **What B2 takes from it unchanged.** A seat is a **principal**, not an install:
> the install is already bound by `nodeLock`, and counting it again would be a
> second name for something that works. And the warning holds — a count of OS
> logins wearing a new name is still the failure mode, which is why the roster
> records the **provenance grade** of every seat and reports checked (`idp`) and
> declared (`os` / `vault`) separately. A number that mixes them claims verified
> usage on the strength of assertions.
>
> **What building it found, and this ADR should have predicted.** Measuring
> before designing showed the `actor` column of `decision_ledger` holding
> **17 distinct values on a single-user desktop where the true count is one** —
> pillars, placeholders, and the same human under two identifiers, because
> `governanceGate.js` writes `identity.sid || identity.username` and the SID
> resolves through a `whoami` that fails in some launch environments. §4's
> SID-first matching already knows a username is the weaker key; nothing had
> applied that to a column being written on every decision. **Seats therefore key
> on `identity.id` and reconcile a username-derived key onto an existing
> SID-keyed entry**, or the first principal refused would be the operator, for
> changing shell.
>
> **What is still out of scope, restated so it is not read as lifted.** Seat
> enforcement counts honestly. It does not stop a determined operator, `CLAIMS.md`
> carries copy protection as **Never**, and nothing here may be sold as if it did.
> The process owner is never refused. See `docs/B2-SEATS-PLAN.md`.

## Consequences

**Gained.** The authorisation model can state which of its inputs were verified.
A ledger record stops implying that a ceiling was enforced against a checked
principal when it was honoured against an unchecked claim. ADR-0018's operator
term becomes capable of varying, so its intersection means something. And V2's
RBAC acquires a place to put a role that is not an environment variable — which
is the actual content of "V1 is most of V2".

**Accepted costs.** Two representations of role for one release, and a
`provenance` map that most call sites will ignore. A decision record grows a
field. `vault/principal.json` is another file an operator can get wrong, and it
must fail closed and legibly when malformed — an unparseable principal file must
never silently mean `environment`-graded defaults, which is this project's
recurring defect with a new subject.

**Not solved, and stated rather than discovered later.** Nothing here
authenticates anybody. A `vault`-graded attribute is an operator's declaration
about themselves, and on a single-user desktop the person who can write the file
is the person it describes — so V1 does not make role-keyed policy *enforceable*,
it makes the basis of every such decision **legible**. Authentication arrives
with V3 (SSO); what V1 buys is that the intervening releases do not lie about
which of their inputs were checked. A role-keyed ladder rule remains an honesty
mechanism between an operator and their own node until then, and `docs/CLAIMS.md`
must say so before any of this is described to anyone.

## V2 readiness — four things in the ladder that V1 must not foreclose

`docs/ROADMAP-V3.md` §3 instructs: *read V2 before designing V1 — designing
identity without looking at the ladder that will consume it is how the two end up
disagreeing.* Doing that turned up four, all measured against the running ladder.

**1. A principal holds exactly one role.** `autonomy.js` compares
`rule.identity` against the single string `identity.role`. Real role models are
plural — *developer* and *on-call* at once — and with a scalar an operator has to
invent a composite role per combination, which multiplies the rule set
factorially. `vault/principal.json` (§3) should therefore carry `roles` as an
array from the first version. Introducing the file with a scalar and widening it
later is a migration this project does not need to schedule.

> **BUILT 2026-08-24, with §3** — the file carries `roles` as an array on day one,
> and the ladder matches any held role. See §3's note for why that is safe under a
> ladder whose rules only lower, and why V2 removes that protection.

**2. Usernames and roles share one flat, case-insensitive namespace.** A rule
written for a role matches a *user* of that name, and the reverse:

```
rule AL-ROLE-AUDITOR  { actionClass: execute, identity: "auditor", maxLevel: OBSERVE }

intended: role=auditor          -> OBSERVE   rules=[default,AL-ROLE-AUDITOR]
collision: username=auditor     -> OBSERVE   rules=[default,AL-ROLE-AUDITOR]
case variant: role=AUDITOR      -> OBSERVE   rules=[default,AL-ROLE-AUDITOR]
```

**This is currently safe, and it is safe for a reason that V2 removes.** Because
ceilings only ever lower, a collision can only over-restrict — the user named
`auditor` is capped when nobody meant to cap them, which is an annoyance, not a
breach. The moment RBAC can *grant*, the same collision reverses direction and
becomes a privilege escalation by choosing a username.

> **BUILT 2026-08-24.** `user:alice`, `role:auditor`, `*`, and bare strings
> retained as `IDENTITY_KIND.LEGACY` matching both exactly as before. Three
> details are load-bearing:
>
> - **A colon is a safe separator because a username cannot contain one** on
>   either platform CAIRN runs on — Windows forbids it in account names, and on
>   Linux it is the `/etc/passwd` field separator. A *role* could contain one, and
>   such a rule is rejected with a message naming the fix.
> - **An unknown qualifier is rejected, not treated as a bare name.**
>   `group:admins` read as a bare string matches a principal literally named
>   "group:admins", which is nobody — so the rule reads like a restriction and
>   imposes none. §1's pattern, refused at the parser.
> - **Legacy selectors are reported, not folded into `reason`.** A `deprecated[]`
>   array sits beside the existing `rejected[]`, and `previewAutonomy` lifts it to
>   the top of its answer, because a candidate ladder is previewed exactly once
>   and that is the only moment an operator will act on it. It is kept out of
>   `reason` deliberately: `reason` is copied into every decision record, a legacy
>   selector did exactly what it says, and annotating every append for every
>   operator who has ever written a ladder would be a caveat on decisions that
>   carry none.
>
> `tests/identity_selectors.test.js` — 30 tests, mutation-tested in four
> directions (qualifier ignored, legacy narrowed to username only, unknown
> qualifier accepted as bare, deprecation never recorded).
>
> **What remains is a two-repository step, not a code one.**
> `examples/autonomyPolicy.example.json`'s AL-003 uses a bare identity, and
> `npm run check:examples` hashes that file against `cairn-trust-fabric/cairn@main`.
> Migrating it fails the build until the published copy moves in the same window —
> the same third-repository trap §56.13 found with the website. The example loads
> clean today: four rules, nothing rejected, one deprecation naming AL-003.

**3. The R6 simulator answers a different question from the one V2 asks.**
`previewAutonomy({ candidate, identity })` applies **one** supplied identity to
every replayed invocation, and `invocationsFromLedger()` reads `toolName`,
`capability` and `outcome` from each record while discarding `actor` — which
`rowToBody()` returns on every row. So the honest description of the preview today
is *"what this ladder would have denied had every recorded action been taken by
this principal"*, not *"what it would deny given who did what"*.

That is exactly right for a single-user node and materially wrong for a tenanted
one. It is also cheap to fix and should be fixed **before** V2 rather than during:
the actor is already in the chain, so this is not §55.4's "a number you cannot
compute" — it is a number that can be computed and currently is not.

> **BUILT 2026-08-24, and it was a live defect rather than only a V2 gap.**
> `/api/policy/preview` passes no identity at all, so `identity` was `{}` and every
> identity-keyed rule matched nothing — `wouldDeny: 0`, `caveat: null`, and an
> interpretation offering two innocent explanations, neither of them the reason.
>
> **The asymmetry is what makes it more than a one-line fix.** `actor` is
> `identity.sid || identity.username`, so it answers a `user:` rule completely and a
> `role:` rule not at all. Reading the actor and stopping would have replaced a
> silent zero for every identity rule with a silent zero for every role rule. So
> role-keyed rules are reported `PARTIAL` with a caveat counting how many
> invocations carried no role — the same treatment this module already gives a rule
> keyed to a protected-target class it cannot resolve. The two caveats are kept as
> **separate sentences**, because their remedies differ: supply samples for argument
> values, name a principal for a role.
>
> Absence of a supplied identity now means *replay each recorded actor*; a supplied
> one still means *replay everyone as this principal*, which is a different and
> equally legitimate question. `replayedAs` says which ran.
>
> **The near-miss.** The first version keyed the caveat off `usingSamples`, assuming
> samples always carry a principal. A sample with no identity is exactly as roleless
> as a ledger row, and that version reported a confident zero for a role-keyed ladder
> previewed against samples. Caught by running it, not by the tests — standing
> lesson 1, on the fix for a reporting defect. It now counts roleless invocations
> rather than inferring from the corpus type.
>
> `tests/preview_actor.test.js`, 13 tests, mutation-tested in four directions.

Until an operator supplies identities, the roadmap's claim that the simulator "can
show an operator what a role would deny before it is granted" remains true only for
a uniform hypothetical or a corpus that names roles, and `docs/CLAIMS.md` should not
be extended to say otherwise.

**4. `identity.capabilities` must become a function of role.** It is a build
constant today, identical for every principal, which is why the gate's first check
(`identity.capabilities.includes(capability)`) can never refuse and why ADR-0018's
`cap ∈ OperatorCapabilities` term cannot bind. V2's role→capability mapping is the
same object from the other end. When it lands, `rbac.local` returns to the sold
tiers and must satisfy `tests/entitlements_enforced.test.js`, which fails the
build if a paid-only entitlement has no enforcement site — the guard that removed
it in the first place.

> **BUILT 2026-08-24.** `principal.json` may declare `capabilities`, and the
> effective set is `BUILT_IN` intersected with the declaration — **never
> replacement.** A file that replaced the set would be a privilege-granting
> primitive in a directory the gate does not specially protect. Same shape as the
> ladder's lowest-ceiling-wins rule, and as `packageMayUse` and `inboundClients`,
> both intersect-never-union.
>
> **A flat list, not a per-role map, and that is the V1 answer rather than a
> shortcut.** With one principal per node, "capabilities by role" and
> "capabilities" are the same object; the map only earns its complexity once roles
> are assigned to *other people*, which is V2. Building it now is §30.3 W3's roof
> before the walls.
>
> An unknown capability name is **refused** rather than intersecting to nothing —
> `capabilities: ["exec"]` would otherwise narrow to the empty set while reading
> like a grant of execution. An empty list is refused too: it would refuse every
> tool, which is a node that does not work and reads like a slip.
>
> The gate's first check can now refuse for the first time in its life, so the
> refusal **names the vault file** — an operator who has forgotten what they
> declared would otherwise get a denial with no cause and go looking in the policy
> engine. `tests/capability_narrowing.test.js`, 19 tests, mutation-tested in five
> directions **including "the gate refuses everything"**, which is what standing
> lesson 4's control cases exist to catch.
>
> **What that suite does NOT prove, stated so a green run is not misread.**
> Replacing the intersection with `declaredCaps || BUILT_IN` fails only one
> assertion, and not the subset one: the parser's accepted vocabulary is currently
> identical to the set the build grants, so no name an operator could write would
> be removed by intersecting. The two implementations are indistinguishable today.
> The intersection is defence for when those sets diverge — which ADR-0018's
> narrower scopes will do.
>
> **`rbac.local` is not reinstated**, and the tier boundary below is why: this is
> self-restriction, which `licenseManager.js` already places in every edition.

**The order these imply.** 2 and 4 are cheap now and expensive later, because both
change the meaning of data an operator has already written. 1 is cheap now and
merely tedious later. 3 is independent of V1 and can be done at any time. None of
them requires authentication, which is the point: the ladder can be made
*correctly shaped* for V2 before there is anything to authenticate against.

**2 and 4 are both built; 4 is described below. It had been blocked on §3** — it needs `vault/principal.json` to exist, or
it invents a second home for the same data. When it lands, the file may only
**narrow** the built-in capability set, never widen it: intersect rather than
replace, matching the ladder's monotonic rule and the two existing precedents
(`packageMayUse`, `inboundClients`, both intersect-never-union). A principal file
that could widen would be a privilege-granting primitive sitting in a file the
gate does not specially protect — §43.2's reasoning for refusing to wire
`registerScript` to an HTTP route. It will also be the first time the gate's
capability check can refuse anything, so it needs a control case proving it does
not refuse everything (standing lesson 4).

**And the tier boundary is already decided, in `licenseManager.js`'s own words:**
*"Selling safety as an upsell would contradict the product's entire thesis —
'provably wrong when we are' cannot be a paid add-on. What is gated is scale,
integration breadth and operational convenience."* `core.governance` is in **every**
edition including Community, so a principal narrowing its own capabilities is
free by construction and gating any part of it behind `rbac.local` would be a
regression against that principle. What `rbac.local` can honestly gate is
**multi-principal role assignment** — roles for other people, which only matters
in an organisation. That is scale, it is a real differentiator, and
`tests/entitlements_enforced.test.js` will accept it because something branches on
it.

## Related

- ADR-0018 — composite principal authorisation. Depends on this; its
  `OperatorCapabilities` term is currently a constant.
- ADR-0016 — the fail-closed policy invariant. A malformed principal file takes
  the same posture as an unloadable policy.
- ADR-0012 — one resolved vault path. `vault/principal.json` resolves through it.
- ADR-0006 — honest disclosure over absolute claims. §2 and the "Not solved"
  paragraph are that ADR applied to identity.
- `src/marketplace/packageManifest.js` — `packageMayUse`, the working precedent
  for intersecting against a declared capability set.
- `src/gateway/mcp/inboundClients.js` — the same pattern one hop further out.
