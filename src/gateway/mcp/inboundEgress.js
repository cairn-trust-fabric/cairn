/**
 * src/gateway/mcp/inboundEgress.js
 * --------------------------------
 * ADR-0019 §6 — egress is governed, not only execution.
 *
 * ── WHY THIS IS THE ONE AN ENTERPRISE ASKS ABOUT ────────────────────────────
 *
 * The ADR states it plainly: *"For an enterprise the larger fear with autonomous
 * agents is exfiltration, not host damage."* CAIRN's evidence bundle has always
 * answered *what ran* far better than *what left*, and once the gateway serves
 * external agent runtimes, "what left" stops being a hypothetical: an agent that
 * can call `web_extract` can post the contents of a file to a host it chose.
 *
 * `src/trust/egressGate.js` already exists and already runs on CAIRN's own cloud
 * calls. This is the wiring the ADR describes, not a new mechanism.
 *
 * ── WHAT A DOMAIN SCOPE IS, AND WHY IT IS DECLARED RATHER THAN INFERRED ─────
 *
 * A client in `vault/mcpInboundClients.json` may declare `domains`. It is an
 * allow-list of hosts that client's network-reaching tool calls may address:
 *
 *     { "name": "claude-code", "capabilities": [...], "domains": ["github.com"] }
 *
 * The default when the key is ABSENT is the load-bearing decision, and it is
 * **deny**. `clientMayCall` already takes that position for capabilities — *"a
 * client declared with no capabilities may call nothing. Absence is not a grant."*
 * — and an egress scope that defaulted to "anywhere" would be the one place in
 * this file where silence meant permission.
 *
 * `["*"]` is available and means what it says. An operator who wants an
 * unrestricted agent can have one; they cannot have one by forgetting.
 *
 * ── WHAT THIS CANNOT SEE, STATED SO A PASS IS NOT READ AS MORE ──────────────
 *
 * 1. A tool that reaches the network without naming a destination in its
 *    arguments. `search_web` sends a query to a search provider CAIRN chose; the
 *    destination is not the agent's choice and is not in the args. Those tools are
 *    listed in `NETWORK_TOOLS` and checked for *content*, not for host.
 * 2. Anything a sandboxed process does. Code running in CRUCIBLE has its own
 *    network posture; this governs the tool call, not the program.
 * 3. The response. This asks whether the call may be made, not what came back.
 *
 * That is a narrower claim than "CAIRN prevents exfiltration", and the narrower
 * claim is the true one. `docs/CLAIMS.md` carries it at that width.
 */

import { checkEgress } from '../../trust/egressGate.js';

/**
 * Tools that reach the network, and where their destination lives.
 *
 * A declared list rather than a pattern match on the name. `search_skills` and
 * `search_memory` both match `/search/` and neither leaves the machine; a guess
 * that refused them would make the gateway useless for local work, and a guess
 * that permitted a future `send_webhook` because it did not match would be the
 * failure this module exists to prevent.
 *
 * An entry names the argument(s) that carry a destination — a bare string for a
 * URL, `{ field, as: 'email' }` for an address. An empty list means the tool
 * reaches the network but the caller does not choose where, and is checked for
 * content only.
 *
 * ── THE LIST IS DECLARED, AND NOW ALSO CHECKED ──────────────────────────────
 *
 * A hand-written list is right — see the note above about `search_skills` — but
 * for a year nothing compared it against the code, and it had fallen behind.
 * The T4 walk (2026-09-06) found `email_send` missing: it sends arbitrary body
 * text over SMTP, so the gateway returned `checked: false`, and a client refused
 * `web_extract` for declaring no `domains` could send the same payload by email.
 * Six others were missing with it.
 *
 * `scripts/enforcement/network-tools-classified.mjs` now walks `tools/` and fails
 * when a handler reaches the network — directly or through a helper — and is not
 * named here. The failure the header above predicted was already in the tree.
 */
export const NETWORK_TOOLS = new Map([
    ['web_extract', ['url']],
    ['browser_open', ['url']],
    ['fetch_url', ['url']],
    ['browse_and_act', ['startUrl']],
    ['email_send', [{ field: 'to', as: 'email' }]],
    ['search_web', []],
    ['browser_click', []],
    ['browser_type', []],
    ['browser_extract', []],
    ['browser_screenshot', []],
    // Reach the network at a destination the caller does not pick: the Atlassian
    // site comes from configuration, the vision model and the web font from the
    // code. Content is still classified, which is the part that matters for a
    // tool that ships a screenshot or an issue description off the machine.
    // Sends the operator's screen to a vision model. Was missing from this
    // list while a vision tool that could never send anything was on it, so a
    // served agent's call was treated as local-only (2026-09-21).
    ['desktop_screenshot_analyze', []],
    ['jira_create_issue', []],
    ['jira_search_issues', []],
    ['confluence_get_page', []],
    ['publish_pdf', []],
]);

/** Does this tool reach the network at all? */
export function isNetworkTool(toolName) {
    return NETWORK_TOOLS.has(toolName);
}

/**
 * Every host this call would address, from the arguments the agent supplied.
 *
 * A value that is not a parseable absolute URL is returned as `null` host with the
 * raw value, and the caller refuses it. A destination CAIRN cannot parse is a
 * destination CAIRN cannot check, and permitting it would make the allow-list
 * bypassable by writing the URL oddly.
 */
export function destinationsFor(toolName, args = {}) {
    const fields = NETWORK_TOOLS.get(toolName) || [];
    const out = [];
    for (const spec of fields) {
        const field = typeof spec === 'string' ? spec : spec.field;
        const as = typeof spec === 'string' ? 'url' : spec.as;
        const raw = args?.[field];
        if (raw === undefined || raw === null || raw === '') continue;

        // One field, possibly several destinations. `to: "a@x.com, b@y.com"` is a
        // single string and two recipients, and checking only the first would
        // make the scope bypassable by adding a second address. URLs are NOT
        // split: a comma is legal inside a query string, and splitting one would
        // manufacture two unparseable halves out of a valid destination.
        const values =
            as === 'email'
                ? String(raw)
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean)
                : [String(raw)];

        for (const value of values) out.push({ field, as, raw: value, host: hostOf(value, as) });
    }
    return out;
}

/**
 * The host a destination addresses, or `null` when it cannot be determined.
 *
 * An email address is not a URL and must not be run through the URL parser:
 * `new URL('auditor@example.com')` throws, the host would come back null, and the
 * call would be refused as unparseable — a refusal for the wrong reason, which
 * sends an operator looking for a malformed URL that is not there.
 */
function hostOf(value, as) {
    if (as === 'email') {
        const at = value.lastIndexOf('@');
        if (at < 1 || at === value.length - 1) return null;
        const domain = value.slice(at + 1).toLowerCase();
        return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? domain : null;
    }
    try {
        return new URL(value).hostname.toLowerCase();
    } catch {
        return null;
    }
}

/**
 * Does `host` fall inside this client's declared scope?
 *
 * `example.com` also admits `api.example.com` — a scope that did not cover
 * subdomains would be unusable for every real service and would be widened to
 * `*` by the first operator who hit it, which is worse. It does NOT admit
 * `notexample.com`: the match is on a dot boundary, not a suffix, because
 * `evil-example.com` ending in `example.com` is exactly how an allow-list gets
 * walked through.
 */
export function hostInScope(host, domains) {
    if (!Array.isArray(domains) || domains.length === 0) return false;
    if (domains.includes('*')) return true;
    if (!host) return false;
    const h = host.toLowerCase();
    return domains.some((d) => {
        const scope = String(d).toLowerCase().replace(/^\*\./, '');
        return h === scope || h.endsWith(`.${scope}`);
    });
}

/**
 * May this client make this network call?
 *
 * Returns `{ allowed, reason, checked }`. `checked: false` means the tool does not
 * reach the network and nothing was assessed — deliberately distinguishable from
 * an allow, so a caller can never report "egress permitted" about a tool that
 * never had any.
 */
export async function checkInboundEgress({ client, toolName, args = {}, traceId = null }) {
    if (!isNetworkTool(toolName)) {
        return { allowed: true, checked: false, reason: null };
    }

    const clientName = client?.name ?? 'an undeclared client';

    // ── THE ORGANISATION'S CEILING NARROWS THE OPERATOR'S DECLARATION ────────
    // `maxInboundEgressDomains` in the signed corporate policy binds every client
    // on this node. The effective scope is the INTERSECTION: a client may hold
    // fewer hosts than the organisation permits, never more — and it cannot widen
    // itself by declaring `*`, which reads as "whatever the org allows". That is
    // the only interpretation under which a node cannot opt out of the policy by
    // asking for more than the policy grants.
    let domains = client?.domains;
    let ceiling = null;
    try {
        const { loadCeilings, narrowDomainsToCeiling } = await import('../../trust/enterpriseCeilings.js');
        const c = await loadCeilings();
        const narrowed = narrowDomainsToCeiling(domains, c.maxInboundEgressDomains);
        domains = narrowed.domains;
        ceiling = narrowed.narrowed ? narrowed.ceiling : null;
    } catch {
        // An unreadable or unverified corporate policy is already refused at the
        // gate, by one chokepoint. Leaving the operator's own declaration in force
        // here means the local scope still applies, rather than everything being
        // permitted because a policy could not be read.
    }

    // ── DECLARED NOTHING vs NARROWED TO NOTHING ──────────────────────────────
    // Both end with an empty scope and both refuse, but they are different facts
    // and the remedy differs. An operator told "you declared no domains" when the
    // file already lists some would go and add more to a list the organisation is
    // discarding wholesale. Say which happened.
    if (ceiling && Array.isArray(domains) && domains.length === 0) {
        return {
            allowed: false,
            checked: true,
            reason:
                `EGRESS BLOCKED: every host '${clientName}' declared falls outside the scope your ` +
                `organisation permits (${ceiling.join(', ')}), so its effective scope is empty and ` +
                `'${toolName}' may not run. This scope was narrowed by your organisation's signed ` +
                `policy — the declaration in vault/mcpInboundClients.json is not the binding limit.`,
        };
    }

    // Absence is not a grant. See the header.
    if (!Array.isArray(domains) || domains.length === 0) {
        return {
            allowed: false,
            checked: true,
            reason:
                `EGRESS BLOCKED: '${clientName}' has no declared \`domains\`, so it may not use ` +
                `network tools. '${toolName}' reaches the network. Declare the hosts it may address ` +
                `in vault/mcpInboundClients.json — or "*" to allow any, which is a choice rather ` +
                `than a default.`,
        };
    }

    const destinations = destinationsFor(toolName, args);

    for (const d of destinations) {
        if (d.host === null) {
            return {
                allowed: false,
                checked: true,
                reason:
                    `EGRESS BLOCKED: '${toolName}' was given a destination CAIRN cannot parse as ` +
                    `${d.as === 'email' ? 'an email address' : 'a URL'} (${d.field}: ${d.raw.slice(0, 120)}). ` +
                    `An unparseable destination cannot be checked against '${clientName}' scopes, and is ` +
                    `refused rather than assumed safe. Supply ` +
                    `${d.as === 'email' ? 'a full address, name@host.tld' : 'an absolute URL, including the scheme'}.`,
            };
        }
        if (!hostInScope(d.host, domains)) {
            return {
                allowed: false,
                checked: true,
                reason:
                    `EGRESS BLOCKED: '${clientName}' may address ${domains.join(', ') || '(nothing)'} ` +
                    `and '${toolName}' was directed at ${d.host}. Nothing was sent.` +
                    (ceiling
                        ? ` This scope was narrowed by your organisation's signed policy (${ceiling.join(', ')}),` +
                          ` so adding ${d.host} to vault/mcpInboundClients.json will not admit it — the` +
                          ` ceiling has to change first.`
                        : ` Add ${d.host} to this client's \`domains\` in vault/mcpInboundClients.json if it` +
                          ` should be reachable.`),
            };
        }
    }

    // The destination is in scope. The egress gate still decides whether the
    // CONTENT may leave — a permitted host does not make vault contents sendable,
    // and those are two different questions that a single allow-list would blur.
    try {
        const verdict = await checkEgress({
            payload: JSON.stringify(args ?? {}),
            boundary: 'cloud',
            pillar: 'gateway',
            purpose: 'served_tool',
            hints: { toolName, client: clientName, traceId },
        });
        if (!verdict.allowed) {
            // The gate's reason states the fact and ends with "Nothing was sent."
            // Said twice it reads like a stutter, and the sentence a person needs
            // — what to do about it — was in neither copy. Drop the duplicate and
            // name the remedy, which is the difference between a refusal a person
            // can act on and one they can only re-read.
            const fact = String(verdict.reason || `denied by policy (${verdict.policyLine})`)
                .replace(/\s*Nothing was sent\.\s*$/, '')
                .trim();
            return {
                allowed: false,
                checked: true,
                reason:
                    `EGRESS BLOCKED: ${fact} Nothing was sent by '${toolName}' for '${clientName}'. ` +
                    `This is the content, not the destination: the host was in scope. If this data is ` +
                    `meant to leave, move its tag out of \`deny\` for the "cloud" boundary in ` +
                    `vault/egress_policy.json — deliberately, since that decision applies to every ` +
                    `tool and client on this node.`,
            };
        }
    } catch (e) {
        // FAIL CLOSED, unlike the rate limiter. This IS a security control, not
        // availability protection: an egress check that cannot run has established
        // nothing about what would leave, and ADR-0001's invariant governs.
        return {
            allowed: false,
            checked: true,
            reason:
                `EGRESS BLOCKED: the egress policy could not be evaluated (${e.message}), so nothing ` +
                `was sent. An unavailable check is not permission.`,
        };
    }

    return { allowed: true, checked: true, reason: null };
}
