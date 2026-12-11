/**
 * tests/pin_unreachable.test.js
 * ------------------------------
 * A pillar pinned to a model no reachable host serves must DEGRADE and SAY SO —
 * it must not be dispatched.
 *
 * ── THE LIVE FAILURE THIS COMES FROM ────────────────────────────────────────
 *
 * On 2026-09-01, on the operator's machine, five of seven pillars were pinned to
 * `qwen3.5:122b` / `qwen3.5:35b-a3b`, which live on a DGX Spark. The Spark's SSH
 * forward was not up. `vault/fleet_config.json` still held both models' benchmark
 * rows from when it HAD been up, so every "do we know this model" check said yes.
 *
 * The last audit record of that session:
 *
 *     TURN_FAILED — Ollama returned status 404 for qwen3.5:122b
 *
 * One cause, three symptoms that looked unrelated: routing quality collapsed
 * (the router itself was pinned to an absent model), turns produced no answer,
 * and the audit trail for those turns held a single error line instead of a
 * decision chain — so it read as "prompts are not generating audit trails".
 *
 * `resolveBacking` already had the guard. It only fires when a caller passes
 * `installedModels`, and the answering path never did — the guard was written,
 * documented, and unreachable. That is this codebase's standing defect, and the
 * reason `[4]` below asserts the DISCLOSURE and not only the fallback: the
 * `warnings` array `resolveBacking` has always produced was read by nothing.
 */

import { decideAnsweringEngine, renderDegradedPinNotice } from '../src/orchestrator/answeringBacking.js';

const SPARK_MODEL = 'qwen3.5:122b';
const LOCAL_MODEL = 'qwen3.8:latest';

/** The live model index's answer: local models only, the Spark is down. */
const sparkIsDown = (m) => m === LOCAL_MODEL;
/** Everything reachable. */
const allReachable = () => true;

const pinned = (role, model) => ({ overrides: { [role]: model } });

describe('a pin to an unreachable model degrades rather than dispatching', () => {
    test('[1] the pinned model is used when a host actually serves it', () => {
        // Load-bearing. Every other assertion here is also satisfied by a change
        // that ignored the pin entirely, which would silently discard the
        // operator's configuration — the opposite defect and a worse one.
        const d = decideAnsweringEngine('beacon', pinned('beacon', SPARK_MODEL), LOCAL_MODEL, {
            isModelReachable: allReachable,
        });
        expect(d.model).toBe(SPARK_MODEL);
        expect(d.basis).not.toBe('pin-unreachable');
        expect(renderDegradedPinNotice(d)).toBe('');
    });

    test('[2] an unreachable pin falls back to the local model instead of being dispatched', () => {
        const d = decideAnsweringEngine('beacon', pinned('beacon', SPARK_MODEL), LOCAL_MODEL, {
            isModelReachable: sparkIsDown,
        });
        expect(d.model).toBe(LOCAL_MODEL);
        expect(d.basis).toBe('pin-unreachable');
        // The thing that actually broke: this value was handed to runLocalModel
        // and Ollama answered 404.
        expect(d.model).not.toBe(SPARK_MODEL);
    });

    test('[3] what was requested is preserved, not overwritten by what answered', () => {
        // An operator debugging this needs to see BOTH, and the settings panel
        // shows the pin. A record that kept only the fallback would make the
        // panel and the answer disagree with nothing to reconcile them.
        const d = decideAnsweringEngine('beacon', pinned('beacon', SPARK_MODEL), LOCAL_MODEL, {
            isModelReachable: sparkIsDown,
        });
        expect(d.requested).toBe(SPARK_MODEL);
    });

    test('[4] the degradation is DISCLOSED, and names the host as the thing to check', () => {
        // The warnings array existed for weeks and nothing read it.
        const d = decideAnsweringEngine('beacon', pinned('beacon', SPARK_MODEL), LOCAL_MODEL, {
            isModelReachable: sparkIsDown,
        });
        const notice = renderDegradedPinNotice(d);
        expect(notice).toContain(SPARK_MODEL);
        expect(notice).toContain(LOCAL_MODEL);
        // Points at the cause. Telling someone to re-pin the pillar would have
        // them dismantle a correct configuration to work around a host outage.
        expect(notice).toMatch(/host is not responding/i);
        expect(d.warnings.join(' ')).toContain(SPARK_MODEL);
    });

    test('[5] with no reachable fallback the model is null, so the caller can refuse', () => {
        // runLocalModel(null) fails as a transport error, which reads as an
        // outage rather than as the configuration problem it is.
        const d = decideAnsweringEngine('beacon', pinned('beacon', SPARK_MODEL), null, {
            isModelReachable: () => false,
        });
        expect(d.model).toBeNull();
        expect(d.basis).toBe('pin-unreachable');
        expect(d.reason).toMatch(/No reachable model/i);
    });

    test('[6] with no predicate supplied, behaviour is exactly as before', () => {
        // The predicate is injected so this function stays pure. Every existing
        // caller and test must be unaffected.
        const d = decideAnsweringEngine('beacon', pinned('beacon', SPARK_MODEL), LOCAL_MODEL);
        expect(d.model).toBe(SPARK_MODEL);
        expect(d.basis).not.toBe('pin-unreachable');
    });

    test('[7] a cloud backing is not second-guessed by a LOCAL model index', () => {
        // `endpointsForModel` enumerates declared Ollama hosts. A frontier model
        // is not in it and never will be, so applying this check to a cloud
        // backing would disable every cloud pillar the moment this shipped.
        //
        // The canonical form is `cloud:<provider>:<model>` — written out in full
        // because the first draft of this test used `gemini:gemini-2.5-flash`,
        // which `parseCloudBacking` correctly reads as an ordinary Ollama tag
        // whose repository happens to be called `gemini`. It resolved to a LOCAL
        // backing and the test failed, which is the guard working: a cloud pin
        // that is one prefix short is a local pin.
        const d = decideAnsweringEngine(
            'beacon',
            pinned('beacon', 'cloud:gemini:gemini-2.5-flash'),
            LOCAL_MODEL,
            { isModelReachable: () => false },
        );
        expect(d.kind).toBe('cloud');
        expect(d.provider).toBe('gemini');
        expect(d.basis).not.toBe('pin-unreachable');
    });

    test('[8] the notice renders for every degraded basis, and for no healthy one', () => {
        for (const basis of ['pin-unreachable', 'override-unavailable', 'override-rejected']) {
            expect(renderDegradedPinNotice({ basis, reason: 'x' })).toContain('x');
        }
        for (const basis of ['override', 'default', undefined]) {
            expect(renderDegradedPinNotice({ basis, reason: 'x' })).toBe('');
        }
    });
});
