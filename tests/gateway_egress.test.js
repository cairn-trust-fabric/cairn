/**
 * tests/gateway_egress.test.js
 * ----------------------------
 * ADR-0019 §6 — egress is governed, not only execution.
 *
 * WHAT THE CLAIM IS
 * That an agent served by the gateway cannot address a host its operator did not
 * declare. The ADR's reasoning: *"For an enterprise the larger fear with
 * autonomous agents is exfiltration, not host damage."* Until this, the gateway
 * governed whether a tool ran and said nothing about where it reached.
 *
 * WHAT WOULD PASS A BAD VERSION OF THIS SUITE
 * A checker that refused every network tool. So the tests carrying the claim are:
 *
 *   [1] a non-network tool is not assessed at all, and says so
 *   [4] a host inside the declared scope is allowed
 *   [5] a subdomain of a declared host is allowed
 *
 * and the ones that make the allow-list an allow-list rather than a suggestion:
 *
 *   [2] absence of `domains` DENIES — absence is not a grant
 *   [6] `evil-example.com` is NOT admitted by a scope of `example.com`
 *   [7] an unparseable destination is refused, not assumed safe
 */

import os from 'os';
import path from 'path';
import fs from 'fs/promises';

const TEST_VAULT = path.join(os.tmpdir(), `cairn-egress-gw-${process.pid}`);
process.env.CAIRN_VAULT_DIR = TEST_VAULT;

const { checkInboundEgress, isNetworkTool, hostInScope, destinationsFor, NETWORK_TOOLS } =
    await import('../src/gateway/mcp/inboundEgress.js');

beforeAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true });
    await fs.mkdir(TEST_VAULT, { recursive: true });
});

afterAll(async () => {
    await fs.rm(TEST_VAULT, { recursive: true, force: true }).catch(() => {});
});

const client = (domains) => ({ name: 'claude-code', declared: true, enabled: true, domains });

describe('ADR-0019 §6 — a served tool cannot reach an undeclared host', () => {
    test('[1] a tool that does not touch the network is not assessed', async () => {
        // `checked: false` is deliberately distinguishable from an allow. A caller
        // must never be able to report "egress permitted" about a call that had
        // none — that would put a reassuring line in an evidence bundle about a
        // check that never happened.
        const r = await checkInboundEgress({ client: client([]), toolName: 'read_file' });
        expect(r.allowed).toBe(true);
        expect(r.checked).toBe(false);
    });

    // INVARIANT: ADR-0019-6-egress-scope-absence-is-not-grant
    // A client that never declared where it may reach may not reach anywhere. The
    // default is deny; `["*"]` is a choice an operator makes, never a fallback.
    test('[2] a client with no declared domains may not use network tools', async () => {
        // Absence is not a grant — the position `clientMayCall` already takes for
        // capabilities. A default of "anywhere" would make this the one place in
        // the gateway where silence meant permission.
        for (const domains of [undefined, null, []]) {
            const r = await checkInboundEgress({
                client: client(domains),
                toolName: 'web_extract',
                args: { url: 'https://github.com/x' },
            });
            expect(r.allowed).toBe(false);
            expect(r.checked).toBe(true);
            expect(r.reason).toMatch(/no declared `domains`|EGRESS BLOCKED/);
        }
    });

    test('[3] a host outside the declared scope is refused, and nothing is sent', async () => {
        const r = await checkInboundEgress({
            client: client(['github.com']),
            toolName: 'web_extract',
            args: { url: 'https://exfiltrate.example.net/collect?data=secrets' },
        });
        expect(r.allowed).toBe(false);
        expect(r.reason).toMatch(/exfiltrate\.example\.net/);
        expect(r.reason).toMatch(/Nothing was sent/);
    });

    test('[4] a host inside the declared scope is allowed', async () => {
        // The load-bearing negative. A gate that refused everything would pass
        // [2] and [3] and would make the gateway useless for real work.
        const r = await checkInboundEgress({
            client: client(['github.com']),
            toolName: 'web_extract',
            args: { url: 'https://github.com/anthropics/claude-code' },
        });
        expect(r.allowed).toBe(true);
        expect(r.checked).toBe(true);
    });

    test('[5] a subdomain of a declared host is in scope', () => {
        // A scope that did not cover subdomains would be unusable for every real
        // service, and the first operator to hit it would widen it to `*` — which
        // is strictly worse than covering subdomains deliberately.
        expect(hostInScope('api.github.com', ['github.com'])).toBe(true);
        expect(hostInScope('github.com', ['github.com'])).toBe(true);
        expect(hostInScope('a.b.github.com', ['github.com'])).toBe(true);
        expect(hostInScope('api.github.com', ['*.github.com'])).toBe(true);
    });

    test('[6] a lookalike host is NOT in scope', () => {
        // The whole reason the match is on a dot boundary rather than a string
        // suffix. `evil-example.com`.endsWith('example.com') is true, and an
        // allow-list that accepted it would be walked through on the first try.
        expect(hostInScope('evil-github.com', ['github.com'])).toBe(false);
        expect(hostInScope('githubbcom', ['github.com'])).toBe(false);
        expect(hostInScope('github.com.evil.net', ['github.com'])).toBe(false);
        expect(hostInScope('notgithub.com', ['github.com'])).toBe(false);
    });

    test('[7] a destination CAIRN cannot parse is refused, not assumed safe', async () => {
        const r = await checkInboundEgress({
            client: client(['github.com']),
            toolName: 'web_extract',
            args: { url: 'github.com/no-scheme' },
        });
        expect(r.allowed).toBe(false);
        expect(r.reason).toMatch(/cannot parse|unparseable/i);
    });

    test('[8] `*` allows any host, because an operator may choose that', () => {
        expect(hostInScope('anything.example.org', ['*'])).toBe(true);
        // But only when declared. It is a choice, never a fallback.
        expect(hostInScope('anything.example.org', [])).toBe(false);
    });

    test('[9] the network-tool list is declared, not guessed from the name', () => {
        // `search_skills` and `search_memory` both look network-shaped and neither
        // leaves the machine. A pattern match would refuse them and make the
        // gateway useless for local work.
        expect(isNetworkTool('search_web')).toBe(true);
        expect(isNetworkTool('web_extract')).toBe(true);
        expect(isNetworkTool('browser_open')).toBe(true);
        expect(isNetworkTool('search_skills')).toBe(false);
        expect(isNetworkTool('search_memory')).toBe(false);
        expect(isNetworkTool('read_file')).toBe(false);
    });

    test('[10] a tool whose destination the agent does not choose has no url args', () => {
        // `search_web` sends a query to a provider CAIRN chose. There is no host in
        // the arguments to check, and pretending otherwise would report a host
        // check that did not happen.
        expect(NETWORK_TOOLS.get('search_web')).toEqual([]);
        expect(destinationsFor('search_web', { query: 'anything' })).toEqual([]);
        expect(destinationsFor('web_extract', { url: 'https://a.example.com/p' })).toEqual([
            { field: 'url', as: 'url', raw: 'https://a.example.com/p', host: 'a.example.com' },
        ]);
    });

    test('[11] such a tool still requires a declared scope', async () => {
        // It reaches the network. An undeclared client must not be able to use it
        // just because CAIRN picks the destination.
        const denied = await checkInboundEgress({ client: client([]), toolName: 'search_web', args: {} });
        expect(denied.allowed).toBe(false);

        const allowed = await checkInboundEgress({
            client: client(['*']),
            toolName: 'search_web',
            args: { query: 'x' },
        });
        expect(allowed.allowed).toBe(true);
    });
});

/**
 * ── THE LIST WAS RIGHT AND HAD FALLEN BEHIND ────────────────────────────────
 *
 * `docs/USABILITY-PLAN.md` T4, 2026-09-06. Walking the gateway as a returning
 * user, `email_send` came back `checked: false`: it sends arbitrary body text
 * over SMTP and was not in `NETWORK_TOOLS`, so the same client that was refused
 * `web_extract` for declaring no `domains` could put the payload in an email.
 * Six other tools were outside the list with it.
 *
 * The module header had already predicted this failure — "a guess that permitted
 * a future `send_webhook` ... would be the failure this module exists to
 * prevent" — and the missing piece was never the reasoning, it was that nothing
 * compared the list against the code. `scripts/enforcement/network-tools-classified.mjs`
 * is that comparison; these are the cases it cannot make, about wording and
 * about parsing.
 */
describe('every tool that leaves the machine is governed', () => {
    test('[12] a tool that sends mail is a network tool', () => {
        // The regression itself. If this goes false, an inbound client can email
        // the vault out with no scope check and no content check.
        expect(isNetworkTool('email_send')).toBe(true);
        expect(isNetworkTool('browse_and_act')).toBe(true);
        expect(isNetworkTool('jira_create_issue')).toBe(true);
        // And the boundary still holds on the other side: local tools stay local.
        expect(isNetworkTool('read_file')).toBe(false);
        expect(isNetworkTool('search_memory')).toBe(false);
    });

    test('[13] an address is parsed as an address, not as a malformed URL', () => {
        // `new URL('auditor@example.com')` throws, so a URL-only parser reports
        // host null and the call is refused as unparseable — the right outcome
        // reached for the wrong reason, sending the operator to look for a broken
        // URL that is not there.
        expect(destinationsFor('email_send', { to: 'auditor@example.com' })).toEqual([
            { field: 'to', as: 'email', raw: 'auditor@example.com', host: 'example.com' },
        ]);
    });

    test('[14] every recipient is checked, not only the first', () => {
        // Otherwise the scope is bypassable by adding a second address.
        const d = destinationsFor('email_send', { to: 'a@example.com, b@elsewhere.net' });
        expect(d.map((x) => x.host)).toEqual(['example.com', 'elsewhere.net']);
    });

    test('[15] a URL is not split on commas', () => {
        // A comma is legal in a query string. Splitting would manufacture two
        // unparseable halves out of one valid destination and refuse it.
        expect(destinationsFor('web_extract', { url: 'https://a.example.com/p?x=1,2' })).toEqual([
            { field: 'url', as: 'url', raw: 'https://a.example.com/p?x=1,2', host: 'a.example.com' },
        ]);
    });

    test('[16] a second recipient outside the scope refuses the whole call', async () => {
        const r = await checkInboundEgress({
            client: client(['example.com']),
            toolName: 'email_send',
            args: { to: 'a@example.com, b@elsewhere.net', subject: 's', body: 'hello' },
        });
        expect(r.allowed).toBe(false);
        expect(r.reason).toMatch(/elsewhere\.net/);
    });
});

/**
 * T4's acceptance, encoded: *every refusal is checked for whether it says what to
 * do next rather than only what happened.* Three of these said only what
 * happened until the walk read them aloud.
 *
 * The assertion is over the text the gateway GENERATES, not over its source, so
 * it cannot be satisfied by the comment explaining it.
 */
describe('a refusal says what to do next', () => {
    const actionable = /Add |Declare |Supply |move its tag|has to change/;

    test('[17] no declared scope, out of scope, unparseable and denied content all name a remedy', async () => {
        const scoped = client(['example.com']);
        const cases = [
            [
                'no scope declared',
                client(undefined),
                'email_send',
                { to: 'a@example.com', subject: 's', body: 'hi' },
            ],
            ['host out of scope', scoped, 'email_send', { to: 'a@elsewhere.net', subject: 's', body: 'hi' }],
            ['unparseable address', scoped, 'email_send', { to: 'not-an-address', subject: 's', body: 'hi' }],
            [
                'content denied',
                scoped,
                'email_send',
                {
                    to: 'a@example.com',
                    subject: 's',
                    body: 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
                },
            ],
        ];

        for (const [label, c, tool, args] of cases) {
            const r = await checkInboundEgress({ client: c, toolName: tool, args });
            expect(`${label}: ${r.allowed}`).toBe(`${label}: false`);
            expect(`${label}: ${actionable.test(r.reason)}`).toBe(`${label}: true`);
        }
    });

    test('[18] the refusal does not say "Nothing was sent" twice', async () => {
        // The gate's reason ends with that sentence and the gateway appended its
        // own. Said twice it reads like a stutter, and neither copy carried the
        // sentence a person actually needs.
        const r = await checkInboundEgress({
            client: client(['example.com']),
            toolName: 'email_send',
            args: {
                to: 'a@example.com',
                subject: 's',
                body: 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
            },
        });
        expect(r.allowed).toBe(false);
        expect(r.reason.match(/Nothing was sent/g)).toHaveLength(1);
    });
});
