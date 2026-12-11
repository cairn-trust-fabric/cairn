/**
 * tests/fleet_memory_pool_words.test.js
 *
 * The Model Fleet tab must not say a model runs in graphics memory on a machine
 * that has none.
 *
 * ── WHAT WAS WRONG (HANDOVER §144.4) ────────────────────────────────────────
 * Found by the 2.10.7 wizard walk, on a clean CPU-only Windows Sandbox. The
 * panel read, top to bottom:
 *
 *     Graphics memory   not established
 *     ...
 *     Every installed model runs in graphics memory.
 *
 * The classifier underneath (src/fleet/modelLibrary.js) was right. With no
 * graphics memory measured it judges a model against SYSTEM memory and returns
 * `gpu`, meaning "fits where it will run fast". The surface printed `gpu` as the
 * constant "Runs in graphics memory" -- on the filter note AND on every model
 * card. A correct three-state result, flattened into a two-state sentence.
 *
 * The same sentence had a second flattening: "Every installed model ..." was
 * printed whenever nothing would be HIDDEN, which counted models whose size was
 * never established as though they had been measured and fitted.
 *
 * ── WHY THESE TESTS RUN THE CODE ────────────────────────────────────────────
 * The other UI tests in this directory read source. These extract the three
 * pure functions from the shipped browser file and EXECUTE them, so what is
 * asserted is what a browser runs rather than what the source appears to say.
 */

import fs from 'fs/promises';

const UI = new URL('../public/components/index.js', import.meta.url);

/** Pull `function name(...) { ... }` out of the file by brace matching. */
function extractFunction(src, name) {
    const start = src.indexOf(`function ${name}(`);
    if (start === -1) throw new Error(`function ${name} not found in public/components/index.js`);
    const open = src.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces in ${name}`);
}

let memoryPool;
let placementLabel;
let fitFilterNote;
let source;

beforeAll(async () => {
    source = await fs.readFile(UI, 'utf8');
    const body = ['memoryPool', 'placementLabel', 'fitFilterNote']
        .map((n) => extractFunction(source, n))
        .join('\n');
    // eslint-disable-next-line no-new-func
    const fns = new Function(`${body}\nreturn { memoryPool, placementLabel, fitFilterNote };`)();
    ({ memoryPool, placementLabel, fitFilterNote } = fns);
});

describe('memoryPool: which pool the fit figures were judged against', () => {
    test('the machine the walk found it on: no graphics memory measured', () => {
        expect(memoryPool({ vramGB: null, ramGB: 7 })).toBe('none');
    });

    test('an absent figure is not a card with zero gigabytes', () => {
        // Number(null) is 0. modelLibrary.js's graphicsMemoryGB() exists to stop
        // exactly this coercion; the surface must not reintroduce it.
        expect(memoryPool({})).toBe('none');
        expect(memoryPool({ vramGB: undefined })).toBe('none');
        expect(memoryPool({ vramGB: '' })).toBe('none');
        expect(memoryPool({ vramGB: 0 })).toBe('none');
        expect(memoryPool(null)).toBe('none');
        expect(memoryPool(undefined)).toBe('none');
    });

    test('a discrete card with a measured figure', () => {
        expect(memoryPool({ vramGB: 24 })).toBe('discrete');
        expect(memoryPool({ vramGB: '12' })).toBe('discrete');
    });

    test('unified memory is one pool whatever vramGB says', () => {
        expect(memoryPool({ isUnifiedMemory: true, vramGB: null })).toBe('unified');
        expect(memoryPool({ isUnifiedMemory: true, vramGB: 128 })).toBe('unified');
    });
});

describe('placementLabel: the words on every model card', () => {
    test('THE DEFECT: `gpu` on a machine with no graphics memory', () => {
        expect(placementLabel('gpu', 'none')).toBe('Fits in system memory');
    });

    test('"graphics memory" is claimed only where graphics memory was measured', () => {
        for (const pool of ['none', 'unified']) {
            for (const p of ['gpu', 'spill_to_system_ram', 'too_large', 'unknown']) {
                expect(placementLabel(p, pool) || '').not.toMatch(/graphics memory/i);
            }
        }
        expect(placementLabel('gpu', 'discrete')).toBe('Runs in graphics memory');
    });

    test('unified memory is named as what it is', () => {
        expect(placementLabel('gpu', 'unified')).toBe('Fits in unified memory');
    });

    test('the pool-independent placements keep their words', () => {
        expect(placementLabel('spill_to_system_ram', 'discrete')).toBe('Spills to system memory');
        expect(placementLabel('too_large', 'none')).toBe('Larger than this machine');
        expect(placementLabel('unknown', 'none')).toBe('Fit not established');
    });

    test('an unrecognised placement gets no label rather than a guessed one', () => {
        expect(placementLabel('something_new', 'discrete')).toBeNull();
        expect(placementLabel(undefined, 'none')).toBeNull();
    });
});

describe('fitFilterNote: the sentence beside the filter', () => {
    // Signature: (wouldHide, unestablished, localCount, pool). Every count is of
    // models ON THIS MACHINE.

    test('models the filter would hide are counted', () => {
        expect(fitFilterNote(2, 0, 9, 'discrete')).toBe('2 models on this machine would be hidden.');
        expect(fitFilterNote(1, 3, 9, 'discrete')).toBe('1 model on this machine would be hidden.');
    });

    test('THE SECOND DEFECT: an unmeasured model is not evidence that "every" model fits', () => {
        const note = fitFilterNote(0, 2, 5, 'discrete');
        expect(note).not.toMatch(/^Every/);
        expect(note).toMatch(/could not be established/);
        expect(fitFilterNote(0, 1, 5, 'discrete')).toMatch(/it is shown either way/);
    });

    test('"every" is said only when every local model was measured and fits', () => {
        expect(fitFilterNote(0, 0, 4, 'discrete')).toBe(
            'Every model on this machine runs in graphics memory.',
        );
        expect(fitFilterNote(0, 0, 4, 'unified')).toBe('Every model on this machine fits in unified memory.');
    });

    test('THE THIRD: "every" about zero local models is vacuous, and was said about another host\'s', () => {
        // Found while verifying the fix in the running app: with every model held
        // on a DGX Spark, nothing local can be hidden, and "Every installed model
        // runs in graphics memory" would have described models on another machine.
        const note = fitFilterNote(0, 0, 0, 'discrete');
        expect(note).not.toMatch(/^Every/);
        expect(note).toMatch(/No installed model runs on this machine/);
    });

    test('true even outside its precondition: no graphics claim with no graphics pool', () => {
        // The filter is omitted when the pool is 'none', so this is not normally
        // reached. A function that lied when called wrongly would be the defect
        // waiting for a caller.
        expect(fitFilterNote(0, 0, 3, 'none')).not.toMatch(/graphics memory/i);
    });
});

describe('the surface uses the pool-aware words, and nothing else claims graphics memory', () => {
    /** Code lines only: the comments quote the defect at length. */
    function codeOnly(src) {
        return src
            .split('\n')
            .filter((l) => {
                const t = l.trim();
                return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
            })
            .join('\n');
    }

    test('the old constant label is gone', () => {
        expect(codeOnly(source)).not.toMatch(/label:\s*'Runs in graphics memory'/);
    });

    test('"Runs in graphics memory" is written in exactly one place, the discrete branch', () => {
        const hits = codeOnly(source).match(/Runs in graphics memory/g) || [];
        expect(hits).toHaveLength(1);
        expect(extractFunction(source, 'placementLabel')).toMatch(
            /discrete'\) return 'Runs in graphics memory'/,
        );
    });

    test('the filter is omitted where no pool was measured', () => {
        expect(codeOnly(source)).toMatch(/const filterAvailable = pool !== 'none'/);
        expect(codeOnly(source)).toMatch(/if \(!filterAvailable\) fitFilterOn = false/);
    });

    test('every model card is labelled through placementLabel', () => {
        expect(codeOnly(source)).toMatch(/placementLabel\(fit\.placement, pool\)/);
        expect(codeOnly(source)).not.toMatch(/PLACEMENT_WORDS\[[^\]]+\]\.label/);
    });
});

describe('the note above the filter and what the filter hides cannot disagree', () => {
    /**
     * Found while verifying the first fix in the running app, on a desktop whose
     * large models are held on a DGX Spark: the note read "5 installed models
     * would be hidden" and switching the filter on hid 2. The note was counted
     * from the capacity payload, which does not know where a model runs; the
     * grid never hides a model on another host. The comment above the grid said
     * the two "cannot disagree ... they are the same server-side assessment" --
     * true of the assessment, and not of the question of where the model is.
     */
    function codeOnly(src) {
        return src
            .split('\n')
            .filter((l) => {
                const t = l.trim();
                return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
            })
            .join('\n');
    }

    function body(src, name) {
        const start = src.indexOf(`function ${name}(`);
        const next = src.indexOf('\n    function ', start + 10);
        const nextAsync = src.indexOf('\n    async function ', start + 10);
        const ends = [next, nextAsync].filter((i) => i > -1);
        return src.slice(start, ends.length ? Math.min(...ends) : undefined);
    }

    test('the capacity card no longer counts; it leaves the note empty', () => {
        const card = codeOnly(body(source, 'renderHostCapacity'));
        expect(card).not.toMatch(/fitFilterNote\(/);
        expect(card).toMatch(/id="fleet-fit-filter-note"><\/span>/);
    });

    test('the grid writes the note, from the same predicate it hides by', () => {
        const grid = codeOnly(body(source, 'fetchModels'));
        expect(grid).toMatch(/const hideable = /);
        expect(grid).toMatch(/if \(hideable\) wouldHide\+\+/);
        expect(grid).toMatch(/if \(fitFilterOn && hideable\)/);
        expect(grid).toMatch(/fitFilterNote\(wouldHide, localUnestablished, localCount, pool\)/);
    });
});
