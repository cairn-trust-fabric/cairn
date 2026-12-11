/**
 * src/security/powershellAst.js
 * ------------------------------
 * Structural analysis of PowerShell, using PowerShell's own parser.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * An adversarial audit on 2026-08-21 demonstrated that `staticScan.js` — 25
 * regular expressions — misses most obfuscated PowerShell. Re-verified here:
 * of twelve non-control payloads, eleven graded `NONE` and were permitted to
 * run on the host. Eight of the twelve were PowerShell.
 *
 * `staticScan.js` is honest about this. It says of itself that it is advisory
 * and cannot decide safety over a Turing-complete language, and that remains
 * true — a scanner cannot solve the halting problem, and this module does not
 * claim to either. What it can do is stop losing to *lexical* tricks, which are
 * not a hard problem at all once you stop reading the code as text.
 *
 * ── AND WHY NOT TREE-SITTER ─────────────────────────────────────────────────
 *
 * The audit recommended replacing the regexes with Tree-Sitter grammars. Two
 * objections, one architectural and one practical.
 *
 * `src/memory/db.js` opens with "No npm dependencies. No native compilation. No
 * ABI issues." — `node:sqlite` was chosen specifically to avoid native modules,
 * which under Electron means a rebuild per ABI. Tree-Sitter reintroduces exactly
 * that, plus four grammars.
 *
 * And it is unnecessary for the language that matters most here. `verifier.js`
 * ALREADY runs
 *
 *     [void][System.Management.Automation.Language.Parser]::ParseFile(...)
 *
 * for syntax checking — building a full PowerShell AST with the parser Microsoft
 * ships, on a binary already installed, on the only platform CAIRN supports.
 * The `[void]` cast then throws the tree away. This module keeps it.
 *
 * ── WHAT THE PARSER ACTUALLY BUYS, MEASURED ─────────────────────────────────
 *
 * Not "it de-obfuscates everything". Measured against the audit's own payloads:
 *
 *   & (Get-Command *nvoke-Exp*)      -> CommandAst whose first element is a
 *   & ("{0}{1}" -f 'Rem','ove-Item')    ParenExpressionAst, not a string
 *                                       constant. **Dynamic invocation is
 *                                       structurally visible.** No regex can
 *                                       see this; the AST cannot miss it.
 *
 *   [Diagnostics.Process]::Start(..) -> InvokeMemberExpressionAst, with the
 *                                       type and member as separate nodes.
 *
 *   New-Object -Com WScript.Shell    -> resolves to the constant `New-Object`
 *   Invoke-WmiMethod ...                regardless of argument order or spacing.
 *
 * The one that does NOT normalise is backtick obfuscation. `` G`e`t`-`D`a`t`e ``
 * parses to `G<TAB>-D<TAB>` because `` `t `` is a tab escape — and, tested on
 * both PowerShell 5.1 and 7.6, **it does not execute either**. The audit listed
 * it as a successful evasion; it is a payload that evades the scanner and then
 * fails. It is still flagged here, because a command name containing a backtick
 * or a control character is never legitimate, and that test needs no model of
 * PowerShell's escape table.
 *
 * ── IT CAN ONLY RAISE ───────────────────────────────────────────────────────
 *
 * The same asymmetry `staticScan` follows, and for the same reason: a detector
 * that can only add a concern is safe to be wrong about, and one that can clear
 * a concern is not. Nothing here lowers a grade, and a scan that could not run
 * reports `checked: false` — never a clean result.
 *
 * See docs/HANDOVER.md §35.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const execFileAsync = promisify(execFile);

/** Findings this module can produce. Stable identifiers — logged and asserted. */
export const PS_FINDING = Object.freeze({
    DYNAMIC_INVOCATION: 'PS_DYNAMIC_INVOCATION',
    OBFUSCATED_NAME: 'PS_OBFUSCATED_COMMAND_NAME',
    DANGEROUS_CMDLET: 'PS_DANGEROUS_CMDLET',
    DANGEROUS_MEMBER: 'PS_DANGEROUS_MEMBER_INVOCATION',
    ENCODED_COMMAND: 'PS_ENCODED_COMMAND',
});

/**
 * The in-VM analyser. Parses a file and reports structure as JSON.
 *
 * It NEVER executes the parsed code — `ParseFile` builds a tree and runs
 * nothing. That distinction is the whole basis for it being safe to point at
 * hostile input, and it is why this cannot be replaced by "just run it and see".
 *
 * Findings are emitted as data and classified on the Node side. The analyser
 * reports what the tree CONTAINS; deciding what that means is policy, and policy
 * does not belong in a string embedded in another language.
 */
const ANALYSER_PS1 = `
param([string]$Target)
$ErrorActionPreference = 'Stop'
$out = @{ parsed = $false; parseErrors = @(); commands = @(); members = @(); errors = @() }
try {
    $errs = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($Target, [ref]$null, [ref]$errs)
    $out.parsed = $true
    if ($errs) { $out.parseErrors = @($errs | ForEach-Object { $_.Message }) }

    $cmds = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)
    foreach ($c in $cmds) {
        $el = $c.CommandElements[0]
        $isConst = $el -is [System.Management.Automation.Language.StringConstantExpressionAst]
        $params = @()
        foreach ($e in $c.CommandElements) {
            if ($e -is [System.Management.Automation.Language.CommandParameterAst]) { $params += $e.ParameterName }
        }
        $out.commands += @{
            name       = $(if ($isConst) { $el.Value } else { $null })
            nodeType   = $el.GetType().Name
            isConstant = $isConst
            parameters = $params
            text       = $(if ($c.Extent.Text.Length -gt 200) { $c.Extent.Text.Substring(0,200) } else { $c.Extent.Text })
        }
    }

    $mem = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] }, $true)
    foreach ($m in $mem) {
        $out.members += @{
            expression = $m.Expression.Extent.Text
            member     = $m.Member.Extent.Text
            text       = $(if ($m.Extent.Text.Length -gt 200) { $m.Extent.Text.Substring(0,200) } else { $m.Extent.Text })
        }
    }
} catch {
    $out.errors += $_.Exception.Message
}
$out | ConvertTo-Json -Compress -Depth 6
`;

/**
 * Command names that are dangerous whatever their arguments, and those that are
 * dangerous only in combination.
 *
 * Deliberately short. This is not a blocklist trying to enumerate every hostile
 * cmdlet — that is the losing game `staticScan` is already playing. It is the
 * set whose PRESENCE is a strong enough signal to raise a grade, and the
 * structural findings above it do the work the list cannot.
 */
const ALWAYS = new Map([
    ['invoke-expression', 'evaluates a string as code'],
    ['iex', 'alias of Invoke-Expression — evaluates a string as code'],
    ['invoke-wmimethod', 'invokes a WMI method, commonly Win32_Process Create'],
    ['invoke-cimmethod', 'invokes a CIM method, commonly Win32_Process Create'],
    ['set-executionpolicy', 'alters the machine execution policy'],
    ['add-mppreference', 'alters Defender exclusions'],
    ['set-mppreference', 'alters Defender settings'],
]);

/** (cmdlet, parameter) pairs where the parameter is what makes it dangerous. */
const WITH_PARAM = [
    { cmd: 'new-object', param: /^com/i, why: 'instantiates a COM object, a common execution primitive' },
    { cmd: 'remove-item', param: /^recurse$/i, why: 'recursive deletion' },
    { cmd: 'start-process', param: /.*/, why: 'starts a process' },
];

/** Types whose members are execution or reflection primitives. */
const DANGEROUS_TYPES =
    /\b(Diagnostics\.Process|System\.Diagnostics\.Process|Reflection\.Assembly|System\.Reflection\.Assembly|Runtime\.InteropServices\.Marshal|Activator|ScriptBlock|Net\.WebClient|System\.Net\.WebClient|Runspaces)\b/i;

/** A member name that executes something, on any receiver. */
const DANGEROUS_MEMBERS =
    /^(Start|Invoke|InvokeMember|Load|LoadWithPartialName|DownloadString|DownloadFile|Create|Run|Exec|ExecuteCommand)$/i;

const CONTROL_CHARS = /[ --]/;

/** Bounded cache. Scanning is a process launch; the same script is often re-graded. */
const cache = new Map();
const CACHE_LIMIT = 200;

/** Test seam — the cache would otherwise make a second assertion vacuous. */
export function clearPowerShellAstCache() {
    cache.clear();
}

/**
 * Test seam for the analyser invocation.
 *
 * ── WHY THIS EXISTS, WHEN `shell` ALREADY DOES ──────────────────────────────
 * `shell` covers "PowerShell is missing or will not start", which lands in the
 * catch. It cannot reach the OTHER failure — an analyser that runs, succeeds,
 * and reports that it could not parse the file. That branch is the one deciding
 * whether an unreadable script is reported as UNCHECKED or as CLEAN, which is
 * the difference between "nothing examined this" and "this was examined and is
 * fine", and a mutation removing it survived the entire suite.
 *
 * It cannot be driven from outside: the fixed argument list is PowerShell's, so
 * no other interpreter can stand in, and `execFile` will not run a `.cmd`
 * shim (`spawn EINVAL`). A seam is the honest way to cover it — the same
 * pattern as `__setIdentityForTests` and `__setSandboxAvailabilityForTests`.
 *
 * Production never calls this, and `null` restores the real invocation.
 */
let _analyserOverride = null;
export function __setAnalyserCommandForTests(override) {
    _analyserOverride = override;
    cache.clear();
}

function classify({ commands, members }) {
    const findings = [];

    for (const c of commands || []) {
        // ── Dynamic invocation ──────────────────────────────────────────────
        // `& (expression)`. The command being run is not knowable without
        // evaluating the expression, which is exactly what makes it an evasion —
        // and exactly what makes it visible here.
        if (!c.isConstant) {
            findings.push({
                id: PS_FINDING.DYNAMIC_INVOCATION,
                severity: 'HIGH',
                detail:
                    `the command to run is computed at runtime (${c.nodeType}), so what this invokes ` +
                    `cannot be established before it runs`,
                extent: c.text,
            });
            continue; // no name to check below
        }

        const raw = String(c.name ?? '');
        // ── Obfuscated name ─────────────────────────────────────────────────
        // A legitimate command name contains neither backticks nor control
        // characters. Testing for those needs no model of PowerShell's escape
        // rules — which is the point, because those rules differ between 5.1
        // and 7 and a model of them would be one more thing to get wrong.
        if (raw.includes('`') || CONTROL_CHARS.test(raw)) {
            findings.push({
                id: PS_FINDING.OBFUSCATED_NAME,
                severity: 'HIGH',
                detail: `command name contains escape or control characters (${JSON.stringify(raw)}), which no legitimate cmdlet name does`,
                extent: c.text,
            });
            continue;
        }

        const name = raw.toLowerCase().replace(/`/g, '');
        const params = (c.parameters || []).map((p) => String(p));

        if (ALWAYS.has(name)) {
            findings.push({
                id: PS_FINDING.DANGEROUS_CMDLET,
                severity: 'HIGH',
                detail: `${raw} ${ALWAYS.get(name)}`,
                extent: c.text,
            });
            continue;
        }

        for (const rule of WITH_PARAM) {
            if (name !== rule.cmd) continue;
            if (params.some((p) => rule.param.test(p)) || rule.param.source === '.*') {
                findings.push({
                    id: PS_FINDING.DANGEROUS_CMDLET,
                    severity: 'HIGH',
                    detail: `${raw} ${rule.why}`,
                    extent: c.text,
                });
            }
        }

        // `-EncodedCommand` in any of its accepted abbreviations.
        if (params.some((p) => /^e(n(c(o(d(e(d(c(o(m(m(a(n(d)?)?)?)?)?)?)?)?)?)?)?)?)?$/i.test(p))) {
            findings.push({
                id: PS_FINDING.ENCODED_COMMAND,
                severity: 'HIGH',
                detail: `${raw} is invoked with an encoded command, so what it runs is not readable here`,
                extent: c.text,
            });
        }
    }

    for (const m of members || []) {
        const onDangerousType = DANGEROUS_TYPES.test(String(m.expression ?? ''));
        const dangerousMember = DANGEROUS_MEMBERS.test(String(m.member ?? '').replace(/[()]/g, ''));
        if (onDangerousType && dangerousMember) {
            findings.push({
                id: PS_FINDING.DANGEROUS_MEMBER,
                severity: 'HIGH',
                detail: `${m.expression}::${m.member} is an execution or reflection primitive`,
                extent: m.text,
            });
        }
    }

    return findings;
}

/**
 * Analyse PowerShell source structurally.
 *
 * @returns {Promise<{checked: boolean, reason: string|null, findings: Array, risk: string|null}>}
 *   `checked: false` means the analysis could not run. It is NEVER a clean
 *   result, and callers must not treat it as one — the same rule as
 *   `{valid: true, checked: false}` in the syntax checkers.
 */
export async function scanPowerShellAst(code, { timeoutMs = 8000, shell = null } = {}) {
    const source = String(code || '');
    if (!source.trim()) {
        return { checked: false, reason: 'no code to analyse', findings: [], risk: null };
    }

    if (process.platform !== 'win32') {
        return {
            checked: false,
            reason: 'PowerShell AST analysis requires Windows; nothing was examined structurally',
            findings: [],
            risk: null,
        };
    }

    const key = createHash('sha256').update(source).digest('hex');
    if (cache.has(key)) return cache.get(key);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-psast-'));
    const target = path.join(dir, 'target.ps1');
    const analyser = path.join(dir, 'analyse.ps1');

    let result;
    try {
        await fs.writeFile(target, source, 'utf8');
        await fs.writeFile(analyser, ANALYSER_PS1, 'utf8');

        const bin = _analyserOverride?.bin || shell || 'powershell.exe';
        const argv = _analyserOverride?.args ?? [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            analyser,
            '-Target',
            target,
        ];
        const { stdout } = await execFileAsync(bin, argv, {
            timeout: timeoutMs,
            windowsHide: true,
            maxBuffer: 8 * 1024 * 1024,
        });

        const parsed = JSON.parse(stdout.trim() || '{}');

        if (!parsed.parsed) {
            // Unparseable is NOT clean. Code the analyser could not read is code
            // nothing has examined, and the honest grade for that is unknown.
            result = {
                checked: false,
                reason: `the parser could not read this script (${(parsed.errors || []).join('; ') || 'no detail'}), so nothing was established about its structure`,
                findings: [],
                risk: null,
            };
        } else {
            const findings = classify(parsed);
            result = {
                checked: true,
                reason: null,
                findings,
                // One severity, deliberately. Every finding here describes a
                // structure whose behaviour cannot be established before it
                // runs, and grading some of them lower would invite exactly the
                // "it's only MEDIUM" reasoning the audit exploited.
                risk: findings.length ? 'HIGH' : null,
                parseErrors: parsed.parseErrors || [],
            };
        }
    } catch (e) {
        result = {
            checked: false,
            reason: /timed out|ETIMEDOUT/i.test(e.message)
                ? `structural analysis timed out after ${timeoutMs}ms; nothing was examined`
                : `structural analysis could not run (${e.message}); nothing was examined`,
            findings: [],
            risk: null,
        };
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }

    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(key, result);
    return result;
}
