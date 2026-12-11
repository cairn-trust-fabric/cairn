/**
 * tests/cloud_fallback_cause.test.js
 * -----------------------------------
 * A failure reply names the real reason the cloud router was not used.
 *
 * ── WHAT WAS WRONG (found by the 2.10.9 walk, HANDOVER §148.4) ──────────────
 *
 * In Offline Mode, with no model pulled, the chat reply read: "I could not reach
 * the cloud router, and the local fallback failed as well (fetch failed)". No key
 * had ever been given, so there was no cloud router to reach. The orchestrator
 * had already worked out the true cause and put it in the status line; the reply
 * the user reads was a second, hard-coded text that said something else.
 *
 * Both now come from one classification in src/orchestrator/cloudFallback.js.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { classifyCloudFallback } from '../src/orchestrator/cloudFallback.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('each cause gets its own words', () => {
    test('THE WALK CASE: no key is not described as an unreachable router', () => {
        const c = classifyCloudFallback({ hasKey: false, message: 'anything at all' });
        expect(c.kind).toBe('no_key');
        expect(c.short).toMatch(/No cloud API key is configured/);
        expect(c.short).not.toMatch(/reach/i);
    });

    test('a rate limit, a rejected key and a retired model are each named', () => {
        expect(classifyCloudFallback({ hasKey: true, message: '429 Too Many Requests' }).kind).toBe(
            'rate_limited',
        );
        expect(classifyCloudFallback({ hasKey: true, message: '403 API key not valid' }).kind).toBe(
            'key_rejected',
        );
        const retired = classifyCloudFallback({
            hasKey: true,
            message: '404 models/gemini-9-old is not found for API version v1beta',
        });
        expect(retired.kind).toBe('model_not_found');
        expect(retired.reason).toMatch(/'gemini-9-old'/);
    });

    test('only a genuine network failure says the router could not be reached', () => {
        const c = classifyCloudFallback({ hasKey: true, message: 'fetch failed' });
        expect(c.kind).toBe('unreachable');
        expect(c.short).toBe('I could not reach the cloud router');
        for (const other of [
            classifyCloudFallback({ hasKey: false }),
            classifyCloudFallback({ hasKey: true, message: '429' }),
            classifyCloudFallback({ hasKey: true, message: '401' }),
            classifyCloudFallback({ hasKey: true, message: '404 not supported for generateContent' }),
        ]) {
            expect(other.short).not.toMatch(/could not reach/i);
        }
    });

    test('the long reason for no key is unchanged, so the status line did not move', () => {
        expect(classifyCloudFallback({ hasKey: false }).reason).toMatch(
            /^No cloud API key is configured, so planning is running on the local model only\./,
        );
    });
});

describe('the orchestrator reads the classification rather than repeating it', () => {
    test('neither failure reply hard-codes a cause any more', async () => {
        const src = (await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8'))
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
        expect(src).not.toMatch(/The cloud router was unreachable and the local fallback/);
        expect(src).not.toMatch(/`I could not reach the cloud router, and the local fallback/);
        expect(src).toMatch(/\$\{cloudFallbackCause\}, and the local model could not be used/);
        expect(src).toMatch(/\$\{cloudFallbackCause\}, and the local model could not produce/);
        expect(src).toMatch(/classifyCloudFallback\(/);
    });
});
