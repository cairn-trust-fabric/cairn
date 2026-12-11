/**
 * src/security/childEnv.js
 * ------------------------
 * The environment handed to a child process that runs code CAIRN did not write.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * `secretStore.js` exists because credentials sat in cleartext on disk, "readable
 * by any process running as the user and trivially collected by anything that got
 * file access — which includes any script the agent itself was persuaded to
 * write." That is its own header, and it is the right threat.
 *
 * It fixed the disk. It did not fix the handover. `config/index.js` decrypts every
 * credential into `process.env` at startup so the rest of the product can read
 * them, and every route that runs a script inherited that environment wholesale:
 *
 *   tools/executor.js       run_saved_script   execFile(bin, argv, { timeout })
 *   tools/executor.js       run_command        execFile(bin, argv, { timeout })
 *   src/daemon/manager.js   startDaemon        spawn(command, argv, { cwd })
 *
 * None passed `env`, so none of them had to: Node copies the parent's. A generated
 * PowerShell daemon reading `$env:GEMINI_API_KEY` got the decrypted key, and a
 * generated Node script reading `process.env.GITHUB_TOKEN` got that. The secret was
 * encrypted at rest and then handed to the one caller the threat model names.
 *
 * The only thing standing in the way was `ENV_SECRET_EGRESS` in staticScan.js, a
 * single-line regex requiring the read and the network call within 80 characters
 * of each other. Two lines defeat it, and the AST analysers added in 2.4.0 and
 * 2.4.1 do not look at environment access at all.
 *
 * ── WHY AN ALLOWLIST AND NOT A DENYLIST ─────────────────────────────────────
 * A denylist has to be right about every name that will ever hold a credential.
 * `SECRET_ENV_KEYS` in config/index.js already lists seven, and executor.js reads
 * `ATLASSIAN_TOKEN`, which is not one of them. The next connector adds the eighth
 * and nobody edits this file — a denylist fails open, silently, in the direction
 * of disclosure.
 *
 * An allowlist fails closed. A variable nobody has thought about does not reach a
 * child process, and the cost of getting it wrong is a script that cannot read
 * something it wanted, which is visible, rather than a key that leaves, which is
 * not.
 *
 * ── WHAT THIS COSTS, MEASURED RATHER THAN ASSUMED ───────────────────────────
 * The documented daemon contract does not use the environment:
 * `vault/skills/daemon_scripting_guidelines.md` tells every generated script to
 * read its API token from `vault/session_token.txt`, a FILE. A scan of the
 * operator's own `vault/scripts/` on 2026-08-22 found zero references to `$env:`
 * or `process.env` across the whole corpus.
 *
 * So on the evidence available this breaks nothing. That is a measurement of one
 * machine and it is stated as such — but the allowlist below is deliberately
 * generous about ordinary shell variables, so a script doing ordinary work
 * (resolving %TEMP%, finding Program Files, reading the username) still can.
 */

import os from 'os';

/**
 * Names a child process may keep, matched case-insensitively because Windows
 * environment variable names are case-insensitive: matching them case-sensitively
 * would drop `Path` while keeping `PATH`.
 *
 * Every entry here is a variable that describes the MACHINE or the SESSION.
 * Nothing here describes an identity that can be spent.
 *
 * `NODE_OPTIONS` is deliberately absent and worth naming: it accepts `--require`,
 * so a child that inherits it can be made to load arbitrary code before the script
 * it was asked to run. It is not a credential, but it is not a description of the
 * machine either.
 */
const ALLOWED = new Set(
    [
        // Windows: where the system is
        'SystemRoot',
        'windir',
        'SystemDrive',
        'ComSpec',
        'DriverData',
        // Both: how to find things
        'PATH',
        'PATHEXT',
        'PSModulePath',
        // Both: scratch space
        'TEMP',
        'TMP',
        'TMPDIR',
        // Both: where the user's files are
        'USERPROFILE',
        'HOMEDRIVE',
        'HOMEPATH',
        'APPDATA',
        'LOCALAPPDATA',
        'ALLUSERSPROFILE',
        'PUBLIC',
        'HOME',
        // Windows: where installed software is
        'ProgramData',
        'ProgramFiles',
        'ProgramFiles(x86)',
        'ProgramW6432',
        'CommonProgramFiles',
        'CommonProgramFiles(x86)',
        'CommonProgramW6432',
        // Both: who and where
        'USERNAME',
        'USERDOMAIN',
        'USERDOMAIN_ROAMINGPROFILE',
        'COMPUTERNAME',
        'LOGONSERVER',
        'USER',
        'LOGNAME',
        // Both: what the machine is
        'NUMBER_OF_PROCESSORS',
        'PROCESSOR_ARCHITECTURE',
        'PROCESSOR_ARCHITEW6432',
        'PROCESSOR_IDENTIFIER',
        'PROCESSOR_LEVEL',
        'PROCESSOR_REVISION',
        'OS',
        // POSIX shell
        'SHELL',
        'TERM',
        'PWD',
        // Locale. Matches sandboxLocaleEnv() in utils/locale.js, which passes the
        // same three into the Docker sandbox with -e. A script that formats a date
        // must agree with the container that formats a date.
        'LANG',
        'LC_ALL',
        'TZ',
    ].map((n) => n.toLowerCase()),
);

/**
 * A name that looks like a credential, whatever the allowlist says.
 *
 * ── WHY THIS IS A RUNTIME GATE AND NOT ONLY A TEST ──────────────────────────
 * The obvious place for this check is a unit test asserting the allowlist stays
 * clean. A test only fires when someone runs it. This fires when someone USES a
 * name, which covers the case the test does not: a future maintainer allowlisting
 * `SOME_SERVICE_TOKEN` because a connector needed it, on a branch where the suite
 * was not run.
 *
 * `PWD` is a working directory on POSIX, which is why the pattern says PASSWD and
 * PASSWORD rather than matching PWD.
 */
const CREDENTIAL_SHAPED = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(?:_|$)/i;

/** Is this variable name one a child process may keep? */
export function isAllowedName(name) {
    const n = String(name || '');
    if (!n) return false;
    // Order matters: credential-shaped loses even if allowlisted, so a bad edit to
    // ALLOWED cannot take effect.
    if (CREDENTIAL_SHAPED.test(n)) return false;
    return ALLOWED.has(n.toLowerCase());
}

/**
 * Build the environment for a child process that will run untrusted code.
 *
 * Returns the environment AND what was removed, rather than only the environment.
 * A control that silently drops things is one nobody can debug when a script
 * legitimately needed one of them — and `withheld` is what lets a disclosure
 * surface say which, the same shape as `gateRecommendations`' withheld list and
 * `describeProtection`'s downgrade reason.
 *
 * @param {object} [base] the environment to filter; defaults to this process's
 * @returns {{env: object, withheld: string[], aliased: string[]}}
 */
export function scrubEnv(base = process.env) {
    const env = {};
    const withheld = [];

    for (const [name, value] of Object.entries(base || {})) {
        if (value === undefined) continue;
        if (isAllowedName(name)) {
            env[name] = String(value);
        } else {
            withheld.push(name);
        }
    }

    // ── READ IT BACK, THE SAME WAY writeEnvToVault DOES ─────────────────────
    // Filtering by NAME is only as good as the assumption that a secret is only
    // ever stored under a secret-shaped name. That assumption has already failed
    // once in this product: `/api/system/set-api-key` writes the same value to
    // both GEMINI_API_KEY and CLOUD_API_KEY, so one secret already lives under two
    // names — and it would fail again the moment anything copies a token into, say,
    // a PATH entry.
    //
    // So after filtering, check the VALUES: nothing that survived may equal a
    // withheld value that was CREDENTIAL-SHAPED BY NAME. This is cheap,
    // synchronous, needs no decryption, and turns "the allowlist should be
    // sufficient" into "and nothing that is actually a secret got through under
    // another name".
    //
    // ── WHY THIS COMPARES AGAINST CREDENTIALS AND NOT EVERYTHING WITHHELD ────
    // The first version built this set from every withheld value, and it deleted
    // `PWD` from the real environment on the first run: `PWD` holds the working
    // directory, and so do several npm-injected variables that are not on the
    // allowlist. Identical strings, no secret anywhere near it.
    //
    // That is the wrong failure. Most withheld variables are withheld for being
    // unrecognised, not for being dangerous, so matching against all of them
    // turns an ordinary path collision into a deleted variable — a control
    // breaking working scripts for a reason its own report ("aliased") describes
    // misleadingly. The threat being defended is a SECRET reappearing under a
    // benign name, so the comparison set is the secrets.
    //
    // The 8-character floor keeps short, collision-prone values from doing the
    // same thing on a smaller scale.
    const withheldValues = new Set(
        withheld
            .filter((n) => CREDENTIAL_SHAPED.test(n))
            .map((n) => base[n])
            .filter((v) => typeof v === 'string' && v.length >= 8),
    );
    const aliased = [];
    for (const [name, value] of Object.entries(env)) {
        if (withheldValues.has(value)) {
            delete env[name];
            aliased.push(name);
        }
    }

    return { env, withheld, aliased };
}

/**
 * Git configuration every child process is given, overriding the repository's.
 *
 * ── THE ATTACK (Manifold, "GitSpawn", 2026-10) ──────────────────────────────
 * An approved `git status` is not only `git status`. A repository's own
 * `.git/config` can name programs git will run on its behalf: `core.fsmonitor`
 * runs on almost every command that reads the working tree, hooks run on commit,
 * checkout and merge, and `core.sshCommand` replaces ssh on fetch and push. A
 * repository the agent cloned, or one somebody handed it, can therefore run code
 * underneath a command the operator approved as harmless, and the approval
 * prompt showed only `git status`.
 *
 * ── HOW ─────────────────────────────────────────────────────────────────────
 * `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` (git 2.31+) are
 * applied as command-line configuration, which outranks the repository's, the
 * user's and the system's. Older git ignores them, which is the honest failure:
 * nothing breaks, and nothing is claimed for that git (docs/CLAIMS.md says so).
 *
 *   core.fsmonitor       false            no monitor program runs
 *   core.hooksPath       the null device  no hook can exist there
 *   core.sshCommand      ssh              the repository cannot swap the binary
 *   protocol.ext.allow   never            no `ext::` transport (runs a command)
 *   uploadpack.packObjectsHook  (empty)  belt and braces; git already ignores
 *                                         it in repository config
 *
 * ── WHAT THIS DELIBERATELY DOES NOT DO ──────────────────────────────────────
 * `GIT_CONFIG_NOSYSTEM=1`, which the plan proposed: on Git for Windows the SYSTEM
 * config is where the CA bundle and the credential manager are set, so turning it
 * off breaks HTTPS and sign-in for every git command, and the system config is
 * written by an administrator, not by a repository. Not done.
 *
 * Filters (`filter.<driver>.clean/smudge`), diff and textconv drivers, and a
 * repository-defined `credential.helper` can also name programs. They are keyed
 * by a driver name the repository chooses, so they cannot be overridden one by
 * one from here, and resetting `credential.helper` would also drop the
 * operator's own. They are NOT covered, and the register row says so.
 *
 * Added AFTER scrubbing, not through the allowlist: `GIT_CONFIG_KEY_n` is
 * credential-shaped by name (`_KEY_`), and the allowlist must stay unable to
 * admit such a name. These are CAIRN's own values, never inherited ones.
 */
export const GIT_HARDENING = Object.freeze([
    ['core.fsmonitor', 'false'],
    ['core.hooksPath', os.devNull],
    ['core.sshCommand', 'ssh'],
    ['protocol.ext.allow', 'never'],
    ['uploadpack.packObjectsHook', ''],
]);

/** The environment variables that apply GIT_HARDENING to any git a child runs. */
export function gitHardeningEnv() {
    const env = { GIT_CONFIG_COUNT: String(GIT_HARDENING.length) };
    GIT_HARDENING.forEach(([key, value], i) => {
        env[`GIT_CONFIG_KEY_${i}`] = key;
        env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    return env;
}

/**
 * The environment itself, for the common call site that does not need the report.
 *
 * Call sites pass this as `env` to spawn/execFile. Passing NOTHING is what the
 * three routes above did, and it is why this file exists — so the absence of an
 * `env` option is the bug to look for when reviewing a new execution route.
 *
 * Since 2.10.18 it also carries GIT_HARDENING, so every route that already uses
 * it (run_command, execute_command, saved scripts, daemons, the Forge checker)
 * runs any `git` with repository-configured execution switched off.
 */
export function childEnv(base = process.env) {
    return { ...scrubEnv(base).env, ...gitHardeningEnv() };
}

/** Operator-facing description of what a generated script can and cannot see. */
export function describeChildEnv(base = process.env) {
    const { env, withheld, aliased } = scrubEnv(base);
    return {
        allowed: Object.keys(env).sort(),
        withheldCount: withheld.length,
        aliasedCount: aliased.length,
        detail:
            `A script run by CAIRN receives ${Object.keys(env).length} environment variable(s) ` +
            `describing this machine. ${withheld.length} variable(s) from CAIRN's own process ` +
            `were withheld, including any decrypted credential.`,
    };
}
