/**
 * src/gateway/mcp/inboundRateLimit.js
 * -----------------------------------
 * ADR-0019, open question 3 — per-agent rate limiting.
 *
 * The ADR names this itself: *"Per-agent rate limiting, which is a
 * denial-of-service concern the moment the gateway is reachable."* It has been
 * reachable since 2.4.0 and there was no rate limiting anywhere in `src/api/`.
 *
 * ── WHAT IS ACTUALLY AT RISK ────────────────────────────────────────────────
 *
 * Not data. The gate still authorises every call, and nothing here changes what
 * is permitted. What is at risk is **availability of the gate itself**, which is
 * the one component with a sub-30ms budget that every other path waits on. An
 * agent in a repair loop — and repair loops are a normal failure mode, not an
 * attack — can issue tool calls as fast as the transport allows. A denied call is
 * not free either: it runs the gate, writes a ledger record, and appends to the
 * hash chain.
 *
 * So the thing being protected is the operator's own node against a caller that
 * is usually not malicious, merely stuck.
 *
 * ── WHY A TOKEN BUCKET ──────────────────────────────────────────────────────
 *
 * A burst is legitimate here and a sustained rate is not. One agent turn can
 * reasonably fan out to a dozen tool calls at once; the same agent issuing that
 * many every second for a minute is looping. A token bucket allows the first and
 * throttles the second, which a fixed window does not — a fixed window admits two
 * full bursts across its boundary and then refuses a caller that has gone quiet.
 *
 * It is also O(1) in memory and time per client, which matters because this runs
 * in front of a path with a latency budget.
 *
 * ── WHY THIS FAILS OPEN, DELIBERATELY ───────────────────────────────────────
 *
 * If this module throws, the call proceeds and the failure is logged loudly.
 *
 * That is the opposite of CAIRN's usual rule, and it is correct here precisely
 * because this is **not** a security control: it is availability protection sitting
 * in front of a security control that still runs. A bug in a throttle that failed
 * closed would refuse every call — which is the denial of service it exists to
 * prevent, delivered by the defence rather than the attacker. ADR-0001's
 * fail-closed invariant governs authorisation, and authorisation is untouched.
 *
 * ── WHY THE REFUSAL IS NOT A TRANSPORT ERROR ────────────────────────────────
 *
 * ADR-0019 §3: *"A transport error teaches an agent that CAIRN is unreliable; a
 * structured refusal teaches it what it may do."* A 429 with no body teaches an
 * agent that the gateway is flaky. A refusal carrying `retryAfterMs` teaches it to
 * wait, which is the behaviour that actually resolves the condition.
 *
 * ── AND WHY IT IS NOT `overridable: false` ──────────────────────────────────
 *
 * Every other denial in `inboundResult.js` is permanent for the call that earned
 * it, and says so, because an agent retrying a governance denial behind an
 * approval prompt spends the operator's attention on a decision already made.
 *
 * **A rate limit is the opposite and must not be described the same way.** It
 * clears on its own, without anyone deciding anything. Telling an agent this
 * refusal is not overridable would teach it to abandon work that would succeed
 * two seconds later — so this denial carries `retryAfterMs` and states that the
 * call may be retried. Reusing the permanent shape here would be a lie of the
 * convenient kind.
 */

/** Calls a client may burst before throttling begins. */
export const DEFAULT_BURST = 60;

/** Sustained calls per minute once the burst is spent. */
export const DEFAULT_PER_MINUTE = 60;

/**
 * Most distinct clients tracked at once.
 *
 * `resolveInboundClient` answers for undeclared names too — it returns a client
 * that may call nothing — so a caller can present a new `client` string on every
 * request. Keying an unbounded map on that is a memory-exhaustion vector inside
 * the module written to prevent resource exhaustion. When the cap is reached the
 * least recently seen bucket is evicted; a client that returns simply gets a fresh
 * full bucket, which is a generous failure and the right direction for a throttle.
 */
export const MAX_TRACKED_CLIENTS = 500;

const buckets = new Map();

function now() {
    return Date.now();
}

/** Drop the least recently used bucket. Called only at the cap. */
function evictOldest() {
    let oldestKey = null;
    let oldestSeen = Infinity;
    for (const [k, b] of buckets) {
        if (b.lastSeen < oldestSeen) {
            oldestSeen = b.lastSeen;
            oldestKey = k;
        }
    }
    if (oldestKey !== null) buckets.delete(oldestKey);
}

/**
 * Limits for one client. A declared client may narrow or widen its own budget in
 * `vault/mcpInboundClients.json`; an undeclared one gets the default.
 *
 * A configured value of 0 is honoured as zero rather than treated as absent —
 * `?? `, not `||`. An operator writing `"perMinute": 0` means it, and reading that
 * as "use the default" is the falsy-coercion defect this codebase has been bitten
 * by before.
 */
function limitsFor(client) {
    const cfg = client?.rateLimit ?? {};
    const burst = Number.isFinite(cfg.burst) ? cfg.burst : DEFAULT_BURST;
    const perMinute = Number.isFinite(cfg.perMinute) ? cfg.perMinute : DEFAULT_PER_MINUTE;
    return { burst: Math.max(0, burst), perMinute: Math.max(0, perMinute) };
}

/**
 * Consume one call's worth of budget.
 *
 * @param {object} client resolved inbound client
 * @param {number} [at] clock override, for tests — no waiting on real time
 * @returns {{allowed: boolean, retryAfterMs: number, remaining: number, limit: object}}
 */
export function consume(client, at = now()) {
    const key = String(client?.name ?? 'unknown');
    const limit = limitsFor(client);

    // A zero budget refuses everything, and says so rather than dividing by zero
    // when computing how long to wait.
    if (limit.burst === 0 || limit.perMinute === 0) {
        return { allowed: false, retryAfterMs: 60_000, remaining: 0, limit };
    }

    let b = buckets.get(key);
    if (!b) {
        if (buckets.size >= MAX_TRACKED_CLIENTS) evictOldest();
        b = { tokens: limit.burst, last: at, lastSeen: at };
        buckets.set(key, b);
    }

    // Refill for elapsed time, capped at the burst size. `max(0, ...)` guards a
    // clock that moved backwards — an NTP correction must not mint tokens, and
    // must not permanently empty the bucket either.
    const elapsedMs = Math.max(0, at - b.last);
    b.tokens = Math.min(limit.burst, b.tokens + (elapsedMs * limit.perMinute) / 60_000);
    b.last = at;
    b.lastSeen = at;

    if (b.tokens >= 1) {
        b.tokens -= 1;
        return { allowed: true, retryAfterMs: 0, remaining: Math.floor(b.tokens), limit };
    }

    // How long until one whole token exists. Rounded up, because answering with a
    // wait that is a millisecond short produces a second refusal and teaches the
    // agent that waiting does not work.
    const retryAfterMs = Math.ceil(((1 - b.tokens) * 60_000) / limit.perMinute);
    return { allowed: false, retryAfterMs, remaining: 0, limit };
}

/**
 * The refusal text. Written to be read by a model deciding what to do next, so it
 * leads with the fact that waiting resolves it.
 *
 * The `RATE LIMIT EXCEEDED` prefix is the classifier's match in
 * `inboundResult.js`, and is deliberately distinct from every other prefix there.
 */
export function rateLimitRefusal({ retryAfterMs, limit, clientName }) {
    return (
        `RATE LIMIT EXCEEDED: ${clientName} has spent its call budget ` +
        `(${limit.perMinute}/minute sustained, ${limit.burst} burst). ` +
        `This is temporary and is not a governance decision — retry in ${Math.ceil(retryAfterMs / 1000)}s. ` +
        `Nothing about this call was refused on its merits, and no approval will clear it sooner.`
    );
}

/** Test seam, and used by the daemon that trims idle buckets. */
export function _resetRateLimits() {
    buckets.clear();
}

/** How many clients are currently tracked. Exposed for the status surface. */
export function trackedClientCount() {
    return buckets.size;
}
