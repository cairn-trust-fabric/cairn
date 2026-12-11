/**
 * src/trust/agentManifest.js
 * ---------------------------
 * What an agent's publisher says it needs, signed.
 *
 * ADR-0018 §1. v3 B5 T5.
 *
 * ── WHAT THIS ADDS THAT `mcpInboundClients.json` DOES NOT ──────────────────
 *
 * The inbound register is the OPERATOR's declaration about an agent. It is a real
 * control and it stays. What it cannot be is a statement by the party that wrote
 * the agent about what the agent needs — so nothing today can tell an operator
 * that a client they granted `execute` never asked for it, or that the build they
 * are running is not the one its publisher signed.
 *
 * A manifest is that second statement. The two are intersected, never unioned:
 * a publisher cannot widen what an operator granted, and an operator cannot widen
 * what a publisher declared. Both can narrow.
 *
 * ── ONE CANONICALISATION, NOT A SECOND ONE ─────────────────────────────────
 *
 * `canonicalPolicyJson` from `policyManager.js`, unchanged and imported. §1 asks
 * for this by name and the reason is not tidiness: two canonicalisers that
 * disagree about key order or number formatting produce a signature that verifies
 * in one file and fails in the other, and the failure looks like tampering. This
 * project has hit the two-implementations defect in the fleet table, in
 * `detectLanguage`, in the model advisor, in the version string and in the ledger
 * actor. Not again, and not in a signature path.
 *
 * ── EXPIRY IS RE-CHECKED ON EVERY READ ─────────────────────────────────────
 *
 * ADR-0016's finding, which cost a live fail-open in the corporate policy path:
 * `loadCorporatePolicy` verified once and cached the verdict, so a long-running
 * node kept an expired policy valid indefinitely. The same cache shape reproduces
 * the same bug, so what is cached here is the parse and the SIGNATURE — the
 * expensive, immutable parts — and expiry and revocation are evaluated per call
 * against the clock the caller passes.
 *
 * ── DEVELOPMENT MODE MARKS, IT DOES NOT LOOSEN ─────────────────────────────
 *
 * §1's stated consequence: every agent needs a publisher key and a signing step,
 * which is friction for internal development, and the answer is a mode that marks
 * every resulting decision record **unverified** rather than one that skips the
 * check. So an unsigned manifest under `CAIRN_AGENT_DEV_UNSIGNED` yields
 * `verified: false` and a state that says why, and every caller must carry that
 * into the record. The first version that ships `if (dev) return { verified: true }`
 * has ended the item.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { VAULT_DIR } from '../../config/index.js';
import { canonicalPolicyJson } from './policyManager.js';
import { normaliseAgentScopes } from './agentScopes.js';

const AGENTS_DIR = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'agents');
const MANIFEST_PATH = (agentId) => path.join(AGENTS_DIR(), agentId, 'agent-manifest.json');
const PUBLISHER_KEY = (publisher) => path.join(AGENTS_DIR(), 'publishers', `${publisher}.pem`);

/** How a manifest read ended. Every value is reportable; none of them is a guess. */
export const MANIFEST_STATE = Object.freeze({
    /** No manifest for this agent. Not an error — most agents have none yet. */
    ABSENT: 'ABSENT',
    /** A file exists and could not be parsed. Never overwritten, never assumed empty. */
    UNREADABLE: 'UNREADABLE',
    /** Structurally wrong — no agentId, no publisher, no capabilities list. */
    MALFORMED: 'MALFORMED',
    /** No signature, and development mode permits it. Capabilities apply, UNVERIFIED. */
    UNSIGNED: 'UNSIGNED',
    /** Signed, and the signature did not verify, or no publisher key was found. */
    UNVERIFIED: 'UNVERIFIED',
    /** Verified, and past its `expiresAt`. */
    EXPIRED: 'EXPIRED',
    /** Verified and current. */
    VERIFIED: 'VERIFIED',
});

/** States in which the manifest's capabilities may be used at all. */
const USABLE = new Set([MANIFEST_STATE.VERIFIED, MANIFEST_STATE.UNSIGNED]);

export function manifestIsUsable(state) {
    return USABLE.has(state);
}

/** Is this build permitting unsigned manifests? Read per call, never captured. */
export function devUnsignedAllowed(env = process.env) {
    return env.CAIRN_AGENT_DEV_UNSIGNED === '1' || env.CAIRN_AGENT_DEV_UNSIGNED === 'true';
}

/**
 * Cache of the parse and the signature check, keyed by path and mtime.
 *
 * NOT of the verdict. See the header: caching the verdict is the ADR-0016 bug,
 * and mtime is what lets an edited manifest be noticed without re-verifying an
 * unchanged one on every tool call.
 */
const _cache = new Map();

export function _clearManifestCache() {
    _cache.clear();
}

/**
 * Is this a NAME, or is it a location?
 *
 * ── THE FINDING THIS EXISTS FOR (adversarial review, 2026-09-04, HIGH) ──────
 *
 * `agentChain` is attacker-controlled by design — ADR-0019 §7.1 accepts it
 * unauthenticated because it can only narrow. Its elements were then handed to
 * `path.join` as directory names, and the `publisher` field inside whatever file
 * that found was handed to `path.join` again to locate the key that verifies it.
 *
 * **So the file chose its own verifier.** Measured against the shipped code: a
 * manifest written outside the vault, with a publisher key also outside it,
 * loaded as `VERIFIED` with attacker-chosen scopes and `maxDelegationDepth: 99`.
 *
 * It does not widen capability — the chain intersection still bounds that. It
 * defeats the controls AROUND it: `DENIAL_AGENT_UNVERIFIED` can never fire
 * against an attacker who supplies their own key, revocation cannot name an
 * agent the operator has never heard of, the depth ceiling becomes whatever was
 * written, and the decision record says `verified: true` about an agent nobody
 * vetted.
 *
 * And it moves the precondition. Writing `vault/agents/...` is the attacker who
 * already owns the host, and out of scope. Writing a file into a directory you
 * already own is not. **The traversal converted an out-of-scope precondition
 * into an in-scope one.**
 *
 * ── WHY A CHARACTER ALLOW-LIST AND NOT A RESOLVED-PATH CHECK ────────────────
 *
 * Checking that the resolved path stays inside the vault sounds stronger and is
 * weaker: it still follows a symlink out, and it answers "where did this land"
 * rather than "was this ever a location". An identifier is a name. Names do not
 * contain separators, and refusing before anything is read means no filesystem
 * call is made on attacker-controlled input at all.
 */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isSafeAgentName(name) {
    return typeof name === 'string' && name.length <= 128 && SAFE_NAME.test(name) && !name.includes('..');
}

function readAndVerify(agentId) {
    // Before any path is built from it. Refused for BEING a path, rather than
    // for where that path happened to land.
    if (!isSafeAgentName(agentId)) {
        return {
            state: MANIFEST_STATE.MALFORMED,
            manifest: null,
            reason: `'${String(agentId).slice(0, 60)}' is not an agent id. An id is a name — letters, digits, dot, dash, underscore — and never a path. Nothing was read.`,
        };
    }

    const file = MANIFEST_PATH(agentId);

    let stat;
    try {
        stat = fs.statSync(file);
    } catch {
        return {
            state: MANIFEST_STATE.ABSENT,
            manifest: null,
            reason: `No manifest at ${file}. This agent has not been published with one.`,
        };
    }

    const key = `${file}:${stat.mtimeMs}:${stat.size}`;
    const hit = _cache.get(key);
    if (hit) return hit;

    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        const out = {
            state: MANIFEST_STATE.UNREADABLE,
            manifest: null,
            reason: `The manifest for '${agentId}' is not valid JSON (${e.message}). It is left in place rather than replaced.`,
        };
        _cache.set(key, out);
        return out;
    }

    if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.agentId !== 'string' ||
        typeof parsed.publisher !== 'string' ||
        !Array.isArray(parsed.capabilities)
    ) {
        const out = {
            state: MANIFEST_STATE.MALFORMED,
            manifest: null,
            reason: `The manifest for '${agentId}' is missing agentId, publisher or capabilities. A manifest that cannot say who published it or what it needs grants nothing.`,
        };
        _cache.set(key, out);
        return out;
    }

    // The id inside the file must match the directory it was found in, or an
    // agent could hold a manifest published for a different one — the signature
    // would verify perfectly and describe somebody else.
    if (parsed.agentId !== agentId) {
        const out = {
            state: MANIFEST_STATE.MALFORMED,
            manifest: null,
            reason: `The manifest in ${path.dirname(file)} declares agentId '${parsed.agentId}'. A manifest signed for one agent does not describe another, however valid its signature.`,
        };
        _cache.set(key, out);
        return out;
    }

    if (!parsed.signature) {
        const out = devUnsignedAllowed()
            ? {
                  state: MANIFEST_STATE.UNSIGNED,
                  manifest: parsed,
                  reason: `The manifest for '${agentId}' is unsigned, and CAIRN_AGENT_DEV_UNSIGNED permits it. Every decision resting on it is recorded UNVERIFIED — the mode marks, it does not loosen.`,
              }
            : {
                  state: MANIFEST_STATE.UNVERIFIED,
                  manifest: null,
                  reason: `The manifest for '${agentId}' carries no signature. Set CAIRN_AGENT_DEV_UNSIGNED=1 to run unsigned agents in development, which records every such decision as unverified.`,
              };
        _cache.set(key, out);
        return out;
    }

    // The publisher is read from inside a file that, in the attack above, the
    // attacker wrote. Same rule, and it is checked here rather than trusted from
    // the manifest having parsed.
    if (!isSafeAgentName(parsed.publisher)) {
        const out = {
            state: MANIFEST_STATE.MALFORMED,
            manifest: null,
            reason: `The manifest for '${agentId}' names publisher '${String(parsed.publisher).slice(0, 60)}', which is not a publisher name. A manifest does not get to choose where its verifying key is read from.`,
        };
        _cache.set(key, out);
        return out;
    }

    let pubKeyPem;
    try {
        pubKeyPem = fs.readFileSync(PUBLISHER_KEY(parsed.publisher), 'utf8');
    } catch {
        const out = {
            state: MANIFEST_STATE.UNVERIFIED,
            manifest: null,
            // Fails closed and says exactly which file would fix it. A signature
            // that cannot be checked establishes nothing, and treating "no key"
            // as "no objection" is this project's recurring defect.
            reason: `No public key for publisher '${parsed.publisher}' at ${PUBLISHER_KEY(parsed.publisher)}. A signature nobody can check is not evidence.`,
        };
        _cache.set(key, out);
        return out;
    }

    let verified = false;
    try {
        verified = crypto.verify(
            null,
            Buffer.from(canonicalPolicyJson(parsed), 'utf8'),
            crypto.createPublicKey(pubKeyPem),
            Buffer.from(parsed.signature, 'base64'),
        );
    } catch (e) {
        const out = {
            state: MANIFEST_STATE.UNVERIFIED,
            manifest: null,
            reason: `The manifest for '${agentId}' could not be verified: ${e.message}.`,
        };
        _cache.set(key, out);
        return out;
    }

    const out = verified
        ? { state: MANIFEST_STATE.VERIFIED, manifest: parsed, reason: null }
        : {
              state: MANIFEST_STATE.UNVERIFIED,
              manifest: null,
              reason: `The manifest for '${agentId}' does not match its signature — it has been modified since '${parsed.publisher}' signed it, or was signed by somebody else.`,
          };
    _cache.set(key, out);
    return out;
}

/**
 * The manifest for this agent, as it stands right now.
 *
 * @param {string} agentId
 * @param {object} [options]
 * @param {number} [options.now]      epoch ms, so expiry can be driven in a test.
 * @param {boolean} [options.inbound] does this agent arrive through the MCP
 *        gateway? Defaults to TRUE — the safe direction, because `exec:host` is
 *        withheld for an inbound agent and defaulting to first-party would grant
 *        it to any caller that forgot to say.
 */
export function loadAgentManifest(agentId, { now = Date.now(), inbound = true } = {}) {
    if (!agentId || typeof agentId !== 'string') {
        return {
            state: MANIFEST_STATE.ABSENT,
            agentId: null,
            scopes: [],
            verified: false,
            reason: 'No agent id was given, so there is no manifest to read.',
        };
    }

    const base = readAndVerify(agentId);

    if (!base.manifest) {
        return {
            state: base.state,
            agentId,
            scopes: [],
            verified: false,
            publisher: null,
            version: null,
            expiresAt: null,
            maxDelegationDepth: 0,
            reason: base.reason,
        };
    }

    const m = base.manifest;

    // ── EVERY READ, NOT ONCE PER PROCESS ────────────────────────────────────
    // The signature above is cached because the bytes cannot change without the
    // mtime changing. This cannot be cached, because nothing about the file
    // changes when it expires — only the clock moves.
    if (m.expiresAt && Date.parse(m.expiresAt) <= now) {
        return {
            state: MANIFEST_STATE.EXPIRED,
            agentId,
            scopes: [],
            verified: false,
            publisher: m.publisher,
            version: m.version ?? null,
            expiresAt: m.expiresAt,
            maxDelegationDepth: 0,
            reason: `The manifest for '${agentId}' expired on ${m.expiresAt}. Its signature is still genuine; what it authorised has run out.`,
        };
    }

    const normalised = normaliseAgentScopes(m.capabilities, { inbound });

    return {
        state: base.state,
        agentId,
        publisher: m.publisher,
        version: m.version ?? null,
        expiresAt: m.expiresAt ?? null,
        scopes: normalised.scopes,
        withheld: normalised.withheld,
        unknown: normalised.unknown,
        // `maxDelegationDepth` absent means this agent may not delegate at all.
        // Reading an absent limit as unlimited is the flattering default, and in
        // a delegation chain it is the one that removes the ceiling entirely.
        maxDelegationDepth: Number.isInteger(m.maxDelegationDepth) ? m.maxDelegationDepth : 0,
        // The word the decision record carries. UNSIGNED is usable and NOT
        // verified, and those two facts must never be collapsed into one field.
        verified: base.state === MANIFEST_STATE.VERIFIED,
        usable: manifestIsUsable(base.state),
        reason: base.reason,
    };
}

/** Sign a manifest. Ships for publishers and for tests; no private key belongs on a node. */
export function signAgentManifest(manifest, privateKeyPem) {
    const signature = crypto
        .sign(
            null,
            Buffer.from(canonicalPolicyJson(manifest), 'utf8'),
            crypto.createPrivateKey(privateKeyPem),
        )
        .toString('base64');
    return { ...manifest, signature };
}

/** An Ed25519 publisher keypair, in the same shapes `policyManager` uses. */
export function generatePublisherKeypair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    return {
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    };
}
