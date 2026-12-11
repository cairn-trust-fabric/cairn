# CAIRN Trust Fabric: Signed Corporate Policy Engine
## Cryptographic Enterprise Governance, Policy Distribution & Compliance Architecture

**Classification:** Enterprise Compliance Architecture Specification  
**Module Reference:** `src/trust/policyManager.js`, `src/trust/governanceGate.js`, `src/trust/ledgerStore.js`  
**Entitlement Gate:** `policy.distribution`  
**Last Reconciled:** 2026-08-14  

---

## 1. Regulatory & Compliance Context

Modern sovereign AI and agentic execution architectures operating in regulated sectors (Defense, Regulated FinTech, Healthcare, Critical Infrastructure) must comply with strict non-repudiation and access control standards:

* **EU AI Act (Article 14 - Human Oversight & Article 15 - Cybersecurity):** Mandates technical controls ensuring AI systems cannot execute actions exceeding organizational authority, with fail-safe boundaries that cannot be overridden by local operators.
* **SOC2 Type II (Trust Services Criteria - CC6.1, CC6.6):** Requires that logical access boundaries and tool execution rules are centrally managed, tamper-evident, and auditable across all client nodes.
* **ISO/IEC 27001:2022 (Control 8.28 - Secure Coding & 8.3 - Information Access Restriction):** Enforces mandatory separation of administrative policy authoring from local user execution.

CAIRN's **Signed Corporate Policy Engine** eliminates the structural flaw of traditional desktop agents—where guardrails are stored in mutable local config files or can be bypassed by a single user clicking "Approve".

---

## 2. Core Architectural Principles

```mermaid
graph TD
    subgraph "Corporate Security Administration"
        Key["<b>Ed25519 Private Key</b><br/>Stored in Corporate HSM / Secure Vault"]
        Draft["<b>Policy Authoring</b><br/>Blocked commands, forbidden paths, mandatory approvals"]
        Sign["<b>signCorporatePolicy()</b><br/>Canonical JSON + Ed25519 Signature"]
        Key --> Sign
        Draft --> Sign
    end

    subgraph "Enterprise Node Distribution (MDM / Intune / GPO)"
        Dist["<b>corporate_policy.json</b><br/>Deployed to %APPDATA%/cairn/vault/"]
        Pub["<b>corporate-policy-public.pem</b><br/>Embedded in enterprise installation"]
    end

    subgraph "CAIRN Client Runtime & Governance Gate"
        Load["<b>loadCorporatePolicy()</b><br/>Signature verification & integrity check"]
        Gate["<b>governanceGate.js</b><br/>Priority 200 Pre-Action Interception"]
        Ledger["<b>ledgerStore.js</b><br/>SHA-256 Tamper-Evident Audit Ledger"]
        Exec["<b>Sandboxed Execution</b><br/>Docker / Windows Sandbox VM"]
    end

    Sign --> Dist
    Dist --> Load
    Pub --> Load
    Load -->|Valid Signature| Gate
    Load -->|Tampering / Mismatch| Lockdown["<b>FAIL-CLOSED LOCKDOWN</b><br/>Immediate execution halt"]
    Gate -->|Allowed| Exec
    Gate -->|Denied| Refusal["<b>REFUSAL</b><br/>Overrides user approval"]
    Gate --> Ledger
```

### Invariant 1: Cryptographic Non-Repudiation (Ed25519)
Policies are digitally signed by corporate security using an Ed25519 asymmetric private key. Client nodes hold only the public key (`corporate-policy-public.pem`). Even local machine administrators cannot forge or alter corporate policy rules without invalidating the cryptographic signature.

### Invariant 2: Deterministic Canonical Serialization
To guarantee identical byte representations regardless of operating system, whitespace formatting, or JSON property ordering, CAIRN enforces `canonicalPolicyJson()`. All keys (excluding `signature`) are sorted lexicographically before hashing and signature verification.

### Invariant 3: Absolute Precedence Over User Approvals
Corporate policy rules are evaluated at **Priority 200** within `governanceGate.js`. If a command matches a corporate blocklist or accesses a restricted directory, the action is **denied immediately**. The user is never prompted with an approval dialog, preventing social engineering and accidental human bypasses.

### Invariant 4: Fail-Closed Lockdown
If `corporate_policy.json` exists on disk but fails signature verification (due to tampering, payload modification, or file corruption), CAIRN enters **strict lockdown mode** (`lockdown: true`), refusing all actions across all tools.

### Invariant 5: Expiry Is Re-Checked, Not Merely Verified Once
`expiresAt` is evaluated on **every** read of the active policy, including reads served from the in-process cache. A policy that expires while an instance is running fails closed on the next authorisation rather than remaining valid for the life of the process.

This is stated as an invariant because it was not true until 2026-08-16. `verifyCorporatePolicy()` checked expiry at verification time, and the verdict was then cached in a module-level variable that nothing in `src/` ever cleared — so expiry was evaluated exactly once per process. A long-running node kept enforcing an expired policy as valid, with no attacker and no tampering involved. See ADR-0016.

### Invariant 6: A Pass Must Be Positively Established
No verdict of `ALLOW` can be produced by the absence of rules. The built-in `PolicyEngine` refuses with `POLICY_EMPTY` when no rules are registered, and compliance requires that every registered rule was evaluated *and* satisfied — not merely that none objected. The governance gate enforces the same condition independently at the choke point.

### Invariant 7: An Empty Signed Policy Is Enforced, Not Refused
A validly signed corporate policy carrying no enforceable rules is honoured, and its rule count (`0`) is recorded in the decision ledger and displayed on the Trust & Audit policy card.

An organisation may legitimately sign a policy that asserts only its identity, an expiry date, or a single isolation flag. The signature establishes intent; emptiness is a fact to report, not a violation to deny. Failing closed here would brick a correct deployment over a deliberate, cryptographically signed choice.

---

## 2a. Policy Provenance in the Decision Ledger

Every governed decision records the ruleset that produced it, inside the hashed
body of the ledger record:

```js
policyContext: {
    engine: 'COMPASS_V2',
    builtinDigest: '<sha256 over rule ids, metadata AND rule source>',
    builtinRuleCount: 5,
    builtinRulesEvaluated: [...],
    builtinRulesPassed: [...],
    corporatePolicy: {
        organization, status, expiresAt, ruleCount,
    },
    verdict: 'PASS' | 'DENY',
}
```

Two details are load-bearing.

**The digest covers rule source, not only rule metadata.** Ids, names, categories and priorities are exactly the fields left untouched by an edit that guts a rule's logic — replacing a predicate with `() => true` changes none of them. A metadata-only digest would certify "unchanged" for a policy stripped of its enforcement.

**It is nested inside `payload`, not added as a new top-level field.** `payload` is already inside the hash, so provenance is chain-protected without a schema migration, and records written before this existed still rehydrate to the exact bytes they were hashed over. Adding a new top-level field would change the hashed body of every historical row and make `verifyChain()` report tampering across the entire existing ledger.

`status` is one of `VALID_ENFORCED`, `INVALID_LOCKDOWN`, `PRESENT_UNENFORCED`, `STANDALONE_DEFAULT`, or `NOT_EVALUATED` — the last used only on the fail-closed path, where refusal happened before any policy verdict existed and reporting a digest would imply a ruleset had been consulted.

---

## 3. Schema & Policy Specification

A signed corporate policy file (`corporate_policy.json`) contains the following JSON structure:

```json
{
  "version": 1,
  "organization": "Enterprise Defense Systems Ltd",
  "issuedAt": "2026-08-14T20:00:00.000Z",
  "expiresAt": "2027-08-14T20:00:00.000Z",
  "rules": {
    "blockedCommands": [
      "Invoke-Mimikatz",
      "nc\\s+-l",
      "format\\s+[A-Z]:",
      "curl\\s+http://"
    ],
    "forbiddenPaths": [
      "C:\\Windows\\System32",
      "C:\\Program Files\\CorporateSecurity",
      "/etc/shadow",
      "/etc/sudoers"
    ],
    "mandatoryApprovals": [
      "write_file",
      "append_file",
      "save_script",
      "execute_command"
    ],
    "allowedPathPrefixes": [
      "C:\\Workspace",
      "D:\\Projects"
    ],
    "enforceDockerIsolation": true,
    "maxDailyCloudSpendUsd": 50.00
  },
  "signature": "MEYCIQ...[Base64 Ed25519 Signature]...=="
}
```

### Policy Rule Fields Reference

| Rule Attribute | Type | Description | Enforcement Point |
| :--- | :--- | :--- | :--- |
| `blockedCommands` | `Array<string>` | Regular expression patterns of prohibited commands. | `governanceGate.js`. Matched against the **resolved execution payload** — inline code arguments plus the contents of any vault script invoked by name — so naming a script and pasting it are treated identically. |
| `forbiddenPaths` | `Array<string>` | Path fragments forbidden from read, write or modification. | `governanceGate.js`. Matched against `args.path`, `targetFile`, `file`, `filePath`, `directory`, `dir`. |
| `mandatoryApprovals`| `Array<string>` | Patterns matched against the tool name. A matching action requires explicit human confirmation. | `governanceGate.js`. The approval is obtained **inside the gate**, so no local whitelist or `approve_always` can satisfy it and the ledger records the verdict a person actually gave. With no channel to ask on — a scheduled task, a daemon, a headless API call — the action is **refused**, not permitted unasked. |
| `allowedPathPrefixes`| `Array<string>` | Permitted workspace roots. When non-empty, a path that cannot be shown to be inside one is denied. | `governanceGate.js`. `..` is resolved before comparison, and case and separator differences do not defeat the prefix. A **relative** path is refused, because the gate cannot establish where it resolves. An empty list is the absence of a rule, not an allowlist permitting nothing. |
| `enforceDockerIsolation`| `boolean` | When true, execution must be containerised. | `governanceGate.js`. Denies **every execute-capability tool except `run_python_sandbox` and `ensure_sandbox_ready`**, including tools that act on the host without running generated code, and including unclassified tools. Broader than "host execution of generated code is forbidden", deliberately: the gate cannot establish that an unlisted tool is isolated. |
| `maxDailyCloudSpendUsd` | `number` | Daily dollar ceiling on cloud spend. | `checkBudget()` in `src/economics/budget.js`, immediately before provider dispatch — a cloud model call is not a tool invocation and never reaches the gate. The binding ceiling is the **lower** of this and the operator's own daily limit, and it applies when the operator has set none. Under a corporate lockdown, cloud egress stops entirely; local execution is never affected. |

> **Corrected 2026-08-20.** This table previously named `enforceDefaultApprovalGate()`,
> `verifier.js` and `sandbox.js` as enforcement points for three of these rules. No such
> function existed, and those files never read the policy: `mandatoryApprovals`,
> `allowedPathPrefixes`, `enforceDockerIsolation` and `maxDailyCloudSpendUsd` were enforced
> by nothing between 2026-08-14 and 2026-08-20, while `countCorporateRules()` counted all
> six into the hash-chained ledger as enforced. All six are enforced as described above, and
> `tests/corporate_policy_enforcement.test.js` fails the build if a rule in the schema
> acquires no enforcement path. See `docs/CLAIMS.md` and `docs/HANDOVER.md` §29.1.

### Rules this build cannot enforce

A signed policy may carry a key this version of CAIRN does not recognise — a fleet
mid-upgrade, one node a release behind. Such a key is **not enforced and not counted**. It
is named in `unenforceableRules` on every decision record and written to the audit log as
`CORPORATE_RULE_UNENFORCEABLE`. A known key holding a value of the wrong shape — a string
where an array belongs — is treated the same way, because nothing at the gate can apply it.

CAIRN does not refuse to run in that situation: version skew across a fleet would become a
total outage. What it does not do any more is report the rule as being in force.

---

## 4. Lifecycle & Runtime Enforcement

```text
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│                                   RUNTIME INTERCEPTION PIPELINE                                  │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

1. **Invocation Entry:** An agent or user initiates a tool execution (`execute_command`, `write_file`, `run_saved_script`).
2. **Identity Resolution:** CAIRN resolves the active OS principal identity (`whoami /user` Windows SID).
3. **Corporate Policy Check:**
   - `loadCorporatePolicy()` checks `%APPDATA%/cairn/vault/corporate_policy.json`.
   - Validates digital signature against `config/corporate-policy-public.pem`.
   - If invalid/corrupt $\rightarrow$ **Fail Closed:** Returns `allowed: false` with audit log `GOVERNANCE_LOCKDOWN`.
4. **Rule Matching:**
   - Iterates `CORPORATE_RULE_ENFORCEMENT` — every rule the schema declares, not a hand-written sequence, so a rule cannot be applied to some invocations and skipped for others depending on where it was added.
   - Evaluates `blockedCommands`, `forbiddenPaths`, `allowedPathPrefixes` and `enforceDockerIsolation`.
   - If any matches $\rightarrow$ Returns `allowed: false` with a reason naming the rule, e.g. `[CORPORATE POLICY] Payload matches corporate blocklist pattern: "..."`.
5. **Mandatory Approval:**
   - Only for an action every check above has permitted. A policy denial is never reachable by approving; this step can only turn an authorisation into a refusal.
   - `mandatoryApprovals` patterns are matched against the tool name; a match pauses for explicit human confirmation before the decision is made, so the ledger records the answer a person gave.
6. **Ledger Recording:**
   - Decision is recorded to `ledgerStore.js` with SHA-256 hash-chaining, storing `actor`, `policy_source: 'corporate_signed'`, and rule match metadata.
7. **Execution / Sandbox Dispatch:**
   - Only actions passing all corporate and local governance checks proceed to execution or sandbox verification.

`maxDailyCloudSpendUsd` sits outside this pipeline by design: a cloud model call is not a
tool invocation and never enters it. It is enforced in `checkBudget()` immediately before
provider dispatch, which is the only boundary the spend crosses.

---

## 5. Enterprise Management & Operational Workflows

### 5.1 Corporate Key Generation (One-Time Setup)
Enterprise security administrators generate an Ed25519 keypair on an air-gapped security workstation:

```javascript
import { generateCorporateKeypair } from './src/trust/policyManager.js';

const { publicKey, privateKey } = generateCorporateKeypair();

// Private key is stored securely in corporate HSM:
// D:\CORP_SECURITY\corporate-policy-private.pem

// Public key is distributed with the CAIRN Enterprise deployment:
// config/corporate-policy-public.pem
```

### 5.2 Signing and Publishing Policies
When updating corporate security guidelines:

```javascript
import fs from 'fs/promises';
import { signCorporatePolicy } from './src/trust/policyManager.js';

const policyPayload = {
    organization: "Global Sovereign Aerospace",
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
    rules: {
        blockedCommands: ["Invoke-Expression", "nc\\s+-l", "certutil\\s+-urlcache"],
        forbiddenPaths: ["C:\\Windows\\System32", "C:\\Keys"],
        enforceDockerIsolation: true,
        maxDailyCloudSpendUsd: 100.00
    }
};

const corporatePrivateKey = await fs.readFile('D:/CORP_SECURITY/corporate-policy-private.pem', 'utf8');
const signedPolicy = signCorporatePolicy(policyPayload, corporatePrivateKey);

await fs.writeFile('corporate_policy.json', JSON.stringify(signedPolicy, null, 2), 'utf8');
```

### 5.3 Automated Endpoint Distribution
The signed `corporate_policy.json` is pushed to client endpoints using standard enterprise configuration management:
* **Microsoft Intune:** Win32 App / PowerShell script deploying to `%APPDATA%\cairn\vault\corporate_policy.json`.
* **Active Directory Group Policy (GPO):** Computer Configuration $\rightarrow$ Preferences $\rightarrow$ Files.
* **Ansible / Puppet:** Targeted configuration task ensuring mode `0644`.

---

## 6. Audit & Evidence Verification

Every enforcement action generates an immutable audit record in the local SQLite decision ledger (`vault/ledger.db`):

```sql
SELECT id, timestamp, actor, decision, outcome, reasoning, payload
FROM decisions
WHERE reasoning LIKE '%[CORPORATE POLICY]%';
```

### Example Audit Record
```json
{
  "id": "dec-1786738920112-984a",
  "timestamp": "2026-08-14T21:46:02.124Z",
  "actor": "S-1-5-21-382948291-1001",
  "decision": "DENY execute_command",
  "outcome": "REJECTED",
  "reasoning": "[CORPORATE POLICY] Payload matches corporate blocklist pattern: \"Invoke-Mimikatz\"",
  "payload": {
    "toolName": "execute_command",
    "capability": "execute",
    "risk": "HIGH",
    "corporatePolicy": "Enterprise Defense Systems Ltd"
  },
  "hash": "8f3b2a...[SHA-256]..."
}
```

---

## 7. Automated Test & Evidence Proof

The Signed Corporate Policy Engine is continuously validated by automated test suites:

* **[tests/corporate_policy.test.js](../tests/corporate_policy.test.js):**
  * `signs and verifies a valid corporate policy payload` (Ed25519 cryptographic round-trip).
  * `detects tampered payload and fails verification` (Single-byte modification detection).
  * `enforces corporate blocked commands and blocks matching execution` (Pre-action blocking in `governanceGate.js`).
  * `tampered corporate policy triggers fail-closed lockdown` (System-wide lockdown on corrupt/modified policy).
* **[tests/governance_gate.test.js](../tests/governance_gate.test.js):**
  * Verifies OS principal attribution (`whoami /user` SID) and Default-Deny rule execution.

**Suite Status:** 65 suites, 954 tests passed (100% green).
