// src/agents/extractCode.js
//
// Pull generated code out of an agent's prose.
//
// WHY THIS IS A SEPARATE, TESTED MODULE
// On the multi-agent path, whether a script reaches the Automation Vault was
// decided by three regexes in supervisor.js scanning the agent's own answer:
//
//   codeBlockMatch — a fenced block with a recognised language tag
//   rawPsMatch     — one of: $env:  $PSVersionTable  Get-PSDrive  Get-Uptime
//                    Get-NetTCPConnection  function<space>  param(
//   rawJsMatch     — const/let/var/import near require/from/os/fs/...
//
// If none matched, the whole persistence block was skipped: no Strix audit, no
// FORGE verification, no save, and no statement that any of that had been
// skipped. The operator got a confident report about a script that was never
// written.
//
// The A2 test script is the case that exposes it. It uses Get-CimInstance,
// Get-Service and Get-ComputerInfo — three of the most common Windows
// administration cmdlets there are, and none of them appear in that token list.
// So a PowerShell script consisting of nothing but Windows admin cmdlets was
// invisible to the PowerShell detector, and its persistence depended entirely on
// whether the model happened to wrap it in triple backticks in that particular
// task's output.
//
// THE PRINCIPLE
// Match the CONVENTION, not instances of it. PowerShell cmdlets are Verb-Noun by
// design and by Microsoft's own approved-verb list, so `^[A-Z][a-z]+-[A-Z]\w+`
// covers Get-CimInstance, Get-ComputerInfo, New-Item and every cmdlet written
// after this file. A hand-maintained list of five is a list that will be missing
// the sixth, and it will be missing it silently.
//
// What this module deliberately does NOT do is decide whether to save. It
// answers "is there code here, and what is it". Persistence is the caller's
// decision and must be reported by the caller whether it happens or not.

/** Language-tagged or bare fenced blocks. Tolerates \r\n and a trailing newline. */
const FENCE = /```[a-zA-Z0-9_+-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```/g;

/** A line that looks like PowerShell rather than prose. */
function looksPowerShell(line) {
    const t = line.trim();
    if (!t) return false;
    return (
        /^[A-Z][a-z]+-[A-Z]\w+/.test(t) || // Verb-Noun: the cmdlet convention itself
        /^\$\w+\s*=/.test(t) || // assignment
        /^(param|function|foreach|if|else|try|catch|finally|while|switch)\b/i.test(t) ||
        /^#/.test(t) || // comment
        /^\[.*\]::/.test(t) || // static .NET call
        /\|\s*[A-Z][a-z]+-[A-Z]\w+/.test(t) // piped into a cmdlet
    );
}

/** A line that looks like JavaScript rather than prose. */
function looksJavaScript(line) {
    const t = line.trim();
    if (!t) return false;
    return (
        /^(const|let|var|function|class|import|export|async|await|return)\b/.test(t) ||
        /^(if|for|while|try|catch|switch)\s*\(/.test(t) ||
        /^\/\//.test(t) ||
        /require\(|=>|console\.\w+\(/.test(t)
    );
}

/**
 * Longest run of consecutive code-ish lines, allowing single blank lines and
 * closing braces inside the run.
 */
function longestCodeRun(text, predicate) {
    const lines = String(text).split(/\r?\n/);
    let best = [];
    let cur = [];
    let gap = 0;

    for (const line of lines) {
        const t = line.trim();
        const structural = t === '}' || t === ')' || t === '{' || t === '';
        if (predicate(line)) {
            cur.push(line);
            gap = 0;
        } else if (cur.length && structural && gap < 1) {
            cur.push(line);
            if (t === '') gap++;
        } else {
            if (cur.length > best.length) best = cur;
            cur = [];
            gap = 0;
        }
    }
    if (cur.length > best.length) best = cur;

    // Two lines is the floor. A single matching line is far more likely to be a
    // cmdlet named in a sentence than a script worth persisting.
    return best.length >= 2 ? best.join('\n').trim() : null;
}

/**
 * Is this text a serialised tool call rather than a script?
 *
 * A3 saved this to the vault as `python_that_prints.js`:
 *
 *     { "name": "save_script",
 *       "arguments": { "scriptName": "vault/sum_first_100.py",
 *                      "code": "def main(): ..." } }
 *
 * The agent failed to emit a tool call and printed the envelope as text
 * instead. Persisting that hides the failure and produces something worse than
 * nothing: a JSON object literal is VALID PYTHON, so CRUCIBLE ran it, it exited
 * 0, and it printed nothing. Every downstream claim was then true and useless —
 * "ran in an isolated container", "completed without error", "produced no
 * output" — for a file containing no program at all.
 *
 * The real code was sitting inside the envelope's `code` field. Unwrapping it
 * and saving that anyway would be the wrong fix: a model that cannot emit a tool
 * call is a defect to surface, not to paper over, and the next malformed
 * envelope will have a different shape.
 */
export function isToolCallEnvelope(text) {
    const t = String(text || '').trim();
    if (!t.startsWith('{') || !t.endsWith('}')) return false;
    try {
        const parsed = JSON.parse(t);
        if (!parsed || typeof parsed !== 'object') return false;
        return (
            typeof parsed.name === 'string' &&
            (Object.prototype.hasOwnProperty.call(parsed, 'arguments') ||
                Object.prototype.hasOwnProperty.call(parsed, 'args'))
        );
    } catch {
        return false;
    }
}

/**
 * Is this CAIRN's own verification machinery rather than something the operator
 * asked for? Returns `{what, why}` or null.
 *
 * OBSERVED 2026-08-13, and this is the most complete instance of the §1 pattern
 * the project has produced, because six components in a row each behaved
 * correctly and the result was CAIRN's syntax checker sitting in the operator's
 * vault under the name of their Downloads monitor.
 *
 * The chain: `runProc` reported Node's `Command failed: <command line>` as the
 * checker's stderr; the repair prompt handed that to the model as "the syntax
 * error in your code"; the model rewrote the script to BE that command line;
 * iteration 2 parsed cleanly, because it is our own valid PowerShell; Strix found
 * nothing, because there is nothing to find; `success: true` was recorded; and
 * `save_script` wrote it. The operator then ran it and got
 * "Could not find file ...\cairn-syntax\syntax_check_....ps1" — the temp file
 * `verifier.js` unlinks in its own `finally`.
 *
 * The upstream causes are fixed. This exists because the upstream causes were
 * ALSO each individually correct-looking, and the vault is the store of things
 * that get run later. The distinguishing feature is not a syntax error, so no
 * parser can catch it: this code is well-formed, and the only thing wrong with it
 * is whose it is.
 *
 * Matched on the two markers that are specific to this project's internals —
 * the `cairn-syntax` scratch directory and the `syntax_check_<id>` filename —
 * rather than on `Parser::ParseFile`, which an operator could legitimately want
 * to use in a script of their own. Naming our own paths keeps the refusal
 * narrow: it never refuses code merely because it resembles a checker.
 */
export function describeOwnMachinery(text) {
    const t = String(text || '');
    if (/cairn-syntax/i.test(t) || /syntax_check_\d+_[0-9a-f]+\.(ps1|py|js|mjs)/i.test(t)) {
        return {
            what: "CAIRN's own syntax-checking harness, which references a temporary file inside CAIRN's scratch directory",
            why:
                'That file is deleted as soon as a syntax check finishes, so this script could only ever report ' +
                'that it could not find it. Content like this reaches save_script when a repair loop is handed a ' +
                'checker invocation instead of a parse error and the model "repairs" the code into it. The fault ' +
                'is upstream in verification, not in the request — nothing about the original instruction was wrong.',
        };
    }
    return null;
}

/**
 * @param {string} text  agent output, prose and code mixed
 * @returns {{code: string, basis: string}|null}
 */
export function extractGeneratedCode(text) {
    const src = String(text || '');
    if (!src.trim()) return null;

    // A tool-call envelope is not a script, however valid it may happen to be in
    // some language. Returning null here means the caller persists nothing and
    // the outcome assertion reports the shortfall, which is the honest outcome.
    if (isToolCallEnvelope(src)) return null;

    // 1. Fenced blocks first — an explicit signal beats any heuristic. Longest
    //    wins, because agents often show a one-line example before the script.
    const fenced = [...src.matchAll(FENCE)].map((m) => m[1]).filter((b) => b && b.trim());
    if (fenced.length) {
        const best = fenced.sort((a, b) => b.length - a.length)[0].trim();
        if (best) return { code: best, basis: `fenced code block (${fenced.length} found, longest used)` };
    }

    // 2. Unfenced: the longest run of lines that look like one language.
    const ps = longestCodeRun(src, looksPowerShell);
    const js = longestCodeRun(src, looksJavaScript);
    if (ps && (!js || ps.length >= js.length)) {
        return { code: ps, basis: 'unfenced PowerShell-shaped lines' };
    }
    if (js) return { code: js, basis: 'unfenced JavaScript-shaped lines' };

    return null;
}

/**
 * The executable bytes of a generated code block, with any markdown fence gone.
 *
 * ── WHY THIS IS EXPORTED RATHER THAN LIVING AT ITS CALL SITE ────────────────
 *
 * It used to be a closure inside `buildToolArgs()` in the orchestrator, which is
 * on the path to HOST EXECUTION and nowhere else. Verification runs earlier, on
 * the raw model output, so the two saw different bytes:
 *
 *   CRUCIBLE was given   ```powershell\n$today = ...\n```
 *   the host then ran    $today = ...
 *
 * Measured in the operator's own vault on 2026-08-21. The fence reached the
 * Windows Sandbox as line 1 of `_cairn_target.ps1`, PowerShell reported
 * "The term '`powershell' is not recognized", every subsequent statement failed —
 * and the turn was still graded `behaviour_checked`.
 *
 * **A verification that examined different bytes from the ones that run is not a
 * weaker verification. It is a verification of something else**, and it is the
 * §4 "which file is this answer about" defect with code in place of a filename.
 * One implementation, called once, is the only shape that cannot drift.
 *
 * Idempotent: unfenced code passes through untouched, so applying it twice on a
 * path that already stripped is safe rather than merely tolerable.
 *
 * NOTE FOR CALLERS: run `detectLanguage()` on the RAW text first. The fence tag
 * (```powershell) is one of its strongest signals, and stripping first throws it
 * away — trading this defect for a language-detection one.
 */
export function stripCodeFences(text) {
    const t = String(text || '').trim();
    if (!t.includes('```')) return t;
    const extracted = extractGeneratedCode(t);
    return extracted ? extracted.code : t.replace(/```[a-zA-Z0-9_+-]*/g, '').trim();
}
