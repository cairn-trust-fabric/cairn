/**
 * tests/verification_disclosure.test.js
 * -------------------------------------
 * The assurance grade and the execution output are measured, never authored.
 *
 * THE FABRICATION THIS LOCKS OUT
 * Asked to write and verify a script and report the grade and the output, CAIRN
 * answered "Assurance Grade: High", claimed the script had been saved and
 * executed, and printed a block of plausible Windows version output. No script
 * was saved, nothing ran, and "High" is not a grade this system has ever been
 * able to produce — which is the tell: it could only have been composed by the
 * synthesiser out of the shape of the request.
 *
 * Two independent things must hold, and this suite checks both:
 *   1. The block is rendered from the measured result, and says "not executed"
 *      when nothing executed.
 *   2. The synthesiser is told it has not seen the grade or the output, on every
 *      code-generating action and on both routing paths.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    renderVerificationDisclosure,
    codeVerificationGag,
} from '../src/orchestrator/verificationDisclosure.js';
import { GRADE } from '../src/forge/assuranceGrades.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const executedResult = {
    assuranceGrade: GRADE.SANDBOX_EXECUTED,
    syntaxChecked: true,
    checker: 'pwsh -NoProfile',
    crucibleResult: {
        sandboxed: true,
        method: 'docker',
        assuranceTier: GRADE.SANDBOX_EXECUTED,
        ranSuccessfully: true,
        output: 'Linux 6.1.0-generic\nUnix',
        reason: null,
    },
};

const staticResult = {
    assuranceGrade: GRADE.STATIC_ONLY,
    syntaxChecked: false,
    checker: null,
    uncheckedReason: 'no working powershell parser on this machine',
    crucibleResult: {
        sandboxed: false,
        method: 'environment_unavailable',
        assuranceTier: GRADE.STATIC_ONLY,
        ranSuccessfully: null,
        output: '',
        reason: 'Windows Sandbox is not enabled on this host',
    },
};

describe('Verification disclosure — measured, not narrated', () => {
    test('nothing is rendered when no code was generated', () => {
        // An empty scaffold would imply verification ran and found nothing to
        // say, which is a different claim from "this turn generated no code".
        expect(renderVerificationDisclosure(null)).toBe('');
        expect(renderVerificationDisclosure(undefined)).toBe('');
    });

    test('a real sandbox run reports the grade, the environment and verbatim output', () => {
        const block = renderVerificationDisclosure(executedResult);
        expect(block).toContain(GRADE.SANDBOX_EXECUTED);
        expect(block).toContain('pwsh -NoProfile');
        expect(block).toContain('isolated Docker container');
        expect(block).toContain('completed without error');
        // Verbatim: the exact captured text, not a summary of it.
        expect(block).toContain('Linux 6.1.0-generic');
        // And it must state what the grade does NOT cover.
        expect(block).toMatch(/not a check that the output is correct/i);
    });

    test('a static-only result says plainly that nothing executed, and why', () => {
        const block = renderVerificationDisclosure(staticResult);
        expect(block).toContain(GRADE.STATIC_ONLY);
        expect(block).toMatch(/NOT executed/);
        expect(block).toContain('Windows Sandbox is not enabled on this host');
        // An unchecked parser is reported as prominently as a passing one —
        // an unstated absence reads as a pass.
        expect(block).toMatch(/Syntax: NOT checked/);
        expect(block).toContain('no working powershell parser on this machine');
        // Must not imply the script is broken.
        expect(block).toMatch(/NOT evidence the script is faulty/i);
    });

    test('a static-only result never shows an output block', () => {
        // There is no output when nothing ran. Rendering an empty code fence
        // invites the reader to believe the run produced silence.
        const block = renderVerificationDisclosure(staticResult);
        expect(block).not.toContain('Output captured from the run');
    });

    test('a failed sandbox run is reported as failed, not as absent', () => {
        const failed = {
            assuranceGrade: GRADE.SANDBOX_EXECUTED,
            syntaxChecked: true,
            checker: 'node --check',
            crucibleResult: {
                sandboxed: true,
                method: 'docker',
                assuranceTier: GRADE.SANDBOX_EXECUTED,
                ranSuccessfully: false,
                output: 'ReferenceError: x is not defined',
                reason: 'non-zero exit',
            },
        };
        const block = renderVerificationDisclosure(failed);
        expect(block).toMatch(/FAILED during execution/);
        expect(block).toContain('ReferenceError: x is not defined');
    });

    test('CAIRN starting Docker for its own verification run is disclosed', () => {
        const block = renderVerificationDisclosure({
            ...executedResult,
            crucibleResult: { ...executedResult.crucibleResult, environmentStartedByCairn: true },
        });
        expect(block).toMatch(/started by CAIRN for this run/);
    });

    test('long output is truncated with the truncation stated', () => {
        const block = renderVerificationDisclosure({
            ...executedResult,
            crucibleResult: { ...executedResult.crucibleResult, output: 'x'.repeat(5000) },
        });
        expect(block).toMatch(/truncated at 2000 characters/);
        expect(block.length).toBeLessThan(4000);
    });
});

describe('Synthesiser gag — the model is told what it has not seen', () => {
    test('the gag forbids grades, execution claims and output', () => {
        const gag = codeVerificationGag();
        expect(gag).toMatch(/have NOT been told the assurance grade/i);
        expect(gag).toMatch(/have NOT been shown any output/i);
        expect(gag).toMatch(/must not/i);
        // The specific fabricated word is named, because a general prohibition
        // did not stop it: the response said "Assurance Grade: High".
        expect(gag).toContain('High');
    });

    test('the gag forbids DENYING execution, not just claiming it', () => {
        // The first version of this gag only banned claims, so the model
        // asserted the negative instead: "The actual execution of this script
        // was not performed, only its creation was described" — printed directly
        // above a block reporting a successful Docker run. Silencing one
        // direction of a fabrication just redirects it.
        const gag = codeVerificationGag();
        expect(gag).toMatch(/DENY that it was executed/);
        expect(gag).toMatch(/not performed/);
        expect(gag).toMatch(/NOTHING about execution in either direction/i);
    });

    test('no bold markers in operator-facing output', () => {
        // House style: the disclosure is a system report, not a chat message.
        for (const r of [executedResult, staticResult]) {
            expect(renderVerificationDisclosure(r)).not.toContain('**');
        }
    });

    test('an absent syntaxChecked field is reported as unreported, not as unchecked', () => {
        // The renderer shipped defaulting a missing field to "NOT checked",
        // which stated a negative the verifier never asserted — the same
        // fabrication class, pointing the other way.
        const block = renderVerificationDisclosure({
            assuranceGrade: GRADE.SANDBOX_EXECUTED,
            crucibleResult: executedResult.crucibleResult,
        });
        expect(block).toMatch(/Syntax: not reported by the verifier/);
        expect(block).not.toMatch(/Syntax: NOT checked/);
    });

    test('the gag is applied to code actions in the synthesiser prompt', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        const start = src.indexOf('function buildSynthesizerPrompt(');
        expect(start).toBeGreaterThan(-1);
        const body = src.slice(start, src.indexOf('\n}', start));
        expect(body).toContain('codeVerificationGag()');
        // Gated on code actions, not appended to every answer.
        expect(body).toMatch(/isCodeAction/);
        expect(body).toMatch(/save_script/);
        expect(body).toMatch(/execute_command/);
    });

    test('the verification block is rendered at the single exit point', async () => {
        // Was: "both routing paths render the block". That test enumerated the
        // routes known at the time and passed while the spawn_agents route
        // fabricated a full assurance report with no block at all. The property
        // that actually holds is that there is one exit and it renders.
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        const extract = (decl) => {
            const st = src.indexOf(decl);
            let i = src.indexOf('(', st);
            let depth = 0;
            for (; i < src.length; i++) {
                if (src[i] === '(') depth++;
                else if (src[i] === ')' && --depth === 0) break;
            }
            const open = src.indexOf('{', i);
            depth = 0;
            for (let j = open; j < src.length; j++) {
                if (src[j] === '{') depth++;
                else if (src[j] === '}' && --depth === 0) return src.slice(open, j + 1);
            }
            return '';
        };
        const runTurn = extract('async #runTurn(');
        expect(runTurn).toContain('renderVerificationDisclosure(');
        // Both inner routes must feed it from the shared trust chain rather than
        // constructing a result of their own.
        for (const decl of ['async #processIntentInner(', 'async #processIntentLocalFirstInner(']) {
            const body = extract(decl);
            expect({ route: decl, shared: body.includes('#generateVerifiedCode(') }).toEqual({
                route: decl,
                shared: true,
            });
            expect({
                route: decl,
                publishes: body.includes('ctx.verification = generated.verification;'),
            }).toEqual({
                route: decl,
                publishes: true,
            });
        }
    });
});

describe('Agent path — measured verification reaches the finaliser', () => {
    let supervisor;
    let orchestrator;

    beforeAll(async () => {
        supervisor = await fs.readFile(path.join(ROOT, 'src', 'agents', 'supervisor.js'), 'utf8');
        orchestrator = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
    });

    test('executePlan accepts a sink for the verification result', () => {
        // A2 produced a full assurance report — grade, service names, memory
        // total — with NO measured block underneath, because verification runs
        // inside executePlan and its result never left the function. #runTurn
        // had nothing to render, so it correctly rendered nothing, and the
        // agent's own prose was the only thing on screen.
        expect(supervisor).toMatch(/executePlan\(plan, agentName, broadcastMsg = null, sink = null\)/);
    });

    test('the result is published on BOTH the verified and the blocked branch', () => {
        // A blocked verification is a measured outcome too. Publishing only the
        // success would mean the block silently vanishes on exactly the turns
        // where the operator most needs to see why.
        expect((supervisor.match(/sink\.verification = verifyResult/g) || []).length).toBe(2);
    });

    test('every executePlan call site passes the turn context as the sink', () => {
        // Three call sites: the agent route and the two browser fallbacks. One
        // left unsinked is one route silently back to unmeasured prose.
        const all = (orchestrator.match(/executePlan\(/g) || []).length;
        const sinked = (orchestrator.match(/executePlan\([^)]*, ctx\)/g) || []).length;
        expect(sinked).toBe(all);
        expect(all).toBeGreaterThanOrEqual(3);
    });
});

describe('Windows Sandbox — one instance, serialised rather than raced', () => {
    test('launches are serialised and wait instead of failing instantly', async () => {
        // Windows permits exactly one Sandbox VM system-wide. The guard was a
        // check-then-act, and FORGE's repair loop calls the sandbox once per
        // iteration while teardown takes seconds — so the operator got Windows'
        // own modal error, "Only one running instance of Windows Sandbox is
        // allowed", for something they did not do.
        const src = await fs.readFile(path.join(ROOT, 'src', 'utils', 'windowsSandbox.js'), 'utf8');
        expect(src).toContain('serialiseSandbox(');
        expect(src).toContain('runInWindowsSandboxExclusive');
        expect(src).toContain('waitForSandboxToClear(');
        // The public entry point must do nothing except take the lock.
        const entry = src.slice(
            src.indexOf('export async function runInWindowsSandbox(code, opts = {})'),
            src.indexOf('async function runInWindowsSandboxExclusive'),
        );
        expect(entry).toContain('serialiseSandbox(');
        expect(entry).not.toContain('checkWindowsSandboxAvailable(');
    });
});

describe('Self-contradictory results are refused, not rendered', () => {
    // Observed on A2: grade static_only, "ran in a disposable Windows Sandbox
    // VM", a verbatim capture of real VM output, and the closing sentence
    // "static_only means nothing was executed". Every field rendered faithfully;
    // the result object disagreed with itself because two separate sandbox runs
    // fed it. verifier.js ran the code once, then verifyExecution ran it again
    // as its own stage 1 — and Windows permits one Sandbox instance, so run two
    // collided with run one, came back unsandboxed, and capped the grade.
    const contradictory = {
        assuranceGrade: GRADE.STATIC_ONLY,
        syntaxChecked: true,
        checker: 'powershell -NoProfile -NonInteractive',
        crucibleResult: {
            sandboxed: true,
            method: 'windows_sandbox',
            assuranceTier: GRADE.STATIC_ONLY,
            ranSuccessfully: true,
            output: 'OS Caption: Microsoft Windows 11 Enterprise',
        },
    };

    test('the grade is withheld rather than stated', () => {
        const block = renderVerificationDisclosure(contradictory);
        expect(block).toMatch(/Assurance grade: WITHHELD/);
        expect(block).toMatch(/internally inconsistent/);
        // Neither field is picked as the winner: picking would be a guess
        // presented as a measurement.
        expect(block).not.toMatch(/- Assurance grade: `static_only`/);
    });

    test('the contradiction is attributed to CAIRN, not to the script', () => {
        const block = renderVerificationDisclosure(contradictory);
        expect(block).toMatch(/defect in CAIRN, not in your script/);
    });

    test('the closing "nothing was executed" line is suppressed', () => {
        // Printing it under a verbatim capture from a VM is the exact sentence
        // that made the block absurd.
        const block = renderVerificationDisclosure(contradictory);
        expect(block).not.toMatch(/means nothing was executed/);
        // The captured output is still shown — it is real.
        expect(block).toContain('Microsoft Windows 11 Enterprise');
    });

    test('a consistent result is unaffected', () => {
        const ok = {
            ...contradictory,
            assuranceGrade: GRADE.SANDBOX_EXECUTED,
            crucibleResult: { ...contradictory.crucibleResult, assuranceTier: GRADE.SANDBOX_EXECUTED },
        };
        const block = renderVerificationDisclosure(ok);
        expect(block).toContain('- Assurance grade: `sandbox_executed`');
        expect(block).not.toMatch(/WITHHELD/);
    });
});

describe('Environment housekeeping — offered, never performed', () => {
    test('a Windows Sandbox run reports that CAIRN closed it', () => {
        // REPLACED, not repaired. The original asserted the message contained
        // "will not close it for you" — a claim that was false when it was
        // written: windowsSandbox.js already called killSandbox() on every exit
        // path. The test faithfully locked in a statement contradicting the code
        // it was testing, which is how a wrong claim survives a green build.
        //
        // The property now is that the message reports what was MEASURED.
        const run = (sandboxClosed) =>
            renderVerificationDisclosure({
                assuranceGrade: GRADE.SANDBOX_EXECUTED,
                syntaxChecked: true,
                checker: 'powershell',
                crucibleResult: {
                    sandboxed: true,
                    method: 'windows_sandbox',
                    assuranceTier: GRADE.SANDBOX_EXECUTED,
                    ranSuccessfully: true,
                    output: 'ok',
                    sandboxClosed,
                },
            });

        expect(run(true)).toMatch(/CAIRN opened the Windows Sandbox for this run and has closed it/);
        expect(run(false)).toMatch(/still shutting down/);
        // The retired claim must not come back.
        expect(run(true)).not.toMatch(/will not close it for you/);
        expect(run(false)).not.toMatch(/will not close it for you/);
    });

    test('Docker is mentioned only when CAIRN started it, and is never stopped', () => {
        const base = {
            assuranceGrade: GRADE.SANDBOX_EXECUTED,
            syntaxChecked: true,
            checker: 'node --check',
            crucibleResult: {
                sandboxed: true,
                method: 'docker',
                assuranceTier: GRADE.SANDBOX_EXECUTED,
                ranSuccessfully: true,
                output: 'ok',
            },
        };
        // Docker CAIRN found already running is not the operator's problem to
        // hear about — CAIRN changed nothing.
        expect(renderVerificationDisclosure(base)).not.toMatch(/CAIRN started Docker/);

        const started = {
            ...base,
            crucibleResult: { ...base.crucibleResult, environmentStartedByCairn: true },
        };
        const block = renderVerificationDisclosure(started);
        expect(block).toMatch(/CAIRN started Docker for this verification/);
        expect(block).toMatch(/may be hosting containers that have nothing to do with CAIRN/);
        expect(block).toMatch(/Stop it yourself/);
    });

    test('a static-only turn offers no housekeeping — nothing was started', () => {
        expect(renderVerificationDisclosure(staticResult)).not.toMatch(/CAIRN has finished with/);
        expect(renderVerificationDisclosure(staticResult)).not.toMatch(/CAIRN started Docker/);
    });
});

describe('The sandbox is launched once per verification pass', () => {
    test('verifier.js hands its own run to verifyExecution instead of a second launch', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'forge', 'verifier.js'), 'utf8');
        expect(src).toMatch(/firstRun: runtimeCheck/);
    });

    test('verifyExecution uses the supplied run rather than executing again', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'forge', 'verifiedExecution.js'), 'utf8');
        expect(src).toMatch(/firstRun = null/);
        expect(src).toMatch(/const first = firstRun/);
    });

    test('repeat-run checks are skipped AND disclosed on a single-instance sandbox', async () => {
        // Windows Sandbox: one instance, minutes per launch. Attempting
        // determinism and idempotence there does not fail loudly, it fails into
        // a silent downgrade — the operator sees a low grade and goes looking
        // for a defect in code that was never the problem.
        const src = await fs.readFile(path.join(ROOT, 'src', 'forge', 'verifiedExecution.js'), 'utf8');
        expect(src).toMatch(/singleInstanceSandbox/);
        expect(src).toMatch(/determinism\+idempotence/);
        expect(src).toMatch(/not a finding about the code/);
    });
});

describe('The agent report writer is gagged too', () => {
    let supervisor;
    beforeAll(async () => {
        supervisor = await fs.readFile(path.join(ROOT, 'src', 'agents', 'supervisor.js'), 'utf8');
    });

    test('the synthesis prompt carries the same gag as the orchestrator synthesiser', () => {
        // This writer produced "Final Assurance Grade: A", "Health Status:
        // Green", "STRIX Audit Verdict: PASSED (Level: NONE)" and a services
        // table read off the HOST while claiming it came from the sandbox —
        // printed directly above a measured block that contradicted all of it.
        // Whoever did not measure it does not get to describe it.
        expect(supervisor).toContain('codeVerificationGag()');
        const start = supervisor.indexOf('const synthPrompt =');
        const body = supervisor.slice(start, start + 1200);
        expect(body).toContain('codeVerificationGag()');
    });

    test('the gag chosen depends on whether a verification actually ran', () => {
        // codeVerificationGag asserts "the system appends a verification block
        // computed from the actual result". On a plan where FORGE measured
        // nothing that is false, and CAIRN must not tell its own model something
        // untrue about itself to win an argument with it.
        //
        // This previously pinned `verificationRan ? codeVerificationGag() : ''`
        // and broke when the empty branch was replaced by noExecutionEvidenceGag
        // — a change that CLOSED the gap it was guarding. The rule is that the
        // choice is made on measured evidence and that neither branch is silent;
        // which gag sits in which branch is an implementation detail.
        expect(supervisor).toMatch(/const verificationRan = Boolean\(sink && sink\.verification\)/);

        const start = supervisor.indexOf('const synthPrompt =');
        const prompt = supervisor.slice(start, start + 1200);
        expect(prompt).toMatch(/verificationRan \?/);
        expect(prompt).toContain('codeVerificationGag()');
        // The un-verified branch must also be gagged — an empty string there is
        // the hole that produced "Output Results: 5050".
        expect(prompt).toContain('noExecutionEvidenceGag()');
        expect(prompt).not.toMatch(/verificationRan \? codeVerificationGag\(\) : ''/);
    });

    test('the gag text is shared, not a second copy that can drift', () => {
        // Two wordings of one rule is how the assurance ladder ended up with two
        // spellings. One source, imported.
        //
        // Was pinned to a single-line import of one name, and broke when a second
        // gag was added and prettier wrapped the statement. The property is that
        // both gags come FROM verificationDisclosure.js and neither is re-typed
        // here — not how the import statement happens to be formatted.
        expect(supervisor).toMatch(/from '\.\.\/orchestrator\/verificationDisclosure\.js'/);
        expect(supervisor).toContain('codeVerificationGag');
        expect(supervisor).toContain('noExecutionEvidenceGag');

        // The giveaway phrase from each gag must appear ONLY in the module that
        // defines it. Finding it here would mean the text had been copied.
        expect(supervisor.match(/have NOT been told the assurance grade/g) || []).toHaveLength(0);
        expect(supervisor.match(/NO EXECUTION EVIDENCE/g) || []).toHaveLength(0);
    });
});
