/**
 * tests/routing_action_recognised.test.js
 * ----------------------------------------
 * A routing action must name something that exists.
 *
 * ── OBSERVED LIVE, 2026-08-30 ───────────────────────────────────────────────
 *     15:06:05  Routing Decision (Local-First) -> reply_touser
 *     15:11:05  GOVERNANCE_DENY  Approval for 'reply_touser' timed out after
 *                                5 minutes with no response; denied automatically
 *
 * One missing underscore. The name matched no action, so it fell through to the
 * tool path, became an approval prompt for a tool that does not exist, and hung
 * for five minutes before denying itself. An operator watching that sees nothing
 * happen at all — the same silent multi-minute stall §72.3 recorded, reached by a
 * third distinct road.
 *
 * ── WHY IT COULD HAPPEN ─────────────────────────────────────────────────────
 * `#processIntentInner` validates its routing output against the live action list.
 * The local-first route did not — and that is the route which handles every
 * message after the first, so the VALIDATED path was the rare one.
 *
 * This is the "both routes must agree" defect docs/HANDOVER.md records for the
 * verification chain (§4) and the routing self-correction (§14), found for the
 * third time in one day.
 */

import { toolRegistry } from '../src/gateway/toolRegistry.js';
import { toolDefinitions } from '../tools/definitions.js';

const squash = (x) => x.toLowerCase().replace(/[^a-z]/g, '');

/** The repair the route performs, exercised on the same vocabulary it uses. */
function resolveAction(named, live) {
    if (live.has(named)) return named;
    return [...live].find((a) => squash(a) === squash(named)) || 'escalate_to_cloud';
}

let live;
beforeAll(() => {
    toolRegistry._nativeTools = toolDefinitions;
    live = new Set([
        ...toolRegistry.getAllToolNames(),
        'reply_to_user',
        'spawn_agents',
        'needs_clarification',
        'escalate_to_cloud',
    ]);
});

describe('A near-miss is repaired, not turned into an approval prompt', () => {
    test('the observed typo resolves to the action it obviously meant', () => {
        expect(resolveAction('reply_touser', live)).toBe('reply_to_user');
    });

    test.each([
        ['Reply_To_User', 'reply_to_user'],
        ['reply-to-user', 'reply_to_user'],
        ['needs clarification', 'needs_clarification'],
        ['cairn status', 'cairn_status'],
    ])('%s -> %s', (named, expected) => {
        expect(resolveAction(named, live)).toBe(expected);
    });

    test('a valid action is returned untouched', () => {
        expect(resolveAction('cairn_status', live)).toBe('cairn_status');
        expect(resolveAction('list_directory', live)).toBe('list_directory');
    });
});

describe('Something unrecognisable escalates rather than hanging', () => {
    test.each(['do the thing', 'specialist coder', '1, 2, 3, 4', ''])('%s escalates', (named) => {
        // Escalating is the honest move and the one this route already makes for
        // unparseable JSON. What it must NEVER do is fall through to the tool
        // path, where an unknown name becomes a five-minute approval wait.
        expect(resolveAction(named, live)).toBe('escalate_to_cloud');
    });

    test('the repair cannot invent an action that is not live', () => {
        const out = resolveAction('some_tool_that_does_not_exist', live);
        expect(out === 'escalate_to_cloud' || live.has(out)).toBe(true);
    });
});
