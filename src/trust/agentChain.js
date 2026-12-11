/**
 * src/trust/agentChain.js
 * ------------------------
 * Who asked the agent that asked?
 *
 * ADR-0018 §2. v3 B5 T6.
 *
 * ── THE TERM THE ORIGINAL FORMULA WAS MISSING ──────────────────────────────
 *
 * The proposal said:
 *
 *     Authorized = (Cap ∈ Operator) ∧ (Cap ∈ AgentManifest) ∧ (¬PolicyViolation)
 *
 * and ADR-0018 calls the omission *"the classic failure of capability systems"*.
 * If agent A holds `exec:sandbox` and invokes agent B, an intersection of
 * operator ∩ agent says nothing about what B receives, and the natural
 * implementation lets B inherit A's clearance. **That is the confused deputy: the
 * privileged party is persuaded to act for the unprivileged one.**
 *
 *     Authorized(cap, chain) =
 *           cap ∈ OperatorCapabilities
 *         ∧ cap ∈ ⋂ { manifest(a).capabilities : a ∈ chain }
 *         ∧ depth(chain) ≤ min { manifest(a).maxDelegationDepth : a ∈ chain }
 *         ∧ ¬CorporatePolicyViolation(cap)
 *
 * ── WHY THE INTERSECTION IS OVER THE WHOLE CHAIN ───────────────────────────
 *
 * Intersecting only the acting agent would let A delegate to a B with a wider
 * manifest and get back what A could not have asked for directly. Over the whole
 * chain, **clearance is monotonically non-increasing**: a sub-agent can hold at
 * most what every agent above it holds, so delegation can only ever narrow. That
 * is the same shape as `packageMayUse`, as `inboundClients`, and as the autonomy
 * ladder's lowest-ceiling-wins rule — intersect, never union — and it is the
 * fourth place in this codebase where that rule is the safety property.
 *
 * ── AND WHY DEPTH IS A MINIMUM, NOT THE CALLER'S ───────────────────────────
 *
 * `min` over the chain, so the most conservative link governs. Taking the acting
 * agent's own limit would let a permissive leaf undo a restrictive root by being
 * invoked one hop further down, which is the confused deputy again wearing a
 * number instead of a capability.
 *
 * ── A MISSING LIMIT IS ZERO, NOT INFINITY ──────────────────────────────────
 *
 * `loadAgentManifest` reports `maxDelegationDepth: 0` when a manifest does not
 * state one. An absent limit read as unlimited is the flattering default, and in
 * a chain it does not merely weaken the ceiling — one undeclared link removes it
 * for everybody, because the minimum is taken across all of them.
 */

import { loadAgentManifest, manifestIsUsable } from './agentManifest.js';
import { isRevoked, revocationPosture, POSTURE, loadRevocations } from './agentRevocation.js';
import { DENIAL } from './denialCodes.js';

/**
 * Resolve a delegation chain into what it may collectively hold.
 *
 * @param {string[]} chain outermost first: `['claude-code', 'sub-agent']` means
 *        claude-code invoked sub-agent. A single-element chain is an agent acting
 *        directly, which is the ordinary case and not a special one.
 * @param {object} [options]
 * @param {number} [options.now]
 * @param {boolean} [options.inbound] does the chain arrive through the gateway?
 * @returns {{ok:boolean, scopes:string[], depth:number, maxDepth:number,
 *            links:object[], denial:object|null, verified:boolean,
 *            revocationKnown:boolean, revocationAgeMs:number|null}}
 */
export function resolveAgentChain(chain = [], { now = Date.now(), inbound = true } = {}) {
    const ids = Array.isArray(chain) ? chain.filter((c) => typeof c === 'string' && c) : [];

    if (!ids.length) {
        return {
            ok: true,
            scopes: null, // null means "no chain constrained this", not "no scopes"
            depth: 0,
            maxDepth: null,
            links: [],
            denial: null,
            verified: true,
            revocationKnown: true,
            revocationAgeMs: null,
            reason: 'No delegation chain was presented, so nothing here narrows the request.',
        };
    }

    // One read of the list for the whole chain: asking per link would let the
    // file change mid-chain and produce a verdict no single list ever supported.
    const list = loadRevocations({ now });
    const posture = revocationPosture();

    const links = [];
    let scopes = null;
    let maxDepth = Infinity;
    let allVerified = true;
    let revocationKnown = true;

    for (const agentId of ids) {
        const manifest = loadAgentManifest(agentId, { now, inbound });
        const revocation = isRevoked(
            { agentId, publisher: manifest.publisher, version: manifest.version },
            list,
        );

        links.push({
            agentId,
            state: manifest.state,
            publisher: manifest.publisher ?? null,
            version: manifest.version ?? null,
            verified: manifest.verified,
            scopes: manifest.scopes,
            maxDelegationDepth: manifest.maxDelegationDepth,
            revoked: revocation.revoked,
            revocationKnown: revocation.known,
        });

        if (!manifestIsUsable(manifest.state)) {
            return {
                ok: false,
                scopes: [],
                depth: ids.length - 1,
                maxDepth: null,
                links,
                verified: false,
                revocationKnown: revocation.known,
                revocationAgeMs: revocation.ageMs,
                denial: {
                    code: DENIAL.AGENT_UNVERIFIED,
                    principal: `agent:${agentId}`,
                    reason: manifest.reason,
                },
            };
        }

        if (revocation.revoked === true) {
            return {
                ok: false,
                scopes: [],
                depth: ids.length - 1,
                maxDepth: null,
                links,
                verified: false,
                revocationKnown: true,
                revocationAgeMs: revocation.ageMs,
                denial: {
                    code: DENIAL.AGENT_UNVERIFIED,
                    principal: `agent:${agentId}`,
                    reason: revocation.reason,
                },
            };
        }

        if (revocation.revoked === null) {
            revocationKnown = false;
            // STRICT refuses what it cannot establish; DISCLOSE proceeds and the
            // unknown-ness travels on the record. Both are honest; only silence
            // is not, and neither branch is silent.
            if (posture === POSTURE.STRICT) {
                return {
                    ok: false,
                    scopes: [],
                    depth: ids.length - 1,
                    maxDepth: null,
                    links,
                    verified: manifest.verified,
                    revocationKnown: false,
                    revocationAgeMs: revocation.ageMs,
                    denial: {
                        code: DENIAL.AGENT_UNVERIFIED,
                        principal: `agent:${agentId}`,
                        reason:
                            `The revocation status of '${agentId}' could not be established and this node runs ` +
                            `the strict posture, so it is refused rather than assumed current. ${revocation.reason ?? ''}`.trim(),
                    },
                };
            }
        }

        allVerified = allVerified && manifest.verified;

        // The intersection. First link seeds it; every later link can only remove.
        scopes = scopes === null ? [...manifest.scopes] : scopes.filter((s) => manifest.scopes.includes(s));
        maxDepth = Math.min(maxDepth, manifest.maxDelegationDepth);
    }

    const depth = ids.length - 1;

    if (depth > maxDepth) {
        return {
            ok: false,
            scopes: [],
            depth,
            maxDepth,
            links,
            verified: allVerified,
            revocationKnown,
            revocationAgeMs: list.ageMs,
            denial: {
                code: DENIAL.DELEGATION_DEPTH,
                principal: `chain:${ids.join(' → ')}`,
                reason:
                    `This chain delegates ${depth} time(s) and the most restrictive link permits ${maxDepth}. ` +
                    'The minimum across the chain governs, so a permissive agent cannot widen a restrictive one ' +
                    'by being invoked one hop further down.',
            },
        };
    }

    return {
        ok: true,
        scopes,
        depth,
        maxDepth,
        links,
        denial: null,
        // False when ANY link is unsigned-but-permitted. The development mode
        // marks the whole chain, not the link that used it: a decision resting on
        // one unverified manifest is an unverified decision.
        verified: allVerified,
        revocationKnown,
        revocationAgeMs: list.ageMs,
        reason: null,
    };
}
