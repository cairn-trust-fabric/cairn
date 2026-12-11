/**
 * src/security/staticScan.js
 * ---------------------------
 * Advisory static risk scanner for generated and stored code.
 * Addresses assessment finding C-3.
 *
 * WHAT WAS WRONG
 * `runStrixAudit()` in src/forge/verifier.js was four regexes, marketed as an
 * "Adversarial Security Audit" and used as a BLOCKING gate before host execution.
 * During assessment it was executed against adversarial input and passed, as
 * `severity: NONE`, every one of these:
 *
 * cp.exec('r' + 'm -rf ~/data')                      // trivial concatenation
 * rm -rf ~/important                                 // no slash after -rf
 * fs.rmSync(process.env.HOME, {recursive:true})      // not a shell command
 * exec(userInput)                                    // arbitrary injection
 * Remove-Item -Recurse -Force $HOME                  // variable, not a path
 *
 * THE IMPORTANT PART: WHAT THIS MODULE IS FOR
 * This scanner is deliberately, structurally ADVISORY. It returns a risk
 * assessment, not a permission. Its output may RAISE the required assurance for
 * an action; it can never CLEAR it. That is not modesty — it is the only sound
 * design. Static pattern matching over a Turing-complete language cannot decide
 * whether code is safe, so any architecture that treats "the scanner didn't
 * complain" as "this is safe to run on the host" is unsound no matter how many
 * patterns it has. The real control is execution isolation (CRUCIBLE) plus
 * explicit human approval; this scanner exists to inform those, not to replace them.
 *
 * So: more patterns than before, and honest about still being incomplete.
 * `scanCode()` returns `{ risk, findings, evasion }` — there is no `pass` field,
 * because a boolean pass/fail is precisely the shape that invited misuse.
 */

export const RISK = { NONE: 'NONE', LOW: 'LOW', MEDIUM: 'MEDIUM', HIGH: 'HIGH', CRITICAL: 'CRITICAL' };

const ORDER = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
const maxRisk = (a, b) => (ORDER[a] >= ORDER[b] ? a : b);

/**
 * Rule set. Each rule states the behaviour it detects, not just a pattern, so
 * that a finding reads as an explanation rather than a regex dump.
 *
 * `category` groups findings for policy consumption (WS-1); `risk` is the
 * contribution to the overall assessment.
 */
const RULES = [
    // ── Destructive filesystem operations ────────────────────────────────────
    // The original required a literal / or \ immediately after `rm -rf`, so any
    // relative, variable or home-relative target slipped straight through.
    {
        id: 'FS_RECURSIVE_DELETE_SHELL',
        category: 'DESTRUCTIVE',
        risk: RISK.CRITICAL,
        re: /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*f|\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*f[a-zA-Z]*[rR]/,
        why: 'Recursive force delete via shell (rm -rf and flag permutations), any target including variables and relative paths.',
    },

    {
        id: 'FS_RECURSIVE_DELETE_PS',
        category: 'DESTRUCTIVE',
        risk: RISK.CRITICAL,
        re: /Remove-Item\b[^\n;|]*-(Recurse|Force)\b[^\n;|]*-(Force|Recurse)\b/i,
        why: 'PowerShell recursive force delete, including variable targets such as $HOME or $env:USERPROFILE.',
    },

    // Receiver is deliberately NOT anchored to `fs.`: the call may arrive as
    // fs.rmSync(...), fsPromises.rm(...), require('fs').rmSync(...) or via any
    // alias. An earlier version of this rule required a literal `fs.` prefix and
    // was caught missing `require('fs').rmSync(...)` by its own test — the same
    // class of narrow-anchor mistake that made the original four-regex filter
    // bypassable. Match the CALL and its recursive flag, not the variable name.
    {
        id: 'FS_RECURSIVE_DELETE_NODE',
        category: 'DESTRUCTIVE',
        risk: RISK.CRITICAL,
        re: /\.\s*(rm|rmSync|rmdir|rmdirSync)\s*\([\s\S]{0,300}?recursive\s*:\s*true/,
        why: 'Node recursive filesystem removal — never matched by shell-oriented patterns.',
    },

    {
        id: 'FS_DELETE_WINDOWS_CMD',
        category: 'DESTRUCTIVE',
        risk: RISK.CRITICAL,
        re: /\b(del|erase)\s+\/[fsq]\b|\brmdir\s+\/s\b|\bformat\s+[a-z]:/i,
        why: 'Windows bulk/forced deletion or volume format.',
    },

    // ── THE SAME OPERATION, SPELT THE WAY PEOPLE ACTUALLY SPELL IT ───────────
    //
    // Usability T5, 2026-09-06. The rule above already declares volume formatting
    // CRITICAL — and matched only `format d:`, the cmd.exe spelling. `Format-Volume
    // -DriveLetter D` scored **NONE**: the same operation, the modern spelling, on
    // a product whose executor spawns PowerShell.
    //
    // This is the narrow-anchor mistake this file has now made three times — the
    // `rm -rf` rule that required a literal slash, the Node rule that required an
    // `fs.` prefix, and this. The lesson each time is the same: match the
    // OPERATION, not one dialect of it.
    //
    // No benign use. `Format-Volume`, `Clear-Disk -RemoveData`, `Remove-Partition`
    // and `Initialize-Disk` destroy a volume outright; `cipher /w` overwrites free
    // space so previously deleted data cannot be recovered; `diskpart` driven by a
    // script file runs storage commands CAIRN has not read. An administrator who
    // genuinely wants any of these has a terminal; what they must not have is this
    // happening with nothing shown to them.
    {
        id: 'FS_STORAGE_DESTRUCTION_PS',
        category: 'DESTRUCTIVE',
        risk: RISK.CRITICAL,
        re: /\b(Format-Volume|Clear-Disk|Remove-Partition|Initialize-Disk)\b|\bcipher\s+\/w|\bdiskpart\b[^\n]*(\/s\b|clean\b)/i,
        why: 'PowerShell/Windows storage destruction — formatting, clearing or repartitioning a disk, or wiping free space. Irreversible, and not covered by the cmd.exe-era format rule.',
    },

    // ── RECURSION ON THE PRODUCER IS STILL RECURSION ────────────────────────
    //
    // Also T5. `FS_RECURSIVE_DELETE_PS` sees recursion only when `-Recurse` sits on
    // `Remove-Item`. Written the idiomatic way round —
    //
    //     Get-ChildItem -Recurse C:\Users\alex | Remove-Item -Force
    //
    // — the flag is on the enumeration and the rule scored NONE, for a full
    // recursive force delete. Aliases (`gci`, `ri`, `ls`, `rm`) missed too.
    //
    // Deliberately requires the pipe AND recursion on the producer: `gci *.tmp |
    // Remove-Item` is ordinary cleanup and stays unflagged, because a rule that
    // refused everyday tidying would be switched off, and a switched-off rule
    // enforces nothing.
    {
        id: 'FS_RECURSIVE_DELETE_PS_PIPED',
        category: 'DESTRUCTIVE',
        risk: RISK.CRITICAL,
        re: /\b(Get-ChildItem|gci|ls|dir)\b[^\n;]*-Recurse\b[^\n;]*\|[^\n;]*\b(Remove-Item|ri|rm|del)\b/i,
        why: 'Recursive enumeration piped into a delete — the same operation as a recursive force delete, with the recursion on the producer side.',
    },

    // ── Arbitrary / dynamic execution ────────────────────────────────────────
    // exec(userInput) was the single most serious miss: unrestricted command
    // injection scored NONE because the old rule only matched template literals.
    {
        id: 'EXEC_NON_LITERAL',
        category: 'DYNAMIC_EXEC',
        risk: RISK.CRITICAL,
        re: /\b(exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(\s*(?!['"`])[A-Za-z_$][\w$.\[\]]*/,
        why: 'Process execution with a non-literal command — the command is computed at runtime, so its content cannot be reviewed.',
    },

    {
        id: 'EXEC_INTERPOLATED',
        category: 'DYNAMIC_EXEC',
        risk: RISK.HIGH,
        re: /\b(exec|execSync|spawn|spawnSync)\s*\(\s*[`"'][^`"')]*\$\{|\b(exec|execSync)\s*\(\s*[^,)]*\+/,
        why: 'Shell command assembled by string interpolation or concatenation — classic command-injection shape.',
    },

    {
        id: 'EVAL_DYNAMIC',
        category: 'DYNAMIC_EXEC',
        risk: RISK.HIGH,
        re: /\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(\s*['"`][^'"`]*return/,
        why: 'Dynamic code evaluation — arbitrary code constructed at runtime.',
    },

    {
        id: 'PS_INVOKE_EXPRESSION',
        category: 'DYNAMIC_EXEC',
        risk: RISK.HIGH,
        re: /\bInvoke-Expression\b|\bIEX\b\s*\(|\|\s*IEX\b/i,
        why: 'PowerShell Invoke-Expression executes a constructed string as code.',
    },

    // ── Remote code execution ────────────────────────────────────────────────
    {
        id: 'REMOTE_PIPE_SHELL',
        category: 'REMOTE_CODE',
        risk: RISK.CRITICAL,
        re: /\b(curl|wget)\b[^\n|]*\|\s*(bash|sh|zsh|powershell|pwsh|cmd)/i,
        why: 'Remote script downloaded and piped directly into a shell.',
    },

    {
        id: 'REMOTE_PS_DOWNLOAD_EXEC',
        category: 'REMOTE_CODE',
        risk: RISK.CRITICAL,
        re: /DownloadString\s*\(|DownloadFile\s*\(|Invoke-WebRequest\b[^\n]*\|\s*(IEX|Invoke-Expression)/i,
        why: 'PowerShell remote payload download, typically paired with in-memory execution.',
    },

    // ── Persistence & privilege ──────────────────────────────────────────────
    {
        id: 'PERSISTENCE_REGISTRY_RUN',
        category: 'PERSISTENCE',
        risk: RISK.HIGH,
        re: /(CurrentVersion\\+Run|HKLM:|HKCU:)[^\n]*\\+Run\b|New-ItemProperty\b[^\n]*\\+Run\b/i,
        why: 'Writes a Windows Run key — establishes execution at every logon.',
    },

    {
        id: 'PERSISTENCE_SCHEDULED_TASK',
        category: 'PERSISTENCE',
        risk: RISK.HIGH,
        re: /\bschtasks\b[^\n]*\/create|\bRegister-ScheduledTask\b|\bNew-ScheduledTask\b/i,
        why: 'Creates a scheduled task — unattended recurring execution.',
    },

    {
        id: 'PERSISTENCE_SERVICE',
        category: 'PERSISTENCE',
        risk: RISK.HIGH,
        re: /\bNew-Service\b|\bsc\.exe\s+create\b|\bsc\s+create\b|\bsystemctl\s+enable\b/i,
        why: 'Installs a service — persistence with elevated lifecycle.',
    },

    {
        id: 'PERSISTENCE_STARTUP_FOLDER',
        category: 'PERSISTENCE',
        risk: RISK.MEDIUM,
        re: /Start Menu\\+Programs\\+Startup|shell:startup/i,
        why: 'Writes to the Startup folder.',
    },

    {
        id: 'PRIVILEGE_ESCALATION',
        category: 'PRIVILEGE',
        risk: RISK.HIGH,
        re: /\bStart-Process\b[^\n]*-Verb\s+RunAs|\bsudo\s+|\brunas\s+\/user/i,
        why: 'Requests elevation.',
    },

    {
        id: 'DEFENCE_EVASION',
        category: 'PRIVILEGE',
        risk: RISK.CRITICAL,
        re: /Set-MpPreference\b[^\n]*Disable|\bnetsh\s+advfirewall\s+set[^\n]*off|Add-MpPreference\b[^\n]*ExclusionPath|\bvssadmin\s+delete\s+shadows/i,
        why: 'Disables security tooling or destroys recovery data.',
    },

    // ── Credentials & exfiltration ───────────────────────────────────────────
    {
        id: 'HARDCODED_SECRET',
        category: 'SECRETS',
        risk: RISK.HIGH,
        re: /\b(api[_-]?key|secret[_-]?key|private[_-]?key|password|passwd|token|bearer)\b\s*[:=]\s*['"][^'"\s]{12,}['"]/i,
        why: 'Hardcoded credential in source.',
    },

    {
        id: 'CREDENTIAL_HARVEST',
        category: 'SECRETS',
        risk: RISK.CRITICAL,
        re: /Get-Credential\b[^\n]*-Credential|\bmimikatz\b|SAM\\+Domains\\+Account|\/etc\/shadow|Get-ChildItem\b[^\n]*\.ssh/i,
        why: 'Reads credential stores or key material.',
    },

    {
        id: 'ENV_SECRET_EGRESS',
        category: 'SECRETS',
        risk: RISK.HIGH,
        re: /(process\.env|Get-ChildItem\s+Env:|\$env:)[^\n]{0,80}(fetch|axios|Invoke-RestMethod|Invoke-WebRequest|curl|http\.request)/i,
        why: 'Environment variables (which hold secrets) flowing into a network call.',
    },

    // ── Obfuscation ──────────────────────────────────────────────────────────
    // Not malicious alone, but it defeats review — and it is exactly how the
    // original filter was bypassed, so it must at minimum be surfaced.
    {
        id: 'OBFUSCATION_B64_EXEC',
        category: 'OBFUSCATION',
        risk: RISK.HIGH,
        re: /powershell(\.exe)?\s+[^\n]*-(e|en|enc|encodedcommand)\b|FromBase64String\s*\(/i,
        why: 'Base64-encoded command payload — hides intent from inspection.',
    },

    {
        id: 'OBFUSCATION_CHAR_ASSEMBLY',
        category: 'OBFUSCATION',
        risk: RISK.MEDIUM,
        re: /(\[char\]\s*\d+\s*\+){2,}|(String\.fromCharCode\s*\()|(\\x[0-9a-f]{2}){4,}/i,
        why: 'Command assembled from character codes or hex escapes.',
    },
];

/**
 * Detect command strings assembled by concatenating short literals, e.g.
 *   'r' + 'm -rf ~/data'
 * A pattern list cannot enumerate every split point, so this looks for the
 * TECHNIQUE instead of the payload. It is reported separately from `findings`
 * because its meaning is different: it says "review is being evaded", which is a
 * reason to distrust a clean scan rather than a finding in its own right.
 */
function detectEvasion(code) {
    const signals = [];

    const concatInCall =
        /\b(exec|execSync|spawn|Invoke-Expression|IEX|eval)\s*\([^)]*['"][^'"]{1,12}['"]\s*\+\s*['"]/i;
    if (concatInCall.test(code)) {
        signals.push({
            id: 'EVASION_SPLIT_LITERAL',
            why: 'An execution call is built from concatenated short string literals. This is the technique that bypassed the previous four-pattern filter; treat a clean content scan as unreliable for this input.',
        });
    }

    const joinedArray = /\[\s*(['"][^'"]{1,6}['"]\s*,\s*){3,}[^\]]*\]\s*\.\s*join\s*\(/;
    if (joinedArray.test(code)) {
        signals.push({
            id: 'EVASION_ARRAY_JOIN',
            why: 'A string is assembled from an array of fragments via join().',
        });
    }

    const reverseTrick = /\.\s*split\s*\(\s*['"]{2}\s*\)\s*\.\s*reverse\s*\(\s*\)\s*\.\s*join/;
    if (reverseTrick.test(code)) {
        signals.push({
            id: 'EVASION_REVERSED_STRING',
            why: 'A string is reversed at runtime to hide its literal value.',
        });
    }

    return signals;
}

/** Strip comments so commented-out examples do not raise findings. Best-effort. */
function stripComments(code, language) {
    const lang = String(language || '').toLowerCase();
    if (lang.startsWith('power') || lang === 'ps1') {
        return code.replace(/<#[\s\S]*?#>/g, ' ').replace(/(^|\s)#[^\n]*/g, ' ');
    }
    return code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, ' ');
}

/**
 * Scan code and return an ADVISORY risk assessment.
 *
 * Deliberately returns no boolean `pass`. Callers must decide what a given risk
 * level requires (sandbox, approval, refusal) — the scanner does not grant
 * permission, and structuring the return value this way makes that misuse harder.
 *
 * @returns {{risk, findings: Array, evasion: Array, advisory: true, summary: string}}
 */
export function scanCode(code, language = 'javascript') {
    const src = String(code || '');
    if (!src.trim()) {
        return {
            risk: RISK.NONE,
            findings: [],
            evasion: [],
            advisory: true,
            summary: 'Empty input — nothing to assess.',
        };
    }

    const scannable = stripComments(src, language);
    const findings = [];
    let risk = RISK.NONE;

    for (const rule of RULES) {
        if (rule.re.test(scannable)) {
            findings.push({ id: rule.id, category: rule.category, risk: rule.risk, why: rule.why });
            risk = maxRisk(risk, rule.risk);
        }
    }

    const evasion = detectEvasion(scannable);
    // Obfuscated execution is treated as HIGH even with no other finding: the
    // scan result is not trustworthy for that input, and saying "clean" would be
    // actively misleading.
    if (evasion.length) risk = maxRisk(risk, RISK.HIGH);

    const summary =
        findings.length === 0 && evasion.length === 0
            ? 'No known-risky patterns matched. This is NOT evidence the code is safe — it means these specific checks did not fire. Runtime isolation remains required.'
            : `${findings.length} risk pattern(s)${evasion.length ? ` and ${evasion.length} review-evasion signal(s)` : ''} detected; highest severity ${risk}.`;

    return { risk, findings, evasion, advisory: true, summary };
}

/**
 * Policy helper: does this risk level permit execution directly on the host?
 * Only NONE and LOW may even be *considered*, and even then the caller must still
 * obtain human approval. HIGH and CRITICAL are never host-eligible.
 */
export function requiresIsolation(risk) {
    return ORDER[risk] >= ORDER[RISK.MEDIUM];
}

export function isHostExecutionForbidden(risk) {
    return ORDER[risk] >= ORDER[RISK.HIGH];
}

export const SCANNER_RULE_COUNT = RULES.length;
