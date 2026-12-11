/**
 * tests/first_run_cost.test.js
 * -----------------------------
 * What CAIRN asks of somebody before it can do anything, counted.
 *
 * ── WHY THE COUNT EXISTS ────────────────────────────────────────────────────
 *
 * `docs/USABILITY-PLAN.md` T3. T1 walked a clean machine and could only
 * *describe* what it found, and a description cannot be compared — it never says
 * whether a change made the first hour better or worse, and "it feels simpler"
 * is not an argument anybody can check.
 *
 * ── WHAT THESE TESTS GUARD, WHICH IS NOT THE NUMBERS ────────────────────────
 *
 * The figures themselves live in a baseline and are expected to move. What must
 * not move is the shape:
 *
 *   **No score.** The plan names a single number as the thing that would make
 *   this item wrong — a usability percentage on a trust product is the same
 *   defect as a compliance percentage. Every figure means one thing.
 *
 *   **The wizard's steps are READ, not restated.** A second copy of that list
 *   would drift from the one the user sees, which is the defect this codebase
 *   has hit in the fleet table, the formatter globs and the status sections.
 *
 *   **A figure that depends on the machine is not compared.** A developer box
 *   with Docker and a model runtime would otherwise show a "better" first run
 *   than a customer's, and the number would be measuring the measurer.
 */

import { setupScreens, setupInputs } from '../scripts/enforcement/first-run-cost.mjs';

describe('the wizard is read from the page, not restated', () => {
    test('the step list is extracted', () => {
        const html = "junk\nconst STEPS = [\n 'One',\n 'Two',\n 'Three',\n];\nmore junk";
        expect(setupScreens(html)).toEqual(['One', 'Two', 'Three']);
    });

    test('a page it cannot read yields null rather than a guess', () => {
        // UNCHECKED, not zero. A wizard whose steps could not be found is an
        // unknown, and reporting `0 screens` would be the flattering answer.
        expect(setupScreens('<html>no steps here</html>')).toBeNull();
    });

    test('and the real page still parses', async () => {
        const fs = await import('fs/promises');
        const screens = setupScreens(await fs.readFile('public/setup.html', 'utf8'));
        expect(Array.isArray(screens)).toBe(true);
        expect(screens.length).toBeGreaterThan(3);
        // The first screen a person meets. If this stops being prerequisites,
        // the first-run story has changed and the baseline should say so.
        expect(screens[0]).toMatch(/prerequisite/i);
    });

    test('fields a person must type into are counted, and only real ones', () => {
        expect(setupInputs('<input type="text"><input type="password"><input type="number">')).toBe(3);
        // A checkbox is a choice, not typing; a hidden field is not asked for at
        // all. Counting either would inflate the cost with things nobody types.
        expect(setupInputs('<input type="checkbox"><input type="hidden">')).toBe(0);
    });
});

describe('the measurement refuses to become a score', () => {
    test('no figure is a percentage, a total or a rating', async () => {
        const fs = await import('fs/promises');
        const baseline = JSON.parse(
            await fs.readFile('scripts/enforcement/first-run-cost.baseline.json', 'utf8'),
        );

        // Every value is a plain count of a named thing.
        for (const [k, v] of Object.entries(baseline)) {
            expect(Number.isInteger(v)).toBe(true);
            expect(v).toBeGreaterThanOrEqual(0);
            expect(k).not.toMatch(/score|rating|percent|index|grade/i);
        }
        // And there is more than one of them, because a single figure IS a score
        // however it is labelled.
        expect(Object.keys(baseline).length).toBeGreaterThan(4);
    });

    test('the source carries no scoring arithmetic', async () => {
        const fs = await import('fs/promises');
        const src = (await fs.readFile('scripts/enforcement/first-run-cost.mjs', 'utf8'))
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '');
        // Comments are stripped first: the header explains why there is no
        // score, and an assertion that matched its own explanation is the trap
        // this project has fallen into five times.
        expect(src).not.toMatch(/\/\s*total|percent|\*\s*100\b/i);
    });
});

describe('a machine-dependent figure is reported and not compared', () => {
    test('prerequisites missing is excluded from the comparison', async () => {
        const fs = await import('fs/promises');
        const src = await fs.readFile('scripts/enforcement/first-run-cost.mjs', 'utf8');
        const block = /const MACHINE_DEPENDENT = new Set\(\[([^\]]*)\]\)/.exec(src);
        expect(block).toBeTruthy();
        expect(block[1]).toMatch(/prerequisitesMissing/);
        // And `pillarsWithoutModel` is NOT excluded: it looked machine-dependent
        // and is not — a fresh vault has no assignments whatever is installed —
        // so excluding it would hide the one change worth noticing, a future
        // default that gave a new vault a working pillar.
        expect(block[1]).not.toMatch(/pillarsWithoutModel/);
    });
});
