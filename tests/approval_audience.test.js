/**
 * tests/approval_audience.test.js
 * --------------------------------
 * An approval nobody can see is denied now, not in five minutes.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * 2026-08-30, measured: "tell me my latest downloads" routed to
 * `run_daemon_script`, raised an approval prompt, and sat for EXACTLY FIVE MINUTES
 * before auto-denying:
 *
 *     21:54:46  Tool Execution    run_daemon_script  will_monitor_download_folder.ps1
 *     21:59:46  GOVERNANCE_DENY   approval timed out after 5 minutes
 *
 * That five minutes was the whole of the 240s timeout §78 and §80 had been
 * recording as a latency problem. The turn was never slow. It was waiting for a
 * click, in a harness with no browser attached.
 *
 * `requestApproval` already denied immediately when there was "no channel to ask
 * on" — but it tested whether `broadcastMsg` was a FUNCTION, and `broadcastWs`
 * always is. It iterates `wss.clients`, sends to nobody, and returns quietly. A
 * request with no UI attached looked exactly like one with an operator watching.
 *
 * This is the difference between CAIRN being usable over its API and not: scheduled
 * tasks, daemons, CI and every headless integration hit it on the first tool that
 * needs approval.
 */

import { hasApprovalAudience } from '../src/api/approvals.js';

const withWss = (clients) => {
    global.wss = clients === null ? undefined : { clients };
};

afterEach(() => {
    delete global.wss;
});

describe('Is there anyone who could answer?', () => {
    test('a socket server with a live client has an audience', () => {
        withWss([{ readyState: 1 }]);
        expect(hasApprovalAudience()).toBe(true);
    });

    test('a socket server with only CLOSED clients has none — the observed case', () => {
        // readyState 3 is CLOSED, 2 is CLOSING. A browser that navigated away leaves
        // these behind, and sending to them succeeds silently.
        withWss([{ readyState: 3 }, { readyState: 2 }]);
        expect(hasApprovalAudience()).toBe(false);
    });

    test('a socket server with no clients at all has none', () => {
        withWss([]);
        expect(hasApprovalAudience()).toBe(false);
    });

    test('one live client among dead ones is enough', () => {
        withWss([{ readyState: 3 }, { readyState: 1 }, { readyState: 3 }]);
        expect(hasApprovalAudience()).toBe(true);
    });

    // ── THE HALF THAT KEPT THIS FROM BEING A DEFECT OF ITS OWN ─────────────
    test('NO socket server means CANNOT ESTABLISH, which is not the same as nobody', () => {
        // The first version returned false here and denied approvals a person was
        // sitting ready to give — two existing suites caught it immediately. An
        // embedded caller, a test, or some future transport may have an audience
        // CAIRN cannot see from `global.wss`.
        //
        // Same conservative rule the argument contract and the effect guard follow:
        // act on what is established, never on what merely was not found.
        withWss(null);
        expect(hasApprovalAudience()).toBe(true);
    });
});
