#!/usr/bin/env node
/**
 * scripts/validate-docker-verification.js
 * ----------------------------------------
 * Docker-dependent validation of the CRUCIBLE sandbox and the verified-execution
 * assurance grades.
 *
 * WHY THIS EXISTS AS A SEPARATE, MANUAL SCRIPT
 * Everything in tests/ is hermetic — it runs with no Docker, no Ollama, no network,
 * so CI can be trusted. That is deliberate, but it leaves exactly one thing
 * unproven: whether the sandbox actually sandboxes. The unit suites verify that
 * CAIRN reports `static_only` honestly when Docker is missing; they cannot verify
 * that it reports `sandbox_executed` correctly when Docker is present.
 *
 * This script closes that gap on a machine that has Docker. It is not part of
 * `npm test` because a failure here means "your environment lacks Docker", which
 * is not a code defect and should not redden a build.
 *
 * RUN: node scripts/validate-docker-verification.js
 *
 * Expect it to take 1–3 minutes on first run (it pulls node:20-alpine and
 * python:3.12-alpine, roughly 60 MB).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { runInSandbox } from '../src/utils/sandbox.js';
import { verifyExecution, GRADE } from '../src/forge/verifiedExecution.js';

const execFileAsync = promisify(execFile);

let passed = 0,
    failed = 0,
    skipped = 0;

const ok = (name, detail = '') => {
    console.log(`  \x1b[32mPASS\x1b[0m  ${name}${detail ? ` — ${detail}` : ''}`);
    passed++;
};
const bad = (name, detail = '') => {
    console.log(`  \x1b[31mFAIL\x1b[0m  ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
};
const skip = (name, why) => {
    console.log(`  \x1b[33mSKIP\x1b[0m  ${name} — ${why}`);
    skipped++;
};
const check = (name, cond, detail = '') => (cond ? ok(name, detail) : bad(name, detail));

function header(t) {
    console.log(`\n\x1b[1m${t}\x1b[0m`);
}

async function dockerAvailable() {
    try {
        const { stdout } = await execFileAsync('docker', ['--version'], { timeout: 5000 });
        return stdout.trim();
    } catch {
        return null;
    }
}

async function main() {
    console.log('\n\x1b[1mCAIRN — Docker sandbox & assurance-grade validation\x1b[0m');
    console.log('This exercises the parts the hermetic test suite deliberately cannot.\n');

    const version = await dockerAvailable();
    if (!version) {
        console.log('\x1b[31mDocker is not available.\x1b[0m');
        console.log('Start Docker Desktop and re-run. Without it CAIRN correctly reports');
        console.log('every result as "static_only" — which is honest, but means generated');
        console.log('code is never actually executed before you are shown it.\n');
        process.exit(2);
    }
    console.log(`Docker detected: ${version}`);

    // ── 1. The sandbox runs code at all ──────────────────────────────────────
    header('1. Sandbox executes code');
    const hello = await runInSandbox('console.log("hello from the sandbox")', 'javascript', {
        timeoutSeconds: 20,
    });
    check(
        'JavaScript executes in a container',
        hello.sandboxed === true && hello.ranSuccessfully === true,
        hello.reason || hello.output?.trim(),
    );
    check(
        'assurance tier is sandbox_executed',
        hello.assuranceTier === GRADE.SANDBOX_EXECUTED,
        hello.assuranceTier,
    );
    check(
        'output is captured',
        /hello from the sandbox/.test(hello.output || ''),
        (hello.output || '').trim(),
    );

    const py = await runInSandbox('print("python works")', 'python', { timeoutSeconds: 30 });
    check(
        'Python executes in a container',
        py.sandboxed === true && py.ranSuccessfully === true,
        py.reason || '',
    );

    // ── 2. Failure is observed, not assumed ──────────────────────────────────
    header('2. Real failures are detected');
    const boom = await runInSandbox('throw new Error("intentional failure")', 'javascript', {
        timeoutSeconds: 20,
    });
    check(
        'throwing code reports ranSuccessfully=false',
        boom.sandboxed === true && boom.ranSuccessfully === false,
    );
    check(
        'the error text is captured',
        /intentional failure/.test(boom.output || ''),
        (boom.output || '').slice(0, 80),
    );

    const spin = await runInSandbox('while(true){}', 'javascript', { timeoutSeconds: 3 });
    check(
        'infinite loop is terminated by timeout',
        spin.ranSuccessfully === false && /timed out/i.test(spin.reason || ''),
        spin.reason || '',
    );

    // ── 3. Isolation is real — the security claim ────────────────────────────
    header('3. Isolation actually isolates');
    const net = await runInSandbox(
        `const https=require('https');https.get('https://example.com',r=>console.log('NETWORK REACHED',r.statusCode))
         .on('error',e=>console.log('NETWORK BLOCKED:',e.code));setTimeout(()=>{},1500);`,
        'javascript',
        { timeoutSeconds: 15 },
    );
    const netBlocked = !/NETWORK REACHED/.test(net.output || '');
    check(
        'network egress is blocked (--network none)',
        netBlocked,
        netBlocked
            ? (net.output || '').trim().slice(0, 60)
            : '\x1b[31mNETWORK WAS REACHABLE — isolation is NOT working\x1b[0m',
    );

    const write = await runInSandbox(
        `try{require('fs').writeFileSync('/escape.txt','x');console.log('WROTE TO ROOT')}catch(e){console.log('WRITE BLOCKED:',e.code)}`,
        'javascript',
        { timeoutSeconds: 15 },
    );
    const roBlocked = !/WROTE TO ROOT/.test(write.output || '');
    check(
        'container filesystem is read-only',
        roBlocked,
        roBlocked
            ? (write.output || '').trim().slice(0, 60)
            : '\x1b[31mFILESYSTEM WAS WRITABLE — isolation is NOT working\x1b[0m',
    );

    const host = await runInSandbox(
        `const fs=require('fs');try{const d=fs.readdirSync('/');console.log('ROOT:',d.join(','))}catch(e){console.log('ERR',e.code)}`,
        'javascript',
        { timeoutSeconds: 15 },
    );
    const hostHidden = !/Users|home\/alex|Documents/.test(host.output || '');
    check('host filesystem is not visible', hostHidden, (host.output || '').trim().slice(0, 100));

    // ── 4. Assurance grades — the moat ───────────────────────────────────────
    header('4. Assurance grades are earned, not asserted');

    const correct = await verifyExecution('console.log("Hello World")', {
        instruction: 'Write a script that prints "Hello World"',
        language: 'javascript',
        determinismRuns: 3,
    });
    check(
        'correct code reaches deterministic or better',
        [GRADE.DETERMINISTIC, GRADE.IDEMPOTENT].includes(correct.grade),
        correct.grade,
    );
    check(
        'behavioural check passed',
        correct.checks.every((c) => c.met),
        correct.checks.map((c) => `${c.id}:${c.met}`).join(' '),
    );

    // The case that matters: it RUNS, but does the WRONG thing.
    const wrong = await verifyExecution('console.log("Goodbye")', {
        instruction: 'Write a script that prints "Hello World"',
        language: 'javascript',
    });
    check(
        'code that runs but outputs the WRONG thing is caught',
        wrong.grade === GRADE.SANDBOX_EXECUTED,
        `${wrong.grade} (must not exceed sandbox_executed)`,
    );
    check(
        'the failing expectation is named',
        wrong.checks.some((c) => !c.met),
        wrong.checks
            .filter((c) => !c.met)
            .map((c) => c.detail)
            .join('; ')
            .slice(0, 90),
    );

    // Non-determinism must block the deterministic grade.
    const random = await verifyExecution('console.log("value:", Math.random())', {
        instruction: 'print "value:"',
        language: 'javascript',
        determinismRuns: 3,
    });
    check(
        'non-deterministic code cannot reach deterministic',
        random.grade === GRADE.BEHAVIOUR_CHECKED,
        `${random.grade}`,
    );
    check(
        'non-determinism is explained',
        /DIFFERENT output/.test(random.determinism?.detail || ''),
        random.determinism?.detail || '',
    );

    // The defect nobody tests for.
    const fakeMonitor = await verifyExecution('console.log("checking disk once"); process.exit(0);', {
        instruction: 'Monitor disk usage continuously and alert me',
        language: 'javascript',
    });
    check(
        'a "monitor" that exits immediately is FAILED',
        fakeMonitor.grade === GRADE.SANDBOX_EXECUTED,
        `${fakeMonitor.grade} — ${fakeMonitor.checks
            .filter((c) => !c.met)
            .map((c) => c.id)
            .join(',')}`,
    );

    // ── 5. Disclosure ────────────────────────────────────────────────────────
    header('5. Disclosure states what was NOT verified');
    check(
        'every result carries a disclosure',
        typeof correct.disclosure === 'string' && correct.disclosure.length > 40,
    );
    check('the grade is stated in plain language', /ASSURANCE/i.test(correct.disclosure));
    console.log('\n Example disclosure for the passing case:');
    console.log(
        correct.disclosure
            .split('\n')
            .map((l) => `    ${l}`)
            .join('\n'),
    );

    // ── Summary ──────────────────────────────────────────────────────────────
    console.log(
        `\n\x1b[1mResult: ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}\x1b[0m`,
    );

    if (failed === 0) {
        console.log('\n\x1b[32mCRUCIBLE is genuinely isolating and the assurance grades are earned.\x1b[0m');
        console.log('Generated code is executed, checked against your stated intent, and');
        console.log('graded honestly — including when it runs but does the wrong thing.\n');
    } else {
        console.log('\n\x1b[31mSome checks failed.\x1b[0m If the ISOLATION checks (section 3) failed,');
        console.log('treat that as serious: it means sandboxed code is not actually contained.\n');
    }
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('\n\x1b[31mValidation crashed:\x1b[0m', e);
    process.exit(1);
});
