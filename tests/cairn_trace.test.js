/**
 * tests/cairn_trace.test.js
 * -------------------------
 * The standalone recorder. The claims its README makes are the test names here,
 * and the central one is that `verify` and `check` answer DIFFERENT questions: a
 * chain rebuilt after a removal passes the first and must fail the second.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
    GENESIS,
    append,
    checkFoundProblem,
    checkSession,
    main,
    readTrace,
    recordHash,
    redact,
    renderReport,
    runDemo,
    summarise,
    toBody,
    toCalls,
    toSessions,
    verifyTrace,
    withHooks,
    withoutHooks,
} from '../tools/cairn-trace/cairn-trace.mjs';

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '../tools/cairn-trace/cairn-trace.mjs');
const VERIFY_PY = path.join(path.dirname(TOOL), 'verify.py');

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-trace-test-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const T0 = Date.parse('2026-12-28T09:00:00Z');
const at = (s) => new Date(T0 + s * 1000);
const transcriptPath = () => path.join(dir, 'proj', 'session.jsonl');

function put(event, s = 0, opts) {
    const base = { session_id: 'S1', cwd: '/w', transcript_path: transcriptPath() };
    return append(dir, toBody({ ...base, ...event }, opts), at(s));
}
function call(id, tool, input, s, { fail, outcome = true } = {}) {
    const e = { tool_name: tool, tool_input: input, tool_use_id: id };
    put({ ...e, hook_event_name: 'PreToolUse' }, s);
    if (!outcome) return;
    if (fail) put({ ...e, hook_event_name: 'PostToolUseFailure', error: fail }, s + 1);
    else put({ ...e, hook_event_name: 'PostToolUse', tool_response: 'ok' }, s + 1);
}
function transcript(calls, file = transcriptPath()) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = calls.flatMap(([id, name, input, s, is_error]) => [
        { timestamp: at(s).toISOString(), message: { content: [{ type: 'tool_use', id, name, input }] } },
        {
            timestamp: at(s + 1).toISOString(),
            message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] },
        },
    ]);
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n'));
}
/** What somebody with write access can do: drop records and recompute everything after them. */
function rebuildWithout(match) {
    let prev = GENESIS;
    let seq = 0;
    const out = readTrace(dir)
        .records.filter((r) => !match(r))
        .map((r) => {
            const next = { ...r, seq: ++seq, prev };
            next.hash = recordHash(next);
            prev = next.hash;
            return next;
        });
    fs.writeFileSync(path.join(dir, 'trace.jsonl'), `${out.map((r) => JSON.stringify(r)).join('\n')}\n`);
    fs.writeFileSync(path.join(dir, 'head.json'), JSON.stringify({ seq, hash: prev }));
}
const run = (...argv) => {
    const lines = [];
    const code = main([...argv, '--dir', dir], (s) => lines.push(s));
    return { code, text: lines.join('\n') };
};

describe('has it been changed?', () => {
    beforeEach(() => {
        call('a', 'Read', { file_path: 'x' }, 1);
        call('b', 'Bash', { command: 'ls' }, 3);
    });
    const file = () => path.join(dir, 'trace.jsonl');
    const lines = () => fs.readFileSync(file(), 'utf8').trimEnd().split('\n');
    const save = (l) => fs.writeFileSync(file(), `${l.join('\n')}\n`);

    test('an untouched record verifies', () => {
        expect(verifyTrace(readTrace(dir))).toMatchObject({ ok: true, count: 4, problems: [] });
    });
    test('an edited record is named', () => {
        save(lines().map((l, i) => (i === 1 ? l.replace('"x"', '"y"') : l)));
        const v = verifyTrace(readTrace(dir));
        expect(v.ok).toBe(false);
        expect(v.problems[0]).toMatchObject({ seq: 2, what: expect.stringContaining('was changed') });
    });
    test('a removed, a reordered and a truncated record each fail', () => {
        const all = lines();
        save([all[0], all[2], all[3]]);
        expect(verifyTrace(readTrace(dir)).ok).toBe(false);
        save([all[0], all[2], all[1], all[3]]);
        expect(verifyTrace(readTrace(dir)).ok).toBe(false);
        save(all.slice(0, 2));
        const v = verifyTrace(readTrace(dir));
        expect(v.problems).toHaveLength(1);
        expect(v.problems[0].what).toMatch(/end was removed/);
    });
    test('a rebuilt chain passes, says it could have been rebuilt, and fails against a noted hash', () => {
        const noted = readTrace(dir).records.at(-1).hash;
        rebuildWithout((r) => r.callId === 'a');
        const v = verifyTrace(readTrace(dir));
        expect(v.ok).toBe(true);
        expect(v.notes.join()).toMatch(/cannot rule out/);
        expect(verifyTrace(readTrace(dir), { expect: noted }).ok).toBe(false);
    });
    test('a noted hash still matches after more is recorded', () => {
        const noted = readTrace(dir).records.at(-1).hash;
        call('c', 'Bash', { command: 'pwd' }, 9);
        expect(verifyTrace(readTrace(dir), { expect: noted.toUpperCase() })).toMatchObject({
            ok: true,
            expected: true,
        });
    });
    test('an empty record is not reported as unchanged', () => {
        fs.rmSync(file());
        fs.rmSync(path.join(dir, 'head.json'));
        const r = run('verify');
        expect(r.code).toBe(2);
        expect(r.text).not.toMatch(/UNCHANGED/);
    });
    test('deleting the whole record is reported while the head remains', () => {
        fs.rmSync(file());
        expect(run('verify').code).toBe(1);
    });
    test('a line cut off part-way is reported, and recording carries on after it', () => {
        fs.appendFileSync(file(), '{"seq":5,"pha');
        call('c', 'Bash', { command: 'pwd' }, 9);
        const t = readTrace(dir);
        expect(t.records).toHaveLength(6);
        expect(verifyTrace(t).problems).toEqual([{ seq: null, what: 'line 5 of the file is not a record' }]);
    });
});

describe('is anything missing?', () => {
    const three = () => [
        ['a', 'Read', { file_path: 'x' }, 1],
        ['b', 'Bash', { command: 'ls' }, 3],
        ['c', 'Write', { file_path: 'secret-change.js' }, 5],
    ];
    test('a complete record has nothing missed', () => {
        for (const c of three()) call(...c);
        transcript(three());
        const r = checkSession(readTrace(dir).records, 'S1');
        expect(r).toMatchObject({ compared: true, matched: 3, missed: [], onlyInRecord: [] });
        expect(run('check').code).toBe(0);
    });
    test('a removal hidden by rebuilding the chain passes verify and fails check', () => {
        for (const c of three()) call(...c);
        transcript(three());
        rebuildWithout((r) => r.callId === 'c');
        expect(run('verify').code).toBe(0);
        const r = run('check');
        expect(r.code).toBe(1);
        expect(r.text).toContain('secret-change.js');
    });
    test('subagent transcripts are read too', () => {
        call(...three()[0]);
        transcript([three()[0]]);
        transcript(
            [['z', 'Bash', { command: 'from-a-subagent' }, 4]],
            path.join(dir, 'proj/session/subagents/agent-1.jsonl'),
        );
        expect(checkSession(readTrace(dir).records, 'S1').missed).toMatchObject([{ callId: 'z' }]);
    });
    test('calls from before recording began are counted apart', () => {
        call(...three()[1]);
        transcript(three().slice(0, 2));
        expect(checkSession(readTrace(dir).records, 'S1')).toMatchObject({
            before: 1,
            missed: [],
            matched: 1,
        });
    });
    test('a recorded call the transcript never had is reported, once the session has ended', () => {
        for (const c of three()) call(...c);
        transcript(three().slice(0, 2));
        expect(checkSession(readTrace(dir).records, 'S1')).toMatchObject({ notYet: 1, onlyInRecord: [] });
        put({ hook_event_name: 'SessionEnd', reason: 'exit' }, 9);
        const r = checkSession(readTrace(dir).records, 'S1');
        expect(r).toMatchObject({ notYet: 0, onlyInRecord: [{ callId: 'c' }] });
        expect(checkFoundProblem(r)).toBe(true);
    });
    test.each([
        ['is gone', () => {}],
        ['is unreadable', () => transcript([])],
    ])('when the transcript %s the answer is "not checked", never "nothing missed"', (_n, setUp) => {
        call(...three()[0]);
        setUp();
        const r = run('check');
        expect(r.code).toBe(2);
        expect(r.text).toMatch(/NOT CHECKED/);
        expect(r.text).not.toMatch(/NOTHING MISSED/);
    });
    test('a refused call shows as requested with no outcome, and says what the transcript has', () => {
        call('a', 'WebFetch', { url: 'https://e.example' }, 1, { outcome: false });
        transcript([['a', 'WebFetch', {}, 1, true]]);
        expect(checkSession(readTrace(dir).records, 'S1').noOutcome).toMatchObject([
            { transcriptSays: 'refused or failed' },
        ]);
    });
});

describe('what is stored', () => {
    // Assembled here so that no scanner reads this file as holding real credentials.
    const j = (...p) => p.join('');
    const secrets = [
        j('sk-', 'ant-api03-', 'A'.repeat(40)),
        j('gh', 'p_', 'b'.repeat(36)),
        j('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
        j('xo', 'xb-', '1234567890-abcdef'),
        j('ey', 'JhbGciOiJ', '.', 'eyJzdWIiOiIx', '.', 'c2lnbmF0dXJl'),
    ];
    test.each(secrets)('a recognised token is removed', (s) => {
        expect(redact(`run --with ${s} now`)).not.toContain(s);
    });
    test.each([
        ['curl -H "Authorization: Bearer hunter2hunter2"', 'hunter2'],
        ['curl -H "authorization: token hunter2"', 'hunter2'],
        ['psql postgres://bob:hunter2@db/x', 'hunter2'],
        ['DB_PASSWORD=hunter2 npm start', 'hunter2'],
        ['login --password hunter2', 'hunter2'],
        ['{"api_key": "hunter2 with space"}', 'hunter2'],
    ])('%s', (text, secret) => {
        expect(redact(text)).not.toContain(secret);
    });
    test('ordinary commands are left alone', () => {
        for (const t of [
            'git commit -m "tokenise input"',
            'ls src/secrets/',
            'curl https://example.com/a?b=c',
        ]) {
            expect(redact(t)).toBe(t);
        }
    });
    test('a token that straddles the length limit is removed before the text is shortened', () => {
        expect(summarise('Bash', { command: `${'x'.repeat(390)} ${secrets[0]}` })).not.toContain('sk-');
    });
    test('file contents, outputs and prompts are digests by default', () => {
        put({ hook_event_name: 'UserPromptSubmit', prompt: 'the-words-i-typed' });
        put({
            hook_event_name: 'PostToolUse',
            tool_name: 'Write',
            tool_use_id: 'a',
            tool_input: { file_path: 'f.txt', content: 'the-file-body' },
            tool_response: 'the-output',
        });
        const text = fs.readFileSync(path.join(dir, 'trace.jsonl'), 'utf8');
        expect(text).not.toMatch(/the-words-i-typed|the-file-body|the-output/);
        expect(readTrace(dir).records[1].outputDigest).toMatch(/^[0-9a-f]{64}$/);
    });
    test('--full and --prompts store them, still without recognised credentials', () => {
        put({ hook_event_name: 'UserPromptSubmit', prompt: 'hello' }, 0, { prompts: true });
        put(
            {
                hook_event_name: 'PreToolUse',
                tool_name: 'X',
                tool_input: { body: `kept ${secrets[1]}`, password: 'p' },
            },
            1,
            { full: true },
        );
        const [p, c] = readTrace(dir).records;
        expect(p.summary).toBe('hello');
        expect(c.input).toEqual({ body: 'kept [removed: GitHub token]', password: '[removed]' });
    });
});

describe('writing', () => {
    test('twelve recorders at once leave one unbroken chain', async () => {
        const one = (i) =>
            new Promise((resolve) => {
                const p = spawn(process.execPath, [TOOL, 'record', '--dir', dir], {
                    stdio: ['pipe', 'ignore', 'inherit'],
                });
                p.on('exit', resolve);
                p.stdin.end(
                    JSON.stringify({
                        hook_event_name: 'PreToolUse',
                        session_id: 's',
                        tool_name: 'T',
                        tool_use_id: `${i}`,
                    }),
                );
            });
        const codes = await Promise.all(Array.from({ length: 12 }, (_, i) => one(i)));
        expect(codes).toEqual(Array(12).fill(0));
        expect(verifyTrace(readTrace(dir))).toMatchObject({ ok: true, count: 12 });
    }, 60000);

    test('a lock left by a killed recorder does not stop the next one', () => {
        const lock = path.join(dir, 'trace.lock');
        fs.writeFileSync(lock, 'dead');
        const old = new Date(Date.now() - 60000);
        fs.utimesSync(lock, old, old);
        put({ hook_event_name: 'SessionStart' });
        expect(readTrace(dir).records).toHaveLength(1);
        expect(fs.existsSync(lock)).toBe(false);
    });

    const hook = (event, ...flags) =>
        spawnSync(process.execPath, [TOOL, 'record', '--dir', path.join(dir, 'blocked'), ...flags], {
            input: typeof event === 'string' ? event : JSON.stringify(event),
            encoding: 'utf8',
        });
    test('a failure to record lets the call run by default, and stops it under --strict', () => {
        fs.writeFileSync(path.join(dir, 'blocked'), 'a file where the folder should be');
        const pre = { hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'T' };
        expect(hook(pre)).toMatchObject({ status: 1, stdout: '' });
        const strict = hook(pre, '--strict');
        expect(strict.status).toBe(2);
        expect(strict.stderr).toMatch(/was not run/);
        // Exit 2 after the event would claim to stop something that has happened.
        expect(hook({ ...pre, hook_event_name: 'PostToolUse' }, '--strict').status).toBe(1);
        expect(hook('not json', '--strict').status).toBe(2);
    });
    test('a successful hook says nothing on stdout, where a host would read an answer', () => {
        expect(hook({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'T' })).toMatchObject({
            status: 0,
            stdout: '',
        });
    });
    test('an event it does not know is ignored, not recorded as something else', () => {
        expect(toBody({ hook_event_name: 'Notification' })).toBeNull();
    });
});

describe('installing', () => {
    const theirs = {
        model: 'x',
        hooks: {
            PreToolUse: [
                { matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] },
                { matcher: 'Odd', hooks: [] },
            ],
        },
    };
    test('adding then removing leaves somebody else’s settings exactly as they were', () => {
        const added = withHooks(theirs, 'claude-code');
        expect(added.hooks.PreToolUse[0]).toEqual(theirs.hooks.PreToolUse[0]);
        expect(withoutHooks(added)).toEqual(theirs);
    });
    test('installing twice adds one hook per event', () => {
        const twice = withHooks(withHooks({}, 'claude-code'), 'claude-code', { strict: true });
        expect(twice.hooks.PreToolUse).toHaveLength(1);
        expect(twice.hooks.PreToolUse[0].hooks[0].command).toContain('--strict');
    });
    test('without --write nothing is written; with it, the old file is kept', () => {
        const cwd = process.cwd();
        const project = path.join(dir, 'p');
        const file = path.join(project, '.claude', 'settings.local.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(theirs));
        try {
            process.chdir(project);
            run('install');
            expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(theirs);
            run('install', '--write');
            const backup = fs.readdirSync(path.dirname(file)).find((f) => f.includes('before-cairn-trace'));
            expect(JSON.parse(fs.readFileSync(path.join(path.dirname(file), backup), 'utf8'))).toEqual(
                theirs,
            );
            fs.writeFileSync(file, '{ // a comment\n}');
            expect(() => run('install', '--write')).toThrow(/Nothing was changed/);
            expect(fs.readFileSync(file, 'utf8')).toBe('{ // a comment\n}');
        } finally {
            process.chdir(cwd);
        }
    });
    test('Cursor gets no hook that could block an action', () => {
        const { hooks, version } = withHooks({}, 'cursor');
        expect(version).toBe(1);
        expect(Object.keys(hooks)).not.toContain('preToolUse');
    });
});

describe('what a person sees', () => {
    test('calls are paired with their outcomes, and sessions counted', () => {
        call('a', 'Read', { file_path: 'x' }, 1);
        call('b', 'Bash', { command: 'false' }, 3, { fail: 'Exit code 1' });
        call('c', 'Bash', { command: 'z' }, 5, { outcome: false });
        const { records } = readTrace(dir);
        expect(toCalls(records).map((c) => c.outcome)).toEqual(['finished', 'failed', null]);
        expect(toSessions(records)).toMatchObject([{ calls: 3, failed: 1, noOutcome: 1, closed: false }]);
    });
    test('the report escapes what the agent wrote, runs no script and does not claim compliance', () => {
        call('a', 'Bash', { command: '<img src=x onerror=alert(1)>' }, 1);
        const { records } = readTrace(dir);
        const html = renderReport({
            records,
            verification: verifyTrace(readTrace(dir)),
            checks: [checkSession(records, 'S1')],
        });
        expect(html).not.toContain('<img');
        expect(html).not.toMatch(/<script/i);
        expect(html).not.toMatch(/complian/i);
        expect(html).toContain('Not checked');
    });
    test('control characters in a command do not reach the terminal', () => {
        call('a', 'Bash', { command: 'echo \u001b[2J\u001b]0;x\u0007' }, 1);
        // eslint-disable-next-line no-control-regex
        expect(run('show').text).not.toMatch(/[\u001b\u0007]/);
    });
    test('the demo finds what it says it finds', () => {
        const { first, check, second } = runDemo(() => {});
        expect(first.ok).toBe(true);
        expect(check.missed).toHaveLength(1);
        expect(second.ok).toBe(false);
    });
    test('a mistyped option is refused, not ignored', () => {
        expect(() => run('verify', '--expct', 'x')).toThrow(/unknown option/);
        expect(() => run('verify', '--expect')).toThrow(/needs a value/);
    });
});

describe('a second implementation', () => {
    const python = ['python3', 'python'].find(
        (p) => spawnSync(p, ['-c', 'print(1)'], { encoding: 'utf8' }).stdout?.trim() === '1',
    );
    (python ? test : test.skip)('verify.py reaches the same answer, on awkward text too', () => {
        call('a', 'Bash', { command: 'echo "é ✓ 😀 \u2028 \\ \u0001 \ud800"', z: 1, A: 2 }, 1);
        call('b', 'Bash', { command: `${'😀'.repeat(500)}` }, 3, { fail: 'non' });
        const py = (...extra) =>
            spawnSync(python, [VERIFY_PY, path.join(dir, 'trace.jsonl'), ...extra], { encoding: 'utf8' });
        const ok = py();
        expect(ok.stdout + ok.stderr).toContain(verifyTrace(readTrace(dir)).head);
        expect(ok.status).toBe(0);
        expect(py('0'.repeat(64)).status).toBe(1);
        const file = path.join(dir, 'trace.jsonl');
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"finished"', '"failed"'));
        expect(py().status).toBe(1);
    });
});

describe('imported by a program whose first argument is not a file', () => {
    // CAIRN's own login entry starts the desktop app with `--hidden`. Found in the packaged
    // 2.12.0 build: the console's list of agent sessions answered with a 500.
    test.each([['--hidden'], ['--user-data-dir=C:\\nowhere'], [undefined]])('argv[1] = %s', (first) => {
        const code = `process.argv[1] = ${JSON.stringify(first)};
            const m = await import(${JSON.stringify(pathToFileURL(TOOL).href)});
            console.log(typeof m.readTrace);`;
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
        expect(r.stderr).toBe('');
        expect(r.stdout.trim()).toBe('function');
    });
});
