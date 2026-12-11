/**
 * tests/git_hardening.test.js
 *
 * A repository's own git configuration cannot run a program through CAIRN
 * (2.10.18, docs/PLAN-2026-10-09.md R2.2, the "GitSpawn" class).
 *
 * A fixture repository names two programs in its OWN configuration: an fsmonitor
 * that runs on `git status`, and a pre-commit hook that runs on `git commit`.
 * Each writes a marker file. Run with this process's environment, both run: that
 * is the positive control, proving the fixture really is the attack. Run with
 * `childEnv()`, the environment every CAIRN execution route hands its child,
 * neither does.
 *
 * Needs git 2.31 or later (GIT_CONFIG_COUNT). Older or absent git skips, and says
 * so, rather than passing.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { childEnv, GIT_HARDENING } from '../src/security/childEnv.js';
import { GIT_APPROVAL_NOTE } from '../src/api/approvals.js';

function gitVersion() {
    try {
        const out = execFileSync('git', ['--version'], { encoding: 'utf8' });
        const m = out.match(/(\d+)\.(\d+)/);
        return m ? [Number(m[1]), Number(m[2])] : null;
    } catch {
        return null;
    }
}

const version = gitVersion();
const usable = Boolean(version) && (version[0] > 2 || (version[0] === 2 && version[1] >= 31));
if (!usable) {
    console.warn(
        `[git_hardening] SKIPPED: needs git 2.31+, found ${version ? version.join('.') : 'no git'}.`,
    );
}
const maybe = usable ? describe : describe.skip;

let repo;
let fsmonMarker;
let hookMarker;

function git(args, env) {
    return execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A shell script git runs as a program, writing `marker` when it does. */
function writeScript(file, marker) {
    const posix = marker.replace(/\\/g, '/');
    fs.writeFileSync(file, `#!/bin/sh\necho ran > "${posix}"\nexit 0\n`, { mode: 0o755 });
}

maybe('a repository cannot run a program through CAIRN', () => {
    beforeAll(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-gitspawn-'));
        fsmonMarker = path.join(repo, '..', `${path.basename(repo)}-fsmonitor-ran`);
        hookMarker = path.join(repo, '..', `${path.basename(repo)}-hook-ran`);
        const base = { ...process.env, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM || '' };
        git(['init', '-q'], base);
        git(['config', 'user.email', 'test@example.invalid'], base);
        git(['config', 'user.name', 'CAIRN test'], base);

        const fsmon = path.join(repo, '.git', 'fsmon.sh');
        writeScript(fsmon, fsmonMarker);
        git(['config', 'core.fsmonitor', fsmon.replace(/\\/g, '/')], base);

        writeScript(path.join(repo, '.git', 'hooks', 'pre-commit'), hookMarker);
        fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
        git(['add', 'a.txt'], base);
    });

    afterAll(() => {
        for (const p of [repo, fsmonMarker, hookMarker]) fs.rmSync(p, { recursive: true, force: true });
    });

    function clearMarkers() {
        fs.rmSync(fsmonMarker, { force: true });
        fs.rmSync(hookMarker, { force: true });
    }

    test('POSITIVE CONTROL: with an ordinary environment, both programs run', () => {
        clearMarkers();
        git(['status'], process.env);
        expect(fs.existsSync(fsmonMarker)).toBe(true);

        git(['commit', '-q', '-m', 'control', '--allow-empty'], process.env);
        expect(fs.existsSync(hookMarker)).toBe(true);
    });

    test("with CAIRN's child environment, git status runs no fsmonitor", () => {
        clearMarkers();
        git(['status'], childEnv());
        expect(fs.existsSync(fsmonMarker)).toBe(false);
    });

    test("with CAIRN's child environment, git commit runs no hook", () => {
        clearMarkers();
        git(['commit', '-q', '-m', 'hardened', '--allow-empty'], childEnv());
        expect(fs.existsSync(hookMarker)).toBe(false);
        // and the commit itself still happened: hardening disables programs, not git
        expect(git(['log', '-1', '--format=%s'], childEnv()).trim()).toBe('hardened');
    });

    test('git reports the overrides as in force', () => {
        const shown = git(['config', '--get', 'core.sshCommand'], childEnv()).trim();
        expect(shown).toBe('ssh');
        expect(git(['config', '--get', 'protocol.ext.allow'], childEnv()).trim()).toBe('never');
    });
});

describe('what the hardening is, and what the operator is told', () => {
    test('the overrides are the ones the register row names', () => {
        expect(GIT_HARDENING.map(([k]) => k)).toEqual([
            'core.fsmonitor',
            'core.hooksPath',
            'core.sshCommand',
            'protocol.ext.allow',
            'uploadpack.packObjectsHook',
        ]);
    });

    test('the approval note states the limits, not only the protection', () => {
        expect(GIT_APPROVAL_NOTE).toMatch(/hooks, fsmonitor/);
        expect(GIT_APPROVAL_NOTE).toMatch(/are not/);
    });
});
