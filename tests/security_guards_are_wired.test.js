/**
 * tests/security_guards_are_wired.test.js
 *
 * A control that nothing calls is not a control.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * Four defects across four sittings share one shape: a guard that exists
 * structurally and is not on the path that matters.
 *
 *   §35.5, §37.4  assertions that the gate MENTIONS an analyser, which passed
 *                 against a gutted one
 *   §39.1         every execution route inherited process.env, because none of
 *                 them passed `env` — an ABSENT option
 *   §40.4         `redactSecrets()` written to keep credentials out of logs, with
 *                 no callers anywhere in the repository
 *
 * This file catches the last shape: an exported function under `src/security/`
 * that nothing outside its own module ever names.
 *
 * ── WHAT IT DELIBERATELY DOES NOT DO ────────────────────────────────────────
 * It is NOT a complete answer, and saying so matters more than the check itself.
 * It would have caught `redactSecrets` on the day it was written. It would NOT
 * have caught §39.1, because that defect was a missing OPTION rather than an
 * uncalled function, and no import-graph test can see an argument that was never
 * passed.
 *
 * It is scoped to `src/security/` on purpose. The plan this came from warned that
 * "a version of this that fires on every unused utility will be switched off
 * within a week, and then it will be another control that exists and does
 * nothing." A survey across `src/trust/` as well produced 39 hits, most of them
 * over-exported internal helpers. Twelve, in the one directory where an inert
 * control is worst, is a number a person will actually maintain.
 *
 * ── HOW TO ADD AN EXPORT ────────────────────────────────────────────────────
 * Wire it, or add it to UNWIRED below WITH A REASON. The burden is deliberate:
 * an export that nothing calls should have to justify itself once, in writing,
 * rather than accumulate silently the way `redactSecrets` did.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD_DIR = path.join(ROOT, 'src', 'security');
const SEARCH_ROOTS = ['src', 'tools', 'config', 'public', 'bin', 'scripts'];

/**
 * Exports with no caller outside their own module, and why each is allowed to
 * stay that way. Anything not listed here must be wired.
 *
 * Three of these are findings rather than exemptions, and are marked. They are
 * recorded rather than fixed here because fixing them is a behaviour change that
 * belongs in its own commit — but they are now visible instead of invisible,
 * which is the whole point.
 */
const UNWIRED = {
    // ── Used inside their own module, and exported for tests ────────────────
    // childEnv.js::isAllowedName left this list on 2026-10-30: mcpConfig.js now
    // calls it to recognise machine variables copied into mcp_servers.json.
    'childEnv.js::gitHardeningEnv':
        'Called by childEnv() in the same module. Exported so the git hardening variables can be asserted on directly (tests/child_env_scrub.test.js).',
    'childEnv.js::scrubEnv':
        'Called by childEnv() and describeChildEnv() in the same module. Exported for the report it returns, which the tests assert on.',
    'secretStore.js::invalidateRedactionCache':
        'Called by setSecret and deleteSecret in the same module. Exported so a test can force a cold cache.',

    // ── Test seams, named as such ───────────────────────────────────────────
    'powershellAst.js::__setAnalyserCommandForTests':
        'Test seam. The double underscore is the convention that says so.',
    'powershellAst.js::clearPowerShellAstCache':
        'Test seam — lets a suite force a re-analysis rather than read a cached verdict.',

    // scriptIntegrity.js was exempted here until 2026-09-21, one entry justified as
    // 'Called by evaluateAutonomousDirectory ... which IS wired (src/hardware/system.js)'.
    // It was not: nothing called the system.js function that called it. An exemption
    // is a claim about reachability, and that one was never checked. The module and
    // the cron are removed; unattended scripts are bound to their approved content
    // by checkScriptApproval() in tools/executor.js.
};

async function walk(dir, out = []) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (e.name !== 'node_modules') await walk(p, out);
        } else if (/\.(js|cjs|mjs)$/.test(e.name)) {
            out.push(p);
        }
    }
    return out;
}

let guardFiles;
let corpus;

beforeAll(async () => {
    guardFiles = (await fs.readdir(GUARD_DIR)).filter((f) => f.endsWith('.js'));

    const files = [];
    for (const r of SEARCH_ROOTS) await walk(path.join(ROOT, r), files);
    corpus = new Map();
    for (const f of files) corpus.set(path.resolve(f), await fs.readFile(f, 'utf8'));
});

/** Every `export function` / `export async function` name in a guard module. */
function exportedFunctions(source) {
    return [...source.matchAll(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/gm)].map((m) => m[1]);
}

describe('every exported guard in src/security is wired, or says why not', () => {
    test('the corpus is real, so a pass is not an artefact of finding no files', async () => {
        // Without this, deleting SEARCH_ROOTS would make every assertion below
        // pass by searching nothing — the vacuous-green failure this whole file
        // exists to prevent, reproduced in the file itself.
        // Five modules since 2026-09-21, when scriptIntegrity.js was removed with the
        // cron that was its only caller. A floor proving the scan found a corpus, not
        // a ratchet: it moves when a module is deleted, and says why.
        expect(guardFiles.length).toBeGreaterThanOrEqual(5);
        expect(corpus.size).toBeGreaterThan(100);
    });

    test('no exported function is silently uncalled', async () => {
        const orphans = [];

        for (const file of guardFiles) {
            const full = path.join(GUARD_DIR, file);
            const source = await fs.readFile(full, 'utf8');

            for (const name of exportedFunctions(source)) {
                const key = `${file}::${name}`;
                if (key in UNWIRED) continue;

                const re = new RegExp(`\\b${name}\\b`);
                let referenced = false;
                for (const [otherPath, body] of corpus) {
                    if (otherPath === path.resolve(full)) continue;
                    if (re.test(body)) {
                        referenced = true;
                        break;
                    }
                }
                if (!referenced) orphans.push(key);
            }
        }

        expect(orphans).toEqual([]);
    });

    test('the exemption register has no stale entries', async () => {
        // An entry that is now wired must be REMOVED, or the register slowly
        // becomes a list of things nobody re-checks — which is how an exemption
        // outlives the reason for it.
        const stale = [];
        for (const key of Object.keys(UNWIRED)) {
            const [file, name] = key.split('::');
            const full = path.join(GUARD_DIR, file);

            let source;
            try {
                source = await fs.readFile(full, 'utf8');
            } catch {
                stale.push(`${key} (module no longer exists)`);
                continue;
            }
            if (!exportedFunctions(source).includes(name)) {
                stale.push(`${key} (no longer an exported function)`);
                continue;
            }

            const re = new RegExp(`\\b${name}\\b`);
            for (const [otherPath, body] of corpus) {
                if (otherPath === path.resolve(full)) continue;
                if (re.test(body)) {
                    stale.push(
                        `${key} (now referenced by ${path.relative(ROOT, otherPath).replace(/\\/g, '/')})`,
                    );
                    break;
                }
            }
        }
        expect(stale).toEqual([]);
    });

    test('every exemption gives a reason, not just a name', () => {
        for (const [key, reason] of Object.entries(UNWIRED)) {
            expect(typeof reason).toBe('string');
            // Long enough to be an explanation rather than a shrug. "unused" is
            // not a reason; it is the observation being explained.
            expect(reason.length).toBeGreaterThan(40);
            expect(reason.toLowerCase()).not.toBe('unused');
            expect(key).toMatch(/^[A-Za-z0-9_.]+\.js::[A-Za-z0-9_]+$/);
        }
    });

    test('no finding is left parked without being acted on', () => {
        // All three of the original findings were resolved on 2026-08-22 —
        // migrateFromEnvFile deleted, describeChildEnv surfaced in the privacy
        // posture, registerScript investigated and downgraded with evidence. This
        // asserts the register is back to exemptions only.
        //
        // If a future finding IS parked here, mark it FINDING and delete this test
        // in the same commit, so "parked" stays a deliberate state rather than a
        // place things settle.
        const parked = Object.entries(UNWIRED).filter(([, why]) => why.startsWith('FINDING'));
        expect(parked).toEqual([]);
    });
});
