/**
 * tests/vault_path_discipline.test.js
 * ------------------------------------
 * Enforces ADR-0012: every vault path resolves from the exported `VAULT_DIR`.
 *
 * WHY THIS IS A TEST AND NOT A CONVENTION.
 *
 * The vault lives in different places depending on how CAIRN runs: `<repo>/vault`
 * in development, `%APPDATA%\cairn-trust-fabric\vault` when packaged, a temp
 * directory under test. In development those first two are the same directory,
 * so code that rebuilds the path itself — `path.join(ROOT_DIR, 'vault', …)` —
 * works perfectly on the machine of whoever wrote it and diverges silently in the
 * only configuration an operator ever runs.
 *
 * It has been found FIVE times across FOUR files, and every instance was written
 * by someone who tested it and saw it work:
 *
 *   - outcomeAssertion.js  ×4 — reported "the Automation Vault script directory
 *     could not be read" for a save that had succeeded, so one reply both
 *     confirmed and denied the same event
 *   - orchestrator/index.js — decided existing scripts did not exist, re-routing
 *     `run_saved_script` to `save_script` and regenerating scripts the operator
 *     already had
 *   - fleet_updater.js — wrote its "last run" timestamp where nothing reads it
 *
 * The shared failure is that none of them ERROR. They read an empty or absent
 * directory and draw a confident conclusion from nothing. A checker looking in the
 * wrong place is indistinguishable from one that looked in the right place and
 * found nothing — which is this codebase's defining defect, arriving through
 * filesystem paths.
 *
 * Written down informally in comments before now, and it still recurred. Hence a
 * mechanical check.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_DIRS = ['src', 'tools', 'scripts'];

/**
 * The only files permitted to compute a vault location from first principles.
 * Something has to; a third would mean there is no longer one answer to "where is
 * the vault".
 */
const SANCTIONED = new Set([
    // The single resolver.
    path.join('config', 'index.js'),
    // Runs before config loads and sets CAIRN_VAULT_DIR for everything downstream.
    path.join('src', 'desktop', 'main.js'),
    // Diagnosing a misconfigured vault is exactly the case where the resolver
    // cannot be trusted, so it probes candidates deliberately.
    path.join('scripts', 'diagnose-cloud.js'),
]);

// Vault paths assembled from anything other than VAULT_DIR.
const OFFENDING_PATTERNS = [
    { re: /path\.join\(\s*ROOT_DIR\s*,\s*['"]vault['"]/, why: "path.join(ROOT_DIR, 'vault', …)" },
    { re: /path\.join\(\s*__dirname\s*,(?:[^)]*?)['"]vault['"]/, why: "path.join(__dirname, …, 'vault', …)" },
    {
        re: /path\.join\(\s*process\.cwd\(\)\s*,(?:[^)]*?)['"]vault['"]/,
        why: "path.join(process.cwd(), …, 'vault', …)",
    },
    // A hardcoded filesystem path containing a vault segment. Deliberately
    // requires a backslash or a further path segment after `vault`, because
    // `src/vault/vaultIndex.js` is a MODULE SPECIFIER, not a vault path — the
    // first draft of this rule flagged three imports and would have been
    // dismissed as noise within a day. A check that cries wolf gets switched off,
    // which is the outcome this file least wants.
    { re: /['"`][A-Za-z]:[\\/][^'"`\n]*vault/i, why: 'an absolute path containing a vault directory' },
    { re: /['"`][^'"`\n]*\\vault\\/i, why: 'a hardcoded Windows path containing \\vault\\' },
];

/** Import and export statements name modules, not directories. */
function isModuleSpecifierLine(line) {
    return /^\s*(import|export)\b/.test(line) || /\b(require|import)\s*\(/.test(line);
}

async function* walk(dir) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === '.git') continue;
            yield* walk(full);
        } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
            yield full;
        }
    }
}

describe('ADR-0012: one resolved vault path', () => {
    test('no module builds a vault path from anything but VAULT_DIR', async () => {
        const offenders = [];

        for (const dir of SCAN_DIRS) {
            for await (const file of walk(path.join(REPO_ROOT, dir))) {
                const rel = path.relative(REPO_ROOT, file);
                if (SANCTIONED.has(rel)) continue;

                const text = await fs.readFile(file, 'utf8');
                const lines = text.split('\n');

                lines.forEach((line, i) => {
                    // Comments explain the rule and quote the wrong form in order
                    // to explain it. Matching those would fail the test for
                    // documenting the bug, which teaches people to delete the
                    // explanation rather than keep it.
                    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
                    if (isModuleSpecifierLine(line)) return;

                    for (const { re, why } of OFFENDING_PATTERNS) {
                        if (re.test(line)) {
                            offenders.push(`${rel}:${i + 1} uses ${why} — resolve from VAULT_DIR instead`);
                        }
                    }
                });
            }
        }

        expect(offenders).toEqual([]);
    });

    test('the sanctioned exceptions still exist and still resolve', async () => {
        // If one of these is deleted or renamed, the allow-list silently starts
        // permitting nothing — and a stale allow-list is how a guard quietly stops
        // guarding.
        for (const rel of SANCTIONED) {
            await expect(fs.access(path.join(REPO_ROOT, rel))).resolves.toBeUndefined();
        }
    });

    test('config exports a resolved VAULT_DIR and propagates it', async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, 'config/index.js'), 'utf8');
        expect(src).toMatch(/export const VAULT_DIR/);
        // Written back so child processes and standalone scripts agree.
        expect(src).toMatch(/process\.env\.CAIRN_VAULT_DIR = VAULT_DIR/);
    });

    test('the desktop resolver agrees with the config resolver', async () => {
        // Two implementations, sanctioned but obliged to match: both must honour an
        // explicit CAIRN_VAULT_DIR before deciding anything themselves.
        const main = await fs.readFile(path.join(REPO_ROOT, 'src/desktop/main.js'), 'utf8');
        const cfg = await fs.readFile(path.join(REPO_ROOT, 'config/index.js'), 'utf8');

        expect(main).toMatch(/process\.env\.CAIRN_VAULT_DIR/);
        expect(cfg).toMatch(/process\.env\.CAIRN_VAULT_DIR/);
    });
});
