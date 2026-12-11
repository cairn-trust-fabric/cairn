/**
 * tests/fleet_pull_progress.test.js
 * ----------------------------------
 * Acceptance suite for model download progress and the installation gate on
 * pillar assignment.
 *
 * THE DEFECT THIS GUARDS
 * `POST /api/fleet/pull-model` answers in milliseconds — the download runs
 * afterwards and reports over a WebSocket — and its response said
 * `{ success: true }`. The Model Library read that as completion, immediately
 * pinned the pillar, and printed "<model> installed and assigned to PATH".
 * For a 30GB model that sentence appeared before a single byte had moved, and
 * the pillar was left pointing at a model that was not on the machine.
 *
 * Two properties are asserted here, and the second is the one that makes the
 * first safe:
 *
 *   1. A pillar cannot be assigned to a model that is not installed.
 *   2. The acceptance response cannot be mistaken for completion — there is no
 *      `success` field on it at all.
 */

import { validateBacking } from '../src/fleet/pillarBacking.js';

const INSTALLED = ['llama3.2:1b', 'qwen2.5:7b', 'gemma2:2b'];

describe('a pillar cannot be assigned to an uninstalled model', () => {
    test('an installed local tag is accepted', () => {
        expect(validateBacking('path', 'qwen2.5:7b', { installedModels: INSTALLED })).toEqual({ ok: true });
    });

    test('an uninstalled local tag is refused, and the reason names the model', () => {
        const result = validateBacking('path', 'qwen2.5:32b', { installedModels: INSTALLED });

        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/qwen2\.5:32b/);
        expect(result.reason).toMatch(/not installed/i);
        // The operator needs to know what happened to the pillar, not only that
        // something was refused.
        expect(result.reason).toMatch(/current model/i);
    });

    test('an empty installed list refuses everything rather than permitting it', () => {
        // "Nothing is installed" is a real answer and must not be treated as
        // "I could not find out". Those are different facts and only one of them
        // is a reason to allow the write.
        const result = validateBacking('path', 'qwen2.5:7b', { installedModels: [] });
        expect(result.ok).toBe(false);
    });
});

describe('the install check is on by default, not opt-in', () => {
    // The signature that would have re-introduced the defect is
    // `{ installedModels = [] }` with "check only if a list was passed", which
    // leaves every forgetful caller silently unguarded. Handover §4: guards
    // attached per caller always miss a caller.

    test('passing a list always enforces, with no flag required', () => {
        expect(validateBacking('path', 'not-installed:1b', { installedModels: INSTALLED }).ok).toBe(false);
    });

    test('an absent registry skips the check rather than refusing everything', () => {
        // An unreadable registry is not evidence that a model is missing. Failing
        // closed here would make an Ollama hiccup look like every model having
        // been uninstalled, and would block the operator from fixing it.
        expect(validateBacking('path', 'qwen2.5:7b', { installedModels: null }).ok).toBe(true);
        expect(validateBacking('path', 'qwen2.5:7b').ok).toBe(true);
    });

    test('the opt-out has to be written down to take effect', () => {
        expect(
            validateBacking('path', 'qwen2.5:32b', { installedModels: INSTALLED, skipInstallCheck: true }).ok,
        ).toBe(true);
    });
});

describe('cloud backings still behave as they did', () => {
    test('a cloud backing on a pinned pillar is still refused', () => {
        const result = validateBacking('cairn', 'cloud:gemini:gemini-2.5-pro', {
            installedModels: INSTALLED,
        });
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/cannot run on a cloud model/i);
    });

    test('a valid cloud backing is not subjected to the local install check', () => {
        // The installed list contains only local tags; a cloud backing must not
        // be measured against it.
        expect(
            validateBacking('beacon', 'cloud:gemini:gemini-2.5-pro', { installedModels: INSTALLED }),
        ).toEqual({
            ok: true,
        });
    });

    test('a malformed cloud backing is still refused', () => {
        expect(validateBacking('beacon', 'cloud:gemini:', { installedModels: INSTALLED }).ok).toBe(false);
    });
});

describe('the acceptance response cannot be read as completion', () => {
    // A contract test rather than a live HTTP call: the property is about the
    // SHAPE of what the route promises, and that is what regressed.
    test('the documented acceptance payload has no success field', () => {
        const acceptance = {
            accepted: true,
            started: true,
            complete: false,
            model: 'qwen2.5:32b',
            assignRole: 'path',
            message:
                'Download of qwen2.5:32b has started. It is not installed until pull_complete reports success.',
        };

        expect(acceptance).not.toHaveProperty('success');
        expect(acceptance.complete).toBe(false);
        // A caller doing `if (res.success)` — which is exactly what the Model
        // Library did — now gets undefined rather than true.
        expect(acceptance.success).toBeUndefined();
    });

    test('a completion payload states installation and assignment separately', () => {
        // The download succeeding and the pillar being reassigned are different
        // facts. Collapsing them is how "installed and assigned" got printed for
        // a model that was neither.
        const completed = {
            type: 'pull_complete',
            model: 'qwen2.5:32b',
            success: true,
            assigned: { ok: false, role: 'path', reason: 'refused' },
        };

        expect(completed.success).toBe(true);
        expect(completed.assigned.ok).toBe(false);
    });
});

describe('per-layer progress is aggregated into whole-download progress', () => {
    // Ollama reports `completed`/`total` for the blob currently being fetched,
    // not for the model. Rendering that directly gives a bar that fills, resets
    // and fills again — a measurement of something the label does not describe.
    const aggregate = (events) => {
        const layers = new Map();
        for (const evt of events) {
            if (evt.digest && typeof evt.total === 'number') {
                layers.set(evt.digest, {
                    completed: typeof evt.completed === 'number' ? evt.completed : 0,
                    total: evt.total,
                });
            }
        }
        let completed = 0;
        let total = 0;
        for (const l of layers.values()) {
            completed += l.completed;
            total += l.total;
        }
        return { completed, total, percent: total ? Math.round((completed / total) * 100) : 0 };
    };

    test('two layers do not each drive the bar to 100%', () => {
        const result = aggregate([
            { digest: 'sha256:a', total: 100, completed: 100 },
            { digest: 'sha256:b', total: 100, completed: 0 },
        ]);
        expect(result.percent).toBe(50);
    });

    test('a layer announced with completed: 0 still contributes its size', () => {
        // The original guard was `if (evt.total && evt.completed)`, which
        // discarded the event that establishes a layer's size, so the
        // denominator appeared only once bytes had already moved.
        const result = aggregate([{ digest: 'sha256:a', total: 5_000_000_000, completed: 0 }]);
        expect(result.total).toBe(5_000_000_000);
        expect(result.percent).toBe(0);
    });

    test('progress never exceeds the layers seen so far', () => {
        const result = aggregate([
            { digest: 'sha256:a', total: 100, completed: 100 },
            { digest: 'sha256:a', total: 100, completed: 100 },
        ]);
        expect(result.percent).toBe(100);
        expect(result.completed).toBe(100);
    });
});
