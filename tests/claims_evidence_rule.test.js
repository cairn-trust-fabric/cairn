/**
 * tests/claims_evidence_rule.test.js
 * ----------------------------------
 * The gate that holds the claims register to its own rule must itself be held.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 *
 * `scripts/enforcement/claims-evidence.mjs` is the rule
 * `docs/MOAT-2026-09-17.md` §5.3 asks for: every capability the register calls
 * **Works** has a test that fails when it regresses. It found eighteen rows that
 * did not, one Works row whose evidence named a test that has never existed in
 * any branch, and a citation pointing into a different repository as though it
 * were a file here.
 *
 * A checker nobody checks is the thing it was written to catch. The first
 * route-parity checker shipped with a regex that silently deleted four real
 * guard calls from its own input, and `check-site-claims.js` was reading only
 * `.html` while being described as covering the distribution repo. So this suite
 * plants each violation against a real register and requires the checker to
 * refuse — the same way E1b was verified against a planted canary rather than by
 * reading it.
 *
 * It also pins the two things a weakening would most plausibly do quietly:
 * widen the ratchet, or stop reading the register at all and pass vacuously.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CHECKER = path.join(ROOT, 'scripts', 'enforcement', 'claims-evidence.mjs');
const REGISTER = path.join(ROOT, 'docs', 'CLAIMS.md');
const BASELINE = path.join(ROOT, 'scripts', 'enforcement', 'claims-evidence.baseline.json');

/**
 * Runs the checker against a MUTATED COPY of the register.
 *
 * ── WHY A COPY, CORRECTED 2026-09-18 ────────────────────────────────────────
 *
 * The first version of this helper edited `docs/CLAIMS.md` in place and restored
 * it in a `finally`, which is a RACE in a parallel test runner: any other suite
 * reading the register during those few milliseconds sees a planted canary. It
 * duly failed once in a full run — `site_claims_rules.test.js`'s pin check,
 * intermittently, passing on every re-run — and this repository already carries
 * two undiagnosed flakes without needing a third from me.
 *
 * `--register <path>` moves only the DOCUMENT. `ROOT` stays real, so a planted
 * row citing a real test file is still resolved against the real `tests/`
 * directory; pointing the whole root at a fixture would prove something else.
 * The flag is itself gated — see the last test in this file.
 */
async function withRegister(mutate) {
    const original = await fs.readFile(REGISTER, 'utf8');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-register-'));
    const copy = path.join(dir, 'CLAIMS.md');
    try {
        await fs.writeFile(copy, mutate(original), 'utf8');
        const r = spawnSync(process.execPath, [CHECKER, '--register', copy], {
            encoding: 'utf8',
            cwd: ROOT,
        });
        return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
        // The real register must be untouched: this helper now has no business
        // writing to it at all, and asserting that is cheaper than trusting it.
        expect(await fs.readFile(REGISTER, 'utf8')).toBe(original);
    }
}

describe('the register, unmodified, passes', () => {
    test('a clean run exits 0 and says what it checked', () => {
        const r = spawnSync(process.execPath, [CHECKER], { encoding: 'utf8', cwd: ROOT });
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/PASSED/);
        expect(r.stdout).toMatch(/\d+ row\(s\), \d+ at Works/);
    }, 30000);
});

describe('a planted violation is refused', () => {
    test('a NEW Works row that names no test fails the run', async () => {
        const { status, out } = await withRegister((src) => {
            const lines = src.split(/\r?\n/);
            // Insert beside a real row so the row lands inside a real table.
            const i = lines.findIndex((l) => l.startsWith('|') && / \*\*Works\*\* /.test(l));
            expect(i).toBeGreaterThan(-1);
            lines.splice(
                i + 1,
                0,
                '| A planted canary that nothing demonstrates | **Works** | nowhere | nothing |',
            );
            return lines.join('\n');
        });
        expect(status).toBe(1);
        expect(out).toMatch(/WORKS WITHOUT A TEST/);
        expect(out).toMatch(/A planted canary that nothing demonstrates/);
    }, 30000);

    test('a cited test file that does not exist fails the run', async () => {
        const { status, out } = await withRegister((src) =>
            src.replace('tests/audit_rotation_zero_loss.test.js', 'tests/no_such_file.test.js'),
        );
        expect(status).toBe(1);
        expect(out).toMatch(/CITED TEST DOES NOT EXIST/);
        expect(out).toMatch(/no_such_file\.test\.js/);
    }, 30000);

    test('a cited repository path that does not exist fails the run', async () => {
        const { status, out } = await withRegister((src) =>
            src.replace('`src/utils/audit.js`', '`src/utils/audit-deleted-in-a-refactor.js`'),
        );
        expect(status).toBe(1);
        expect(out).toMatch(/CITED PATH DOES NOT EXIST/);
    }, 30000);

    test('an ADR cited by number still resolves, because the slug after it changes', async () => {
        // Not a violation — a legitimate citation form that a stricter path rule
        // would break, which is how a useful checker gets switched off.
        const { status } = await withRegister((src) =>
            src.replace('`src/utils/audit.js`', '`docs/adr/ADR-0019`'),
        );
        expect(status).toBe(0);
    }, 30000);
});

describe('the ratchet may only shrink', () => {
    test('a baselined row that now cites a test is reported as stale, not ignored', async () => {
        const baseline = JSON.parse(await fs.readFile(BASELINE, 'utf8'));
        expect(baseline.uncitedWorksRows.length).toBeGreaterThan(0);
        const claim = baseline.uncitedWorksRows[0];

        const { status, out } = await withRegister((src) => {
            const lines = src.split(/\r?\n/);
            const i = lines.findIndex((l) => l.startsWith('| ' + claim + ' '));
            expect(i).toBeGreaterThan(-1);
            const cells = lines[i].split('|');
            cells[cells.length - 2] += ' `tests/audit_rotation_zero_loss.test.js` ';
            lines[i] = cells.join('|');
            return lines.join('\n');
        });

        // A suppression outliving its cause is the pattern all of Track E exists
        // to catch, so resolving a row must force the baseline to be re-recorded.
        expect(status).toBe(1);
        expect(out).toMatch(/STALE BASELINE ENTRIES/);
        expect(out).toContain(claim);
    }, 30000);

    test('the baseline is a list of claims, not a count that could be bumped', async () => {
        const baseline = JSON.parse(await fs.readFile(BASELINE, 'utf8'));
        expect(Array.isArray(baseline.uncitedWorksRows)).toBe(true);
        for (const c of baseline.uncitedWorksRows) expect(typeof c).toBe('string');
    });
});

describe('it cannot pass by reading nothing', () => {
    test('a register it could not parse is an error, not a pass', async () => {
        const { status, out } = await withRegister(() => '# CAIRN Capability Claims Register\n\nno rows\n');
        // Exit 2, not 0 and not 1: "I could not read this" is a different answer
        // from "this is clean", and a checker that conflates them is the shape of
        // the Linux verification that printed ALL LIBRARIES RESOLVED over an empty
        // container (HANDOVER §56.4).
        expect(status).toBe(2);
        expect(out).toMatch(/Refusing to report on a register this did not read/);
    }, 30000);

    test('the default register is the real one, and CI never overrides it', async () => {
        const src = await fs.readFile(CHECKER, 'utf8');
        // The DEFAULT must still be the real document...
        expect(src).toMatch(/path\.join\(ROOT, 'docs\/CLAIMS\.md'\)/);

        // ...and the override that makes this suite race-free must not be
        // reachable from anything that runs in anger. Added 2026-09-18 with the
        // flag itself: an escape hatch nobody checks is how a gate ends up
        // pointed at a fixture and green.
        const pkg = await fs.readFile(path.join(ROOT, 'package.json'), 'utf8');
        expect(pkg).not.toMatch(/--register/);
        const ci = await fs.readFile(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
        expect(ci).not.toMatch(/--register/);
    });
});
