/**
 * tests/model_tag_normalisation.test.js
 * --------------------------------------
 * Acceptance suite for: an accepted model upgrade must write the model that was
 * accepted.
 *
 * WHAT HAPPENED. `normalizeOllamaTag` exists to correct display titles and
 * hallucinated model names onto valid Ollama library tags. Its family mappings
 * returned a hardcoded tag WITH a size attached, so any explicit size supplied by
 * the caller was silently discarded:
 *
 *     qwen2.5-coder:14b -> qwen2.5-coder:7b
 *     qwen2.5:32b       -> qwen2.5:7b
 *     gemma2:27b        -> gemma2:9b
 *     deepseek-r1:14b   -> deepseek-r1:8b
 *
 * /api/fleet/apply-upgrade passes the accepted model through this before writing
 * fleet_config.json. So the operator was shown "upgrade FORGE to
 * qwen2.5-coder:14b", accepted it, and the model they already had was written
 * back. The pillar never moved, the next assessment proposed the identical
 * upgrade, and every layer reported success: the file write worked, the API
 * returned 200, the UI said applied.
 *
 * The size IS the upgrade. Substituting a smaller one turns an accepted decision
 * into a no-op that reports success — which is the pattern in section 1 of the
 * handover, arriving through a helper nobody thought of as a decision point.
 *
 * These tests pin both halves: explicit sizes survive, and the anti-hallucination
 * behaviour the function exists for still works.
 *
 * ── REVISED 2026-08-16, BECAUSE THE SAME DEFECT REOPENED ONE LEVEL UP ───────
 *
 * The 2026-08-10 fix stopped the FAMILY table discarding an explicit SIZE. It
 * left the family table itself free to map one family onto another, and by
 * 2026-08-16 that had expired:
 *
 *     "Qwen 3.8 27B"     -> qwen2.5:7b
 *     "qwen3.8:27b"      -> qwen2.5:27b        (a tag that does not exist)
 *     "Muse Glimmer 30B" -> muse-glimmer-30b   (hyphen, not colon; invalid)
 *
 * `compact.includes('qwen3') -> qwen2.5` was written before Qwen 3 was in the
 * library and became wrong the day it arrived. Same defect, same route, same
 * reported success — an accepted upgrade writing a different model.
 *
 * So the contract changed: the function returns `{ok, tag}` or `{ok:false, reason}`
 * and REFUSES an unrecognised name instead of coercing it. Coercion converts an
 * obviously-wrong answer into a plausibly-wrong one, which is worse. Establishing
 * that a name is real is the registry's job, not a hardcoded table's.
 */

import { normalizeOllamaTag, normalizeOllamaTagOrNull } from '../src/fleet/harness.js';

/** Convenience for the many cases that expect success. */
const tagOf = (name) => normalizeOllamaTag(name).tag;

beforeAll(async () => {
    // src/fleet/index.js starts an async fleet-config read on import and logs when
    // it lands. These tests are synchronous and finish first, so the log arrived
    // after teardown and Jest reported "Cannot log after tests are done". Nothing
    // is broken by it, but an unexplained warning in a green run is noise that
    // trains people to skim the output — which is where a real one then hides.
    await new Promise((resolve) => setTimeout(resolve, 50));
});

describe('an explicit size is never silently replaced', () => {
    test.each([
        ['qwen2.5-coder:14b'],
        ['qwen2.5-coder:7b'],
        ['qwen2.5:32b'],
        ['gemma2:27b'],
        ['deepseek-r1:14b'],
        ['smollm2:1.7b'],
        ['phi4:latest'],
    ])('%s is returned unchanged', (tag) => {
        expect(tagOf(tag)).toBe(tag);
    });

    test('the specific regression: accepting a 14b upgrade does not write 7b', () => {
        // If this ever fails again, the symptom in the UI is that an upgrade can be
        // accepted repeatedly and the pillar never changes.
        expect(tagOf('qwen2.5-coder:14b')).not.toBe('qwen2.5-coder:7b');
    });

    test('a model with no family mapping keeps its own name', () => {
        expect(tagOf('nomic-embed-text')).toBe('nomic-embed-text');
        expect(tagOf('llama3.2:1b')).toBe('llama3.2:1b');
    });
});

describe('a family is never rewritten into a different family', () => {
    // The 2026-08-16 regression, pinned by name.
    test.each([
        ['Qwen 3.8 27B', 'qwen3.8:27b'],
        ['qwen3.8:27b', 'qwen3.8:27b'],
        ['Qwen3.8-27B', 'qwen3.8:27b'],
        ['Muse Glimmer 30B', 'muse-glimmer:30b'],
        ['muse-glimmer:30b', 'muse-glimmer:30b'],
        ['Muse Glimmer', 'muse-glimmer'],
    ])('%s resolves to %s', (input, expected) => {
        expect(tagOf(input)).toBe(expected);
    });

    test('no current model resolves into the qwen2.5 family', () => {
        for (const input of ['Qwen 3.8 27B', 'qwen3.8:27b', 'qwen3:8b']) {
            expect(tagOf(input)).not.toMatch(/^qwen2\.5/);
        }
    });

    test('a family name never produces a hyphen where a colon belongs', () => {
        // `muse-glimmer-30b` is not a tag; the pull would 404 after the operator
        // had been told the model was starting to download.
        expect(tagOf('Muse Glimmer 30B')).not.toBe('muse-glimmer-30b');
        expect(tagOf('Muse Glimmer 30B')).toContain(':');
    });
});

describe('correcting names is still the job', () => {
    test('a display title with spaces resolves to a valid tag', () => {
        // This is the input class the function was written for, and the one it was
        // missing: "Qwen 2.5 Coder" does not contain the substring "qwen2.5", so it
        // fell through every branch to the slug fallback and produced the invalid
        // tag `qwen-2.5-coder`.
        expect(tagOf('Qwen 2.5 Coder')).toBe('qwen2.5-coder');
        expect(tagOf('Qwen 2.5 Coder 14B')).toBe('qwen2.5-coder:14b');
    });

    test('a family with no size stays a family, and does not gain an invented one', () => {
        // The old behaviour attached a hardcoded default size, which is a claim
        // about what that family ships — and it went stale exactly as the family
        // table did. A bare family name is a valid Ollama reference; the registry
        // resolves which build to install.
        expect(tagOf('Gemma 2')).toBe('gemma2');
        expect(tagOf('phi 4')).toBe('phi4');
    });

    test('a bare family that already exists in the library is left alone', () => {
        // `gemma`, `gemma2` and `gemma3` are all real library entries, as are
        // `smollm` and `smollm2`. The old table mapped `gemma -> gemma2:9b` and
        // `smollm -> smollm2:1.7b`, which is a family substitution wearing the
        // costume of a spelling fix — the same shape as `qwen3 -> qwen2.5`, just
        // less obviously wrong.
        expect(tagOf('gemma')).toBe('gemma');
        expect(tagOf('smollm')).toBe('smollm');
        expect(tagOf('granite3-dense:8b')).toBe('granite3-dense:8b');
    });
});

describe('an unrecognised name is refused, not guessed at', () => {
    test('empty or non-string input returns a refusal rather than a model', () => {
        // It used to return 'llama3.1:8b' — a real, downloadable model — for null,
        // undefined, 42 and the empty string. A caller that forgot to check would
        // pull a model nobody asked for.
        for (const bad of ['', null, undefined, 42]) {
            const r = normalizeOllamaTag(bad);
            expect(r.ok).toBe(false);
            expect(r.tag).toBeUndefined();
        }
        expect(normalizeOllamaTagOrNull(null)).toBeNull();
    });

    test('a refusal explains itself', () => {
        const r = normalizeOllamaTag('the best coding model you know of');
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/not been guessed at|well-formed/i);
    });

    test('the refusal shape cannot be mistaken for success', () => {
        // `{ok:false}` is truthy, so callers must read `.ok`. Returning a bare
        // string would make `if (tag)` pass forever.
        const r = normalizeOllamaTag('');
        expect(typeof r).toBe('object');
        expect(r.ok).toBe(false);
    });
});
