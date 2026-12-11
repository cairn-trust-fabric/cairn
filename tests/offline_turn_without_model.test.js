/**
 * tests/offline_turn_without_model.test.js
 *
 * An offline chat turn with no working local model gets an honest answer, not
 * a JavaScript error.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * Found by the 2.10.8 wizard walk, on a clean install in Offline Mode before
 * any model was pulled. The first chat turn answered:
 *
 *     I encountered an error processing that request. Technical detail:
 *     Cannot access 'localModel' before initialization
 *
 * #processIntentInner declared `const localModel` inside the local-routing
 * try, and the catch read `localModel || 'local'`. A catch cannot see its
 * try's block scope, so the name resolved to a method-level `const localModel`
 * declared further down and not yet initialised. The `|| 'local'` written to
 * survive a missing model was the thing that threw, and the honest reply the
 * catch was building -- "the local fallback failed as well ... Your request has
 * not been actioned" -- was never seen. Present in 2.10.7 as well.
 *
 * no-use-before-define (eslint.config.mjs) now catches the class at lint time.
 * This test is the behaviour: the real Orchestrator, a local model that fails,
 * and the answer read back.
 */

import { jest } from '@jest/globals';

delete process.env.CLOUD_API_KEY;
delete process.env.GEMINI_API_KEY;

let localModelCalls = 0;
const realFleet = await import('../src/fleet/index.js');
jest.unstable_mockModule('../src/fleet/index.js', () => ({
    ...realFleet,
    // What a fresh install, or a stopped Ollama, looks like to the router.
    runLocalModel: async () => {
        localModelCalls++;
        throw new Error('fetch failed');
    },
}));

const { Orchestrator } = await import('../src/orchestrator/index.js');

test('offline, no working local model: the honest refusal, not a JavaScript error', async () => {
    const orchestrator = new Orchestrator();
    // The exact message the walk sent. 'what can you do?' is answered directly,
    // without routing, so it would never reach the path that crashed.
    const result = await orchestrator.processIntent(
        'Summarise what changed in my Downloads folder today',
        [],
        null,
        null,
        'offline-no-model',
    );

    const text = String(result?.text ?? result);
    expect(text).not.toMatch(/before initialization/);
    expect(text).not.toMatch(/encountered an error processing that request/);
    // The 2.10.9 walk: this reply said "I could not reach the cloud router" in
    // Offline Mode, where no key was ever given. It now says the actual cause.
    expect(text).toMatch(/^No cloud API key is configured/);
    expect(text).not.toMatch(/could not reach the cloud router/);
    expect(text).toMatch(/the local model could not be used \(fetch failed\)/);
    expect(text).toMatch(/has not been actioned/);
    expect(result.routingFailed).toBe(true);

    // The local model was actually asked, so the fallback path -- the one that
    // crashed -- is what produced this answer, not some earlier refusal.
    expect(localModelCalls).toBeGreaterThan(0);
}, 60000);
