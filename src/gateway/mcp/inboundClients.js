/**
 * src/gateway/mcp/inboundClients.js
 * ----------------------------------
 * Who is on the other end of an inbound MCP connection, and what they may do.
 *
 * ── THE PROBLEM THIS EXISTS TO SOLVE ────────────────────────────────────────
 *
 * `resolveIdentity()` returns the operator principal, and the comment above it is
 * emphatic about why attribution must come from the operating system rather than
 * from anything the model can influence: otherwise "who did this" is another
 * field an LLM can hallucinate into the audit trail. (That principal is graded
 * per attribute as of ADR-0021 — its `username` is from the OS, its `role` is
 * not. Nothing on this path reads `role`.)
 *
 * An inbound call from Claude Code or Cursor is made BY the same human. It is
 * not made by them in the same sense. Recording it as though the operator had
 * typed it puts a falsehood into the artefact CAIRN sells — the ledger would say
 * a person ran a script when in fact an agent asked CAIRN to, and no reader could
 * tell those apart afterwards.
 *
 * ── THE SHAPE IS BORROWED, NOT INVENTED ─────────────────────────────────────
 *
 * `authorizeAction` already has this pattern for marketplace packages: a package
 * name is passed, its DECLARED capabilities are enforced **in addition to** the
 * operator's, and trust level is explicitly irrelevant — an "official" package
 * that did not declare `exec:host` is refused it exactly like an unsigned one.
 * A client is the same idea one hop further out.
 *
 * Two properties follow, and both are load-bearing:
 *
 *   1. **Intersection, never union.** Effective capability is
 *      operator ∩ declared-client ∩ corporate policy. An inbound client can
 *      never hold a capability the operator does not. Widening is not a mode
 *      this can be put into.
 *   2. **The client does not declare its own capabilities over the wire.** They
 *      are read from the vault, where the operator wrote them. Asking the thing
 *      being governed what it is allowed to do is not a control.
 *
 * A client with no declaration gets nothing. Absence is not a grant — the same
 * rule as the empty register and the unconfigured ladder.
 *
 * See docs/NEXT-BUILD-PLAN.md C3.
 */

import crypto from 'crypto';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../../config/index.js';
import {
    normaliseAgentScopes,
    describeScopeAdjustments,
    internalCapabilityFor,
} from '../../trust/agentScopes.js';

const CLIENTS_PATH = () => path.join(VAULT_DIR, 'mcpInboundClients.json');

/** The capabilities a client may be granted. Mirrors CAPABILITY in the gate. */
export const CLIENT_CAPABILITIES = Object.freeze(['read', 'write', 'execute']);

export const CLIENT_STATE = Object.freeze({
    REGISTERED: 'REGISTERED',
    UNREGISTERED: 'UNREGISTERED',
    INVALID: 'INVALID',
});

let _cache = null;

/** Test seam and reload hook — the file is one an operator edits live. */
export function clearInboundClientCache() {
    _cache = null;
}

/**
 * Load the declared clients.
 *
 * A malformed file is reported INVALID and grants nothing. It deliberately does
 * NOT fail closed onto the whole product: this is a local file that can only
 * ever RESTRICT what an inbound client may do, so a typo in it must not be able
 * to stop the operator's own work. Same reasoning as the autonomy policy.
 */
export function loadInboundClients({ force = false } = {}) {
    if (_cache && !force) return _cache;

    let raw;
    try {
        raw = fsSync.readFileSync(CLIENTS_PATH(), 'utf8');
    } catch (e) {
        _cache = {
            state: CLIENT_STATE.UNREGISTERED,
            clients: [],
            reason:
                e.code === 'ENOENT'
                    ? 'No inbound clients are declared, so no external agent may call any tool.'
                    : `The inbound client register could not be read (${e.message}), so no external agent may call any tool.`,
        };
        return _cache;
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        _cache = {
            state: CLIENT_STATE.INVALID,
            clients: [],
            reason: `mcpInboundClients.json is not valid JSON (${e.message}). No external agent may call any tool.`,
        };
        return _cache;
    }

    if (!parsed || !Array.isArray(parsed.clients)) {
        _cache = {
            state: CLIENT_STATE.INVALID,
            clients: [],
            reason: 'mcpInboundClients.json is missing a "clients" array. No external agent may call any tool.',
        };
        return _cache;
    }

    const clients = [];
    const rejected = [];

    for (const entry of parsed.clients) {
        if (!entry?.name || typeof entry.name !== 'string') {
            rejected.push({ entry, reason: 'a client without a name cannot be matched to a connection' });
            continue;
        }

        // ── SCOPES, NOT CAPABILITIES (ADR-0018 §1, v3 B5) ───────────────────
        //
        // What the operator wrote is normalised into the narrower vocabulary
        // BEFORE anything reads it, so no later path can be the one that forgot.
        // Three things can happen to an entry and each is reported separately,
        // because they need three different things said about them:
        //
        //   narrowed  a pre-B5 `execute` now means `exec:sandbox`. Strictly less
        //             than it held yesterday, so nothing is broken open — but a
        //             command that ran on the machine now runs in a container,
        //             and an operator must be told rather than left to find out.
        //   withheld  `exec:host`, refused structurally. Not a mistake in the
        //             file and not the operator's to fix; ADR-0018 §3 says an
        //             agent arriving through this gateway never holds it.
        //   unknown   dropped BY NAME, as before. An operator who wrote "exec"
        //             believes they granted execution, and silently keeping the
        //             entry with an empty grant leaves them thinking a client
        //             works when it cannot.
        const declared = Array.isArray(entry.capabilities) ? entry.capabilities : [];
        const normalised = normaliseAgentScopes(declared);

        if (normalised.narrowed.length || normalised.withheld.length || normalised.unknown.length) {
            rejected.push({
                entry: entry.name,
                reason: describeScopeAdjustments(entry.name, normalised),
                withheld: normalised.withheld,
                narrowed: normalised.narrowed,
            });
        }

        // Kept, and DERIVED rather than carried through: every existing reader
        // asks in CAIRN's three-value vocabulary, and deriving it here means the
        // two can never disagree about the same client. `scopes` is what the gate
        // now decides on.
        const capabilities = [...new Set(normalised.scopes.map(internalCapabilityFor).filter(Boolean))];

        clients.push({
            name: entry.name,
            // ADR-0019 §7.2. Present means the name must be proved; absent means
            // this entry predates the field and keeps working, marked.
            token: typeof entry.token === 'string' && entry.token ? entry.token : null,
            scopes: normalised.scopes,
            capabilities,
            withheld: normalised.withheld,
            narrowed: normalised.narrowed,
            tools: Array.isArray(entry.tools) ? entry.tools : null,
            domains: Array.isArray(entry.domains) ? entry.domains : null,
            // ── ADR-0019 §6, AND IT HAD NEVER BEEN CARRIED ──────────────────
            // `declareInboundClient` wrote `domains` and `checkInboundEgress`
            // read `client.domains`, and this normalisation between them dropped
            // it — so it was `undefined` for every client that has ever existed
            // and every inbound network tool was refused with a message telling
            // the operator to declare the hosts their file already listed.
            //
            // A declaration with no reader (§82), failing closed, whose refusal
            // named a remedy that could not work. Found by the adversarial
            // review, 2026-09-04.
            //
            // `null` and `[]` are kept apart deliberately: never declared, and
            // declared as none. Both refuse, and the operator is told which.

            note: entry.note ?? null,
            enabled: entry.enabled !== false,
        });
    }

    _cache = {
        state: CLIENT_STATE.REGISTERED,
        clients,
        rejected,
        reason: null,
    };
    return _cache;
}

/**
 * Resolve one client by the name it connected under.
 *
 * An unknown name is not an error and is not a grant — it is a client that has
 * not been declared, returned with no capabilities and a reason that says so.
 * The caller refuses on the empty capability set rather than on a thrown error,
 * so an undeclared client and a declared-but-empty one take the same path.
 */
/**
 * Is a client that declared no token still permitted to connect?
 *
 * The posture is the deployment's, and read per call. ADR-0019 §7.2: an operator
 * who wants the window shut sets this; one upgrading an existing install is not
 * broken by the upgrade.
 */
export function requireClientToken(env = process.env) {
    return (
        env.CAIRN_GATEWAY_REQUIRE_CLIENT_TOKEN === '1' || env.CAIRN_GATEWAY_REQUIRE_CLIENT_TOKEN === 'true'
    );
}

/**
 * Constant-time comparison, so a token cannot be recovered a byte at a time.
 *
 * `timingSafeEqual` throws on a length mismatch, which is itself a length oracle
 * — both sides are hashed first so the compared buffers are always 32 bytes and
 * the only thing the timing reveals is what the hash reveals, which is nothing.
 */
function tokenMatches(declared, presented) {
    if (typeof declared !== 'string' || typeof presented !== 'string') return false;
    const a = crypto.createHash('sha256').update(declared).digest();
    const b = crypto.createHash('sha256').update(presented).digest();
    return crypto.timingSafeEqual(a, b);
}

/**
 * @param {string} name  the client name the caller claims
 * @param {object} [options]
 * @param {string} [options.token] the secret it presented, if any
 */
export function resolveInboundClient(name, { token = null } = {}) {
    const register = loadInboundClients();
    const found = register.clients.find((c) => c.name === name);

    // ── THE NAME IS A CLAIM UNTIL SOMETHING PROVES IT (ADR-0019 §7.2) ───────
    //
    // A client name SELECTS a grant rather than adding a constraint, so unlike a
    // delegation chain it is a privilege vector: any local process could claim to
    // be `claude-code` and receive its capabilities, because the transport trusts
    // localhost without a token.
    //
    // A wrong token resolves the caller as UNDECLARED rather than raising a new
    // kind of refusal. That is the existing shape for a name nobody knows, and
    // reusing it means there is no second path to keep in step.
    if (found?.token && !tokenMatches(found.token, token)) {
        return {
            name: name ?? null,
            declared: false,
            enabled: false,
            capabilities: [],
            scopes: [],
            tools: null,
            nameVerified: false,
            registerState: register.state,
            reason: `'${name}' is declared with a token and the connection did not present a matching one, so it holds nothing. The name is a claim until the token proves it (ADR-0019 §7.2).`,
        };
    }

    if (found && !found.token && requireClientToken()) {
        return {
            name: name ?? null,
            declared: false,
            enabled: false,
            capabilities: [],
            scopes: [],
            tools: null,
            nameVerified: false,
            registerState: register.state,
            reason: `'${name}' is declared without a token and this node requires one (CAIRN_GATEWAY_REQUIRE_CLIENT_TOKEN). Add a "token" to its entry in mcpInboundClients.json and configure the client to send it.`,
        };
    }

    if (!found) {
        return {
            name: name ?? null,
            declared: false,
            enabled: false,
            capabilities: [],
            scopes: [],
            tools: null,
            nameVerified: false,
            registerState: register.state,
            reason:
                register.state === CLIENT_STATE.REGISTERED
                    ? `'${name}' is not declared in mcpInboundClients.json. An undeclared client holds no capabilities.`
                    : register.reason,
        };
    }

    if (!found.enabled) {
        return {
            ...found,
            declared: true,
            capabilities: [],
            scopes: [],
            nameVerified: false,
            registerState: register.state,
            reason: `'${found.name}' is declared but disabled, so it holds no capabilities.`,
        };
    }

    return {
        ...found,
        declared: true,
        // Reported, never inferred from `token` being present: a reader asking
        // "was this name proved" must not have to reconstruct the answer from a
        // field that is also absent for every pre-B5 entry.
        nameVerified: Boolean(found.token),
        registerState: register.state,
        reason: found.token
            ? null
            : `'${found.name}' is declared without a token, so its NAME is asserted rather than proved — any local process could claim it. Add a "token" to its entry, or set CAIRN_GATEWAY_REQUIRE_CLIENT_TOKEN=1 to refuse untokened clients.`,
    };
}

/**
 * May this client use this tool at all?
 *
 * Checked before the gate rather than instead of it. The gate remains the thing
 * that authorises; this narrows what may reach it, which is the package pattern
 * exactly. A client with a `tools` allow-list is confined to it; a client
 * without one is confined only by its capabilities.
 */
export function clientMayCall(client, toolName) {
    if (!client?.declared || !client.enabled) {
        return { allowed: false, reason: client?.reason ?? 'This client is not declared.' };
    }
    if (!client.capabilities.length) {
        return {
            allowed: false,
            reason: `'${client.name}' is declared with no capabilities, so it may call nothing. Absence is not a grant.`,
        };
    }
    if (client.tools && !client.tools.includes(toolName)) {
        return {
            allowed: false,
            reason: `'${client.name}' is confined to ${client.tools.join(', ')} and did not declare '${toolName}'.`,
        };
    }
    return { allowed: true, reason: null };
}

/** Write the register. Used by `cairn integrate`, never by a connecting client. */
export async function declareInboundClient({
    name,
    token = null,
    capabilities = [],
    tools = null,
    note = null,
    domains = null,
}) {
    if (!name) throw new Error('An inbound client requires a name.');

    const register = loadInboundClients({ force: true });
    const existing = register.state === CLIENT_STATE.REGISTERED ? register.clients : [];
    const others = existing.filter((c) => c.name !== name);

    const entry = {
        name,
        // ADR-0019 §7.2. Generated here rather than asked for: an operator
        // inventing one would invent a weak one, and the value only ever has to
        // be copied from this file into the client's configuration.
        token: token ?? crypto.randomBytes(32).toString('hex'),
        capabilities: capabilities.filter((c) => CLIENT_CAPABILITIES.includes(c)),
        tools,
        note,
        // ADR-0019 §6. Hosts this client's network-reaching tools may address.
        // `null` is written rather than `[]` so the file distinguishes "never
        // declared" from "declared as none" — both deny, and an operator reading
        // the register should be able to tell which decision was made. Absence is
        // not a grant; `["*"]` allows any, as a choice rather than a default.
        domains,
        enabled: true,
    };

    await fs.mkdir(path.dirname(CLIENTS_PATH()), { recursive: true });
    await fs.writeFile(
        CLIENTS_PATH(),
        JSON.stringify({ version: 1, clients: [...others, entry] }, null, 2),
        'utf8',
    );
    clearInboundClientCache();
    return entry;
}

export const INBOUND_CLIENTS_PATH = CLIENTS_PATH;
