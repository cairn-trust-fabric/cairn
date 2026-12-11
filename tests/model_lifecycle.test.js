/**
 * tests/model_lifecycle.test.js
 * ------------------------------
 * A model the operator pinned has been retired by its provider.
 *
 * ── THE TURN THIS WAS WRITTEN FOR ───────────────────────────────────────────
 * 2026-08-31, the first live test of a frontier-backed BEACON:
 *
 *     [404 Not Found] This model models/gemini-2.5-flash is no longer available
 *     to new users. Please update your code to use models/gemini-3.6-flash ...
 *
 * CAIRN audited the failure and answered locally — and then did nothing else. The
 * fleet config still named a model that no longer exists, every later turn would
 * pay the same round trip to be told the same thing, and the settings panel went on
 * showing the assignment as live. A pillar silently degraded to local, for good.
 *
 * Frontier providers retire models on a schedule measured in months. A product that
 * lets an operator pin one has signed up to handle this.
 */

import { readLifecycleSignal, describeRetirement } from '../src/fleet/modelLifecycle.js';

/** The message that provoked the work, verbatim from the audit record. */
const REAL =
    '[GoogleGenerativeAI Error]: Error fetching from ' +
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent: ' +
    '[404 Not Found] This model models/gemini-2.5-flash is no longer available to new users. ' +
    'Please update your code to use models/gemini-3.6-flash for the latest features and improvements.';

describe('Reading a provider error for a lifecycle verdict', () => {
    test('the real error is recognised and the successor extracted', () => {
        const s = readLifecycleSignal(REAL);
        expect(s.retired).toBe(true);
        expect(s.successor).toBe('gemini-3.6-flash');
    });

    test('the `models/` API path prefix is stripped from the successor', () => {
        // An operator types a model name into a settings field, not an API path.
        expect(readLifecycleSignal(REAL).successor).not.toMatch(/^models\//);
    });

    test.each([
        ['deprecated', 'The model claude-2.1 has been deprecated.'],
        ['retired', 'gpt-4-32k has been retired.'],
        ['discontinued', 'This model has been discontinued.'],
        ['not supported', 'That model is no longer supported.'],
    ])('%s is recognised even with no successor named', (_label, msg) => {
        const s = readLifecycleSignal(msg);
        expect(s.retired).toBe(true);
        expect(s.successor).toBeNull();
    });

    // ── THE HALF THAT KEEPS THIS FROM BECOMING A DEFECT ────────────────────
    test.each([
        ['a rate limit', '[429 Too Many Requests] Resource has been exhausted'],
        ['a bad API key', 'API key not valid. Please pass a valid API key.'],
        ['a timeout', 'fetch failed: ETIMEDOUT'],
        ['a safety block', 'Candidate was blocked due to SAFETY'],
        ['a server error', '[500 Internal Server Error]'],
    ])('%s does NOT mark the model retired', (_label, msg) => {
        // Telling an operator to abandon a perfectly good paid assignment because
        // their network blipped would be worse than saying nothing.
        expect(readLifecycleSignal(msg).retired).toBe(false);
    });

    test('an empty or absent message is not a retirement', () => {
        expect(readLifecycleSignal('').retired).toBe(false);
        expect(readLifecycleSignal(null).retired).toBe(false);
        expect(readLifecycleSignal(undefined).retired).toBe(false);
    });

    test('a filler word after "use" is not mistaken for a model name', () => {
        const s = readLifecycleSignal('This model is deprecated. Please use the newer endpoint instead.');
        expect(s.retired).toBe(true);
        expect(s.successor).toBeNull();
    });
});

describe('What the operator is told', () => {
    const notice = () =>
        describeRetirement({
            provider: 'gemini',
            model: 'gemini-2.5-flash',
            pillar: 'beacon',
            signal: readLifecycleSignal(REAL),
        });

    test('it names the pillar, the model, and who retired it', () => {
        const n = notice();
        expect(n.headline).toMatch(/BEACON/);
        expect(n.headline).toMatch(/gemini:gemini-2\.5-flash/);
        expect(n.headline).toMatch(/retired/);
    });

    test('it names the successor the PROVIDER gave, not one CAIRN invented', () => {
        // A hardcoded map of retired models to replacements would be wrong within a
        // quarter, and wrong silently — redirecting an operator to a second dead
        // model with confidence.
        expect(notice().successor).toBe('gemini-3.6-flash');
        expect(notice().recommendation).toMatch(/gemini-3\.6-flash/);
    });

    test('IT SAYS PLAINLY THAT NOTHING WAS SWITCHED', () => {
        // Which model answers is the decision this product exists to keep with the
        // operator. A silent auto-upgrade would change behaviour and price, and they
        // would learn about it from an invoice.
        expect(notice().recommendation).toMatch(/has NOT switched/);
        expect(notice().recommendation).toMatch(/your decision/);
    });

    test('with no successor it declines to suggest one', () => {
        const n = describeRetirement({
            provider: 'anthropic',
            model: 'claude-2.1',
            pillar: 'forge',
            signal: readLifecycleSignal('The model claude-2.1 has been deprecated.'),
        });
        expect(n.successor).toBeNull();
        expect(n.recommendation).toMatch(/did not name a replacement/);
        expect(n.recommendation).toMatch(/not suggesting one/);
    });

    test('the provider’s own words are carried, not paraphrased', () => {
        expect(notice().providerSaid).toMatch(/no longer available to new users/);
    });

    test('a healthy model produces no notice at all', () => {
        const n = describeRetirement({
            provider: 'gemini',
            model: 'gemini-3.6-flash',
            pillar: 'beacon',
            signal: readLifecycleSignal('[429] rate limited'),
        });
        expect(n).toBeNull();
    });
});
