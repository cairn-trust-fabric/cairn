/**
 * src/trust/governanceGate.js
 * ----------------------------
 * The single mandatory pre-action authorisation gate.
 * Fixes assessment finding C-1.
 *
 * WHAT WAS WRONG
 * CAIRN ships a "V2 Enterprise Trust Plane" — TrustEngine, PolicyEngine,
 * IdentityEngine, EOR retrieval and a Decision Ledger — and markets governance,
 * ABAC clearance and decision provenance as core product. Grep across the runtime
 * showed those modules were imported by exactly one place: src/api/reasonerRouter.js,
 * the /api/v2 REST surface. The orchestrator, planner, supervisor and agent runner
 * never called any of them.
 *
 * The practical consequence: for every real user request, no policy was evaluated,
 * no identity was checked and no decision was recorded. The governance layer was
 * real code that governed nothing.
 *
 * WHY THIS IS ONE FUNCTION AT ONE CALL SITE
 * The obvious fix — add policy checks wherever tools are invoked — reproduces the
 * defect that created finding C-4: scattered enforcement acquires gaps, because
 * every new call path has to remember to opt in, and eventually one doesn't.
 *
 * Every tool invocation in CAIRN already funnels through ToolRegistry.executeTool()
 * — native tools, MCP tools, gateway tools and vault scripts alike. So authorisation
 * is inserted there, once. A new tool type cannot bypass governance by forgetting to
 * call it, because it cannot execute without going through that method at all.
 *
 * ORDERING (deliberate, and the reason approval comes second)
 *   1. Identity      — who is asking
 *   2. Risk          — what the action actually does, including scanning code args
 *   3. Policy        — is it permitted at all
 *   4. Ledger        — record the decision, allow or deny
 *   5. Human approval — only for actions policy already permits
 *
 * A policy denial is therefore NOT overridable by the user clicking "approve".
 * Under the old arrangement the human prompt was the only gate, which makes a
 * policy engine decorative: if a click can override it, it is advice, not control.
 *
 * FAIL-CLOSED
 * If this gate throws, the action is denied. An authorisation layer that fails open
 * is worse than none, because it produces confident audit records for actions that
 * were never actually checked.
 */

import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { defaultPolicyEngine } from './policyEngine.js';
// `defaultIdentityEngine` was imported here and never called, from the commit that
// created this file until 2026-08-24. That mattered more than an unused import
// normally would: the header above narrates finding C-1 — "the governance layer
// was real code that governed nothing" — and the IdentityEngine's
// clearance-versus-classification check was STILL in exactly that state, while the
// import made the gate look as though it consulted one.
//
// Removed rather than wired. Wiring it is a real decision with a real blast radius
// — it would make evidence classification able to refuse tool execution — and
// standing lesson 4 forbids adding a control without a test driving a real payload
// through it AND a control case proving it does not refuse everything. That is
// work, not tidying. `docs/CLAIMS.md` records that ABAC clearance filtering is not
// applied at the tool gate, which is now true and visible rather than true and
// contradicted by an import.
import { createIdentityContext, ATTRIBUTE_SOURCE } from './schemas.js';
import { loadPrincipal, PRINCIPAL_STATE } from './principal.js';
import { appendDecision } from './ledgerStore.js';
import { scanCode, isHostExecutionForbidden, requiresIsolation, RISK } from '../security/staticScan.js';
import { logAudit } from '../utils/audit.js';
import { loadCorporatePolicy, summariseCorporateRules } from './policyManager.js';
import { resolveExecutionPayload, payloadText, payloadIsUnestablished } from './executionPayload.js';
import { resolveAffectedTargets, consequenceContext } from './protectedTargets.js';
import { resolveAutonomy, summariseIdentityBasis } from './autonomy.js';
import { inboundScopeRequiredFor } from './agentScopes.js';
import { DENIAL, createDenialLog, primaryDenial } from './denialCodes.js';
import { resolveAgentChain } from './agentChain.js';
import { noteRefusal } from './refusalNote.js';
import { actorForIdentity, subjectForIdentity } from './actorSubject.js';
import { anchorActor } from './actorAnchor.js';
import { findProtectedReference } from './selfProtection.js';

const execFileAsync = promisify(execFile);

/**
 * The `whoami` this must run, resolved WITHOUT consulting PATH.
 *
 * ── THE ONE-LINE CAUSE OF A 1,501-RECORD DEFECT ─────────────────────────────
 *
 * `execFileAsync('whoami', …)` asks the operating system to search PATH, and a
 * shell that puts Git for Windows' `/usr/bin` ahead of System32 supplies a Unix
 * `whoami` that rejects `/user`. The call throws, `sid` stays null, and the
 * ledger records the operator under their username instead of their SID. Both
 * forms are in this install's chain — 1,455 under the SID, 46 under `alex`,
 * interleaved, at the same version — and neither can be corrected, because they
 * are inside the hash.
 *
 * Windows ships `whoami.exe` in System32 and its location is not a matter of
 * opinion. Naming it removes the search, and with it the dependence on which
 * shell happened to launch CAIRN. Verified on the machine that produced the
 * measurement: bare `whoami` fails there today; the absolute path returns the SID.
 *
 * **There is deliberately no fallback to the PATH lookup.** A fallback would
 * reintroduce the exact binary this exists to avoid, on the exact hosts where it
 * is present. If System32 has no `whoami.exe`, the honest outcome is a recorded
 * failure and a username-keyed principal, not a silent second attempt at the
 * wrong program.
 *
 * Pure, exported and platform-parameterised so BOTH branches run on every host —
 * §56.16's rule, after a Windows-only test let half of `principalsMatch` go
 * undriven on Linux CI. `path.win32.join` rather than `path.join` for the same
 * reason: the Windows answer must be computable from a POSIX runner.
 */
export function whoamiCommand(env = process.env, platform = process.platform) {
    if (platform !== 'win32') return 'whoami';
    const root = env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows';
    return path.win32.join(root, 'System32', 'whoami.exe');
}

// Counting moved to policyManager.js, next to the schema it counts. It used to
// live here and count EVERY key in the rules object, including the four nothing
// enforced — so the hashed ledger recorded six enforceable rules for a policy
// under which none were applied. See CORPORATE_POLICY_SCHEMA for the full
// account; the short version is that a count of rules and a count of enforced
// rules must not be allowed to be different numbers reported as one.

// ── Capability model ─────────────────────────────────────────────────────────
// Tools are classified by what they can DO, not by what they are called. A tool
// absent from every list is treated as EXECUTE — the most restrictive class —
// so that adding a tool and forgetting to classify it fails safe rather than
// silently granting the widest privileges. This is the same default-deny
// inversion ADR-0001 applied to the approval gate, applied here to capability.

export const CAPABILITY = { READ: 'read', WRITE: 'write', EXECUTE: 'execute' };

const READ_TOOLS = new Set([
    'get_vault_index',
    'list_scripts',
    'list_skills',
    'get_skill',
    'search_skills',
    'todo_list',
    'read_file',
    'list_directory',
    'get_pc_diagnostics',
    'get_clipboard',
    'calculate',
    'get_datetime',
    'search_memory',
    'search_web',
    'web_extract',
    'browser_extract',
    'browser_screenshot',
    'browser_wait',
    'list_schedules',
    'calendar_query',
    'needs_clarification',
    'get_graph',
    'check_prerequisites',
    'run_strix_audit',
    // Reads a buffer this process already holds. Classed READ deliberately: making
    // it harder to reach than run_daemon_script would leave the agent able to START
    // a script but not to find out what it did, which is the imbalance that let an
    // unobserved run be reported as results.
    'get_daemon_output',
]);

const WRITE_TOOLS = new Set([
    'save_skill',
    'todo_add',
    'todo_complete',
    'todo_remove',
    'set_clipboard',
    'manage_memory',
    'desktop_notify',
    'voice_alert',
    'post_event',
    'write_file',
    'append_file',
    'save_script',
    'todo_update',
    'schedule_task',
    'remove_schedule',
    'calendar_create_event',
    // WRITE, not READ (2026-09-21): it sends a screenshot off the machine. Data
    // leaving is a side effect, whatever the tool's name says it does.
    'desktop_screenshot_analyze',
]);

const EXECUTE_TOOLS = new Set([
    'execute_command',
    'run_saved_script',
    'run_daemon_script',
    'run_python_sandbox',
    'manage_secrets',
    'open_application',
    'browse_and_act',
    // EXECUTE, not READ: it starts a heavyweight background service on the
    // operator's machine. That it improves assurance is not a reason to classify
    // it more leniently — a side effect the operator did not sanction is a side
    // effect whatever its motive.
    'ensure_sandbox_ready',
]);

/**
 * Bridge between the gate's capability model and the marketplace's declaration
 * vocabulary. Kept as an explicit map rather than string munging so that adding a
 * capability on either side forces a deliberate decision about the other.
 */
export const TOOL_CAPABILITY_MAP = {
    [CAPABILITY.READ]: 'tools:invoke',
    [CAPABILITY.WRITE]: 'write:files',
    [CAPABILITY.EXECUTE]: 'exec:host',
};

export function requiredCapability(toolName) {
    if (READ_TOOLS.has(toolName)) return CAPABILITY.READ;
    if (WRITE_TOOLS.has(toolName)) return CAPABILITY.WRITE;
    if (EXECUTE_TOOLS.has(toolName)) return CAPABILITY.EXECUTE;
    return CAPABILITY.EXECUTE; // unclassified ⇒ most restrictive
}

// ── Corporate signed policy enforcement ──────────────────────────────────────
//
// One entry per key in CORPORATE_POLICY_SCHEMA. The schema is declared in
// policyManager.js and this registry is declared here, deliberately in separate
// files authored for separate reasons: a guard that derives its expectations
// from the same structure it is checking cannot fail. tests/corporate_policy_
// enforcement.test.js cross-references the two and additionally requires a
// fixture per rule that demonstrates the rule changing an outcome — so a schema
// key with no enforcement, or an enforcement that does not actually bite, fails
// the build.
//
// An enforcer returns `{ reasons, approvals }`:
//   reasons   — deny outright, stated to the operator and written to the ledger
//   approvals — the action may proceed only with a human's explicit consent

/**
 * Argument names that name a filesystem path.
 *
 * Unchanged from the list `forbiddenPaths` already searched, so nothing that was
 * checked before stops being checked. `scriptName` is deliberately absent: it is
 * confined to the vault script directory by executionPayload.js and is not a
 * free path.
 */
const PATH_ARGS = ['path', 'targetFile', 'file', 'filePath', 'directory', 'dir'];

// Exported for the policy preview (ROADMAP-V3 R6), which has to collect paths
// exactly as the gate does or it previews something the gate would not do. A
// second copy would be a second thing to keep in step.
export function collectPathArguments(args) {
    const found = [];
    for (const key of PATH_ARGS) {
        const value = args?.[key];
        if (typeof value === 'string' && value.trim()) found.push({ key, value: value.trim() });
    }
    return found;
}

/**
 * A path reduced to a form two strings can be compared in.
 *
 * `..` is resolved BEFORE comparison, or `C:\Workspace\..\Windows\System32`
 * would satisfy a `C:\Workspace` prefix by text while pointing outside it. Case
 * is folded because the enforcement has to hold on Windows, where it is the
 * same file either way.
 */
function normalisePathForComparison(p) {
    const slashed = String(p).replace(/\\/g, '/');
    const normalised = path.posix.normalize(slashed);
    return normalised.replace(/\/+$/, '').toLowerCase() || '/';
}

/** Can this path be located at all, without guessing what it is relative to? */
function isEstablishedAbsolutePath(p) {
    return path.posix.isAbsolute(String(p).replace(/\\/g, '/')) || /^[a-zA-Z]:[\\/]/.test(String(p));
}

/**
 * Match a signed policy pattern, reporting a malformed one rather than throwing.
 *
 * An invalid regular expression in a signed policy would otherwise escape to the
 * gate's outer catch and be reported as an internal gate error — a true refusal
 * with a misleading cause. The organisation needs to be told which of its
 * patterns will not compile.
 */
function patternMatches(pattern, text) {
    try {
        return { matched: new RegExp(pattern, 'i').test(text), error: null };
    } catch (e) {
        return { matched: false, error: e.message };
    }
}

/**
 * Execute-capability tools that do NOT place a payload on the host, and are
 * therefore still permitted when an organisation mandates container isolation.
 *
 * `run_python_sandbox` runs through `runInSandbox`, which never falls back to
 * the host — when Docker is unavailable it reports `sandboxed: false` and
 * executes nothing. `ensure_sandbox_ready` starts the container runtime itself;
 * denying it under a policy that requires containers would deny the one remedy
 * for the condition being enforced.
 *
 * EVERY other execute-capability tool is refused, including ones that act on the
 * host without running generated code (`open_application`, `browse_and_act`) and
 * including unclassified tools, which `requiredCapability` already treats as
 * EXECUTE. That is broader than "host execution of generated code is forbidden"
 * as this rule was originally documented, and it is deliberate: the gate cannot
 * establish that an unlisted tool is isolated, and this whole section exists
 * because rules that were declared and not applied were worse than absent. An
 * organisation that does not want that breadth does not set the flag.
 */
const ISOLATION_EXEMPT_TOOLS = new Set(['run_python_sandbox', 'ensure_sandbox_ready']);

export const CORPORATE_RULE_ENFORCEMENT = Object.freeze({
    blockedCommands: {
        at: 'gate',
        // What this rule reads. Declared beside the rule rather than inferred by
        // the caller, so `policySimulator.js` cannot mis-classify a rule as
        // simulable, and a rule added later must state its inputs or fail the
        // structural guard in tests/policy_simulator.test.js.
        reads: ['payload'],
        // ── MATCHED AGAINST THE RESOLVED PAYLOAD ─────────────────────────────
        // This concatenated four ARGUMENT values, so a corporate policy
        // forbidding a command did not catch a vault script containing it:
        // `run_saved_script { scriptName: 'x.ps1' }` presented no text to match
        // at all. An organisation could sign a policy banning a command and CAIRN
        // would run a script that contained it. The identical hole sat in
        // assessRisk three hundred lines away, because both asked what was in the
        // ARGUMENTS rather than what would RUN. They now read the same payload.
        apply: (patterns, { payload }) => {
            const reasons = [];
            const cmdText = payloadText(payload);
            for (const pattern of patterns) {
                if (!pattern) continue;
                const { matched, error } = patternMatches(pattern, cmdText);
                if (error) {
                    reasons.push(
                        `[CORPORATE POLICY] Blocklist pattern "${pattern}" is not a valid regular expression (${error}), ` +
                            `so it could not be applied. The action is refused rather than run unchecked.`,
                    );
                } else if (matched) {
                    reasons.push(
                        `[CORPORATE POLICY] Payload matches corporate blocklist pattern: "${pattern}"`,
                    );
                }
            }
            return { reasons };
        },
    },

    forbiddenPaths: {
        at: 'gate',
        reads: ['args'],
        apply: (forbidden, { args }) => {
            const reasons = [];
            const paths = collectPathArguments(args);
            for (const fragment of forbidden) {
                if (!fragment) continue;
                for (const { value } of paths) {
                    if (value.toLowerCase().includes(String(fragment).toLowerCase())) {
                        reasons.push(
                            `[CORPORATE POLICY] Path matches corporate restricted location: "${fragment}"`,
                        );
                    }
                }
            }
            return { reasons };
        },
    },

    allowedPathPrefixes: {
        at: 'gate',
        reads: ['args'],
        // An allowlist, so the question is not "is this forbidden" but "can this
        // be shown to be permitted". A relative path cannot: the gate does not
        // know what it will be resolved against, and guessing would produce an
        // authorisation for a location nobody established. Same rule the 2.2.4
        // payload work applied to a script that could not be read — an
        // unestablished value is not a safe one.
        apply: (prefixes, { args }) => {
            const reasons = [];
            const declared = prefixes.filter((p) => typeof p === 'string' && p.trim());
            if (declared.length === 0) return { reasons };

            const normalisedPrefixes = declared.map((p) => normalisePathForComparison(p));

            for (const { key, value } of collectPathArguments(args)) {
                if (!isEstablishedAbsolutePath(value)) {
                    reasons.push(
                        `[CORPORATE POLICY] '${key}' is the relative path "${value}". This organisation's signed ` +
                            `policy permits work only under ${declared.join(', ')}, and CAIRN cannot establish where a ` +
                            `relative path resolves, so it is refused rather than assumed to be inside.`,
                    );
                    continue;
                }

                const target = normalisePathForComparison(value);
                const inside = normalisedPrefixes.some(
                    (prefix) =>
                        target === prefix || target.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'),
                );
                if (!inside) {
                    reasons.push(
                        `[CORPORATE POLICY] '${value}' is outside every permitted workspace root ` +
                            `(${declared.join(', ')}).`,
                    );
                }
            }
            return { reasons };
        },
    },

    enforceDockerIsolation: {
        at: 'gate',
        reads: ['toolName', 'capability'],
        apply: (enabled, { toolName, capability, organization }) => {
            if (enabled !== true) return { reasons: [] };
            if (capability !== CAPABILITY.EXECUTE) return { reasons: [] };
            if (ISOLATION_EXEMPT_TOOLS.has(toolName)) return { reasons: [] };
            return {
                reasons: [
                    `[CORPORATE POLICY] ${organization || 'This organisation'} requires container isolation for ` +
                        `execution. '${toolName}' runs on the host, so it is refused. Only containerised execution ` +
                        `(run_python_sandbox) is permitted under this policy.`,
                ],
            };
        },
    },

    mandatoryApprovals: {
        at: 'gate',
        reads: ['toolName'],
        // Returns an approval REQUIREMENT rather than a denial. The gate obtains
        // the approval itself, before it decides — see authorizeAction — so the
        // ledger records the verdict a person actually gave rather than an ALLOW
        // that a later prompt might have overturned.
        apply: (patterns, { toolName }) => {
            const reasons = [];
            const approvals = [];
            for (const pattern of patterns) {
                if (!pattern) continue;
                const { matched, error } = patternMatches(pattern, toolName);
                if (error) {
                    reasons.push(
                        `[CORPORATE POLICY] Mandatory-approval pattern "${pattern}" is not a valid regular ` +
                            `expression (${error}), so it could not be applied. The action is refused rather than ` +
                            `run without the approval the policy requires.`,
                    );
                } else if (matched) {
                    approvals.push(pattern);
                }
            }
            return { reasons, approvals };
        },
    },

    allowedModelBackings: {
        reads: [],
        // Not enforceable here. A pillar assignment is a configuration change, not
        // a tool invocation, so it never reaches this gate. The ceiling is applied
        // in `validateBacking()` at the moment an operator tries to set a backing,
        // which is the only boundary the choice actually crosses.
        at: 'src/fleet/pillarBacking.js',
        apply: null,
    },
    maxInboundEgressDomains: {
        reads: [],
        // Not enforceable here either, and for a sharper reason: the served tool
        // DOES pass through this gate, but by then the destination has already
        // been accepted. The ceiling narrows a client's declared scope before the
        // call is made, in the gateway, so a denied host never becomes a tool call
        // for this gate to judge.
        at: 'src/gateway/mcp/inboundEgress.js',
        apply: null,
    },
    maxDailyCloudSpendUsd: {
        reads: [],
        // Not enforceable here, and saying so explicitly is the point of the
        // field. Cloud model calls never reach this gate; the ceiling is applied
        // in checkBudget(), immediately before provider dispatch, which is the
        // boundary the spend actually crosses.
        at: 'src/economics/budget.js',
        apply: null,
    },
});

/**
 * Evaluate every rule in a verified corporate policy.
 *
 * Iterates the REGISTRY rather than a hand-written sequence of if-blocks, so a
 * rule cannot be enforced for some invocations and skipped for others depending
 * on where in the function someone added it.
 */
/**
 * Which unenforceable rule keys have already been announced to the audit log.
 *
 * Process-scoped, keyed by organisation and rule name. A restart correctly
 * re-announces, because a person reading a fresh trail has not seen it.
 */
const _unenforceableAnnounced = new Set();

export function evaluateCorporateRules(rules, ctx) {
    const reasons = [];
    const approvals = [];

    for (const [key, enforcement] of Object.entries(CORPORATE_RULE_ENFORCEMENT)) {
        if (enforcement.at !== 'gate' || typeof enforcement.apply !== 'function') continue;

        // A value of the wrong shape is reported as unenforceable by
        // summariseCorporateRules and applied by nobody; applying it on a
        // best-effort basis is how a half-understood rule becomes a silent one.
        const value = rules?.[key];
        const carriesARule = Array.isArray(value)
            ? value.length > 0
            : typeof value === 'boolean'
              ? value
              : false;
        if (!carriesARule) continue;

        const outcome = enforcement.apply(value, ctx) || {};
        if (outcome.reasons?.length) reasons.push(...outcome.reasons);
        if (outcome.approvals?.length) approvals.push(...outcome.approvals);
    }

    return { reasons, approvals };
}

// ── Identity resolution ──────────────────────────────────────────────────────

let _identityCache = null;

/**
 * Resolve the acting principal, and say what each part of it rests on.
 *
 * ── WHAT IS FROM THE OS, AND WHAT ONLY LOOKS LIKE IT (ADR-0021) ─────────────
 *
 * This comment used to read: *"Attribution must come from the operating system,
 * not from anything the model can influence."* That is the right principle and it
 * was true of only half the object. `username` and `sid` do come from the OS.
 * `role` and `clearance` come from `CAIRN_ROLE` / `CAIRN_CLEARANCE` — settable by
 * any launcher, and by two lines in `vault/.env`, which `config/index.js` loads
 * into `process.env`. `capabilities` is a constant.
 *
 * That matters because `autonomy.js` matches ladder rules against `role`, and the
 * lowest matching ceiling wins — so declining to claim a role does not lower the
 * ceiling, it RAISES it, by matching no restrictive rule at all.
 *
 * Nothing here refuses anything new. Each attribute is now graded, so a decision
 * that rested on a claim can be told apart from one that rested on a check.
 * Closing the gap is ADR-0021 §3 and §4; being able to see it is this.
 */
export async function resolveIdentity({ sessionId = null } = {}) {
    // ── AN SSO-BOUND SESSION OUTRANKS THE PROCESS OWNER (v3 B4) ─────────────
    //
    // Checked FIRST and never cached. `_identityCache` below holds the identity of
    // whoever started the process, which is correct for a desktop and is exactly
    // what made the headless hub attribute every remote user to the server's OS
    // account (§93.2). A session-bound principal is per-request by construction,
    // so it must not touch that cache in either direction.
    //
    // A caller with no session gets the process owner, unchanged. That is the
    // whole migration: nothing that works today behaves differently.
    if (sessionId) {
        try {
            const { sessionPrincipal } = await import('./ssoSession.js');
            const bound = sessionPrincipal(sessionId);
            if (bound) {
                return createIdentityContext({
                    id: bound.id,
                    username: bound.username,
                    // ── NO MAPPED ROLE MEANS THE BUILD DEFAULT, GRADED AS ONE ──
                    // Passing `[]` here looked right and was not: `createIdentityContext`
                    // substitutes its own default when roles are empty, so an SSO user
                    // with no mapped group silently became "Enterprise Architect" while
                    // a local operator with no principal file gets "operator". An SSO
                    // login must be no more privileged than a local one, so it takes
                    // the SAME build default by the same name.
                    //
                    // Graded BUILTIN below, not ASSERTED and never IDP: the value is a
                    // constant in this build and the identity provider said nothing
                    // about it.
                    roles: bound.role ? [bound.role] : ['operator'],
                    // Clearance and capabilities are not IdP facts. They stay the
                    // node's, and their provenance says so, so a decision record
                    // never implies the provider vouched for them.
                    clearance: process.env.CAIRN_CLEARANCE || 'CONFIDENTIAL',
                    capabilities: [CAPABILITY.READ, CAPABILITY.WRITE, CAPABILITY.EXECUTE],
                    provenance: {
                        ...bound.provenance,
                        // Corrected here rather than in the mapper: the mapper does not
                        // know what the consumer will substitute for an absent role, and
                        // grading a build constant `asserted` would imply somebody
                        // claimed it.
                        role: bound.role ? bound.provenance.role : ATTRIBUTE_SOURCE.BUILTIN,
                    },
                });
            }
        } catch (e) {
            // A broken SSO module must not take authorisation with it. The caller
            // falls through to the process owner, which is a WEAKER identity and
            // therefore the safe direction — and it is graded honestly, so a
            // decision record shows `os`/`vault` rather than claiming `idp`.
            console.warn('[GOVERNANCE] Session identity unavailable:', e.message);
        }
    }

    if (_identityCache) return _identityCache;

    // Whether the OS actually answered, rather than whether a value is present.
    // A fallback constant graded `os` would be the "a number you cannot compute is
    // never zero" defect with attribution as its subject.
    let usernameFromOs = false;
    let username = 'unknown';
    let sid = null;
    try {
        username = os.userInfo().username;
        usernameFromOs = true;
    } catch {
        /* falls through to 'unknown' */
    }

    // ── WHY THIS RECORDS ITS OWN FAILURE (ADR-0021, §57.9) ──────────────────
    //
    // `execFile` resolved `whoami` through PATH, and a process launched from a
    // shell that puts Git for Windows' Unix `whoami` ahead of System32 got a
    // binary that rejects `/user`. The call threw, the catch left `sid = null`,
    // and until 2026-08-24 nothing recorded that anything had happened — a
    // fallback indistinguishable from a result, which is §1's whole pattern.
    //
    // It is not cosmetic on Windows. `vaultOwner.adoptVault` writes whatever was
    // resolved into `vault/owner.json` PERMANENTLY, so a vault adopted in a
    // degraded environment is bound by name alone and the SID-first matching
    // ADR-0021 §4 argues for never applies to it. `vault/owner.json` on the
    // machine this was measured on says `sidLookup: failed`, `boundByNameOnly:
    // true` — the failure was already written down and nobody had read it.
    //
    // **The PATH search is now gone** (`whoamiCommand`, above), which removes the
    // cause that was observed. The class is closed separately, by pinning the
    // answer in `actorAnchor.js` — because a lookup that succeeds nearly always is
    // §102.6's run id wearing attribution's clothes.
    let sidLookup = process.platform === 'win32' ? 'pending' : 'not-applicable';

    if (process.platform === 'win32') {
        const whoami = whoamiCommand();
        try {
            const { stdout } = await execFileAsync(whoami, ['/user', '/fo', 'csv', '/nh'], {
                timeout: 5000,
            });
            const m = stdout.match(/"([^"]+)","(S-[\d-]+)"/);
            if (m) {
                if (!usernameFromOs && m[1]) {
                    username = m[1].includes('\\') ? m[1].split('\\')[1] : m[1];
                    usernameFromOs = true;
                }
                sid = m[2];
                sidLookup = 'resolved';
            } else {
                // It ran and produced something this does not recognise. Distinct
                // from throwing: a different `whoami` answered.
                sidLookup = 'unrecognised-output';
            }
        } catch (e) {
            // The path is named in the failure. `whoami not found on PATH` was the
            // old wording and it is no longer true of this call — PATH is not
            // consulted, so a reader chasing this message must be sent to the
            // place that was actually looked at.
            sidLookup = `failed: ${e.code === 'ENOENT' ? `${whoami} not found` : e.message}`;
        }
    }

    // `id` is the SID when the OS gave one, and otherwise derived from the
    // username — so it can be no better graded than the username it was built from.
    const usernameSource = usernameFromOs ? ATTRIBUTE_SOURCE.OS : ATTRIBUTE_SOURCE.BUILTIN;

    // ── WHERE ROLE AND CLEARANCE COME FROM (ADR-0021 §3) ────────────────────
    //
    // Three sources, and each one is graded differently because they are not
    // equally good. The vault file is the operator's own declaration in the same
    // trust class as the ladder it will be matched against. The environment is
    // whatever launched the process. The default is a constant in the build.
    //
    // The order is precedence, and the grades are the point: an operator reading a
    // decision record can see which of the three answered, rather than seeing one
    // undifferentiated string.
    const principal = loadPrincipal();
    // Belt and braces, and labelled as such: `parsePrincipal` already returns empty
    // roles and a null clearance for anything INVALID, so this check changes no
    // current behaviour — mutating it away fails nothing. It is kept so that a
    // future `invalid()` which preserved partially-read fields could not leak them
    // into a vault-graded attribute. A redundant guard is fine; one silently
    // believed to be doing the work is not.
    const declared = principal.state === PRINCIPAL_STATE.DECLARED;

    // One expression decides, and `role` is NOT computed separately beside it.
    // It was, briefly, and the value was discarded: `createIdentityContext` derives
    // `role` from `roles[0]` so the two can never disagree, which silently made the
    // gate's own precedence expression dead. A line that looks like it decides
    // something and does not is this project's §1 pattern in miniature — found by
    // mutating it and watching every test still pass.
    const envRole = process.env.CAIRN_ROLE || null;
    const vaultRoles = declared && principal.roles.length ? principal.roles : null;
    const roles = vaultRoles || [envRole || 'operator'];
    const roleSource = vaultRoles
        ? ATTRIBUTE_SOURCE.VAULT
        : envRole
          ? ATTRIBUTE_SOURCE.ASSERTED
          : ATTRIBUTE_SOURCE.BUILTIN;

    const vaultClearance = declared ? principal.clearance : null;
    const envClearance = process.env.CAIRN_CLEARANCE || null;
    const clearance = vaultClearance || envClearance || 'CONFIDENTIAL';
    const clearanceSource = vaultClearance
        ? ATTRIBUTE_SOURCE.VAULT
        : envClearance
          ? ATTRIBUTE_SOURCE.ASSERTED
          : ATTRIBUTE_SOURCE.BUILTIN;

    // ── CAPABILITIES: INTERSECT, NEVER REPLACE (ADR-0021 §4) ───────────────
    //
    // The build grants three. A principal file may ask to hold FEWER, and the
    // effective set is the intersection — never the declared list on its own.
    //
    // The difference is the whole safety property. A file that REPLACED the set
    // would be a privilege-granting primitive sitting in a directory the gate does
    // not specially protect: anyone who could write the vault could write
    // themselves a capability the build never granted. Intersection makes the file
    // able only to take away, which is the same shape as the autonomy ladder's
    // lowest-ceiling-wins rule and as `packageMayUse` and `inboundClients`, both of
    // which are intersect-never-union for this reason.
    //
    // This is also the first time this identity's capability set can differ from
    // any other's, which is what makes the gate's first check able to refuse at all
    // — and what lets ADR-0018's `cap ∈ OperatorCapabilities` term stop being a
    // tautology. A per-ROLE mapping is V2, not this: with one principal per node,
    // "capabilities by role" and "capabilities" are the same object, and building
    // the map before roles are assigned to other people is §30.3 W3's roof before
    // the walls.
    const BUILT_IN_CAPABILITIES = [CAPABILITY.READ, CAPABILITY.WRITE, CAPABILITY.EXECUTE];
    const declaredCaps = declared && principal.capabilities ? principal.capabilities : null;
    const capabilities = declaredCaps
        ? BUILT_IN_CAPABILITIES.filter((c) => declaredCaps.includes(c))
        : BUILT_IN_CAPABILITIES;
    const capabilitySource = declaredCaps ? ATTRIBUTE_SOURCE.VAULT : ATTRIBUTE_SOURCE.BUILTIN;

    _identityCache = createIdentityContext({
        id: sid || `usr-${username}`,
        username,
        // Plural from the first version — ADR-0021's V2 readiness finding 1. A
        // principal with no declaration holds exactly the one role it always did,
        // so `roles` is never empty and callers need no special case. `role` is
        // derived from it by `createIdentityContext` rather than passed twice.
        roles,
        clearance,
        capabilities,
        provenance: {
            id: sid ? ATTRIBUTE_SOURCE.OS : usernameSource,
            username: usernameSource,
            role: roleSource,
            clearance: clearanceSource,
            capabilities: capabilitySource,
            projects: ATTRIBUTE_SOURCE.BUILTIN,
        },
    });
    _identityCache.sid = sid;
    // Said plainly rather than left to be inferred from `sid === null`, which
    // cannot distinguish "this platform has no SIDs" from "the lookup broke".
    _identityCache.sidLookup = sidLookup;
    // Why the grade is what it is, in the words the loader used. An INVALID file
    // leaves role and clearance graded `asserted` and says why here, rather than
    // silently reading as though nothing had been declared.
    _identityCache.principalState = principal.state;
    _identityCache.principalReason = principal.reason;

    // ── THE NAME THIS MACHINE USES FOR THIS PERSON, PINNED ─────────────────
    //
    // `sid || username` is not stable across launch environments, and the ledger
    // is the one place where an unstable identifier cannot be corrected later.
    // `anchorActor` returns the name this machine has used since the first time it
    // established this principal, and records any disagreement as an alias rather
    // than promoting it — see `actorAnchor.js` for why a "correction" would be the
    // defect committed on purpose.
    //
    // Here rather than at the ledger write site because every writer needs the
    // same answer, and because identity is cached for the process lifetime, so
    // this costs one file read per run rather than one per decision.
    //
    // It cannot throw, and a failure cannot change who a decision is attributed
    // to: every degraded path returns the observation the old expression would
    // have used, with a state saying which path ran. The try/catch is belt and
    // braces on top of that — an unpinned actor is a weaker record, and a gate
    // that refused to authorise because a JSON file was unreadable would be a
    // denial of service wearing a governance feature.
    try {
        const anchored = anchorActor(_identityCache);
        _identityCache.ledgerActor = anchored.actor;
        _identityCache.actorAnchor = {
            state: anchored.state,
            reason: anchored.reason,
            aliases: anchored.aliases,
        };
    } catch (e) {
        _identityCache.ledgerActor = sid || username;
        _identityCache.actorAnchor = { state: 'UNREADABLE', reason: e.message, aliases: [] };
    }
    return _identityCache;
}

/** Test seam — lets suites drive identities without touching the OS. */
export function __setIdentityForTests(identity) {
    _identityCache = identity ? createIdentityContext(identity) : null;
}

// ── Risk assessment ──────────────────────────────────────────────────────────

// The list of code-bearing argument names now lives in executionPayload.js
// alongside the reference-style names, because scanning one and not the other is
// the defect this pairing exists to prevent.

const RISK_ORDER = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };

/**
 * Assess the risk of an invocation, combining the tool's own capability class
 * with a static scan of the code it would actually run. The scan can only RAISE
 * risk here — consistent with staticScan.js being advisory, it never clears
 * anything.
 *
 * ── WHAT THIS SCANNED BEFORE, AND WHY IT MISSED THE OBVIOUS CASE ────────────
 * It scanned a fixed list of argument NAMES for inline code. `run_saved_script`
 * and `run_daemon_script` take `scriptName` — a file reference — so the loop found
 * nothing, risk stayed at the EXECUTE default of MEDIUM, and the gate authorised
 * the execution of code it had never read. Measured on 2026-08-19: a production
 * change request routed to `run_daemon_script` and the gate answered
 * GOVERNANCE_ALLOW at MEDIUM for a script it could not have inspected.
 *
 * It now assesses the RESOLVED payload — inline arguments plus the contents of any
 * referenced vault script — so a named script is scanned exactly like a pasted one.
 *
 * ── AND AN UNREADABLE PAYLOAD IS NOT A SAFE ONE ─────────────────────────────
 * If a reference cannot be resolved, the gate cannot say what would run. The old
 * behaviour graded that MEDIUM and allowed it; the honest grade for "I do not know
 * what this executes" is not a middling one. It is raised to HIGH, which
 * `isHostExecutionForbidden` already treats as barred from the host — the existing
 * mechanism, reached by an input that was previously invisible to it.
 *
 * This is the same rule the rest of the codebase applies to unknowns: an
 * unestablished value must not be reported as a measured one. Here the cost of
 * getting it wrong is a process, so the unknown fails closed rather than open.
 */
export function assessRisk(toolName, args = {}) {
    const capability = requiredCapability(toolName);
    let risk =
        capability === CAPABILITY.READ ? RISK.NONE : capability === CAPABILITY.WRITE ? RISK.LOW : RISK.MEDIUM;

    const payload = resolveExecutionPayload(toolName, args);

    const scans = [];
    for (const segment of payload.segments) {
        const result = scanCode(
            segment.text,
            /\.ps1|powershell|\$[A-Za-z_]|Get-|Set-|New-Item/i.test(segment.text)
                ? 'powershell'
                : 'javascript',
        );
        scans.push({ arg: segment.source, origin: segment.origin, ...result });
        if (RISK_ORDER[result.risk] > RISK_ORDER[risk]) risk = result.risk;
    }

    // Only for capabilities that actually run something. A WRITE tool naming a
    // file that does not exist yet is ordinary; an EXECUTE tool naming code that
    // does not exist is a request to run the unknown.
    const unestablished = capability === CAPABILITY.EXECUTE && payloadIsUnestablished(payload);
    if (unestablished && RISK_ORDER[RISK.HIGH] > RISK_ORDER[risk]) risk = RISK.HIGH;

    // Everything above this line grades the MECHANISM — what kind of tool this
    // is, and what the code it would run looks like. §29 Phase 2.
    const mechanismRisk = risk;

    // ── AND WHAT WOULD IT AFFECT? ────────────────────────────────────────────
    // The half that was missing. A benign-looking script that reconfigures a
    // production trading cluster graded MEDIUM, because nothing in the two inputs
    // above describes consequence. Targets are declared by the operator in
    // vault/protectedTargets.json and matched literally; the model has no say in
    // what counts as critical, because the model is the thing being governed.
    //
    // An absent register means consequence was NOT ASSESSED, and that is recorded
    // as such. It must never read as "assessed, and found low".
    const { register, matched } = resolveAffectedTargets({
        toolName,
        args,
        payloadText: payloadText(payload),
        paths: collectPathArguments(args),
    });
    const consequence = consequenceContext({ register, matched, capability });
    if (consequence.riskFromConsequence && RISK_ORDER[consequence.riskFromConsequence] > RISK_ORDER[risk]) {
        risk = consequence.riskFromConsequence;
    }

    return { risk, mechanismRisk, capability, scans, payload, unestablished, consequence };
}

// ── The gate ─────────────────────────────────────────────────────────────────

/**
 * Authorise a tool invocation. Called exactly once, from
 * ToolRegistry.executeTool(), before any tool implementation runs.
 *
 * @returns {Promise<{allowed:boolean, reasons:string[], policyIds:string[],
 * decisionId:string|null, risk:string, capability:string,
 * requiresIsolation:boolean, hostExecutionForbidden:boolean}>}
 */
export async function authorizeAction({
    toolName,
    args = {},
    traceId = null,
    broadcastMsg = null,
    // When an action originates from an installed marketplace package, the package
    // name is passed so its DECLARED capabilities are enforced in addition to the
    // user's. Absent, this is a first-party action and only identity/policy apply.
    packageName = null,
    // ── WHO ASKED, WHEN IT WAS NOT THE OPERATOR ─────────────────────────────
    // Set when the call arrived over the inbound MCP gateway — from Claude Code,
    // Cursor or anything else pointed at CAIRN. It carries the client's name and
    // the capabilities the OPERATOR declared for it in the vault, never anything
    // the client sent.
    //
    // Two things follow, and both are the marketplace-package pattern one hop
    // further out. The client's capabilities are enforced IN ADDITION to the
    // operator's, so the effective set is an intersection and an inbound caller
    // can never hold something the operator does not. And the client name is
    // recorded on the decision, because "the operator ran this" and "Claude Code
    // asked CAIRN to run this" are different facts and a ledger that cannot tell
    // them apart is describing something that did not happen.
    client = null,
    // ── THE DELEGATION CHAIN (ADR-0018 §2, v3 B5 T6) ────────────────────────
    // Outermost first: ['claude-code', 'sub-agent'] means claude-code invoked
    // sub-agent. Absent, nothing here narrows the request — which is every call
    // today, and is why this is additive rather than a signature change.
    agentChain = null,
} = {}) {
    const reasons = [];
    // ADR-0018 §4, v3 B5 T3. Parallel to `reasons`, never instead of it: the
    // prose is what a person reads and the code is what a caller matches, and
    // `refuse()` returns the prose so one expression produces both.
    const { denials, refuse } = createDenialLog();

    try {
        if (!toolName || typeof toolName !== 'string') {
            return deny(['Authorisation called without a tool name.'], { toolName, traceId });
        }

        // The turn's session, so a hub serving many browser clients attributes
        // each action to the person who asked for it rather than to the account the
        // server runs as. Falls back to the process owner when there is no session.
        const identity = await resolveIdentity({ sessionId: traceId });
        let { risk, mechanismRisk, capability, scans, payload, unestablished, consequence } = assessRisk(
            toolName,
            args,
        );

        // ── THE AGENT MAY NOT TOUCH WHAT GOVERNS IT (2.10.11) ──────────────────
        //
        // The file tools refuse a resolved path inside the vault; this refuses an
        // invocation that NAMES one, which is the route they cannot see: a shell
        // command writing egress_policy.json. A refusal, not a question — an
        // approval prompt is exactly what a prompt-injected agent asks a tired
        // operator to click. See src/trust/selfProtection.js for what is
        // protected, how it is recognised, and what string recognition cannot do.
        {
            let argText;
            try {
                argText = JSON.stringify(args ?? {});
            } catch {
                argText = String(args);
            }
            const ref = findProtectedReference(`${toolName}\n${argText}\n${payloadText(payload)}`);
            if (ref.hit) {
                reasons.push(
                    refuse(
                        DENIAL.SELF_PROTECTION,
                        `This action names ${ref.what}, part of CAIRN's own vault — the policy, identity, ` +
                            `approvals and records that govern this agent. An agent cannot read or change them.`,
                    ),
                );
            }
        }

        // ── STRUCTURAL ANALYSIS OF POWERSHELL ───────────────────────────────
        // `assessRisk` reads the payload as TEXT, through 25 regular
        // expressions. An adversarial audit on 2026-08-21 showed that eleven of
        // twelve obfuscated payloads graded NONE and were permitted on the host;
        // eight of the twelve were PowerShell.
        //
        // `powershellAst.js` parses the same code with PowerShell's own parser
        // and looks at its SHAPE — dynamic invocation through the call operator,
        // execution primitives reached by member access, command names carrying
        // escape characters. Measured against the audit's own payloads: 8 of 8
        // caught, 0 false positives on ordinary scripts.
        //
        // ── WHY IT IS HERE AND NOT INSIDE assessRisk ────────────────────────
        // `assessRisk` is synchronous and is called from several places; this
        // needs a process. Doing it here keeps that cost on the one path where
        // the answer changes a decision, and leaves `assessRisk` a pure function
        // of its arguments, which is what `policySimulator.js` depends on.
        //
        // ── AND WHY IT IS BOUNDED ───────────────────────────────────────────
        // It costs ~294ms uncached and 0ms cached, on the gate path for every
        // tool call. So it runs only when it can change the outcome: an EXECUTE
        // capability, a payload that looks like PowerShell, and a grade not
        // already at the ceiling. A CRITICAL grade cannot be raised, so paying
        // for the analysis would buy nothing.
        //
        // It can only RAISE. A scan that could not run reports `checked: false`
        // and changes nothing — never a clean result.
        //
        // ── THE TRIGGER IS THE CAPABILITY, NOT A GUESS AT THE LANGUAGE ──────
        // This first read `/\.ps1|powershell|\$[A-Za-z_]|Get-|Set-|New-|Invoke-/`
        // against the payload, and `[Diagnostics.Process]::Start("cmd.exe")`
        // contains none of those — so the single most dangerous payload in the
        // audit was ALLOWED at MEDIUM because the analysis was skipped. A
        // detector gated behind a lexical guess about the code is the same
        // defect the detector exists to fix, one level up.
        //
        // Any EXECUTE payload is analysed instead. Measured: JavaScript, Python
        // and Bash payloads parse as PowerShell without producing a single
        // finding, so the widening costs latency and nothing else — and on the
        // EXECUTE path, ~294ms sits beside sandbox verification measured in tens
        // of seconds.
        //
        // ── BOTH ANALYSERS RUN; NEITHER IS CHOSEN BY GUESSING ───────────────
        // JavaScript reaches the host too — `tools/executor.js:661` runs a saved
        // `.js` script as `execFile('node', [scriptPath])`, unsandboxed — so it
        // needs the same treatment as PowerShell.
        //
        // The obvious design is to detect the language and dispatch. That is the
        // defect this whole mechanism exists to avoid, and it already bit once
        // here: the first PowerShell trigger was a regex over the payload, and
        // `[Diagnostics.Process]::Start("cmd.exe")` matched none of its tokens,
        // so the audit's most dangerous payload was allowed at MEDIUM.
        //
        // So neither is chosen. Both run, and the findings are unioned. Measured
        // in both directions: PowerShell source is unparseable as JavaScript and
        // reports `checked: false`; JavaScript, Python and Bash all parse as
        // PowerShell and produce no findings. Neither analyser invents a finding
        // in the other's language, and the JavaScript one costs 0.03ms because
        // it parses in process.
        let astScan = null;
        let jsScan = null;
        const payloadForAst = payloadText(payload);
        if (capability === CAPABILITY.EXECUTE && risk !== RISK.CRITICAL && payloadForAst) {
            const raise = (result) => {
                if (result?.checked && result.risk && RISK_ORDER[result.risk] > RISK_ORDER[risk]) {
                    risk = result.risk;
                    // The mechanism grade moves with it. What the code IS remains
                    // a property of the mechanism, not of what it would affect —
                    // keeping `mechanismRisk` at its old value would make the
                    // record say consequence raised a grade that structure did.
                    if (RISK_ORDER[result.risk] > RISK_ORDER[mechanismRisk]) mechanismRisk = result.risk;
                }
            };

            try {
                const { scanJavaScriptAst } = await import('../security/javascriptAst.js');
                jsScan = scanJavaScriptAst(payloadForAst);
                raise(jsScan);
            } catch (e) {
                jsScan = { checked: false, reason: `JavaScript analysis failed: ${e.message}`, findings: [] };
            }

            try {
                const { scanPowerShellAst } = await import('../security/powershellAst.js');
                astScan = await scanPowerShellAst(payloadForAst);
                raise(astScan);
            } catch (e) {
                // Never let the analyser's own failure change a verdict. An
                // absent result is recorded as absent below.
                astScan = {
                    checked: false,
                    reason: `structural analysis failed: ${e.message}`,
                    findings: [],
                };
            }
        }

        /** Every structural finding, whichever analyser produced it. */
        const structuralFindings = [...(jsScan?.findings || []), ...(astScan?.findings || [])];

        // ── PACKAGE CAPABILITY ENFORCEMENT ───────────────────────────────────
        // A package may only do what it declared at install time — and, because
        // this runs at the same choke point as everything else, it cannot be
        // evaded by whatever the package's own code attempts. Trust level is
        // irrelevant here: an "official" package that did not declare exec:host
        // is refused exec:host exactly like an unsigned one.
        if (packageName) {
            const { packageMayUse } = await import('../marketplace/packageManifest.js');
            const needed = TOOL_CAPABILITY_MAP[capability];
            const verdict = await packageMayUse(packageName, needed);
            if (!verdict.allowed) {
                reasons.push(
                    refuse(DENIAL.AGENT_UNDECLARED_CAPABILITY, verdict.reason, {
                        principal: `package:${packageName}`,
                    }),
                );
            }
        }

        // ── INBOUND CLIENT CAPABILITY ENFORCEMENT ───────────────────────────
        // The same rule as the block above, for a call that arrived from an
        // external agent rather than from a package. Intersection, never union:
        // this can only ever ADD a refusal, so routing a surface through CAIRN
        // cannot widen what that surface may do.
        //
        // An undeclared client reaches here with an empty capability list and is
        // refused by this check, which is the intended path — absence is not a
        // grant, and there is deliberately no branch that treats "no declaration"
        // as "unrestricted".
        if (client) {
            // ── AND THE SCOPE IT NEEDS IS NEVER `exec:host` (ADR-0018 §3) ────
            //
            // The requirement is translated into the narrower vocabulary here,
            // and `inboundScopeRequiredFor` answers `exec:sandbox` for every
            // execute — there is no input for which it answers `exec:host`. That
            // is what "structurally unavailable, not policy-refusable" means: not
            // a rule that refuses the grant, an absence of any path that makes it.
            //
            // Measured on 2026-09-03, this was open and in use: `cairn-integrate`
            // declared both `cursor` and `claude-code` with `execute`, the gate
            // read it as `exec:host`, and the registry dispatched
            // `execute_command` to the native executor. What stood in the way was
            // an advisory scanner and an approval prompt that `approve_always`
            // silences and that nobody answers in the headless hub.
            const needed = inboundScopeRequiredFor(capability);
            const held = Array.isArray(client.scopes) ? client.scopes : [];

            if (!needed) {
                reasons.push(
                    refuse(
                        DENIAL.AGENT_UNDECLARED_CAPABILITY,
                        `'${toolName}' requires the '${capability}' capability, which has no scope an inbound ` +
                            'agent can hold. An unmapped capability is refused rather than assumed harmless.',
                        { principal: `client:${client.name ?? 'unnamed'}` },
                    ),
                );
            } else if (!held.includes(needed)) {
                // The two remedies are different and the message says which one
                // applies: a client that declared nothing needs a declaration, and
                // a client whose `exec:host` was withheld needs to be told the
                // rule rather than sent to edit a file that will not help.
                const withheldHere =
                    capability === CAPABILITY.EXECUTE &&
                    Array.isArray(client.withheld) &&
                    client.withheld.length > 0;

                // Two codes, because the remedies are opposite: declaring more
                // fixes an undeclared scope and can never fix a withheld one.
                reasons.push(
                    refuse(
                        withheldHere ? DENIAL.AGENT_SCOPE_WITHHELD : DENIAL.AGENT_UNDECLARED_CAPABILITY,
                        `Inbound client '${client.name ?? 'unnamed'}' does not hold the '${needed}' scope required ` +
                            `by '${toolName}'.` +
                            (withheldHere
                                ? ` It declared ${client.withheld.join(', ')}, which is never granted to an agent ` +
                                  'arriving through the MCP gateway (ADR-0018 §3) — declare exec:sandbox instead.'
                                : '') +
                            (client.reason ? ` ${client.reason}` : ''),
                        { principal: `client:${client.name ?? 'unnamed'}` },
                    ),
                );
            }
        }

        // ── THE DELEGATION CHAIN (ADR-0018 §2) ──────────────────────────────
        //
        // Intersected over the WHOLE chain, never just the acting agent: that is
        // what makes clearance monotonically non-increasing and closes the
        // confused deputy, where a privileged party is persuaded to act for an
        // unprivileged one. Depth is compared against the MINIMUM the chain
        // permits, so a permissive leaf cannot undo a restrictive root.
        let chainVerdict = null;
        if (Array.isArray(agentChain) && agentChain.length) {
            // ── `inbound: true`, ALWAYS, AND NOT DERIVED FROM `client` ──────
            //
            // This read `Boolean(client)`, so whether `exec:host` was withheld
            // from a chain depended on whether a DIFFERENT argument had been
            // supplied. No caller reaches the wide vocabulary today — every one
            // passes a client — so nothing was exploitable, and the adversarial
            // review of 2026-09-04 graded it LOW for that reason.
            //
            // It is fixed anyway because of what it does next: the first caller
            // to pass a chain without a client would silently get the vocabulary
            // that includes host execution, and nothing would fail. That is
            // §82's shape in advance — a control whose scope is decided by
            // something unrelated to it.
            //
            // A first-party chain that should hold `exec:host` will need to say
            // so explicitly, which is the direction that fails safe.
            chainVerdict = resolveAgentChain(agentChain, { inbound: true });

            if (!chainVerdict.ok && chainVerdict.denial) {
                reasons.push(
                    refuse(chainVerdict.denial.code, chainVerdict.denial.reason, {
                        principal: chainVerdict.denial.principal,
                    }),
                );
            } else if (chainVerdict.ok && Array.isArray(chainVerdict.scopes)) {
                const needed = inboundScopeRequiredFor(capability);
                if (needed && !chainVerdict.scopes.includes(needed)) {
                    reasons.push(
                        refuse(
                            DENIAL.AGENT_UNDECLARED_CAPABILITY,
                            `The delegation chain ${agentChain.join(' → ')} does not collectively hold the ` +
                                `'${needed}' scope required by '${toolName}'. The intersection is over every ` +
                                'agent in the chain, so a sub-agent holds at most what each agent above it holds.',
                            { principal: `chain:${agentChain.join(' → ')}` },
                        ),
                    );
                }
            }
        }

        // ── CORPORATE SIGNED POLICY EVALUATION ──────────────────────────────
        // Enterprise signed policies take absolute precedence and fail closed.
        const corpPolicy = await loadCorporatePolicy().catch((e) => ({
            lockdown: true,
            reason: `Corporate policy error: ${e.message}`,
        }));

        let corporateRuleSummary = { ruleCount: 0, unenforceable: [] };
        let mandatoryApprovalPatterns = [];

        if (corpPolicy.lockdown) {
            reasons.push(
                refuse(
                    DENIAL.CORPORATE_POLICY,
                    corpPolicy.reason || 'Corporate policy lockdown active — action refused.',
                ),
            );
        } else if (corpPolicy.enforced && corpPolicy.valid && corpPolicy.rules) {
            corporateRuleSummary = summariseCorporateRules(corpPolicy.rules);

            const corporate = evaluateCorporateRules(corpPolicy.rules, {
                toolName,
                args,
                capability,
                payload,
                organization: corpPolicy.organization,
            });
            reasons.push(...corporate.reasons.map((r) => refuse(DENIAL.CORPORATE_POLICY, r)));
            mandatoryApprovalPatterns = corporate.approvals;

            // A signed rule this build cannot apply is stated, not swallowed. It
            // does not deny — see summariseCorporateRules for why — but it must
            // never be invisible, because invisibility is what let four inert
            // rules be counted as enforced for five days.
            //
            // ── ONCE PER POLICY IN THE AUDIT LOG, EVERY TIME IN THE LEDGER ───
            // The per-decision truth belongs in the hashed record, and it is
            // there: `unenforceableRules` is written on every single decision.
            // The audit log is a trail a person reads, and one ordinary turn
            // already writes four entries — repeating the same standing fact on
            // every tool call would bury the events that describe what happened
            // under a condition that has not changed since start-up.
            for (const item of corporateRuleSummary.unenforceable) {
                const seenKey = `${corpPolicy.organization ?? '?'}:${item.key}`;
                if (_unenforceableAnnounced.has(seenKey)) continue;
                _unenforceableAnnounced.add(seenKey);
                logAudit(
                    traceId,
                    'CAIRN',
                    'CORPORATE_RULE_UNENFORCEABLE',
                    item.reason,
                    { toolName, key: item.key, organization: corpPolicy.organization ?? null },
                    'CAIRN',
                );
            }
        }

        // 1. Capability — does this principal hold the capability the tool needs?
        //
        // Until ADR-0021 §4 this check could never refuse: every principal received
        // the same three capabilities from a build constant. Now that a principal
        // file can narrow the set, the refusal names WHERE the narrowing came from
        // — an operator who has forgotten what they declared would otherwise get a
        // denial with no cause, and go looking in the policy engine.
        if (!identity.capabilities.includes(capability)) {
            const narrowedInVault = identity.provenance?.capabilities === ATTRIBUTE_SOURCE.VAULT;
            reasons.push(
                refuse(
                    DENIAL.OPERATOR_CLEARANCE,
                    `Principal '${identity.username}' lacks the '${capability}' capability required by '${toolName}'.` +
                        (narrowedInVault
                            ? ` This principal is narrowed to ${identity.capabilities.join(', ')} by "capabilities" in vault/principal.json.`
                            : ''),
                    { principal: `operator:${identity.username}` },
                ),
            );
        }

        // 2. Policy — evaluated against a context describing the real action.
        const policyResult = defaultPolicyEngine.evaluatePolicyCompliance({
            toolName,
            capability,
            risk,
            cmd: typeof args?.command === 'string' ? args.command : undefined,
            identity: identity.username,
            clearance: identity.clearance,
        });
        if (!policyResult.compliant) reasons.push(...policyResult.violations);

        // An engine with nothing in it is refused here as well as inside the
        // engine, and the duplication is deliberate. The engine's own guard
        // protects every caller; this one states the gate's invariant at the
        // gate, so a future engine that grew a lenient path could not quietly
        // become an authorisation for tool execution.
        if (!policyResult.ruleCount) {
            reasons.push(
                refuse(
                    DENIAL.POLICY_EMPTY,
                    'POLICY_EMPTY: the policy engine holds no rules, so no compliance check was performed. ' +
                        'Tool execution is refused rather than permitted by default.',
                ),
            );
        }

        // 3. Risk ceiling — HIGH/CRITICAL payloads are a hard stop, not a prompt.
        // This is exactly the class the old four-regex filter waved through (C-3).
        //
        // The ceiling applies to EXECUTE tools AND to any tool PERSISTING such a
        // payload. Gating only on execution would leave save_script free to write
        // a destructive script to the vault, which exists for no purpose other
        // than being run later — quite possibly through the daemon or scheduler
        // path rather than an interactive one. Blocking at execution but not at
        // persistence just moves the bypass one step downstream.
        // ── CODE THE GATE COULD NOT READ ────────────────────────────────────
        // Stated as its own reason rather than folded into the static-risk message
        // below. "Static risk HIGH forbids direct host execution — it must be
        // repaired" is false and unactionable for a script that does not exist:
        // there are no findings to repair and no sandbox that would help. The
        // operator needs to be told which reference could not be resolved, and why.
        if (unestablished) {
            for (const u of payload.unresolved) {
                reasons.push(
                    `Cannot authorise '${toolName}': ${u.reason} CAIRN does not permit execution of code it has not been able to inspect.`,
                );
            }
        }

        const hostForbidden = isHostExecutionForbidden(risk);
        const persistsCode = scans.some((s) => isHostExecutionForbidden(s.risk));
        // `!unestablished`, because that case has stated its own reason above and
        // would otherwise be denied twice, the second time with a wrong reason.
        if (!unestablished && hostForbidden && (capability === CAPABILITY.EXECUTE || persistsCode)) {
            // Structural findings are named alongside the textual ones. They are
            // the reason a refusal happens at all for obfuscated code, and an
            // operator shown a bare "risk HIGH" for a script whose text looks
            // innocuous has been told nothing they can act on — the whole point
            // of the analysis is that the danger is not visible in the prose.
            const textual = scans.flatMap((s) => s.findings.map((f) => f.id));
            const structural = structuralFindings.map((f) => f.id);
            const ids = [...textual, ...structural].join(', ');
            const verb = capability === CAPABILITY.EXECUTE ? 'direct host execution' : 'persistence';
            reasons.push(
                `Static risk ${risk} forbids ${verb} of '${toolName}'${ids ? ` (${ids})` : ''}. It must be repaired, or run only in an isolated sandbox.`,
            );
            for (const f of structuralFindings) {
                reasons.push(`Structural analysis: ${f.detail}`);
            }
        }

        // ── 4. AUTONOMY LADDER (§29 Phase 3) ─────────────────────────────────
        //
        // How far is this agent allowed to go, for this action class, against
        // this target class, as this principal? Every one of those three inputs
        // is derived by CAIRN — the capability from the gate's own tool map, the
        // target ids from the operator's protected-target register, the identity
        // from the operating system.
        //
        // `args` is deliberately NOT passed. `resolveAutonomy` has no parameter
        // that model output could arrive in, which is a stronger guarantee than
        // stripping an `autonomyLevel` key would be: a filter has to anticipate
        // every spelling of what it filters, and a level the model can state is a
        // level the model can raise.
        //
        // With no policy declared this returns `enforced: false` and changes
        // nothing. It is recorded either way, so an unconfigured ladder never
        // reads as a granted one.
        const autonomy = resolveAutonomy({
            capability,
            targetIds: (consequence.matched || []).map((t) => t.id),
            identity,
        });
        if (autonomy.enforced && !autonomy.permittedByPolicy) {
            reasons.push(`[AUTONOMY] ${autonomy.reason}`);
        }

        // ── 5. MANDATORY HUMAN APPROVAL, WHERE A SIGNED POLICY DEMANDS ONE ───
        //
        // Last, and only for an action everything above has permitted — the
        // ordering this file has always documented. A policy denial must not be
        // reachable by clicking approve, so nothing here can turn a refusal into
        // an authorisation; it can only turn an authorisation into a refusal.
        //
        // ── WHY IT IS OBTAINED HERE RATHER THAN DOWNSTREAM ──────────────────
        // CAIRN already has an approval prompt, in supervisor.js, and it is not
        // capable of carrying this rule: it consults a local whitelist first, so
        // `approve_always` on a tool permanently satisfies it, and a corporate
        // rule an operator can permanently switch off is not a corporate rule.
        // Asking here also keeps the ledger honest — the record written below is
        // the verdict a person actually gave, rather than an ALLOW that some
        // later prompt might have overturned with nothing recording it.
        //
        // `requestApproval` denies immediately when there is no channel to ask
        // on, so a scheduled task or a headless API call cannot satisfy a
        // mandatory approval by there being nobody present to refuse it.
        //
        // The autonomy ladder joins here rather than prompting separately. An
        // action can be both named by `mandatoryApprovals` and capped at
        // EXECUTE_WITH_APPROVAL, and asking a person twice for one action is how
        // an approval prompt becomes something people click through.
        let mandatoryApproval = null;
        const approvalReasons = [
            ...mandatoryApprovalPatterns.map((p) => `corporate policy pattern "${p}"`),
            ...(autonomy.approvalRequired
                ? [`autonomy ceiling ${autonomy.permittedName} for this ${capability} action`]
                : []),
        ];
        if (reasons.length === 0 && approvalReasons.length > 0) {
            const { requestApproval } = await import('../api/approvals.js');
            const decision = await requestApproval(
                toolName,
                args,
                traceId || 'corporate_policy',
                'CAIRN',
                broadcastMsg,
            );
            mandatoryApproval = {
                patterns: mandatoryApprovalPatterns,
                requiredBy: approvalReasons,
                decision,
                approver: identity.username,
            };
            if (decision === 'deny') {
                reasons.push(
                    `'${toolName}' requires explicit human approval (${approvalReasons.join('; ')}), ` +
                        `and approval was not given.`,
                );
            }
            logAudit(
                traceId,
                'CAIRN',
                decision === 'deny' ? 'CORPORATE_APPROVAL_REFUSED' : 'CORPORATE_APPROVAL_GRANTED',
                `Mandatory approval for '${toolName}' was ${decision === 'deny' ? 'refused' : 'granted'} by ` +
                    `${identity.username}.`,
                { toolName, patterns: mandatoryApprovalPatterns, requiredBy: approvalReasons, decision },
                'CAIRN',
            );
        }

        const allowed = reasons.length === 0;

        // ── WHICH POLICY WAS IN FORCE WHEN THIS WAS DECIDED ─────────────────
        // The ledger recorded WHICH RULES passed, by id, but never what those
        // rules were. A rule silently weakened — `rule: () => true` — leaves
        // every past record looking identical, so the log could not distinguish
        // "pol-sec-02 was satisfied" from "pol-sec-02 had been emptied out".
        // The digest closes that: it names the ruleset, and it covers the rule
        // SOURCE, so an edit to a predicate changes it.
        //
        // Nested inside `payload` rather than added as a new top-level field of
        // the hashed body, following `cairnBuild` in ledgerStore.js and for the
        // same reason. `payload` is already inside the hash, so this is
        // chain-protected with no schema migration — and, critically, rows
        // written before this change still rehydrate to the exact bytes they
        // were hashed over. A new top-level key would change `rowToBody()` for
        // EVERY historical row, and verifyChain() would then report tampering
        // on 623 records nobody had touched. Measured, not assumed.
        const policyContext = {
            engine: 'COMPASS_V2',
            builtinDigest: policyResult.policyDigest,
            builtinRuleCount: policyResult.ruleCount,
            builtinRulesEvaluated: policyResult.rulesEvaluated,
            builtinRulesPassed: policyResult.passed,
            corporatePolicy: corpPolicy.present
                ? {
                      organization: corpPolicy.organization ?? null,
                      status: corpPolicy.lockdown
                          ? 'INVALID_LOCKDOWN'
                          : corpPolicy.valid
                            ? 'VALID_ENFORCED'
                            : 'PRESENT_UNENFORCED',
                      expiresAt: corpPolicy.expiresAt ?? null,
                      // Counted, never used to deny. A validly signed policy
                      // that adds no rules is a choice the organisation made
                      // and signed for — reporting it is right, refusing it
                      // would brick a legitimate deployment.
                      //
                      // This number now counts only rules with an enforcement
                      // path. It previously counted every key in the rules
                      // object, four of which nothing read — so this field, in
                      // the hashed ledger body, asserted enforcement that had
                      // not happened.
                      ruleCount: corporateRuleSummary.ruleCount,
                      // Named, so a reader of the record can see which of the
                      // organisation's signed rules this node did not apply.
                      unenforceableRules: corporateRuleSummary.unenforceable.map((u) => u.key),
                      mandatoryApproval: mandatoryApproval
                          ? {
                                patterns: mandatoryApproval.patterns,
                                decision: mandatoryApproval.decision,
                                approver: mandatoryApproval.approver,
                            }
                          : null,
                  }
                : { status: 'STANDALONE_DEFAULT' },
            // ── WHAT THIS ACTION WOULD AFFECT (§29 Phase 2) ─────────────────
            // Always present, and `assessed` is the load-bearing field. Before
            // this existed, a record carried a risk grade computed entirely from
            // the mechanism, with nothing to say that consequence had never been
            // considered — so an auditor reading MEDIUM had no way to tell a
            // low-consequence action from an unexamined one.
            consequence,
            // Kept beside the final grade so the two are distinguishable in the
            // record. If they differ, the declared target is what raised it.
            mechanismRisk,
            // ── HOW FAR THIS AGENT WAS ALLOWED TO GO (§29 Phase 3) ───────────
            // `enforced` is the load-bearing field, exactly as `assessed` is for
            // consequence. An unconfigured ladder is an absence, never a grant.
            autonomy: {
                enforced: autonomy.enforced,
                policyState: autonomy.policyState,
                required: autonomy.requiredName,
                permitted: autonomy.permittedName,
                appliedRules: autonomy.appliedRules.map((r) => r.id),
                // ── WHAT EACH CEILING RESTED ON (ADR-0021 §2) ────────────────
                // Ids alone cannot answer the question an incident review asks:
                // was this ceiling held down by something checked, or by something
                // the process environment claimed? A rule keyed `user:alice` rests
                // on the OS. The same rule written `role:alice` rests on whatever
                // principal.json or CAIRN_ROLE said. Rendering those identically
                // overstates one of them.
                //
                // `identityBasis` is the WORST basis among the rules that actually
                // bound, not an average and not the best — one asserted rule in a
                // chain of authenticated ones is the weak link, and a summary that
                // hid it would be the thing this field exists to prevent.
                ruleBasis: autonomy.appliedRules.map((r) => ({
                    id: r.id,
                    matchedOn: r.matchedOn ?? null,
                    basis: r.identityBasis ?? null,
                })),
                identityBasis: summariseIdentityBasis(autonomy.appliedRules),
                approvalRequired: autonomy.approvalRequired,
                reason: autonomy.reason,
            },
            verdict: allowed ? 'PASS' : 'DENY',
        };

        // 4. Record EVERY decision — allow and deny alike. A ledger that only
        // records refusals cannot answer "what did this system actually do".
        let decisionId = null;
        try {
            const rec = appendDecision({
                traceId,
                // ── ONE PERSON, ONE NAME ────────────────────────────────────
                // This was `identity.sid || identity.username`, and that
                // expression put one human into the hash chain under two
                // identifiers depending on which shell launched CAIRN. The rule
                // now lives in one place, is pinned per machine, and is applied
                // identically here and in `vaultOwner.js` — the second site,
                // which had the same expression copied into it.
                actor: actorForIdentity(identity),
                decision: `${allowed ? 'ALLOW' : 'DENY'} ${toolName}`,
                outcome: allowed ? 'EXECUTED' : 'REJECTED',
                // States the denominator, not just the numerator. The old string
                // read "N policy check(s) passed", which with an empty engine
                // would have written "0 policy check(s) passed" as the stated
                // justification for permitting the action.
                reasoning: allowed
                    ? `Capability '${capability}' held; ${policyResult.passed.length} of ${policyResult.ruleCount} policy check(s) passed; static risk ${risk}.`
                    : reasons.join(' | '),
                policyIds: allowed
                    ? policyResult.passed
                    : policyResult.violations.length
                      ? policyResult.passed
                      : [],
                payload: {
                    toolName,
                    capability,
                    risk,
                    argKeys: Object.keys(args || {}),
                    findings: scans.flatMap((s) => s.findings.map((f) => f.id)),
                    // ── DID THE STRUCTURAL CHECK RUN, AND WHAT DID IT SEE ───
                    // `checked` is the load-bearing field, as `assessed` is for
                    // consequence and `enforced` is for autonomy. A record with
                    // no structural findings and `checked: false` means the code
                    // was never parsed; one with `checked: true` means it was
                    // parsed and nothing was found. An auditor must be able to
                    // tell those apart, and a bare empty list cannot.
                    // Both analysers are recorded separately. A single merged
                    // `checked` would be ambiguous — PowerShell source is
                    // unparseable as JavaScript, so one of these is routinely
                    // `false` on a perfectly well-analysed invocation, and
                    // collapsing them would report that as "not checked".
                    structural: {
                        javascript: jsScan
                            ? {
                                  checked: jsScan.checked,
                                  reason: jsScan.reason ?? null,
                                  findings: jsScan.findings.map((f) => f.id),
                              }
                            : { checked: false, reason: 'not applicable to this invocation', findings: [] },
                        powershell: astScan
                            ? {
                                  checked: astScan.checked,
                                  reason: astScan.reason ?? null,
                                  findings: astScan.findings.map((f) => f.id),
                              }
                            : { checked: false, reason: 'not applicable to this invocation', findings: [] },
                    },
                    policyContext,
                    // ── WHAT KIND OF THING THE ACTOR IS ─────────────────────
                    // ADR-0021 §5's method applied to a second question. `actor`
                    // holds people, pillars, subsystems and placeholders on one
                    // install, and until this stamp existed nothing could tell
                    // them apart — so every reader that counted the column was
                    // counting a mixture and calling the answer principals.
                    //
                    // Forward-only and inside the hashed body, exactly like
                    // `cairnBuild`. Historical records are read by inference and
                    // are reported as inferred; not one byte of them is touched.
                    //
                    // It carries the username beside the actor deliberately: that
                    // is what lets a reader collapse a SID-keyed record and a
                    // name-keyed record for one human, which is the whole reason
                    // B2's seat roster can key on a principal without refusing the
                    // operator for changing shell.
                    actorSubject: subjectForIdentity(identity),
                    // ── WHO ASKED ───────────────────────────────────────────
                    // `null` for a first-party action, and present with a name
                    // when the call arrived over the inbound MCP gateway. Both
                    // states are written rather than the field being omitted for
                    // local calls: an absent key would leave a reader unable to
                    // tell a local action from a record written before clients
                    // existed. Only the operator-declared name and capabilities
                    // are recorded — nothing the client sent about itself.
                    // ADR-0018 §4: the record says which principal failed, not
                    // only that something did. An incident review asking "what
                    // was this agent refused, and why" cannot answer it from prose.
                    denials,
                    // ADR-0018 §2: the chain goes in the record beside the policy
                    // digest. A ledger that says "agent B did this" without saying
                    // who asked B cannot answer what an incident review asks. §5:
                    // the revocation list's age travels with every decision, and
                    // `revocationKnown: false` is how "nobody knew" is told apart
                    // from "not revoked".
                    agentChain: chainVerdict
                        ? {
                              chain: agentChain,
                              depth: chainVerdict.depth,
                              maxDepth: Number.isFinite(chainVerdict.maxDepth) ? chainVerdict.maxDepth : null,
                              scopes: chainVerdict.scopes ?? [],
                              verified: chainVerdict.verified,
                              revocationKnown: chainVerdict.revocationKnown,
                              revocationAgeMs: chainVerdict.revocationAgeMs,
                              links: chainVerdict.links,
                          }
                        : null,
                    client: client
                        ? {
                              name: client.name ?? null,
                              capabilities: client.capabilities ?? [],
                              // The narrower vocabulary, recorded alongside the
                              // three-value one: `execute` in the line above no
                              // longer distinguishes a container from the host,
                              // and this is the field that does.
                              scopes: client.scopes ?? [],
                              withheld: client.withheld ?? [],
                              transport: client.transport ?? null,
                          }
                        : null,
                },
            });
            decisionId = rec.id;
        } catch (e) {
            // The ledger failing must not silently un-govern the action, but it
            // also must not become a denial-of-service on the whole product.
            // Record the gap loudly and continue with the decision already made.
            console.error('[GOVERNANCE] Ledger write failed:', e.message);
        }

        logAudit(
            traceId,
            'CAIRN',
            `GOVERNANCE_${allowed ? 'ALLOW' : 'DENY'}`,
            allowed ? `Authorised '${toolName}' (risk ${risk}).` : reasons.join(' | '),
            { toolName, capability, risk, decisionId },
            'CAIRN',
        );

        if (!allowed && broadcastMsg) {
            broadcastMsg({
                type: 'log',
                message: `[GOVERNANCE] Denied '${toolName}': ${reasons.join(' | ')}`,
            });
        }

        return {
            allowed,
            reasons,
            // ADR-0018 §4. Every refusal as data, plus the single most specific
            // one for a caller that wants one — ordered so the code a caller sees
            // is the one whose remedy is theirs to apply.
            denials,
            denialCode: primaryDenial(denials)?.code ?? null,
            decisionId,
            risk,
            capability,
            policyIds: policyResult.passed,
            policyContext,
            requiresIsolation: requiresIsolation(risk),
            hostExecutionForbidden: hostForbidden,
        };
    } catch (err) {
        // FAIL CLOSED. An authorisation layer that fails open is worse than none.
        console.error('[GOVERNANCE] Gate error — failing closed:', err);
        return deny([`Governance gate error: ${err.message}`], { toolName, traceId });
    }
}

function deny(reasons, { toolName, traceId }) {
    try {
        logAudit(traceId, 'CAIRN', 'GOVERNANCE_DENY_FAILCLOSED', reasons.join(' | '), { toolName }, 'CAIRN');
    } catch {
        /* logging must never mask the denial */
    }
    return {
        allowed: false,
        reasons,
        // Present so no caller has to branch on absence, and EMPTY rather than
        // invented: this refusal happened before or instead of the checks that
        // produce codes, so naming a principal here would say which one failed
        // when none of them was consulted.
        denials: [],
        denialCode: null,
        decisionId: null,
        risk: RISK.CRITICAL,
        capability: CAPABILITY.EXECUTE,
        policyIds: [],
        // The shape is present so callers never have to branch on its absence,
        // and every field says the same thing: this refusal happened before or
        // instead of policy evaluation, so no policy verdict exists. Reporting a
        // digest here would imply a ruleset had been consulted.
        policyContext: {
            engine: 'COMPASS_V2',
            builtinDigest: null,
            builtinRuleCount: null,
            builtinRulesEvaluated: [],
            builtinRulesPassed: [],
            corporatePolicy: { status: 'NOT_EVALUATED' },
            consequence: {
                registerState: 'NOT_EVALUATED',
                assessed: false,
                matched: [],
                note: 'This refusal happened before the action was assessed, so nothing was evaluated about what it would affect.',
            },
            mechanismRisk: null,
            autonomy: {
                enforced: false,
                policyState: 'NOT_EVALUATED',
                required: null,
                permitted: null,
                appliedRules: [],
                // Present and empty for the same reason as every field above: a
                // caller must never have to branch on whether the shape exists.
                // `null` rather than 'asserted' — no rule bound, so nothing rested
                // on anything, and naming a basis here would invent one.
                ruleBasis: [],
                identityBasis: null,
                approvalRequired: false,
                reason: 'This refusal happened before any autonomy level was resolved.',
            },
            verdict: 'DENY_FAIL_CLOSED',
        },
        requiresIsolation: true,
        hostExecutionForbidden: true,
    };
}

/** Human-readable refusal returned to the model/user in place of tool output. */
export function formatDenial(result, toolName) {
    // ── THE CODE GOES AFTER THE PROSE, NOT BEFORE IT ────────────────────────
    // A refusal opening with an identifier reads as a system error and sends a
    // person looking for a bug. The sentence tells them what happened; the code
    // is what they search for once they know they need to. ADR-0018 §4 asks for
    // the code to exist and to be distinguishable, not to lead.
    const primary = result.denialCode ? primaryDenial(result.denials ?? []) : null;

    // Out of band, because these words are about to be handed to whoever was
    // refused, and anything in the text can be echoed back by a later tool
    // result. Adversarial review 2026-09-04.
    noteRefusal({ source: 'gate', code: result.denialCode ?? null, tool: toolName });

    return (
        `GOVERNANCE BLOCK: '${toolName}' was not authorised.\n` +
        result.reasons.map((r) => `  - ${r}`).join('\n') +
        (primary
            ? `\n\n${primary.code} (${primary.principal})` + (primary.remedy ? `\n  ${primary.remedy}` : '')
            : '') +
        `\n\nThis decision was recorded${result.decisionId ? ` (decision ${result.decisionId})` : ''} and cannot be overridden by approval.`
    );
}
