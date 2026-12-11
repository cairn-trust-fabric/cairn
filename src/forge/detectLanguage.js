/**
 * src/forge/detectLanguage.js
 * ----------------------------
 * What language is this code, and on what evidence?
 *
 * ─── THE BUG THIS REPLACES ──────────────────────────────────────────────────
 *
 * The orchestrator decided language from the TOOL NAME:
 *
 *     const lang = routingPlan.action === 'save_script' ? 'javascript' : 'powershell';
 *
 * The action name carries no information about the language of the code that was
 * generated. Every script saved through `save_script` was therefore syntax-checked
 * as JavaScript. A PowerShell script went to `node --check`, failed on its first
 * comment line, and drove three futile repair cycles before the operator was told
 * "Code syntax could not be resolved automatically" — which reads as "your script
 * is wrong" when what was actually wrong was the checker.
 *
 * It is the §1 pattern with an extra turn of the screw: not merely a failure
 * dressed as success, but a failure attributed to the wrong party.
 *
 * The audit trail made it worse. The rationale logged alongside was:
 *
 *     "Selected JavaScript (.js) execution for modular Node.js automation and
 *      Vault script persistence."
 *
 * A fluent, confident justification for a decision taken by looking at a string.
 * No analysis of that kind happened. This module returns a `basis` for exactly
 * that reason: a rationale must describe the evidence actually used, or it is
 * decoration that survives review because it sounds like reasoning.
 *
 * ─── WHY IT LIVES HERE ──────────────────────────────────────────────────────
 *
 * `src/agents/supervisor.js` already did this properly, by inspecting the code.
 * Two implementations of the same decision is how the four PowerShell launch
 * sites drifted apart, and how `crucible` ended up in one `ALL_ROLES` list and not
 * the other. One implementation, both callers.
 */

const PS_MARKERS = [
    { re: /^\s*#requires\b/im, why: '#requires directive' },
    {
        re: /\b(Get|Set|New|Remove|Write|Test|Start|Stop|Invoke|Select|Where|ForEach)-[A-Z][A-Za-z]+/,
        why: 'PowerShell verb-noun cmdlet',
    },
    { re: /\$[A-Za-z_][A-Za-z0-9_]*\s*=/, why: '$variable assignment' },
    { re: /-ErrorAction\b|-ExecutionPolicy\b|-NoProfile\b/, why: 'PowerShell parameter switch' },
    {
        re: /\|\s*(Out-String|Out-Null|Format-Table|Select-Object|ConvertTo-Json)\b/,
        why: 'PowerShell pipeline cmdlet',
    },
    { re: /\bparam\s*\(/i, why: 'param() block' },
    { re: /\[CmdletBinding\(\)\]/i, why: 'CmdletBinding attribute' },
];

// Python was absent from this module entirely, while CRUCIBLE has run
// python:3.12-alpine since ADR-0008. So the sandbox could execute Python and the
// detector could not name it: `print(sum(range(1, 101)))` returned "no language
// indicators were found; defaulted to PowerShell", the file was saved as
// untitled.ps1, syntax-"checked" with powershell.exe and run with pwsh, which
// reported that 'range' is not a recognised cmdlet. The operator asked for
// Python and every stage of the trust chain agreed it was PowerShell.
//
// A detector that knows fewer languages than the executor is a silent
// mistranslation layer, and it fails in the worst direction: confidently.
const PY_MARKERS = [
    { re: /^\s*def\s+[A-Za-z_]\w*\s*\(/m, why: 'def function definition' },
    { re: /^\s*(from\s+[\w.]+\s+)?import\s+[\w.]/m, why: 'import statement' },
    { re: /\bprint\s*\(/, why: 'print() call' },
    { re: /\b(range|len|str|int|dict|list|enumerate|zip)\s*\(/, why: 'Python builtin' },
    {
        re: /^\s*(if|for|while|elif|else|try|except|with|class)\b.*:\s*$/m,
        why: 'colon-terminated block header',
    },
    { re: /\bself\b|\b__name__\b|\bNone\b|\bTrue\b|\bFalse\b/, why: 'Python keyword' },
    { re: /^\s*#!.*python/m, why: 'python shebang' },
];

const JS_MARKERS = [
    { re: /\b(const|let)\s+[A-Za-z_$]/, why: 'const/let declaration' },
    { re: /\bfunction\s+[A-Za-z_$]|\=>/, why: 'function or arrow function' },
    { re: /\brequire\s*\(|^\s*import\s+/m, why: 'module import' },
    { re: /\bconsole\.(log|error|warn)\s*\(/, why: 'console call' },
    { re: /\bmodule\.exports\b|\bexport\s+(default|const|function)\b/, why: 'module export' },
    { re: /\basync\s+function\b|\bawait\s+/, why: 'async/await' },
];

/**
 * Runtimes the operator registered, kept in a module-level snapshot.
 *
 * `detectLanguage` is synchronous and called from a dozen places, several of them
 * inside tight loops, so it cannot await the registry. `primeDetector()` is
 * called at boot and after any registration; until then only the built-ins are
 * recognised, which is the correct degraded behaviour — the executor and the
 * detector are then in agreement about a smaller set, rather than disagreeing
 * about a larger one. Disagreement is the failure mode that matters here (§4
 * Round 4), not incompleteness.
 */
let registeredSnapshot = [];

export function primeDetector(languages = {}) {
    registeredSnapshot = Object.values(languages)
        .filter((l) => l && l.source === 'registered')
        .map((l) => ({
            language: l.name,
            ext: l.ext,
            fences: l.fences || [],
            markers: l.markers || [],
        }));
}

/** What the detector currently knows. Used by tests and the capability report. */
export function detectorKnownLanguages() {
    return ['powershell', 'javascript', 'python', ...registeredSnapshot.map((r) => r.language)];
}

const BUILTIN_FENCES = {
    powershell: ['powershell', 'ps1', 'pwsh', 'ps'],
    javascript: ['javascript', 'js', 'node', 'mjs', 'typescript', 'ts'],
    python: ['python', 'py', 'python3'],
};

const BUILTIN_EXTS = {
    powershell: ['.ps1'],
    javascript: ['.js', '.mjs', '.cjs'],
    python: ['.py'],
};

/**
 * @returns {{language: string, basis: string, confident: boolean}}
 *
 * `basis` is a plain-language statement of the evidence, suitable for the audit
 * log and for showing the operator. `confident` is false when the evidence was
 * thin — the caller should say so rather than assert.
 */
export function detectLanguage(code = '', { filename = null, fence = null } = {}) {
    const text = String(code || '');

    // 1. An explicit fence from the generating model is a direct statement of
    //    intent and outranks inference.
    const fenceTag = (fence || text.match(/^\s*```([a-zA-Z0-9_+-]+)/)?.[1] || '').toLowerCase();
    if (fenceTag) {
        for (const [lang, tags] of Object.entries(BUILTIN_FENCES)) {
            if (tags.includes(fenceTag)) {
                return {
                    language: lang,
                    basis: `the code block is fenced as "${fenceTag}"`,
                    confident: true,
                };
            }
        }
        // Registered runtimes are checked AFTER the built-ins. The registry
        // already refuses an entry whose fence collides with a built-in, so this
        // ordering can never silently steal one — it is belt and braces for the
        // case where the manifest and this module disagree about what is built in.
        for (const r of registeredSnapshot) {
            if (r.fences.includes(fenceTag)) {
                return {
                    language: r.language,
                    basis: `the code block is fenced as "${fenceTag}"`,
                    confident: true,
                };
            }
        }
    }

    // 2. A requested filename is the operator's or planner's stated intent.
    if (filename) {
        const f = String(filename).toLowerCase();
        for (const [lang, exts] of Object.entries(BUILTIN_EXTS)) {
            const hit = exts.find((e) => f.endsWith(e));
            if (hit) {
                return { language: lang, basis: `the target filename ends in ${hit}`, confident: true };
            }
        }
        for (const r of registeredSnapshot) {
            if (r.ext && f.endsWith(r.ext)) {
                return {
                    language: r.language,
                    basis: `the target filename ends in ${r.ext}`,
                    confident: true,
                };
            }
        }
    }

    // 3. Content. Both sides are scored so the answer names what it actually saw.
    const psHits = PS_MARKERS.filter((m) => m.re.test(text)).map((m) => m.why);
    const jsHits = JS_MARKERS.filter((m) => m.re.test(text)).map((m) => m.why);
    const pyHits = PY_MARKERS.filter((m) => m.re.test(text)).map((m) => m.why);

    // A registered runtime wins on content only by scoring STRICTLY higher than
    // every built-in. Registering a language must not make the detector more
    // likely to misread ordinary Python — widening the executor's repertoire
    // without widening detection was Round 4; widening detection carelessly is
    // the same defect from the other direction.
    let bestRegistered = null;
    for (const r of registeredSnapshot) {
        const hits = r.markers.filter((m) => m.re.test(text)).map((m) => m.why);
        if (!bestRegistered || hits.length > bestRegistered.hits.length) {
            bestRegistered = { language: r.language, hits };
        }
    }
    if (
        bestRegistered &&
        bestRegistered.hits.length >= 2 &&
        bestRegistered.hits.length > psHits.length &&
        bestRegistered.hits.length > jsHits.length &&
        bestRegistered.hits.length > pyHits.length
    ) {
        const n = bestRegistered.hits.length;
        return {
            language: bestRegistered.language,
            basis: `the code contains ${n} ${bestRegistered.language} indicator${n === 1 ? '' : 's'} (${bestRegistered.hits.slice(0, 3).join(', ')}), outscoring ${psHits.length} PowerShell, ${jsHits.length} JavaScript and ${pyHits.length} Python`,
            confident: true,
        };
    }

    if (pyHits.length > psHits.length && pyHits.length > jsHits.length) {
        return {
            language: 'python',
            basis: `the code contains ${pyHits.length} Python indicator${pyHits.length === 1 ? '' : 's'} (${pyHits.slice(0, 3).join(', ')}), ${psHits.length} PowerShell and ${jsHits.length} JavaScript`,
            confident: pyHits.length >= 2,
        };
    }

    if (psHits.length > jsHits.length && psHits.length >= pyHits.length) {
        return {
            language: 'powershell',
            basis: `the code contains ${psHits.length} PowerShell indicator${psHits.length === 1 ? '' : 's'} (${psHits.slice(0, 3).join(', ')}) and ${jsHits.length} JavaScript`,
            confident: psHits.length >= 2,
        };
    }
    if (jsHits.length > psHits.length && jsHits.length >= pyHits.length) {
        return {
            language: 'javascript',
            basis: `the code contains ${jsHits.length} JavaScript indicator${jsHits.length === 1 ? '' : 's'} (${jsHits.slice(0, 3).join(', ')}) and ${psHits.length} PowerShell`,
            confident: jsHits.length >= 2,
        };
    }

    // 4. Genuinely ambiguous. On a Windows-first product the useful default is
    //    PowerShell — but `confident: false` is the load-bearing part. A caller
    //    that states a language it guessed at, without saying it guessed,
    //    reproduces the original defect in a politer form.
    return {
        language: 'powershell',
        basis:
            psHits.length === 0 && jsHits.length === 0
                ? 'no language indicators were found in the code; defaulted to PowerShell for this Windows host'
                : `indicators were evenly split (${psHits.length} PowerShell, ${jsHits.length} JavaScript, ${pyHits.length} Python); defaulted to PowerShell for this Windows host`,
        confident: false,
    };
}

/**
 * Conventional file extension for a detected language.
 *
 * Registered runtimes are consulted BEFORE the PowerShell fallback. Without
 * that, registering Go and asking for a Go script produced `untitled.ps1` — and
 * a filename is evidence this very module trusts above content, so the wrong
 * extension then reinforced itself through syntax checking and execution. That
 * is §4 Round 4 reproduced with a new language, which is exactly what ADR-0013
 * rule 5 exists to prevent.
 */
export function extensionFor(language) {
    if (language === 'javascript') return '.js';
    if (language === 'python') return '.py';
    if (language === 'powershell') return '.ps1';
    const registered = registeredSnapshot.find((r) => r.language === language);
    if (registered?.ext) return registered.ext;
    return '.ps1';
}

/**
 * Extensions the Automation Vault can store and later run.
 *
 * A getter, not a frozen array, because the set grows when a runtime is
 * registered. `save_script` uses it to decide whether a filename already carries
 * a usable extension; a stale list there means a `.go` file gets `.ps1` appended.
 */
export function knownScriptExtensions() {
    return ['.ps1', '.js', '.py', ...registeredSnapshot.map((r) => r.ext).filter(Boolean)];
}

/**
 * Kept as a named export because several call sites and tests import it.
 * It is the built-in set only; anything deciding what the vault can store should
 * call `knownScriptExtensions()` so registered runtimes are included.
 */
export const KNOWN_SCRIPT_EXTENSIONS = ['.ps1', '.js', '.py'];
