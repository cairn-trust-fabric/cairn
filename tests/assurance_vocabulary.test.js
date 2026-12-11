/**
 * tests/assurance_vocabulary.test.js
 * ----------------------------------
 * One ladder, one spelling — enforced structurally.
 *
 * THE DEFECT THIS LOCKS OUT
 * CAIRN carried two names for the same assurance rung. src/utils/sandbox.js and
 * windowsSandbox.js emitted 'sandbox_verified'; src/forge/verifiedExecution.js
 * defined 'sandbox_executed' and ordered its ladder around it. Neither knew about
 * the other, so:
 *
 *   - gradeAtLeast('sandbox_verified', 'sandbox_executed') returned FALSE, because
 *     indexOf gave -1 for a grade that was not on the ladder. A policy requiring
 *     sandbox execution would have rejected real sandbox execution, silently.
 *   - The operator test plan told the operator to look for 'sandbox_executed' at
 *     A2/A3, which the sandbox path could never emit. A correct pass reads as a
 *     failure, and the operator's next move is to go debugging working code.
 *
 * WHY A SCAN RATHER THAN A LIST
 * The same reasoning as the scripted-commands guard in src/orchestrator: a
 * maintained list of approved grade strings would have to be updated by whoever
 * just introduced a new one, which is precisely the moment it will not be. The
 * scan fails on the literal reappearing anywhere in shipped code, so a second
 * ladder cannot be added quietly — only deliberately, by editing this test.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    GRADE,
    GRADE_ORDER,
    CRUCIBLE_TIERS,
    gradeAtLeast,
    isExecuted,
} from '../src/forge/assuranceGrades.js';
import { PILLAR_SCHEMAS } from '../src/contracts/pillarContracts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_DIRS = ['src', 'tools'];

// The only files permitted to contain the retired spelling, because their job is
// to document why it was retired. Anything else naming it is drift.
const DOCUMENTING_FILES = new Set([
    path.join('src', 'forge', 'assuranceGrades.js'),
    path.join('src', 'forge', 'verifiedExecution.js'),
]);

async function walk(dir, out = []) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
            await walk(full, out);
        } else if (e.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
}

/** Strip comments so a file explaining the old name is not itself a violation. */
function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('Assurance vocabulary — one ladder, one spelling', () => {
    test("the retired spelling 'sandbox_verified' appears nowhere in shipped code", async () => {
        const files = [];
        for (const d of SCAN_DIRS) await walk(path.join(ROOT, d), files);
        expect(files.length).toBeGreaterThan(0); // a scan that found nothing proves nothing

        const offenders = [];
        for (const file of files) {
            const rel = path.relative(ROOT, file);
            if (DOCUMENTING_FILES.has(rel)) continue;
            const code = stripComments(await fs.readFile(file, 'utf8'));
            if (code.includes('sandbox_verified')) offenders.push(rel);
        }

        expect(offenders).toEqual([]);
    });

    test('the ladder is strictly ordered and comparison uses it', () => {
        expect(GRADE_ORDER[0]).toBe(GRADE.UNVERIFIED);
        expect(GRADE_ORDER[GRADE_ORDER.length - 1]).toBe(GRADE.IDEMPOTENT);
        expect(new Set(GRADE_ORDER).size).toBe(GRADE_ORDER.length); // no duplicates

        expect(gradeAtLeast(GRADE.SANDBOX_EXECUTED, GRADE.STATIC_ONLY)).toBe(true);
        expect(gradeAtLeast(GRADE.STATIC_ONLY, GRADE.SANDBOX_EXECUTED)).toBe(false);
        expect(gradeAtLeast(GRADE.IDEMPOTENT, GRADE.SANDBOX_EXECUTED)).toBe(true);
    });

    test('an unknown grade throws rather than quietly comparing as "not good enough"', () => {
        // This is the specific way the two-ladder bug hid. indexOf returned -1,
        // -1 >= 2 is false, and the caller read a real sandbox run as unverified
        // with no error anywhere. A wrong answer is worse than a loud one.
        expect(() => gradeAtLeast('sandbox_verified', GRADE.SANDBOX_EXECUTED)).toThrow(
            /Unknown assurance grade/,
        );
        expect(() => gradeAtLeast(GRADE.SANDBOX_EXECUTED, 'definitely_fine')).toThrow(
            /Unknown assurance grade/,
        );
    });

    test('isExecuted is true only from the sandbox rung upward', () => {
        expect(isExecuted(GRADE.UNVERIFIED)).toBe(false);
        expect(isExecuted(GRADE.STATIC_ONLY)).toBe(false);
        expect(isExecuted(GRADE.SANDBOX_EXECUTED)).toBe(true);
        expect(isExecuted(GRADE.IDEMPOTENT)).toBe(true);
    });

    test('the CRUCIBLE contract enum is the shared subset, not a private copy', () => {
        // If someone re-hardcodes the enum, this catches it: the schema must be
        // the SAME array object the grade module exports.
        expect(PILLAR_SCHEMAS.crucible.enums.assuranceTier).toBe(CRUCIBLE_TIERS);
        expect(CRUCIBLE_TIERS).toContain(GRADE.STATIC_ONLY);
        expect(CRUCIBLE_TIERS).toContain(GRADE.SANDBOX_EXECUTED);
        // CRUCIBLE runs code; it does not derive acceptance checks, so it must
        // not be able to claim a rung it has no evidence for.
        expect(CRUCIBLE_TIERS).not.toContain(GRADE.BEHAVIOUR_CHECKED);
        expect(CRUCIBLE_TIERS).not.toContain(GRADE.IDEMPOTENT);
    });
});
