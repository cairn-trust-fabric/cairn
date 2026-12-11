/**
 * tests/advisory_disclosure.test.js
 * ---------------------------------
 * E3 — "Advisory now means SURFACED, not silent" has to be true of every advisory
 * pillar, not two of the four.
 *
 * WHAT WAS WRONG
 * `src/contracts/pillarContracts.js` names four advisory pillars — PATH, BEACON,
 * COMPASS, ATLAS — and states that a violation is disclosed to the user rather
 * than logged and forgotten. `renderContractWarning` had exactly ONE caller
 * (found by E1b, §88.2), and the BEACON check that used it lived inside
 * `#processIntentInner`, so it ran on message #1 of a conversation and nothing
 * after it (found by E1c, §89.3).
 *
 * So the sentence was true for BEACON, on one message per conversation, and false
 * for the other three.
 *
 * WHAT WOULD PASS A BAD VERSION OF THIS SUITE
 * A queue that accepted everything and rendered everything would pass a test that
 * only checks "a note comes out". The tests carrying the claim are:
 *
 *   [4] a BLOCKING pillar is refused by the queue — blocking pillars stop
 *       execution, they do not annotate an answer that should not exist
 *   [5] the queue is drained on read, so one violation is disclosed once
 *   [6] notes do not leak between turns — the defect `consumeTurnRetrievals`
 *       already records ("a grade from one turn was rendered by the next")
 */

import {
    noteAdvisoryViolation,
    consumeAdvisoryNotes,
    renderQueuedAdvisoryNotes,
    renderContractWarning,
    isBlockingPillar,
    CONTRACT_ENFORCEMENT,
} from '../src/contracts/pillarContracts.js';

beforeEach(() => consumeAdvisoryNotes());

describe('E3 — every advisory pillar can surface a violation', () => {
    test('[1] a queued violation renders as a user-facing disclosure', () => {
        noteAdvisoryViolation('compass', ['missing required contract field: reasoningChain']);
        const rendered = renderQueuedAdvisoryNotes();

        expect(rendered).toBeTruthy();
        expect(rendered).toMatch(/COMPASS/);
        expect(rendered).toMatch(/reasoningChain/);
        // The wording that makes it a disclosure rather than an apology: the answer
        // is shown, and the reader is told to weigh it accordingly.
        expect(rendered).toMatch(/shown rather than withheld/i);
    });

    test('[2] nothing queued renders nothing — no empty disclosure block', () => {
        expect(renderQueuedAdvisoryNotes()).toBeNull();
    });

    test('[3] every ADVISORY pillar is accepted by the channel', () => {
        // The claim is about all of them. If a pillar is added to the table as
        // advisory and cannot be surfaced, the header becomes false again.
        const advisory = Object.entries(CONTRACT_ENFORCEMENT)
            .filter(([, v]) => v === 'ADVISORY')
            .map(([k]) => k);

        expect(advisory.sort()).toEqual(['atlas', 'beacon', 'compass', 'path']);

        for (const pillar of advisory) {
            consumeAdvisoryNotes();
            noteAdvisoryViolation(pillar, ['some contract defect']);
            const out = renderQueuedAdvisoryNotes();
            expect(out).toBeTruthy();
            expect(out.toUpperCase()).toContain(pillar.toUpperCase());
        }
    });

    test('[4] a BLOCKING pillar cannot be annotated instead of blocked', () => {
        // The load-bearing negative. A blocking violation means something unsafe or
        // unverified is about to be trusted; turning it into a footnote on an answer
        // would convert a stop into a remark, which is precisely the failure the
        // BLOCKING/ADVISORY split exists to prevent.
        for (const pillar of ['cairn', 'forge', 'crucible']) {
            expect(isBlockingPillar(pillar)).toBe(true);
            consumeAdvisoryNotes();
            noteAdvisoryViolation(pillar, ['contract violated']);
            expect(renderQueuedAdvisoryNotes()).toBeNull();
        }
    });

    test('[5] the queue clears on read, so one violation is disclosed once', () => {
        noteAdvisoryViolation('atlas', ['missing required contract field: query']);
        expect(renderQueuedAdvisoryNotes()).toBeTruthy();
        // A second render must not repeat it at the bottom of the next answer.
        expect(renderQueuedAdvisoryNotes()).toBeNull();
    });

    test('[6] a note queued outside a turn does not leak into the next one', () => {
        // `consumeTurnRetrievals` carries a comment recording this exact defect:
        // "a grade from one turn was rendered by the next". `#runTurn` therefore
        // discards at entry as well as draining at exit, and this asserts the
        // discard is possible — a channel with no way to clear could not support it.
        noteAdvisoryViolation('compass', ['stale, from no turn at all']);
        consumeAdvisoryNotes(); // what #runTurn does on entry
        expect(renderQueuedAdvisoryNotes()).toBeNull();
    });

    test('[7] empty or malformed errors queue nothing', () => {
        noteAdvisoryViolation('path', []);
        noteAdvisoryViolation('path', null);
        noteAdvisoryViolation('path', undefined);
        // A disclosure block that names a pillar and lists no defect tells a reader
        // something went wrong and not what, which is worse than silence.
        expect(renderQueuedAdvisoryNotes()).toBeNull();
    });

    test('[8] multiple pillars in one turn are all disclosed', () => {
        noteAdvisoryViolation('compass', ['a']);
        noteAdvisoryViolation('atlas', ['b']);
        const out = renderQueuedAdvisoryNotes();
        expect(out).toMatch(/COMPASS/);
        expect(out).toMatch(/ATLAS/);
    });

    test('[9] the rendering is the same one BEACON and PATH already use', () => {
        // One wording for one kind of event. Two renderers would drift, which is the
        // pattern this whole track exists to catch.
        noteAdvisoryViolation('path', ['x']);
        expect(renderQueuedAdvisoryNotes()).toBe(renderContractWarning('path', ['x']));
    });
});
