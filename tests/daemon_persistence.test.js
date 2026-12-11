/**
 * tests/daemon_persistence.test.js
 * ---------------------------------
 * "Monitor my Downloads folder" is a standing instruction, not a one-off.
 *
 * `run_daemon_script` declares `persist` with "Default is false". A model that
 * does not think to pass it gets a background process that dies the next time
 * CAIRN restarts, and the only trace of that was `Persist across restarts: false`
 * in a tool return the operator never reads. So the monitoring the operator
 * believes is in place quietly stops, at a moment nothing reports.
 *
 * That is §1 with a delay fuse: not a wrong answer now, a wrong answer later,
 * and no event at the point it becomes wrong.
 *
 * The router and the outcome assertion already share ONE reading of the request
 * (`requestIntent.js`, written after five regexes across two files had drifted).
 * The tool layer was the third place that needed it and the only one still
 * defaulting rather than asking.
 */

import { deriveRequestIntent } from '../src/orchestrator/requestIntent.js';
import { setTurnIntent, getTurnIntent, resolvePersistence } from '../src/orchestrator/turnIntent.js';

const THE_REQUEST =
    'create and execute a script that will monitor my download folder and notify me when anything new downloads';

afterEach(() => setTurnIntent(null));

describe('persistence is derived from the request, not from a default', () => {
    test('a monitoring request implies persistence', () => {
        setTurnIntent(deriveRequestIntent(THE_REQUEST, ''));
        const { persist, derived } = resolvePersistence(undefined);
        expect(persist).toBe(true);
        // Provenance travels with the value: "the caller asked for this" and
        // "CAIRN inferred it" are different claims, and the tool return states
        // which. Same reason a discovered price carries rateSource.
        expect(derived).toBe(true);
    });

    test('a one-off request does not', () => {
        setTurnIntent(deriveRequestIntent('run the disk report once and show me the output', ''));
        expect(resolvePersistence(undefined).persist).toBe(false);
    });

    test('an explicit false is honoured, not overridden', () => {
        // A model deliberately asking for a one-off background run has made a
        // decision. Overriding it would make the argument decorative, and a
        // parameter the system ignores is worse than no parameter.
        setTurnIntent(deriveRequestIntent(THE_REQUEST, ''));
        const { persist, derived } = resolvePersistence(false);
        expect(persist).toBe(false);
        expect(derived).toBe(false);
    });

    test('an explicit true is honoured even when the request implies nothing', () => {
        setTurnIntent(deriveRequestIntent('start the helper in the background', ''));
        expect(resolvePersistence(true).persist).toBe(true);
    });

    test('outside a turn, absence means false and never an invented intent', () => {
        // The scheduler, a daemon restart and every test call this with no
        // operator request behind them. Null intent must read as "not known",
        // never as "recurring" — inventing a request would be worse than the
        // default it replaces.
        setTurnIntent(null);
        expect(getTurnIntent()).toBeNull();
        expect(resolvePersistence(undefined)).toEqual({ persist: false, derived: false });
    });
});

describe('the slot cannot leak across turns', () => {
    test("every turn overwrites, so a previous turn's reading is unreachable", () => {
        // Deliberately SET rather than consumed. The save-verification slot beside
        // it is consumed, because a grade belongs to one turn and leaking it
        // rendered turn 1's output under turn 2's answer. This is the opposite
        // case: it is overwritten at turn entry on both routes before any tool can
        // run, so there is no window in which a stale value is readable — and a
        // consume would be worse, because the second tool call of a turn would
        // find the slot empty and silently fall back to the old default.
        setTurnIntent(deriveRequestIntent(THE_REQUEST, ''));
        expect(resolvePersistence(undefined).persist).toBe(true);

        setTurnIntent(deriveRequestIntent('what is the capital of France?', ''));
        expect(resolvePersistence(undefined).persist).toBe(false);
    });

    test('two tool calls in one turn both see the intent', () => {
        setTurnIntent(deriveRequestIntent(THE_REQUEST, ''));
        expect(resolvePersistence(undefined).persist).toBe(true);
        expect(resolvePersistence(undefined).persist).toBe(true);
    });
});
