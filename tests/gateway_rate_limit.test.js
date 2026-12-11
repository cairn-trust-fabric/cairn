/**
 * tests/gateway_rate_limit.test.js
 * --------------------------------
 * ADR-0019, open question 3 — per-agent rate limiting on the inbound gateway.
 *
 * WHAT THE CLAIM IS
 * That a caller cannot saturate the governance gate, and that being throttled
 * teaches the caller to wait rather than to give up or to conclude CAIRN is broken.
 *
 * WHAT WOULD PASS A BAD VERSION OF THIS SUITE
 * A limiter that refused everything would pass any test asserting only "the 61st
 * call is refused". So the tests that carry the claim are:
 *
 *   [2] a burst within budget is fully allowed — it does not throttle normal use
 *   [5] waiting actually works, so the advice in the refusal is true
 *   [6] the refusal is marked RETRYABLE, unlike every other denial
 *
 * [6] is the one worth reading twice. Every other denial in `inboundResult.js` is
 * permanent and says `overridable: false`. Reusing that shape for a rate limit
 * would teach an agent to abandon work that would succeed two seconds later, which
 * is a lie of the convenient kind.
 *
 * Time is injected, never waited on.
 */

import {
    consume,
    rateLimitRefusal,
    _resetRateLimits,
    trackedClientCount,
    DEFAULT_BURST,
    DEFAULT_PER_MINUTE,
    MAX_TRACKED_CLIENTS,
} from '../src/gateway/mcp/inboundRateLimit.js';
import { classifyToolResult, buildDenialMeta, isRetryableDenial } from '../src/gateway/mcp/inboundResult.js';

const T0 = 1_700_000_000_000;
const agent = (name = 'claude-code', rateLimit = undefined) => ({ name, rateLimit });

beforeEach(() => _resetRateLimits());

describe('ADR-0019 — the gateway cannot be saturated by one caller', () => {
    test('[1] a fresh client starts with a full burst', () => {
        const r = consume(agent(), T0);
        expect(r.allowed).toBe(true);
        expect(r.remaining).toBe(DEFAULT_BURST - 1);
    });

    test('[2] an entire burst is allowed — normal fan-out is not throttled', () => {
        // The load-bearing negative. One agent turn legitimately fans out to many
        // tool calls at once; a limiter that refused those would be removed, and a
        // disabled limiter protects nothing.
        for (let i = 0; i < DEFAULT_BURST; i++) {
            expect(consume(agent(), T0).allowed).toBe(true);
        }
    });

    test('[3] the call after the burst is refused, at the same instant', () => {
        for (let i = 0; i < DEFAULT_BURST; i++) consume(agent(), T0);
        const r = consume(agent(), T0);
        expect(r.allowed).toBe(false);
        expect(r.retryAfterMs).toBeGreaterThan(0);
    });

    test('[4] one client cannot spend another client’s budget', () => {
        for (let i = 0; i < DEFAULT_BURST; i++) consume(agent('looping-agent'), T0);
        expect(consume(agent('looping-agent'), T0).allowed).toBe(false);
        // A second runtime on the same node is unaffected. Without this the first
        // agent to loop would take the gateway away from every other caller.
        expect(consume(agent('cursor'), T0).allowed).toBe(true);
    });

    test('[5] waiting the advised time actually works', () => {
        // The refusal tells the agent to retry after N ms. If that were not true
        // the advice would be worse than no advice — it would produce a polite
        // retry loop that never succeeds.
        for (let i = 0; i < DEFAULT_BURST; i++) consume(agent(), T0);
        const refused = consume(agent(), T0);
        expect(refused.allowed).toBe(false);

        const r = consume(agent(), T0 + refused.retryAfterMs);
        expect(r.allowed).toBe(true);
    });

    test('[6] a rate-limit denial is marked RETRYABLE; a governance denial is not', () => {
        const refusal = rateLimitRefusal({
            retryAfterMs: 2000,
            limit: { burst: DEFAULT_BURST, perMinute: DEFAULT_PER_MINUTE },
            clientName: 'claude-code',
        });

        const verdict = classifyToolResult(refusal);
        expect(verdict.denied).toBe(true);
        expect(verdict.code).toBe('DENIAL_RATE_LIMIT');

        const meta = buildDenialMeta({
            code: verdict.code,
            tool: 'read_file',
            reason: refusal,
            retryAfterMs: 2000,
        });
        expect(meta.cairn.retryable).toBe(true);
        expect(meta.cairn.retryAfterMs).toBe(2000);
        // An approval still does not clear it — that is a different question, and
        // both answers have to be present for the agent to behave correctly.
        expect(meta.cairn.overridable).toBe(false);

        // The contrast that makes the field mean something.
        const gov = buildDenialMeta({
            code: 'DENIAL_POLICY',
            tool: 'execute_command',
            reason: 'GOVERNANCE BLOCK: denied by policy',
        });
        expect(gov.cairn.retryable).toBe(false);
        expect(gov.cairn).not.toHaveProperty('retryAfterMs');
    });

    test('[7] retryable defaults to FALSE for any denial nobody classified', () => {
        // The default must be the safe answer. A denial added later without
        // thinking about retry semantics must not inherit "keep trying".
        expect(isRetryableDenial('DENIAL_POLICY')).toBe(false);
        expect(isRetryableDenial('DENIAL_READ_ONLY_TURN')).toBe(false);
        expect(isRetryableDenial('SOMETHING_INVENTED_LATER')).toBe(false);
        expect(isRetryableDenial(undefined)).toBe(false);
    });

    test('[8] the refusal says it is temporary and not a judgement on the call', () => {
        const text = rateLimitRefusal({
            retryAfterMs: 3000,
            limit: { burst: 60, perMinute: 60 },
            clientName: 'claude-code',
        });
        expect(text).toMatch(/temporary/i);
        expect(text).toMatch(/not a governance decision/i);
        expect(text).toMatch(/retry in 3s/);
        // It must not send the agent to the operator for an approval that cannot help.
        expect(text).toMatch(/no approval will clear it sooner/i);
    });

    test('[9] a per-client budget in the vault is honoured, including zero', () => {
        const tight = agent('noisy', { burst: 2, perMinute: 2 });
        expect(consume(tight, T0).allowed).toBe(true);
        expect(consume(tight, T0).allowed).toBe(true);
        expect(consume(tight, T0).allowed).toBe(false);

        // `0` must mean zero, not "absent, use the default" — the falsy-coercion
        // defect this codebase has been bitten by before.
        _resetRateLimits();
        const blocked = agent('paused', { burst: 0, perMinute: 0 });
        expect(consume(blocked, T0).allowed).toBe(false);
    });

    test('[10] a clock that jumps backwards neither mints nor destroys budget', () => {
        const c = agent();
        for (let i = 0; i < 10; i++) consume(c, T0);
        // An NTP correction moves time back an hour.
        const back = consume(c, T0 - 3_600_000);
        expect(back.allowed).toBe(true);
        // And it did not refill to full from the negative elapsed time.
        expect(back.remaining).toBeLessThan(DEFAULT_BURST);
    });

    test('[11] tracking is bounded, so unknown client names cannot exhaust memory', () => {
        // `resolveInboundClient` answers for undeclared names too, so a caller can
        // present a new one on every request. An unbounded map keyed on that would
        // be a memory-exhaustion vector inside the module written to prevent
        // resource exhaustion.
        for (let i = 0; i < MAX_TRACKED_CLIENTS + 250; i++) {
            consume(agent(`ephemeral-${i}`), T0 + i);
        }
        expect(trackedClientCount()).toBeLessThanOrEqual(MAX_TRACKED_CLIENTS);
    });

    test('[12] sustained load settles at the configured rate, not the burst rate', () => {
        // The property the whole design exists for: a burst is fine, a sustained
        // saturation is not. Over a minute of continuous hammering the caller gets
        // roughly burst + perMinute calls, not unbounded.
        const c = agent('looping');
        let allowed = 0;
        for (let ms = 0; ms <= 60_000; ms += 100) {
            if (consume(c, T0 + ms).allowed) allowed++;
        }
        expect(allowed).toBeLessThanOrEqual(DEFAULT_BURST + DEFAULT_PER_MINUTE + 2);
        expect(allowed).toBeGreaterThan(DEFAULT_PER_MINUTE);
    });
});
