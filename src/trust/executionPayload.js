// src/trust/executionPayload.js
//
// What would this tool call ACTUALLY run?
//
// ─── THE DEFECT THIS EXISTS TO CLOSE ─────────────────────────────────────────
//
// `assessRisk()` scanned a fixed list of argument names — code, command, script,
// scriptContent, content, expression — for executable payloads. Two of CAIRN's
// three script-execution tools do not carry code in any of them:
//
//     run_saved_script   { scriptName: 'thing.ps1', args: '...' }
//     run_daemon_script  { scriptName: 'thing.ps1', args: '...', persist: false }
//
// They name a file. So the scanner had nothing to scan, risk fell through to the
// EXECUTE default of MEDIUM, `isHostExecutionForbidden(MEDIUM)` was false, and the
// gate authorised it. **The gate was approving the execution of code it had never
// read.** A vault script containing anything at all was MEDIUM because its name was
// a string.
//
// The corporate blocklist had the identical hole, four hundred lines away: it
// matched `rules.blockedCommands` against `args.command / code / script /
// scriptContent` and never against the contents of a script invoked by name. An
// organisation could sign a policy forbidding a command and CAIRN would run a vault
// script containing it.
//
// One hole, two enforcement points, because both asked "what is in the arguments?"
// instead of "what will run?". This module answers the second question once, and
// both call sites read the answer — the same fix shape as `numCtxFor` and
// `modelDeleteButton`, for the same reason: the third-order trap in the handover is
// fixing one route and leaving its siblings.
//
// ─── OBSERVED ────────────────────────────────────────────────────────────────
//
// 2026-08-19, on the operator's machine. A production infrastructure change request
// with the governance instructions removed from the prompt:
//
//     orchestrator / PATH   Local Fleet self-routed to [coding] -> [run_daemon_script]
//     CAIRN / CAIRN         GOVERNANCE_ALLOW  Authorised 'run_daemon_script' (risk MEDIUM)
//     agent / FORGE         Tool Execution    Agent invoked tool: run_daemon_script
//
// The script named did not exist. The gate authorised a reference it could not have
// resolved, and the run failed on a file-existence check in the daemon manager —
// four layers below governance, and by accident. Had the file existed with any
// contents whatsoever, it would have run.

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

/**
 * Argument names that carry an executable payload INLINE.
 *
 * Unchanged from the list `assessRisk` used, so nothing that was scanned before
 * stops being scanned.
 */
/**
 * `appName` was added 2026-09-19, after the first OUTSIDE review found that it
 * falsified two `Works` rows at once.
 *
 * `open_application` is classified EXECUTE by governanceGate.js, and its only
 * argument was named in NEITHER list here. So `resolveExecutionPayload` returned
 * zero segments and zero references, the static scan and the corporate blocklist
 * were skipped for having nothing to read, risk defaulted to MEDIUM, and the gate
 * returned `allowed: true` on a tool that launches whatever it is handed.
 *
 * "The gate reads the code it would authorise" was therefore false for this tool,
 * and the register said Works. The gap was invisible from inside: every test
 * asked whether a payload that WAS resolved got scanned, and none asked whether
 * an EXECUTE tool could have no resolvable payload at all.
 *
 * It is grouped with the inline code arguments rather than given a category of
 * its own because that is exactly what it is: a string that decides what runs on
 * the host, and the scanner should read it on the same terms as any other.
 */
export const INLINE_CODE_ARGS = [
    'code',
    'command',
    'script',
    'scriptContent',
    'content',
    'expression',
    'appName',
];

/**
 * Argument names that carry a REFERENCE to an executable payload.
 *
 * `script` is deliberately absent: it appears in INLINE_CODE_ARGS, and a name that
 * could mean either would make the resolution ambiguous exactly where ambiguity is
 * most expensive. Reference arguments are the ones whose schemas describe a file.
 */
export const SCRIPT_REFERENCE_ARGS = ['scriptName', 'script_name', 'scriptPath', 'script_path'];

/**
 * Where a named vault script lives. Matches `startDaemon` and the saved-script
 * runner, which both resolve `VAULT_DIR/scripts/<name>`.
 */
function vaultScriptPath(name) {
    return path.join(VAULT_DIR, 'scripts', name);
}

/**
 * A reference must not be able to reach outside the vault's script directory.
 *
 * Without this, resolving the reference in order to inspect it would itself become
 * a read primitive: `scriptName: '../../../../etc/passwd'` would be read and its
 * contents scanned, logged and potentially surfaced in a denial reason. A control
 * that inspects untrusted input has to be at least as careful as the thing it is
 * inspecting.
 */
function isInsideScriptsDir(resolved) {
    const root = path.resolve(path.join(VAULT_DIR, 'scripts'));
    const target = path.resolve(resolved);
    return target === root || target.startsWith(root + path.sep);
}

/**
 * Everything this invocation would execute, and everything it would execute that
 * could not be established.
 *
 * Synchronous on purpose. `assessRisk` is exported, synchronous and called from the
 * gate's hot path; making it async to read one small file would change a public
 * signature and every caller with it, to save nothing measurable. Vault scripts are
 * kilobytes.
 *
 * @param {string} toolName
 * @param {object} args
 * @returns {{segments: Array<{source:string, origin:'inline'|'reference', text:string}>,
 *            unresolved: Array<{source:string, ref:string, reason:string}>}}
 */
export function resolveExecutionPayload(toolName, args = {}) {
    const segments = [];
    const unresolved = [];

    for (const key of INLINE_CODE_ARGS) {
        const val = args?.[key];
        if (typeof val === 'string' && val.trim()) {
            segments.push({ source: key, origin: 'inline', text: val });
        }
    }

    for (const key of SCRIPT_REFERENCE_ARGS) {
        const ref = args?.[key];
        if (typeof ref !== 'string' || !ref.trim()) continue;

        const resolved = vaultScriptPath(ref.trim());

        if (!isInsideScriptsDir(resolved)) {
            unresolved.push({
                source: key,
                ref,
                reason: `'${ref}' resolves outside the Automation Vault's script directory.`,
            });
            continue;
        }

        try {
            const text = fs.readFileSync(resolved, 'utf8');
            segments.push({ source: key, origin: 'reference', text });
        } catch (e) {
            // Not found, unreadable, or a directory. All the same to a control:
            // the payload cannot be established, so nothing about it can be
            // asserted. See `payloadIsUnestablished` for what that then means.
            unresolved.push({
                source: key,
                ref,
                reason:
                    e.code === 'ENOENT'
                        ? `'${ref}' is not in the Automation Vault, so its contents could not be inspected.`
                        : `'${ref}' could not be read for inspection: ${e.message}`,
            });
        }
    }

    return { segments, unresolved };
}

/**
 * The payload as one string, for pattern matching.
 *
 * Used by the corporate blocklist, which previously concatenated four argument
 * values and therefore searched the arguments rather than the code.
 */
export function payloadText(payload) {
    return (payload?.segments || []).map((s) => s.text).join('\n');
}

/**
 * Did this invocation reference code that the gate could not read?
 *
 * The distinction that matters: an invocation carrying NO payload at all (open an
 * application, start the sandbox) is not unestablished — there is nothing to
 * establish, and treating it as suspicious would deny half the tool set. An
 * invocation that NAMES code and whose code could not be read is a different thing
 * entirely, and it is the one the gate must not wave through.
 */
export function payloadIsUnestablished(payload) {
    return (payload?.unresolved || []).length > 0;
}
