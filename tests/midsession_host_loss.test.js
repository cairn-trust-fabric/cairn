/**
 * tests/midsession_host_loss.test.js
 * -----------------------------------
 * A host that disappears MID-SESSION does not take the turn with it.
 *
 * ITEM 7, §71.3
 * 2.8.1 fixed the BOOT case: one unreachable host no longer blanks the whole
 * fleet. The mid-session case was recorded as never established — and it was not
 * merely untested, it was broken.
 *
 * `resolveForPillar` does fall back, but it decides from a probe cached for 15
 * seconds. A host that dies after that probe is still chosen, and the catch around
 * the `/api/chat` fetch simply rethrew. The operator lost the turn and received a
 * raw ECONNREFUSED — for a machine that had been answering a moment earlier.
 *
 * WHAT IS TESTED HERE, AND WHAT IS NOT
 * The two decisions: is this the kind of error worth failing over from, and is
 * there somewhere else to go. Both are pure or near-pure and both are where the
 * defect lived. The `fetch`-retry plumbing around them is exercised by the fleet's
 * own paths and is not re-mocked here — mocking Ollama's streaming wire format to
 * prove a retry happened tests the mock more than the code.
 */

import { isHostUnreachableError, recoverFromDeadHost } from '../src/fleet/index.js';
import {
    noteEndpointUnreachable,
    clearEndpointProbes,
    probeEndpoint,
} from '../src/fleet/inferenceEndpoint.js';

afterEach(() => clearEndpointProbes());

describe('Which failures mean "the host is gone"', () => {
    test.each([
        ['ECONNREFUSED', { cause: { code: 'ECONNREFUSED' } }],
        ['ENOTFOUND', { cause: { code: 'ENOTFOUND' } }],
        ['EHOSTUNREACH', { cause: { code: 'EHOSTUNREACH' } }],
        ['ECONNRESET', { cause: { code: 'ECONNRESET' } }],
        ['a bare fetch failure', { message: 'fetch failed' }],
        ['a socket hang up', { message: 'socket hang up' }],
    ])('%s is a dead host', (_label, shape) => {
        expect(isHostUnreachableError({ message: '', ...shape })).toBe(true);
    });

    test('an HTTP error is NOT a dead host, and must not fail over', () => {
        // This is the important negative. An HTTP error is the host ANSWERING — a
        // bad model tag, an allocation it could not satisfy. Re-sending that
        // request to a second machine asks the same bad question again, produces
        // the same failure, and costs the operator the time twice over.
        expect(isHostUnreachableError(new Error('Ollama returned status 500 for llama3'))).toBe(false);
        expect(isHostUnreachableError(new Error('model "nope:70b" not found'))).toBe(false);
    });

    test('a timeout is not routed through here at all', () => {
        // AbortError is handled before this is reached: an inactivity timeout on a
        // host that IS answering, slowly, is a different fact and failing over
        // would abandon a model that was about to reply.
        const abort = new Error('The operation was aborted');
        abort.name = 'AbortError';
        expect(isHostUnreachableError(abort)).toBe(false);
    });
});

describe('A failed request outranks a cached probe', () => {
    test('noting a host unreachable makes the next resolution see it as down', async () => {
        clearEndpointProbes();
        noteEndpointUnreachable('local', 'request failed: ECONNREFUSED');

        // Read back through the same cache `resolveForPillar` consults. Not forced,
        // deliberately: the point is that the recorded failure is what a subsequent
        // resolution finds, without waiting for the TTL to lapse.
        const probed = await probeEndpoint('local', { force: false });
        expect(probed.reachable).toBe(false);
        expect(probed.error).toMatch(/ECONNREFUSED/);
        // A probe that failed and a real request that failed are different
        // strengths of evidence, and the disclosure should be able to say which.
        expect(probed.observedFrom).toBe('request');
    });

    test('the mark is not permanent, so a host that comes back is used again', async () => {
        // An operator who restarts their accelerator should not have to restart
        // CAIRN too. Clearing is what the TTL does on its own; this asserts the
        // mark carries no special stickiness beyond it.
        noteEndpointUnreachable('local', 'request failed: ECONNREFUSED');
        clearEndpointProbes();
        const after = await probeEndpoint('local', { force: false });
        // `error` is null when the host answers and a real reason when it does
        // not. Either is fine; what must NOT survive the clear is the mark this
        // test wrote. Asserted this way rather than with toMatch because a healthy
        // host reports null, and a matcher that requires a string would fail on
        // exactly the outcome the test is hoping for.
        expect(after.error).not.toBe('request failed: ECONNREFUSED');
        expect(after.observedFrom).toBeUndefined();
    });
});

describe('Deciding whether there is anywhere else to go', () => {
    const endpoint = { id: 'local', label: 'This machine', url: 'http://127.0.0.1:11434' };

    test('an error the host answered with produces no failover', async () => {
        const out = await recoverFromDeadHost({
            error: new Error('Ollama returned status 500'),
            endpoint,
            pillar: 'beacon',
            modelName: 'llama3:latest',
            broadcastMsg: null,
        });
        expect(out).toBeNull();
    });

    test('when the chain offers only the dead host, the original error stands', async () => {
        // Returning the same endpoint would retry the identical request against the
        // identical dead machine, producing the identical failure a second time and
        // delaying the error the operator actually needs to read.
        const dead = new Error('fetch failed');
        dead.cause = { code: 'ECONNREFUSED' };

        const out = await recoverFromDeadHost({
            error: dead,
            endpoint,
            pillar: 'beacon',
            modelName: 'a-model-no-host-holds:999b',
            broadcastMsg: null,
        });

        // On a single-endpoint registry — the ordinary developer machine, and what
        // CI runs — there is nowhere to fall back TO, and null is the correct and
        // honest answer rather than a retry that cannot help.
        expect(out === null || out.id !== 'local').toBe(true);
    });

    test('a failover is ANNOUNCED, never absorbed', async () => {
        // The rule resolveForPillar states at length, and mid-session is where it
        // matters most: nothing about the operator's request changed, so two
        // different answers to the same question would be unaccountable to them.
        const messages = [];
        const dead = new Error('fetch failed');
        dead.cause = { code: 'ECONNREFUSED' };

        const out = await recoverFromDeadHost({
            error: dead,
            endpoint: { id: 'nonexistent-host', label: 'DGX Spark', url: 'http://192.168.68.115:11434' },
            pillar: 'beacon',
            modelName: null,
            broadcastMsg: (m) => messages.push(m),
        });

        if (out) {
            const text = messages.map((m) => m.message).join('\n');
            expect(text).toMatch(/stopped responding mid-session/);
            expect(text).toMatch(/may not be the one that was assigned/);
        } else {
            // No second endpoint declared on this machine — nothing to announce.
            expect(messages).toEqual([]);
        }
    });
});
