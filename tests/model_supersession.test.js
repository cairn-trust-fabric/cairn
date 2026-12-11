/**
 * tests/model_supersession.test.js
 * ---------------------------------
 * Acceptance suite for: telling the operator which installed models a newer
 * generation of the same model has replaced.
 *
 * WHY IT EXISTS. Ollama never removes anything, so a fleet accumulates
 * generations — qwen2.5 sitting alongside qwen3, several gigabytes each — and
 * nothing anywhere points it out. The operator's words: "I can't think of a
 * reasonable situation where the older model would really want to be retained."
 *
 * WHAT THESE TESTS ARE MOSTLY ABOUT. Not the detections. The REFUSALS.
 *
 * The output of this module is a prompt to delete something, and a wrong
 * detection is a proposal to destroy a model the operator needs and must
 * re-download to recover. `qwen2.5-coder:14b` is not an older `qwen2.5:7b`;
 * `llama3.2:1b` is not made redundant by a `llama3.3:70b` that will not run on
 * the machine that needed the 1B. So most of what follows checks that the module
 * stays quiet, and the bar for speaking is: same family, same variant, same
 * quantisation, comparable parameter count, and a strictly later version.
 *
 * Runs fully offline. Nothing is installed, deleted, or fetched.
 */

import { parseModelTag, compareVersions, findSupersededModels } from '../src/fleet/supersession.js';

/** The operator's actual fleet, from `ollama list` on 2026-08-19. */
const REAL_FLEET = [
    'qwen2.5:7b',
    'mistral:7b-instruct-fp16',
    'nomic-embed-text:latest',
    'qwen2.5-coder:14b',
    'gemma2:2b',
    'llama3.2:1b',
    'gemma2:9b',
    'deepseek-r1:8b',
    'llama3.1:8b',
];

describe('reading an Ollama tag', () => {
    test('family, version, variant, parameters and qualifiers are separated', () => {
        expect(parseModelTag('qwen2.5-coder:14b')).toMatchObject({
            family: 'qwen',
            version: [2, 5],
            variant: 'coder',
            paramsB: 14,
            qualifiers: '',
        });
        expect(parseModelTag('llama3.1:8b')).toMatchObject({ family: 'llama', version: [3, 1], paramsB: 8 });
        expect(parseModelTag('gemma2:2b')).toMatchObject({ family: 'gemma', version: [2], paramsB: 2 });
    });

    test('a publisher namespace is not part of the identity', () => {
        // The namespace says who published it, not what it is.
        expect(parseModelTag('openbmb/minicpm-o2.6:8b')).toMatchObject({
            family: 'minicpm-o',
            version: [2, 6],
            paramsB: 8,
        });
    });

    test('quantisation and instruct qualifiers are kept, not discarded', () => {
        // `mistral:7b` and `mistral:7b-instruct-fp16` are not interchangeable, so
        // the qualifier has to survive parsing or one could supersede the other.
        const q = parseModelTag('qwen2.5:7b-instruct-q4_K_M');
        expect(q.paramsB).toBe(7);
        expect(q.qualifiers).toBe('instruct-q4_k_m');
    });

    test('a tag with no version yields null rather than a guess', () => {
        // Nothing here can say whether some other model supersedes `mistral:7b`,
        // and guessing is how a model gets proposed for deletion on the strength
        // of a coincidence in its name.
        expect(parseModelTag('mistral:7b-instruct-fp16')).toBeNull();
        expect(parseModelTag('nomic-embed-text:latest')).toBeNull();
        expect(parseModelTag('')).toBeNull();
        expect(parseModelTag(null)).toBeNull();
    });

    test('versions compare by segment, not as text', () => {
        // '2.10' < '2.9' as strings and the other way round as versions.
        expect(compareVersions([2, 10], [2, 9])).toBe(1);
        expect(compareVersions([3], [2, 5])).toBe(1);
        expect(compareVersions([3], [3, 0])).toBe(0);
        expect(compareVersions([2, 5], [2, 5])).toBe(0);
    });
});

describe('a newer generation of the same model is reported', () => {
    test('the case the operator described: qwen2.5 alongside qwen3', () => {
        const found = findSupersededModels([...REAL_FLEET, 'qwen3:8b']);
        expect(found).toHaveLength(1);
        expect(found[0]).toMatchObject({ model: 'qwen2.5:7b', supersededBy: 'qwen3:8b' });
    });

    test('a renamed parameter count across a generation still counts', () => {
        // Llama 2's 7B became Llama 3's 8B; Qwen 2.5's 7B became Qwen 3's 8B.
        // Demanding an exact match would miss the upgrade this exists to find,
        // and the reason says so rather than leaving the operator to wonder.
        const found = findSupersededModels(['qwen2.5:7b', 'qwen3:8b']);
        expect(found[0].reason).toContain('7B against 8B');
    });

    test('the NEWEST installed successor is named, not the first one found', () => {
        // With 2.5, 3 and 3.1 all present, naming 3 sends the operator round the
        // loop a second time.
        const found = findSupersededModels(['qwen2.5:7b', 'qwen3:8b', 'qwen3.1:8b']);
        const older = found.find((f) => f.model === 'qwen2.5:7b');
        expect(older.supersededBy).toBe('qwen3.1:8b');
    });

    test('every superseded generation in a chain is reported', () => {
        const found = findSupersededModels(['qwen2:7b', 'qwen2.5:7b', 'qwen3:8b']);
        expect(found.map((f) => f.model).sort()).toEqual(['qwen2.5:7b', 'qwen2:7b']);
    });
});

describe('what it refuses to propose', () => {
    // Each of these, if it fired, would offer to delete a model the operator needs.
    test('the operator real fleet, as it stands, yields nothing', () => {
        // Nine models, several families, no two of which are the same model at
        // different versions. A proposal here would be a false positive on a
        // fleet nobody should be asked to change.
        expect(findSupersededModels(REAL_FLEET)).toEqual([]);
    });

    test('a different variant of the same family is a different model', () => {
        // qwen2.5-coder:14b is not an older qwen3:8b. It is the coder build.
        expect(findSupersededModels(['qwen2.5-coder:14b', 'qwen3:8b'])).toEqual([]);
    });

    test('a different parameter class is a different model', () => {
        // llama3.2:1b is not made redundant by llama3.3:70b. On the machine that
        // needed a 1B, the 70B is not an upgrade — it is not an option.
        expect(findSupersededModels(['llama3.2:1b', 'llama3.3:70b'])).toEqual([]);
        expect(findSupersededModels(['qwen2.5:7b', 'qwen3:32b'])).toEqual([]);
    });

    test('a different quantisation is a different model', () => {
        // An fp16 build kept deliberately is not replaced by a q4 of a later
        // version; the operator chose the precision.
        expect(findSupersededModels(['qwen2.5:7b-fp16', 'qwen3:8b-q4_K_M'])).toEqual([]);
    });

    test('an older version alone proposes nothing', () => {
        // Supersession needs the successor to be INSTALLED. "A newer one exists
        // on the registry" is a different suggestion with a download attached,
        // and it is not this one.
        expect(findSupersededModels(['qwen2.5:7b'])).toEqual([]);
    });

    test('a newer version does not supersede itself or a later one', () => {
        expect(findSupersededModels(['qwen3:8b', 'qwen3:8b'])).toEqual([]);
        const found = findSupersededModels(['qwen3:8b', 'qwen2.5:7b']);
        expect(found.map((f) => f.model)).toEqual(['qwen2.5:7b']);
    });

    test('an unknown parameter count is never matched against a known one', () => {
        // `llama3:latest` states no size. Comparing it to `llama3.2:1b` would be a
        // guess, and the cost of the guess is a deletion.
        expect(findSupersededModels(['llama3:latest', 'llama3.2:1b'])).toEqual([]);
    });

    test('unparseable and empty input produce nothing rather than throwing', () => {
        expect(findSupersededModels([])).toEqual([]);
        expect(findSupersededModels(null)).toEqual([]);
        expect(findSupersededModels(['', 'mistral', 'nomic-embed-text:latest'])).toEqual([]);
    });
});

describe('a model that holds a role is reported, and marked', () => {
    test('the role travels with the proposal', () => {
        // Filtering it out silently would leave the operator with a superseded
        // model, no proposal, and no explanation of why it was not mentioned.
        // Reporting it without the role would invite a delete that the endpoint
        // refuses.
        const found = findSupersededModels(['qwen2.5:7b', 'qwen3:8b'], {
            rolesByModel: { 'qwen2.5:7b': 'compass' },
        });
        expect(found).toHaveLength(1);
        expect(found[0].heldRole).toBe('compass');
    });

    test('a model holding no role says so explicitly', () => {
        const found = findSupersededModels(['qwen2.5:7b', 'qwen3:8b'], { rolesByModel: {} });
        expect(found[0].heldRole).toBeNull();
    });
});
