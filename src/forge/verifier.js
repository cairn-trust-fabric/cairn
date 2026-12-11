/**
 * src/forge/verifier.js
 * ----------------------
 * FORGE Code Engine Verification Pipeline.
 * Implements the Frontier Cycle: Plan -> Execute -> Test -> Fail/Identify -> Assess -> Fix -> Re-test.
 *
 * Three real stages, each doing exactly what it says and nothing more:
 *   1. Static Syntax Validation (Node -c for JS, py_compile for Python, PSParser for PS).
 *   2. Static pattern pre-filter (four regex checks for known-bad shapes — see
 * runStrixAudit's own docstring for what this does and does NOT catch).
 *   3. Real sandboxed execution via CRUCIBLE (Docker: no network, read-only mount, resource
 * limits) — this is what actually observes runtime behaviour. If Docker
 * isn't available, this is disclosed explicitly in the result
 *      (runtimeVerified: false) rather than silently skipped. See ADR-0006 & ADR-0007.
 *
 * This deliberately does not claim "zero-failure" or "guaranteed correct."
 * Passing all three stages means: it parses, it doesn't match four known-bad
 * shapes, and it ran without error in an isolated sandbox.
 */

import { exec, execFile } from 'child_process';
import util from 'util';
import path from 'path';
import fs from 'fs/promises';
import crypto from 'crypto';
import os from 'os';
import vm from 'vm';
import { parse as parseModule } from 'acorn';
import { runLocalModel, getBestModelForCapability } from '../fleet/index.js';
import { runInSandbox } from '../utils/sandbox.js';
import { verifyExecution } from './verifiedExecution.js';
import { logAudit } from '../utils/audit.js';
import { childEnv } from '../security/childEnv.js';
import {
    validatePillarContract,
    enforcePillarContract,
    logPillarContractAudit,
} from '../contracts/pillarContracts.js';
import { extractGeneratedCode, isToolCallEnvelope, describeOwnMachinery } from '../agents/extractCode.js';

const execPromise = util.promisify(exec);

/**
 * Pull code out of a repair model's reply.
 *
 * WHY THIS IS NOT `repairOutput.match(/```(?:\w+)?\n(...)```/)`
 * All three repair paths in this file used that regex. It requires a bare `\n`
 * after the fence tag, so on a model reply with CRLF line endings it matches
 * NOTHING — and the `|| repairOutput.trim()` fallback then assigned the whole
 * reply, fence line included, to `currentCode`. The next iteration syntax-checked
 * a file beginning with a literal ```powershell line, failed for a reason
 * unrelated to the original defect, and the operator saw a repair loop that looked
 * like a model incapable of fixing its own code.
 *
 * This is the same fix that landed on the GENERATION path months ago (extractCode
 * handles fences, CRLF and surrounding prose). It did not reach the three repair
 * siblings, which is §1's third-order trap: fixing one route does not fix the
 * routes that were written at a different time.
 *
 * THREE OUTCOMES, NOT TWO
 * `extractGeneratedCode` returns null both for a tool-call envelope and for
 * anything it cannot recognise, and those must not be treated alike:
 *
 *   - An envelope is a REFUSAL. The model failed to produce code at all, and
 *     storing the envelope would hand CRUCIBLE a JSON object literal — which is
 *     valid Python, runs, exits 0 and prints nothing, making every downstream
 *     claim true and useless.
 *   - An unrecognised shape is not necessarily a failure. The unfenced detector
 *     only knows PowerShell and JavaScript shapes, so a Python repair returned
 *     without a fence lands here and is perfectly good code. Falling back to the
 *     trimmed reply is right; refusing it would break Python repairs, which are
 *     first-class.
 */
export function extractRepairedCode(raw) {
    const text = String(raw || '');
    const extracted = extractGeneratedCode(text);
    if (extracted) return { code: extracted.code, basis: extracted.basis, refusal: null };

    if (isToolCallEnvelope(text)) {
        return {
            code: null,
            basis: null,
            refusal: 'the repair model returned a tool-call envelope instead of code',
        };
    }

    // Caught here as well as at the vault boundary, because the two answer
    // different questions. save_script asks "may this be stored", which is the
    // last line of defence. This asks "is the repair loop converging", and
    // refusing here keeps `iterations` and the defect log honest — otherwise the
    // loop records success on the iteration where it lost the plot.
    const machinery = describeOwnMachinery(text);
    if (machinery) {
        return {
            code: null,
            basis: null,
            refusal:
                `the repair model returned ${machinery.what} rather than a repair. This happens when the ` +
                `reported syntax error was a checker invocation rather than a parse error, which the model ` +
                `then has no way to act on except by reproducing it`,
        };
    }

    // Strip any orphan fence lines the extractor could not pair up, so a stray
    // ``` cannot reach the syntax checker and be reported as the script's fault.
    const cleaned = text
        .split(/\r?\n/)
        .filter((l) => !/^\s*```/.test(l))
        .join('\n')
        .trim();

    return {
        code: cleaned,
        basis: 'raw model reply (no fence, and no recognised unfenced shape)',
        refusal: null,
    };
}

/**
 * Everything already tried on this goal, for the next repair prompt.
 *
 * WHY THE LOOP NEEDED THIS
 * Each repair prompt carried only the LATEST error. Three iterations ran with no
 * memory of the previous two, so a model could — and in the operator's traces did
 * — cycle through the same class of fix repeatedly while the loop counted down.
 * The history was being collected the whole time and used only to write a report
 * after the loop had already failed.
 *
 * States what was OBSERVED, not what the model tried. CAIRN records the errors
 * from earlier iterations, not the code that produced them, so a prompt claiming
 * "you already tried X" would be asserting something never recorded. Per-entry
 * truncation because sandbox captures can be large and the newest error is already
 * in the prompt verbatim.
 */
export function renderPriorAttempts(defectHistory, currentIteration) {
    const prior = (defectHistory || []).filter((d) => d.iteration < currentIteration);
    if (prior.length === 0) return '';

    const lines = prior.map((d) => {
        const observed = [
            d.syntaxError && `syntax: ${String(d.syntaxError).slice(0, 200)}`,
            d.runtimeError && `runtime: ${String(d.runtimeError).slice(0, 200)}`,
            d.runtimeOutput && `output: ${String(d.runtimeOutput).slice(0, 300)}`,
            d.behaviouralFailures?.length && `behaviour: ${d.behaviouralFailures.join('; ').slice(0, 300)}`,
            d.strixIssues?.length && `security: ${d.strixIssues.join('; ').slice(0, 200)}`,
            d.modelError && `model error: ${String(d.modelError).slice(0, 200)}`,
        ].filter(Boolean);
        return `- Attempt ${d.iteration} was observed to fail with — ${observed.join(' | ') || 'no detail was captured'}`;
    });

    return `

ATTEMPTS ALREADY MADE ON THIS CODE
These are the failures OBSERVED on earlier attempts in this same repair loop. They are what the machine measured, not a record of what you tried. Do not produce a fix that would fail in any of these ways again.

${lines.join('\n')}`;
}

function tempFileId() {
    // A millisecond timestamp alone can collide between two concurrent
    // verification runs; crypto random suffix eliminates race conditions.
    return `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Where syntax-check scratch files go.
 *
 * This used to be `path.join(process.cwd(), 'scratch', ...)`, which worked in dev
 * and failed on EVERY code generation in the packaged app:
 *
 *   - `scratch/` is excluded from the build (`!scratch/**` in electron-builder.json),
 *     so the directory does not exist in an installed CAIRN at all.
 *   - `process.cwd()` for a packaged Electron app is wherever the executable was
 *     launched from — often Program Files or System32 — not the app directory, and
 *     usually not writable anyway.
 *
 * So `fs.writeFile` threw ENOENT, validateSyntax returned `{valid:false}`, FORGE
 * ran three repair cycles that each failed identically, and the user was told
 * "unable to generate functional code". The model was never the problem: a
 * filesystem path was being reported as a code-quality failure, which sent the
 * diagnosis in exactly the wrong direction.
 *
 * os.tmpdir() is guaranteed to exist and be writable on every platform, and these
 * files are transient by definition.
 */
const SYNTAX_TMP_DIR = () => path.join(os.tmpdir(), 'cairn-syntax');

async function writeScratch(name, code) {
    const dir = SYNTAX_TMP_DIR();
    await fs.mkdir(dir, { recursive: true });
    const p = path.join(dir, name);
    await fs.writeFile(p, code, 'utf8');
    return p;
}

/**
 * Stage A: Static Syntax Parsing
 */
/**
 * ─────────────────────────────────────────────────────────────────────────────
 * TOOLCHAIN PROBING — why this is not just `exec(checker)`
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The naive syntax check runs an external checker and treats a non-zero exit as
 * "your code is broken". That is wrong, and wrong in the most damaging direction,
 * because a non-zero exit has two completely different causes:
 *
 *   (a) the code really does have a syntax error   → repairing it is correct
 *   (b) the checker could not run at all           → repairing it is futile
 *
 * Case (b) is not hypothetical. On a stock Windows 11 machine `python` resolves to
 * the Microsoft Store app-execution alias, which prints "Python was not found" and
 * exits 9009. It looks exactly like a failed compile. FORGE would then run three
 * repair cycles on perfectly valid Python, each failing identically, and report
 * "unable to generate functional code" — blaming the model for a missing PATH entry.
 *
 * The two cases cannot be told apart by reading stderr, because that means guessing
 * at message strings across interpreter versions and locales. So we do not guess.
 *
 * CANARY PROBE. Before trusting a checker we make it judge two programs whose
 * verdicts we already know: one that must parse, and one that must not. A usable
 * checker accepts the first and rejects the second. Anything else — a missing
 * binary, a Store stub, a checker that exits 0 unconditionally, a broken install —
 * fails the probe, and we then decline to hold an opinion about the real code.
 *
 * The probe catches the "always passes" failure as well as the "always fails" one.
 * A checker that rubber-stamps everything is the more dangerous of the two: it
 * produces confident approval of code nothing ever looked at.
 *
 * WHAT UNCHECKED MEANS. `{valid: true, checked: false}`. Not blocking, not
 * asserting. The code proceeds to CRUCIBLE, which is the more authoritative stage
 * anyway — a Docker container carries its own Python and does not care what is
 * installed on the host. And the final assurance grade reflects that nothing
 * parsed it, so the disclosure stays honest.
 *
 * The rule this file now obeys: CAIRN may refuse to judge, but it may never blame
 * the operator's code for its own missing tools.
 */

/** Known-good and known-bad canaries per language. */
const CANARY = {
    javascript: { good: 'const a = 1;\n', bad: 'const = ;\nfunction (\n' },
    python: { good: 'a = 1\n', bad: 'def (:\n  pass\n' },
    powershell: { good: '$a = 1\n', bad: 'if ( { \n' },
};

/**
 * Candidate binaries, in preference order.
 *
 * `py -3` is included for Windows because the launcher is frequently present when
 * `python` is not, and `python3` because it is the norm everywhere else. Trying
 * one name and concluding "no Python here" would be a false negative on a machine
 * that has a perfectly good interpreter under a different name.
 */
const INTERPRETERS = {
    python: [
        { bin: 'python', pre: [] },
        { bin: 'python3', pre: [] },
        { bin: 'py', pre: ['-3'] },
    ],
    powershell: [
        { bin: 'powershell', pre: ['-NoProfile', '-NonInteractive'] },
        { bin: 'pwsh', pre: ['-NoProfile', '-NonInteractive'] },
    ],
};

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * `stderr` IS THE PROGRAM'S STDERR. NOTHING ELSE MAY BE PUT IN IT.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * This used to read `stderr: String(stderr || err?.message || '')`, and that one
 * `||` produced the worst artefact this project has yet put in the vault.
 *
 * Node's `execFile` error message for a non-zero exit is
 * `Command failed: <the entire command line>`. It is a description of the
 * INVOCATION, written by Node — it is not output, and it contains no information
 * about the code under test. Falling back to it is only ever reached when the
 * program printed nothing to stderr, which is precisely when there is nothing to
 * report.
 *
 * And the PowerShell checker prints to STDOUT by construction: `checkerArgs`
 * builds `$e | ForEach-Object { $_.Message }`, so every real parse error goes to
 * stdout and stderr is empty. Measured on a file with two genuine parse errors:
 *
 *   stdout : "Missing closing '}' in statement block or type definition.\r\n
 *             Missing closing ')' after expression in 'if' statement."
 *   stderr : ""
 *   reported as the syntax error: "Command failed: powershell -NoProfile
 *             -NonInteractive -Command $e = $null; [void][...Parser]::ParseFile(...)"
 *
 * So on 2026-08-13 FORGE generated a Downloads monitor, the checker found a real
 * parse error, and the repair prompt was handed CAIRN's own checker command line
 * as "the syntax error in your code". The model did the only thing that string
 * supports: it rewrote the script to BE that command. Iteration 2 parsed cleanly
 * — of course it did, it is our own valid PowerShell — passed Strix, was graded
 * `success: true`, and `monitor_downloads.ps1` was saved to the operator's vault
 * containing the syntax checker instead of their monitor. Running it produced
 * "Could not find file ...\cairn-syntax\syntax_check_....ps1", because the temp
 * file it names is unlinked in this module's own `finally`.
 *
 * Every downstream symptom the operator reported traces to this line.
 *
 * `errorMessage` is kept as its own field: it is genuinely useful for diagnosing
 * a spawn or timeout, and useless as a statement about the code. Naming it
 * separately is what stops the next reader reaching for it as a fallback.
 */
function runProc(bin, args, opts = {}) {
    return new Promise((resolve) => {
        // A syntax checker parses generated code; it has no business holding a
        // decrypted API key while it does so. Scrubbed here rather than at the
        // four call sites, because this is the layer every checker reaches — the
        // lesson daemon/manager.js records after the same fix had to be applied
        // twice. `...opts` stays last so a caller can still override, but no
        // caller does.
        execFile(
            bin,
            args,
            { timeout: 15000, windowsHide: true, env: childEnv(), ...opts },
            (err, stdout, stderr) => {
                resolve({
                    ok: !err,
                    code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
                    spawnFailed: Boolean(err && (err.code === 'ENOENT' || err.errno === -4058)),
                    stdout: String(stdout || ''),
                    stderr: String(stderr || ''),
                    // Node's account of the invocation. NOT output. Never a diagnosis.
                    errorMessage: err ? String(err.message || '') : '',
                });
            },
        );
    });
}

/**
 * What the checker actually said about the code, or null if it said nothing.
 *
 * Both streams, in the order the diagnosis is most likely to arrive: the
 * PowerShell harness writes parse errors to stdout, while a malformed `-Command`
 * or a Python traceback lands on stderr. Taking one and ignoring the other is how
 * the real errors were discarded in the first place.
 *
 * Returns null — not '' — when neither stream carried anything, because "the
 * checker rejected this and told us why" and "the checker rejected this and said
 * nothing" are different facts and only the first can drive a repair.
 */
export function checkerDiagnosis(r) {
    const combined = [r.stdout, r.stderr]
        .map((s) => String(s || '').trim())
        .filter(Boolean)
        .join('\n');
    return combined.length > 0 ? combined : null;
}

/** Build the argv that makes a given interpreter parse a file without running it. */
function checkerArgs(lang, cand, file) {
    if (lang === 'python') {
        // compile() rather than py_compile: no __pycache__ written, no side effects,
        // and it raises on exactly the condition we care about.
        return [
            ...cand.pre,
            '-c',
            'import sys;compile(open(sys.argv[1],"rb").read(),sys.argv[1],"exec")',
            file,
        ];
    }
    // Parser::ParseFile reports every parse error through the [ref] rather than
    // throwing, so a clean exit genuinely means "no parse errors" instead of
    // "nothing threw" — those are not the same claim.
    const esc = file.replace(/'/g, "''");
    return [
        ...cand.pre,
        '-Command',
        `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${esc}', [ref]$null, [ref]$e); ` +
            `if ($e -and $e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 } else { exit 0 }`,
    ];
}

const EXT = { python: '.py', powershell: '.ps1' };
const probeCache = new Map();

/**
 * Find a checker for `lang` that demonstrably discriminates good code from bad.
 * Returns { usable, bin, label, reason }. Cached — the toolchain does not change
 * mid-session, and probing costs two process launches.
 */
async function probeChecker(lang) {
    if (probeCache.has(lang)) return probeCache.get(lang);

    const cands = candidateOverride[lang] || INTERPRETERS[lang] || [];
    const tried = [];
    let result = null;

    for (const cand of cands) {
        const goodFile = await writeScratch(`canary_good_${tempFileId()}${EXT[lang]}`, CANARY[lang].good);
        const badFile = await writeScratch(`canary_bad_${tempFileId()}${EXT[lang]}`, CANARY[lang].bad);
        const good = await runProc(cand.bin, checkerArgs(lang, cand, goodFile));
        const bad = await runProc(cand.bin, checkerArgs(lang, cand, badFile));
        await fs.unlink(goodFile).catch(() => {});
        await fs.unlink(badFile).catch(() => {});

        const label = [cand.bin, ...cand.pre].join(' ');
        if (good.spawnFailed) {
            tried.push(`${label}: not installed or not on PATH`);
            continue;
        }
        if (!good.ok) {
            // The Store stub lands here: it exists, it runs, it rejects everything.
            tried.push(
                `${label}: rejected known-valid ${lang} (exit ${good.code}), so its verdicts cannot be trusted`,
            );
            continue;
        }
        if (bad.ok) {
            tried.push(`${label}: accepted known-invalid ${lang}, so it is not actually parsing`);
            continue;
        }
        result = { usable: true, bin: cand.bin, pre: cand.pre, label, reason: null };
        break;
    }

    if (!result) {
        result = {
            usable: false,
            bin: null,
            pre: [],
            label: null,
            reason:
                `No working ${lang} parser on this machine. Tried: ${tried.join('; ') || 'no candidates'}. ` +
                `Syntax was therefore not checked. This says nothing about whether the code is correct.`,
        };
    }
    probeCache.set(lang, result);
    return result;
}

/**
 * Test seam: forget probe results so a changed toolchain is re-detected, and
 * optionally substitute the candidate list.
 *
 * WHY A SEAM RATHER THAN PATH MANIPULATION
 * The obvious way to test "no interpreter here" is to empty PATH. That does not
 * work on Windows: CreateProcess searches the application directory, the current
 * directory, System32 and the Windows directory before it ever consults PATH, and
 * the Python launcher `py.exe` installs into C:\Windows — so it is found with PATH
 * empty. A test built on clearing PATH therefore passes on POSIX and quietly fails
 * to test anything on the platform that motivated the work.
 *
 * Overriding the candidate list expresses the intent directly and behaves the same
 * everywhere. Substituted candidates are still probed exactly like real ones — the
 * seam replaces which binaries are tried, never whether they are verified.
 *
 * @param {Object<string, Array<{bin: string, pre: string[]}>>|null} candidates
 */
export function resetToolchainProbe(candidates = null) {
    probeCache.clear();
    for (const k of Object.keys(candidateOverride)) delete candidateOverride[k];
    if (candidates) Object.assign(candidateOverride, candidates);
}

const candidateOverride = {};

/**
 * Report what this machine can and cannot verify, with the evidence for each.
 * Surfaced to the operator so the limits are visible before they matter, rather
 * than discovered from a confusing failure later.
 *
 * TWO FACTS PER LANGUAGE, NEVER ONE (ADR-0013 rule 4).
 *
 * `execution` and `syntax` are independent and are fixed by different things:
 * pulling an image makes a language runnable and does not give it a parser.
 * Collapsing them into a single "ready" badge is wrong for one of them, and
 * wrong in the direction that over-promises — an operator told "Go: ready" who
 * then receives `static_only` was given a verification-shaped promise the
 * machinery never made.
 *
 * The list comes from the registry, so a registered runtime cannot execute
 * without appearing here. Before this, the loop was hardcoded to
 * `['python','powershell']`, which meant a fourth language could run while being
 * absent from the report that exists to state the limits.
 */
export async function describeVerificationCapability() {
    const [{ allLanguages }, { describeExecutionCapability }] = await Promise.all([
        import('../utils/languageRegistry.js'),
        import('../utils/sandbox.js'),
    ]);
    const languages = await allLanguages();
    const execution = await describeExecutionCapability();

    const out = {};
    for (const [name, cfg] of Object.entries(languages)) {
        let syntax;
        if (name === 'javascript') {
            // No PATH dependency and no child process: it parses inside the
            // process currently executing, so it cannot be absent.
            syntax = { checker: 'in-process V8 parser', usable: true, reason: null };
        } else if (INTERPRETERS[name]) {
            const p = await probeChecker(name);
            syntax = { checker: p.label, usable: p.usable, reason: p.reason };
        } else {
            // A registered runtime CAIRN has no parser for. Stated plainly,
            // because this is the limitation an operator will not otherwise
            // discover until a grade comes back lower than they expected — and
            // unlike a missing image, there is nothing they can do about it.
            syntax = {
                checker: null,
                usable: false,
                reason: `CAIRN has no syntax checker for ${name}, so code in this language is executed without ever being parsed. Pulling the image does not change this.`,
            };
        }

        out[name] = {
            displayName: cfg.displayName || name,
            source: cfg.source || 'builtin',
            execution: execution[name] || {
                state: 'unknown',
                image: cfg.image,
                digest: null,
                reason: 'Execution readiness was not established.',
            },
            syntax,
            // Kept so existing callers reading `.checker` / `.usable` keep working.
            checker: syntax.checker,
            usable: syntax.usable,
            reason: syntax.reason,
        };
    }
    return out;
}

/**
 * The same report as one line per language, for a prompt.
 *
 * Capability, never availability. `"Available Sandbox Verified Runtimes: Python,
 * JavaScript, Go"` tells a coder model that Go is sandbox-verified; the model
 * then picks Go confidently and the operator gets `static_only` under a heading
 * that says verified. That is the `run_daemon_script` defect — hand a model a
 * success-shaped string and it writes a coherent report around it.
 */
export async function describeRuntimesForPrompt() {
    const cap = await describeVerificationCapability();
    const lines = Object.entries(cap).map(([name, c]) => {
        const bits = [];
        if (c.execution.state === 'ready') bits.push('sandboxed execution available');
        else if (c.execution.state === 'image-missing')
            bits.push('STATIC ONLY - container image not present');
        else if (c.execution.state === 'docker-unavailable') bits.push('STATIC ONLY - Docker is not running');
        else bits.push('execution readiness unknown');
        bits.push(c.syntax.usable ? 'syntax checked' : 'NO syntax checker');
        return `- ${name}: ${bits.join('; ')}`;
    });
    return (
        'RUNTIMES ON THIS MACHINE, and what can actually be established for each.\n' +
        'Do not describe a language as verified because it appears here; the note beside it is the claim.\n' +
        lines.join('\n')
    );
}

/**
 * Stage A: Static Syntax Parsing.
 *
 * @returns {{valid: boolean, checked: boolean, checker: string|null, error: string|null, reason: string|null}}
 *   `checked: false` means no opinion was formed. Callers MUST NOT treat that as a
 *   defect to repair — see the toolchain-probing note above.
 */
export async function validateSyntax(code, language = 'javascript') {
    const lang = (language || 'javascript').toLowerCase();
    const unchecked = (reason) => ({ valid: true, checked: false, checker: null, error: null, reason });

    // Anything unexpected in here — an unwritable temp dir, a hung binary, a bad
    // argument from a caller — is a failure of the checker, not of the code. It
    // degrades to "no opinion". The one outcome never permitted is for a fault in
    // this function to surface as a verdict against the operator's code.
    try {
        return await runSyntaxCheck(code, lang, unchecked);
    } catch (e) {
        return unchecked(`The ${language} syntax checker failed to run: ${e.message}`);
    }
}

/** The CommonJS wrapper's parameters, so top-level `return` parses as it runs. */
const CJS_WRAPPER_PARAMS = ['exports', 'require', 'module', '__filename', '__dirname'];

/**
 * Parse JavaScript in this process, without running it.
 *
 * This used to spawn `process.execPath --check` with ELECTRON_RUN_AS_NODE=1,
 * which in a packaged build meant the shipped binary had to keep Electron's
 * RunAsNode fuse on — and with it on, the installed app under Program Files is
 * a general-purpose Node interpreter for anyone who sets one variable. The fuse
 * is now off (`scripts/electron-fuses.cjs`), so that spawn would launch the GUI
 * instead of a parser.
 *
 * A script goes through `vm.compileFunction` with the CommonJS wrapper: that is
 * V8 compiling it exactly as `node --check` does for a `.js` file, and nothing
 * is executed. A module goes to acorn, because V8's module compiler is only
 * reachable behind `--experimental-vm-modules`; acorn is already in production
 * for `src/security/javascriptAst.js`.
 *
 * Only a SyntaxError is a verdict on the code. Anything else thrown is a fault
 * in the checker and propagates to `validateSyntax`, which reports no opinion.
 */
function checkJavaScript(code) {
    const isModule = /^\s*(import\s|export\s|export\{|import\{)/m.test(code);
    try {
        if (isModule) {
            parseModule(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
        } else {
            vm.compileFunction(code, CJS_WRAPPER_PARAMS, { filename: 'generated.js' });
        }
        return { valid: true, checked: true, checker: jsCheckerLabel(isModule), error: null, reason: null };
    } catch (e) {
        if (e?.name !== 'SyntaxError') throw e;
        return {
            valid: false,
            checked: true,
            checker: jsCheckerLabel(isModule),
            error: jsDiagnosis(e, isModule),
            reason: null,
        };
    }
}

function jsCheckerLabel(isModule) {
    return isModule ? 'acorn (ES module parser, in process)' : 'V8 parser (in process)';
}

/**
 * V8's stack for a compile error opens with the same caret block `node --check`
 * prints (`generated.js:2`, the line, the caret, the message); the frames after
 * it are this process's call stack and say nothing about the code.
 */
function jsDiagnosis(e, isModule) {
    if (isModule) return `SyntaxError: ${e.message}`;
    const lines = String(e.stack || '').split('\n');
    const kept = lines
        .filter((l) => !/^\s+at\s/.test(l))
        .join('\n')
        .trim();
    return kept || `SyntaxError: ${e.message}`;
}

async function runSyntaxCheck(code, lang, unchecked) {
    if (typeof code !== 'string') {
        return unchecked('No code was supplied to the syntax checker.');
    }

    if (lang === 'js' || lang === 'javascript' || lang === 'node') {
        return checkJavaScript(code);
    }

    if (lang === 'python' || lang === 'py' || lang === 'powershell' || lang === 'ps1') {
        const key = lang === 'py' ? 'python' : lang === 'ps1' ? 'powershell' : lang;
        const probe = await probeChecker(key);
        if (!probe.usable) return unchecked(probe.reason);

        const file = await writeScratch(`syntax_check_${tempFileId()}${EXT[key]}`, code);
        try {
            const r = await runProc(probe.bin, checkerArgs(key, probe, file));
            if (r.spawnFailed) {
                // Disappeared between probe and use. Re-probe next time.
                probeCache.delete(key);
                return unchecked(`${probe.label} became unavailable mid-run.`);
            }
            if (r.ok) return { valid: true, checked: true, checker: probe.label, error: null, reason: null };

            // ── A REJECTION WITH NO DIAGNOSIS IS NOT A VERDICT ───────────────
            // The canary probe already refuses to trust a checker that cannot
            // discriminate. This is the same rule one level down: a checker that
            // rejects the code and then cannot say why has not judged it, and
            // feeding that into the repair loop is how the loop came to be given
            // CAIRN's own command line as a syntax error. `checked: false` never
            // enters a repair and is never reported as a clean parse.
            const diagnosis = checkerDiagnosis(r);
            if (!diagnosis) {
                return unchecked(
                    `${probe.label} exited ${r.code} without reporting anything about the code ` +
                        `(${r.errorMessage || 'no message'}). Syntax was therefore not established either way. ` +
                        `This says nothing about whether the code is correct.`,
                );
            }
            return { valid: false, checked: true, checker: probe.label, error: diagnosis, reason: null };
        } finally {
            await fs.unlink(file).catch(() => {});
        }
    }

    return unchecked(`No syntax checker is wired up for "${lang}".`);
}

/**
 * Stage B: Static pattern pre-filter (formerly "Strix Security Audit").
 * Fast pre-filter for four regex patterns (rm -rf, hardcoded secrets, curl|bash, eval).
 */
export function runStrixAudit(code, language = 'javascript') {
    const issues = [];
    let severity = 'NONE';

    // 1. Check recursive destructive deletion
    if (/(rm\s+-rf\s+[\/\\]|Remove-Item\s+-Recurse\s+-[Ff]orce\s+[\/\\]|del\s+\/f\s+\/s\s+\/q)/i.test(code)) {
        issues.push('CRITICAL: Code contains unconstrained recursive filesystem deletion pattern.');
        severity = 'CRITICAL';
    }

    // 2. Check hardcoded secrets / API keys
    if (/(api_key|secret_key|private_key|password)\s*[:=]\s*['"][a-zA-Z0-9_\-]{16,}['"]/i.test(code)) {
        issues.push('HIGH: Hardcoded API secret or credential detected in source text.');
        if (severity !== 'CRITICAL') severity = 'HIGH';
    }

    // 3. Check pipe-to-shell remote code execution
    if (/(curl|wget)\s+.*\|\s*(bash|sh|powershell|cmd)/i.test(code)) {
        issues.push('HIGH: Remote script download directly piped to shell execution.');
        if (severity !== 'CRITICAL') severity = 'HIGH';
    }

    // 4. Check unescaped eval/system injection
    if (/(eval\s*\(|exec\s*\(\s*`|child_process\.exec\s*\(\s*[^,\n]*\$\{)/i.test(code)) {
        issues.push(
            'MEDIUM: Dynamic code evaluation or string interpolation in sub-process shell execution.',
        );
        if (severity === 'NONE') severity = 'MEDIUM';
    }

    const pass = severity !== 'HIGH' && severity !== 'CRITICAL';

    return {
        pass,
        severity,
        issues,
        alertMessage: pass
            ? null
            : ` [STATIC PATTERN CHECK BLOCKED] Known-bad pattern detected [${severity}]:\n- ${issues.join('\n- ')}\n(This is a fast pre-filter for obvious attack shapes, not a full security audit — passing it does not mean the code is safe.)`,
    };
}

/**
 * Multi-Stage Verification & Repair Loop (Frontier Verification Cycle)
 */
export async function verifyAndRepairCode({
    instruction,
    initialCode,
    language = 'javascript',
    broadcastMsg,
    traceId,
}) {
    let currentCode = initialCode;
    let iteration = 0;
    const maxAutoIterations = 3;
    const defectHistory = [];
    const startedAtMs = Date.now();
    const MAX_VERIFY_BUDGET_MS = 75_000;

    logAudit('FORGE_VERIFICATION_STARTED', { traceId, instruction, language });

    while (iteration < maxAutoIterations) {
        if (iteration > 0 && Date.now() - startedAtMs >= MAX_VERIFY_BUDGET_MS) {
            logAudit('FORGE_VERIFICATION_BUDGET_EXCEEDED', {
                traceId,
                iteration,
                elapsedSeconds: Math.round((Date.now() - startedAtMs) / 1000),
            });
            if (broadcastMsg) {
                broadcastMsg({
                    type: 'status',
                    stage: 'verifying',
                    message: `FORGE: verification time budget reached (${Math.round((Date.now() - startedAtMs) / 1000)}s) — concluding verification loop.`,
                });
            }
            break;
        }

        iteration++;
        if (broadcastMsg) {
            broadcastMsg({
                type: 'status',
                stage: 'verifying',
                message: `FORGE Verification Pass ${iteration}/${maxAutoIterations} (Syntax + Strix Audit)...`,
            });
        }

        // 1. Run Strix Security Audit
        const strixResult = runStrixAudit(currentCode, language);
        if (!strixResult.pass) {
            logAudit('STRIX_SECURITY_BLOCK', { traceId, strixResult });
            if (broadcastMsg) {
                broadcastMsg({ type: 'error', message: strixResult.alertMessage });
            }
            // Emit pillar contract audit for blocked path — ensures absolute observability:
            // every FORGE execution (passed, failed, or blocked) produces an audit record.
            const blockedPayload = {
                code: currentCode,
                language,
                crucibleResult: {
                    sandboxed: false,
                    method: 'strix_block',
                    blockedByStrix: true,
                    reason: strixResult.alertMessage,
                },
            };
            const blockedValidation = validatePillarContract('forge', blockedPayload);
            await logPillarContractAudit(traceId, 'FORGE', blockedPayload, blockedValidation, 'strix');
            return {
                success: false,
                code: currentCode,
                blockedByStrix: true,
                strixResult,
                message: strixResult.alertMessage,
            };
        }

        // 2. Run Syntax Check
        const syntaxResult = await validateSyntax(currentCode, language);

        // `checked === false` means no parser could be trusted on this machine, not
        // that the code is fine. It must never enter the repair loop — there is
        // nothing to repair — and it must never be reported as a clean parse.
        const syntaxUnchecked = syntaxResult.checked === false;

        if (syntaxResult.valid) {
            await logAudit(
                traceId || 'forge_trace',
                'FORGE',
                syntaxUnchecked
                    ? `FORGE Stage 1 Syntax NOT CHECKED (${language.toUpperCase()})`
                    : `FORGE Stage 1 Syntax Verified (${language.toUpperCase()})`,
                syntaxUnchecked
                    ? `No usable ${language} parser on this machine, so syntax was not checked. ${syntaxResult.reason} Strix pattern pre-filtering passed. Proceeding to sandboxed execution, which does not depend on the host toolchain.`
                    : `Synthesised ${language.toUpperCase()} code passed static AST/syntax parsing (${syntaxResult.checker}) and Strix pre-filtering cleanly.`,
                {
                    language,
                    valid: true,
                    syntaxChecked: !syntaxUnchecked,
                    checker: syntaxResult.checker,
                    uncheckedReason: syntaxResult.reason || null,
                    strixPassed: true,
                    codeSnippet: currentCode.slice(0, 300),
                },
                'FORGE',
            );

            // 3. Stage C: CRUCIBLE Sandboxed execution
            const runtimeCheck = await runInSandbox(currentCode, language, { timeoutSeconds: 10, traceId });

            if (!runtimeCheck.sandboxed) {
                logAudit('FORGE_RUNTIME_VERIFICATION_UNAVAILABLE', { traceId, reason: runtimeCheck.reason });
                if (broadcastMsg) {
                    broadcastMsg({
                        type: 'status',
                        stage: 'verified_partial',
                        message: `WARNING Syntax and pattern checks passed. Runtime verification unavailable: ${runtimeCheck.reason}`,
                    });
                }
                const resultObj = {
                    success: true,
                    code: currentCode,
                    iterations: iteration,
                    defectLog: defectHistory,
                    runtimeVerified: false,
                    // All three travel together. syntaxChecked alone cannot be
                    // rendered honestly: a consumer seeing only `false` cannot
                    // tell "no parser existed" from "the field was never set",
                    // and defaulting an absent field to "not checked" states a
                    // negative the verifier never asserted.
                    syntaxChecked: !syntaxUnchecked,
                    checker: syntaxResult.checker,
                    uncheckedReason: syntaxResult.reason || null,
                    // Both stages disclosed together. If neither the host parser nor
                    // the sandbox could look at this code, saying only "runtime
                    // unavailable" would imply the syntax stage had vouched for it.
                    verificationCaveat: syntaxUnchecked
                        ? `${syntaxResult.reason} ${runtimeCheck.reason}`
                        : runtimeCheck.reason,
                    crucibleResult: runtimeCheck,
                };

                const forgePayload = {
                    code: currentCode,
                    language,
                    targetPath: '',
                    crucibleResult: runtimeCheck,
                };
                // BLOCKING, like the site ~180 lines below this one. That site was
                // fixed and this one was not — the same defect, in the same file,
                // on the other success return. E2 / handover §88.2.
                const forgeValidation = enforcePillarContract('forge', forgePayload, {
                    throwOnBlock: false,
                });
                await logPillarContractAudit(
                    traceId,
                    'forge',
                    forgePayload,
                    forgeValidation,
                    'forge-verifier',
                );
                if (forgeValidation.blocked) {
                    logAudit('FORGE_CONTRACT_BLOCK', { traceId, errors: forgeValidation.errors });
                    return {
                        success: false,
                        code: currentCode,
                        blockedByContract: true,
                        message: `FORGE contract violation — the verification result is not well-formed, so this code cannot be reported as verified: ${forgeValidation.errors.join('; ')}`,
                    };
                }

                return resultObj;
            }

            if (!runtimeCheck.ranSuccessfully) {
                defectHistory.push({
                    iteration,
                    runtimeError: runtimeCheck.reason,
                    runtimeOutput: runtimeCheck.output,
                });
                logAudit('FORGE_RUNTIME_VERIFICATION_FAILED', { traceId, iteration, runtimeCheck });
                if (broadcastMsg) {
                    broadcastMsg({
                        type: 'status',
                        stage: 'repairing',
                        message: `FORGE: code passed syntax but failed in sandboxed execution (Attempt ${iteration}/${maxAutoIterations})...`,
                    });
                }
                const forgeModel = getBestModelForCapability('forge');
                const runtimeRepairPrompt = `You are FORGE, the Autonomous Code Engine.
Your code passed syntax checking but FAILED when actually executed in a sandbox:
--- RUNTIME ERROR / OUTPUT ---
${runtimeCheck.output || runtimeCheck.reason}
-------------------------------

Original User Instruction: ${instruction}

Failed Code:
\`\`\`${language}
${currentCode}
\`\`\`
${renderPriorAttempts(defectHistory, iteration)}

INSTRUCTIONS: Fix the runtime defect. Return ONLY the raw executable ${language} code inside a code block.`;
                try {
                    const repairOutput = await runLocalModel(
                        forgeModel,
                        [{ role: 'user', content: runtimeRepairPrompt }],
                        'You are FORGE Autonomous Coder.',
                    );
                    const repair = extractRepairedCode(repairOutput);
                    if (!repair.code) {
                        // Naming the real fault rather than feeding prose forward as
                        // code. The next iteration would otherwise syntax-check the
                        // model's reply and report the failure as the script's.
                        defectHistory.push({ iteration, modelError: repair.refusal });
                        break;
                    }
                    currentCode = repair.code;
                    continue; // back to top of loop for another full pass
                } catch (e) {
                    defectHistory.push({ iteration, modelError: e.message });
                    break;
                }
            }

            // ── GRADED VERIFICATION ──────────────────────────────────────────
            // Reaching here previously meant "it ran without throwing", which was
            // then reported as verification passing. Code that runs and returns the
            // WRONG answer satisfies that, so the claim was weaker than it sounded.
            //
            // verifyExecution grades against the instruction: behavioural checks,
            // determinism, idempotence. A failing behavioural check now sends the
            // code back for repair instead of shipping it with a green tick.
            const graded = await verifyExecution(currentCode, {
                instruction,
                language,
                traceId,
                determinismRuns: 2, // 3 sandbox launches per pass is already slow
                checkIdempotence: true,
                // Reuse the run we just did. Without this the code is executed
                // once here and again as verifyExecution's stage 1 — and on
                // Windows Sandbox the second launch collides with the first
                // (one instance system-wide), returns "not sandboxed", and caps
                // the grade at static_only while runtimeCheck above says it ran.
                // That contradiction reached the operator as a verbatim capture
                // from a VM printed under the words "nothing was executed".
                firstRun: runtimeCheck,
            });

            const behaviourFailed = graded.checks.some((c) => !c.met);
            if (behaviourFailed && iteration < maxAutoIterations) {
                const failures = graded.checks.filter((c) => !c.met);
                defectHistory.push({ iteration, behaviouralFailures: failures.map((f) => f.detail) });
                logAudit('FORGE_BEHAVIOUR_CHECK_FAILED', { traceId, iteration, failures });
                if (broadcastMsg) {
                    broadcastMsg({
                        type: 'status',
                        stage: 'repairing',
                        message: `FORGE: code ran, but did not do what was asked (${failures.map((f) => f.id).join(', ')}). Repairing (${iteration}/${maxAutoIterations})...`,
                    });
                }

                const forgeModel = getBestModelForCapability('forge');
                const behaviourPrompt = `You are FORGE, the Autonomous Code Engine.
Your code executed successfully in a sandbox but did NOT satisfy the request.

Original instruction: ${instruction}

Failed expectations:
${failures.map((f) => `- ${f.describe}: ${f.detail}`).join('\n')}

Observed output:
${(graded.checks[0] && runtimeCheck.output) || '(none)'}

Failed code:
\`\`\`${language}
${currentCode}
\`\`\`
${renderPriorAttempts(defectHistory, iteration)}

INSTRUCTIONS: Fix the behaviour so the expectations are met. Return ONLY the raw executable ${language} code inside a code block.`;
                try {
                    const repaired = await runLocalModel(
                        forgeModel,
                        [{ role: 'user', content: behaviourPrompt }],
                        'You are FORGE Autonomous Coder.',
                    );
                    const repair = extractRepairedCode(repaired);
                    if (!repair.code) {
                        defectHistory.push({ iteration, modelError: repair.refusal });
                    } else {
                        currentCode = repair.code;
                        continue; // full pass again with the repaired code
                    }
                } catch (e) {
                    defectHistory.push({ iteration, modelError: e.message });
                }
            }

            logAudit('FORGE_VERIFICATION_PASSED', { traceId, iteration, grade: graded.grade });
            if (broadcastMsg) {
                broadcastMsg({
                    type: 'status',
                    stage: 'verified',
                    message: `FORGE verification complete on iteration ${iteration} — assurance grade: ${graded.grade.replace(/_/g, ' ')}.`,
                });
            }

            const resultObj = {
                success: true,
                code: currentCode,
                iterations: iteration,
                defectLog: defectHistory,
                runtimeVerified: true,
                // Absent here until the disclosure block started rendering them,
                // which reported "Syntax: NOT checked" for a run whose audit
                // trail said "FORGE Stage 1 Syntax Verified". A disclosure is
                // only as honest as the fields it is given.
                syntaxChecked: !syntaxUnchecked,
                checker: syntaxResult.checker,
                uncheckedReason: syntaxResult.reason || null,
                crucibleResult: runtimeCheck,
                // The graded result travels with the code so callers can disclose
                // the real strength rather than a binary pass/fail.
                assuranceGrade: graded.grade,
                verification: graded,
                disclosure: graded.disclosure,
            };

            const forgePayload = {
                code: currentCode,
                language,
                targetPath: '',
                crucibleResult: runtimeCheck,
            };
            const forgeValidation = validatePillarContract('forge', forgePayload);
            await logPillarContractAudit(traceId, 'forge', forgePayload, forgeValidation, 'forge-verifier');

            // H-5: FORGE is a BLOCKING pillar. If the payload cannot state what
            // CRUCIBLE concluded, there is no basis for treating this code as
            // verified, so it must not be returned as a success. Previously this
            // logged the violation and returned the code anyway — which is how an
            // unverified artifact reaches the vault wearing a passing audit record.
            if (!forgeValidation.valid) {
                const detail = forgeValidation.errors.join('; ');
                logAudit('FORGE_CONTRACT_BLOCK', { traceId, errors: forgeValidation.errors });
                return {
                    success: false,
                    code: currentCode,
                    blockedByContract: true,
                    message: `FORGE contract violation — the verification result is not well-formed, so this code cannot be reported as verified: ${detail}`,
                };
            }

            return resultObj;
        }

        // Record Defect
        defectHistory.push({
            iteration,
            syntaxError: syntaxResult.error,
            strixIssues: strixResult.issues,
        });

        // 3. Re-prompt FORGE model to fix syntax error
        if (broadcastMsg) {
            broadcastMsg({
                type: 'status',
                stage: 'repairing',
                message: `FORGE Repairing code syntax (Attempt ${iteration}/${maxAutoIterations})...`,
            });
        }

        const forgeModel = getBestModelForCapability('forge');
        const repairPrompt = `You are FORGE, the Autonomous Code Engine.
The previous code you generated failed static syntax verification with the following error:
--- SYNTAX ERROR ---
${syntaxResult.error}
--------------------

Original User Instruction: ${instruction}

Failed Code:
\`\`\`${language}
${currentCode}
\`\`\`
${renderPriorAttempts(defectHistory, iteration)}

INSTRUCTIONS: Fix the syntax error cleanly. Return ONLY the raw executable ${language} code inside a code block. Do NOT include Markdown conversational text outside the code block.`;

        try {
            const repairOutput = await runLocalModel(
                forgeModel,
                [{ role: 'user', content: repairPrompt }],
                'You are FORGE Autonomous Coder.',
            );
            const repair = extractRepairedCode(repairOutput);
            if (!repair.code) {
                defectHistory.push({ iteration, modelError: repair.refusal });
                break;
            }
            currentCode = repair.code;
        } catch (e) {
            defectHistory.push({ iteration, modelError: e.message });
            break;
        }
    }

    // If max auto iterations reached without success, construct Defect Log &
    // Investigation Report.
    //
    // The line that built this used `d.syntaxError || d.modelError`, but runtime
    // entries carry `runtimeError` / `runtimeOutput`. Any iteration that failed at
    // runtime therefore rendered as:
    //
    //     - Iteration 1: undefined
    //
    // A report that asserts a defect exists and then cannot name it is worse than
    // no report: the operator is told something is wrong, given nothing to act on,
    // and left assuming their code is at fault. Every known field is now
    // considered, and an entry with none of them says so explicitly rather than
    // printing `undefined`.
    // The first version of this picked ONE field with `||`. That produced
    // "Execution failed inside the sandbox — see output." three times over, with
    // no output anywhere in the report — a message that names its own missing
    // evidence and instructs the reader to go and look at it. `runtimeError` won
    // the `||` and `runtimeOutput`, which held the only actionable detail, was
    // never rendered.
    //
    // A summary line and the evidence behind it are not alternatives. Both are
    // shown, always.
    const describeDefect = (d) => {
        const summary = d.syntaxError || d.modelError || d.runtimeError || d.securityError || null;
        const output = d.runtimeOutput ? String(d.runtimeOutput).trim() : '';

        if (!summary && !output) {
            return (
                `- Iteration ${d.iteration}: this cycle failed but recorded no error text. ` +
                `That is a defect in CAIRN's reporting, not evidence about your code.`
            );
        }

        const lines = [`- Iteration ${d.iteration}: ${String(summary || 'failed').trim()}`];
        if (output) {
            // Bounded, because a runaway script can produce megabytes and an
            // unreadable report is a report nobody reads. Truncation is stated so
            // it cannot be mistaken for the whole story.
            const MAX = 1500;
            const shown =
                output.length > MAX
                    ? `${output.slice(0, MAX)}\n… (${output.length - MAX} more characters)`
                    : output;
            lines.push(
                `  Output:\n${shown
                    .split('\n')
                    .map((l) => `    ${l}`)
                    .join('\n')}`,
            );
        } else if (summary && /see output/i.test(summary)) {
            // The exact case that produced the useless report. If a message
            // promises output, the absence of that output is itself the finding.
            lines.push(
                `  No output was captured, so the reason for the failure is unknown. ` +
                    `This is a gap in CAIRN's reporting, not evidence about your code.`,
            );
        }
        return lines.join('\n');
    };

    const defectReport = ` FORGE Defect Log & Investigation Report (Trace: \`${traceId || 'N/A'}\`)
FORGE performed ${iteration} automated verification cycles against the code as ${language}. It was not able to reach a clean result.

**Defects Identified:**
${defectHistory.length ? defectHistory.map(describeDefect).join('\n') : '- No per-iteration detail was recorded.'}

**Before assuming the code is wrong:** check that ${language} is the language you expected. A script checked against the wrong parser fails on its first line and cannot be repaired by any number of cycles.

Status: Auto-repair paused. You can extend the investigation cycles or refine the instruction.`;

    if (broadcastMsg) {
        broadcastMsg({ type: 'defect_report', report: defectReport, defectHistory });
    }

    return {
        success: false,
        code: currentCode,
        iterations: iteration,
        defectReport,
        defectHistory,
        needsUserExtension: true,
    };
}
