/**
 * src/trust/agentScopes.js
 * -------------------------
 * What an agent may ask for, in terms narrower than CAIRN's own three.
 *
 * ADR-0018 §1 and §3. v3 B5, `docs/B5-AGENT-MANIFESTS-PLAN.md` T2/T4.
 *
 * ── WHY `execute` IS NOT ONE PERMISSION ─────────────────────────────────────
 *
 * CAIRN's internal capability set is `read` / `write` / `execute`, and the gate
 * keeps it: three is the right number for *what a tool needs*. It is the wrong
 * number for *what an agent may be granted*, because running a command inside an
 * ephemeral container and running it on the operator's machine are not the same
 * risk, and a vocabulary that cannot tell them apart cannot express the one rule
 * that matters most here.
 *
 * That is not a hypothetical. Measured on 2026-09-03: `cairn-integrate`, the tool
 * CAIRN ships for wiring an external runtime to its gateway, declared both
 * `cursor` and `claude-code` with `execute` — which the gate mapped to
 * `exec:host`. **The default integration granted host execution to both
 * third-party runtimes CAIRN supports**, and what stood in the way was an
 * advisory scanner and an approval prompt that `approve_always` silences and that
 * nobody answers in the headless hub.
 *
 * ── THE STRUCTURAL RULE, AND WHY IT IS HERE AND NOT IN A POLICY ─────────────
 *
 * ADR-0018 §3: `exec:host` is never granted to an agent arriving through the MCP
 * gateway — *"structurally unavailable, not policy-refusable"*. The distinction
 * is the whole decision. A policy can be edited, disabled, or fail open; this
 * cannot, because the scope never enters the set in the first place. An operator
 * who writes `exec:host` into the register gets a stated refusal of that entry,
 * not a client that holds it.
 *
 * The reasoning is ADR-0018's, restated: if containment is the product's
 * proposition, an external agent that can request and receive host execution
 * dissolves it. First-party agents and the operator keep host execution — that is
 * a different trust relationship, and it is stated rather than assumed.
 *
 * ── WHAT AN EXISTING DECLARATION BECOMES, AND WHY IT IS NOT REFUSED ────────
 *
 * Every client declared before this file existed says `execute`. Reading that as
 * `exec:host` would refuse them; dropping it would silently remove a capability
 * an operator believes they granted. It is read as **`exec:sandbox`** — strictly
 * narrower than what they held, never wider — and the narrowing is reported so it
 * can be disclosed rather than discovered. `vaultOwner` rule 2 in a third place:
 * an upgrade that breaks a working configuration must say so on the way past.
 */

/**
 * The scopes an agent manifest or an inbound declaration may carry.
 *
 * A closed set, deliberately. `net:http:<host>` is the one open form — the host
 * is data, not a new kind of permission — and it is handled by `netScopeHost`
 * rather than by adding a member here for every domain anybody might name.
 */
export const AGENT_SCOPE = Object.freeze({
    /** Read a file. Maps to CAIRN's `read`. */
    FS_READ: 'fs:read',
    /** Write inside the workspace. Maps to CAIRN's `write`. */
    FS_WRITE_WORKSPACE: 'fs:write:workspace',
    /** Run code in an ephemeral container or micro-VM. Maps to `execute`. */
    EXEC_SANDBOX: 'exec:sandbox',
    /** Run code on the host. Maps to `execute`, and see `inboundMayHold`. */
    EXEC_HOST: 'exec:host',
});

/** Prefix for the one scope whose tail is data rather than vocabulary. */
export const NET_HTTP_PREFIX = 'net:http:';

/**
 * The scopes an agent arriving through the MCP gateway may NEVER hold.
 *
 * One entry, and it is the point of the file. Kept as a set rather than an `if`
 * so that adding a second is a data change with a test beside it, and so the
 * refusal message can name the rule rather than describing one case of it.
 */
export const INBOUND_UNGRANTABLE = Object.freeze([AGENT_SCOPE.EXEC_HOST]);

/** May an agent arriving through the gateway hold this scope at all? */
export function inboundMayHold(scope) {
    return !INBOUND_UNGRANTABLE.includes(scope);
}

/** The host named by a `net:http:<host>` scope, or null if this is not one. */
export function netScopeHost(scope) {
    if (typeof scope !== 'string' || !scope.startsWith(NET_HTTP_PREFIX)) return null;
    const host = scope.slice(NET_HTTP_PREFIX.length).trim().toLowerCase();
    return host || null;
}

/** Is this a scope this build understands? */
export function isKnownScope(scope) {
    return Object.values(AGENT_SCOPE).includes(scope) || Boolean(netScopeHost(scope));
}

/**
 * The single mapping from a scope to CAIRN's internal capability.
 *
 * ADR-0018 §1 requires exactly one of these, and the requirement is not tidiness:
 * the gate decides what a TOOL needs in its own three-value vocabulary, and if a
 * second translation existed anywhere the two notions would drift — which is the
 * defect this project has hit in the fleet table, in `detectLanguage`, in the
 * model advisor and in the version string.
 */
export function internalCapabilityFor(scope) {
    switch (scope) {
        case AGENT_SCOPE.FS_READ:
            return 'read';
        case AGENT_SCOPE.FS_WRITE_WORKSPACE:
            return 'write';
        case AGENT_SCOPE.EXEC_SANDBOX:
        case AGENT_SCOPE.EXEC_HOST:
            return 'execute';
        default:
            // A network scope narrows an existing capability rather than granting
            // one: reaching a host is something a read or write tool does, and
            // `inboundEgress.js` is what enforces where. Returning `read` here
            // would silently widen the client's tool surface.
            return netScopeHost(scope) ? null : null;
    }
}

/**
 * The scope an inbound agent needs in order to satisfy a tool requiring this
 * internal capability.
 *
 * **`execute` resolves to `exec:sandbox`, never `exec:host`** — that single line
 * is ADR-0018 §3. It is expressed as a mapping rather than as a check so that
 * there is no branch anywhere that could answer `exec:host` for an inbound
 * caller, including a future one written by somebody who has not read §3.
 */
export function inboundScopeRequiredFor(capability) {
    switch (capability) {
        case 'read':
            return AGENT_SCOPE.FS_READ;
        case 'write':
            return AGENT_SCOPE.FS_WRITE_WORKSPACE;
        case 'execute':
            return AGENT_SCOPE.EXEC_SANDBOX;
        default:
            return null;
    }
}

/**
 * What a pre-B5 declaration means now.
 *
 * `execute` becomes `exec:sandbox`. Strictly narrower than what the entry held
 * yesterday, so the migration can only ever remove reach — the safe direction,
 * and the one an operator does not need to be consulted about in advance.
 */
export const LEGACY_CAPABILITY_SCOPES = Object.freeze({
    read: AGENT_SCOPE.FS_READ,
    write: AGENT_SCOPE.FS_WRITE_WORKSPACE,
    execute: AGENT_SCOPE.EXEC_SANDBOX,
});

/**
 * Turn whatever an operator wrote into the scopes a client actually holds.
 *
 * Returns three lists rather than one, because they need three different things
 * said about them and a single filtered array can say none of them:
 *
 *   `scopes`    what the client holds.
 *   `narrowed`  legacy capabilities that were translated — DISCLOSE these.
 *   `withheld`  scopes refused structurally — `exec:host`. Not an error in the
 *               file and not the operator's mistake to fix; the rule refuses it
 *               and the message says which rule.
 *   `unknown`   strings this build does not recognise, reported by name because
 *               an operator who wrote `exec` believes they granted execution.
 */
export function normaliseAgentScopes(declared = [], { inbound = true } = {}) {
    const list = Array.isArray(declared) ? declared : [];
    const scopes = [];
    const narrowed = [];
    const withheld = [];
    const unknown = [];

    for (const raw of list) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const entry = raw.trim();

        const legacy = LEGACY_CAPABILITY_SCOPES[entry];
        if (legacy) {
            narrowed.push({ from: entry, to: legacy });
            if (!scopes.includes(legacy)) scopes.push(legacy);
            continue;
        }

        if (!isKnownScope(entry)) {
            unknown.push(entry);
            continue;
        }

        // ── THE STRUCTURAL REFUSAL, AND WHO IT APPLIES TO ───────────────────
        //
        // It happens HERE, at the point the set is built, so no later code path
        // can be the one that forgot to check.
        //
        // `inbound` defaults to TRUE, and that default is the safe direction
        // rather than the common one: ADR-0018 §3 withholds `exec:host` from an
        // agent arriving through the MCP gateway and explicitly keeps it for
        // first-party agents and the operator — *"that is a different trust
        // relationship and it is stated"*. A caller that forgets to say which it
        // is therefore gets the narrower answer, and a first-party manifest has
        // to ask for the wider one deliberately.
        if (inbound && !inboundMayHold(entry)) {
            withheld.push(entry);
            continue;
        }

        if (!scopes.includes(entry)) scopes.push(entry);
    }

    return { scopes, narrowed, withheld, unknown };
}

/**
 * The sentence an operator reads when their declaration was changed on the way in.
 *
 * Built here rather than at the call site so the wording cannot differ between
 * the boot disclosure and the refusal an agent receives — two accounts of the
 * same event is how an operator ends up believing they are different events.
 */
export function describeScopeAdjustments(name, { narrowed = [], withheld = [], unknown = [] } = {}) {
    const parts = [];

    if (withheld.length) {
        parts.push(
            `'${name}' declares ${withheld.join(', ')}, which is never granted to an agent arriving through ` +
                'the MCP gateway. ADR-0018 §3: host execution is structurally unavailable to third-party ' +
                'agents, not refusable by policy — an external agent that can request and receive it dissolves ' +
                'the containment CAIRN exists to provide. The operator and first-party agents keep it.',
        );
    }

    if (narrowed.length) {
        // The consequence sentence is attached only when `execute` is among the
        // pairs. Said unconditionally it appears beside a client that declared
        // nothing but `read`, telling an operator their commands now run in a
        // container when this client cannot run commands at all — a true sentence
        // in the wrong place, which is the failure `form-hint-warning` exists for.
        const executeNarrowed = narrowed.some((n) => n.from === 'execute');

        parts.push(
            `'${name}' was declared with ${narrowed.map((n) => n.from).join(', ')}, which this build reads as ` +
                `${narrowed.map((n) => n.to).join(', ')}. A capability is now a narrower scope, and this is ` +
                'strictly less than the entry held before, so nothing needs to be edited.' +
                (executeNarrowed
                    ? ' **A command this client used to run on the machine now runs in a container.**'
                    : ''),
        );
    }

    if (unknown.length) {
        parts.push(
            `'${name}' declares ${unknown.join(', ')}, which this build does not recognise and has ignored. ` +
                `Known scopes are ${Object.values(AGENT_SCOPE).join(', ')} and ${NET_HTTP_PREFIX}<host>.`,
        );
    }

    return parts.join(' ');
}
