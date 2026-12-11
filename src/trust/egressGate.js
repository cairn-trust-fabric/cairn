/**
 * src/trust/egressGate.js
 * ------------------------
 * ADR-0010 §2. What leaves this machine, to whom, and under which policy.
 *
 * ─── WHY THIS EXISTS, WHEN SOMETHING LIKE IT ALREADY DID ────────────────────
 *
 * `generateCloudCompletion` already had the SHAPE of an egress control: an
 * `egressScope` parameter, a payload size heuristic, a CAIRN contract log, and an
 * approval prompt for `export_vault`. It governed nothing, for three separate
 * reasons:
 *
 *   1. No caller anywhere passed `egressScope`. Every call took the `low_risk`
 *      default. Verified by grep across the whole tree: zero call sites.
 *   2. Only `export_vault` prompted. A large payload raised a risk level, logged
 *      it, and continued.
 *   3. Classification was by CALLER DECLARATION. A caller asserted what it was
 *      sending rather than the system determining it, so a caller that forgot —
 *      which was all of them — produced a confident mislabel.
 *
 * This is assessment finding C-1 again: PolicyEngine and the DecisionLedger were
 * real code, imported by one file, never on the path real requests take.
 * Governance that looks finished from the inside and governs nothing. The remedy
 * is the same one that worked there — put the check on the path the data actually
 * takes, and prove with a structural test that it cannot be bypassed.
 *
 * ─── WHAT WAS ALREADY LEAVING ───────────────────────────────────────────────
 *
 * Worth stating plainly, because it corrects an earlier claim that enabling cloud
 * pillars would be "unrecoverable": cloud egress has been happening since day one.
 * `buildOrchestratorPrompt` sends the vault context — script names and
 * descriptions — plus the full user message to the cloud router on EVERY turn.
 * Per-pillar cloud execution increases the volume and adds file and memory
 * content; it does not introduce the category. The gap was already open. That is
 * an argument for closing it now, not for having been relaxed about it.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { carriesRecalledMemory } from '../memory/memoryMarker.js';

const POLICY_PATH = path.join(VAULT_DIR, 'egress_policy.json');
const ENDPOINTS_PATH = path.join(VAULT_DIR, 'endpoints.json');

export const BOUNDARY = { LOCAL: 'local', LAN: 'lan', CLOUD: 'cloud' };

/**
 * Default policy. The operator's decisions, recorded in the Phase 2 plan:
 * LAN counts as local, conversation is the working payload for a cloud-backed
 * pillar and is allowed, secrets never leave anywhere.
 *
 * `secret_like` is denied even at `local`. That is not about the destination — it
 * is about never moving a credential through a path that classifies, logs and
 * records it.
 */
export const DEFAULT_POLICY = {
    asOf: '2026-08-04',
    boundaries: {
        local: {
            allow: [
                'conversation',
                'vault_index',
                'file_content',
                'vault_content',
                'memory',
                'screen_content',
            ],
            ask: [],
            deny: ['secret_like'],
        },
        lan: {
            allow: [
                'conversation',
                'vault_index',
                'file_content',
                'vault_content',
                'memory',
                'screen_content',
            ],
            ask: [],
            deny: ['secret_like'],
        },
        cloud: {
            allow: ['conversation', 'vault_index'],
            // screen_content added 2026-09-21: a screenshot leaves only with consent.
            ask: ['file_content', 'memory', 'screen_content'],
            deny: ['secret_like', 'vault_content'],
        },
    },
};

/**
 * WHY `vault_index` IS A SEPARATE TAG FROM `vault_content`.
 *
 * The orchestrator's routing prompt has always included the vault context — the
 * NAMES and DESCRIPTIONS of saved scripts — and sends it to the cloud router on
 * every turn. That is real egress and it has never been classified.
 *
 * Two dishonest ways to handle it were available. Tag it `vault_content` and it
 * is denied at cloud, which breaks routing entirely and would have been quietly
 * reverted within a day. Leave it untagged and the gate reports "conversation
 * only" for a payload that demonstrably contains vault metadata — a
 * classification that lies, which is worse than no classification at all.
 *
 * So they are separated, because they are genuinely different exposures. An index
 * of script names tells a provider what this machine automates. Script bodies,
 * file contents and memory tell it what is inside. The first is allowed to cloud
 * by default and is disclosed in the ledger on every call; the second is not.
 * An operator who disagrees moves `vault_index` to `ask` or `deny` in
 * `vault/egress_policy.json` and the routing path will prompt or refuse
 * accordingly.
 */

// ── Secret detection ─────────────────────────────────────────────────────────
// Deliberately over-inclusive. A false positive costs one approval prompt; a
// false negative is a leaked credential. Those are not symmetrical and the
// classifier must not pretend they are.
const SECRET_PATTERNS = [
    { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
    { name: 'OpenAI-style key', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
    { name: 'AWS access key id', re: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
    { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
    { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: 'JSON Web Token', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
    {
        name: 'assignment to a secret-named variable',
        re: /\b(api[_-]?key|secret|password|passwd|token)\s*[:=]\s*["'][^"'\s]{12,}["']/i,
    },
];

/** Shannon entropy per character, used to catch key shapes nobody has enumerated. */
function entropy(str) {
    const counts = new Map();
    for (const ch of str) counts.set(ch, (counts.get(ch) || 0) + 1);
    let h = 0;
    for (const n of counts.values()) {
        const p = n / str.length;
        h -= p * Math.log2(p);
    }
    return h;
}

/**
 * Classify what a payload contains.
 *
 * Classification is of CONTENT, never of caller intent. The caller does not get
 * to declare what it is sending — that is precisely how the previous control
 * failed.
 *
 * @returns {{tags: string[], evidence: object}}
 */
export function classify(payload, hints = {}) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '');
    const tags = new Set();
    const evidence = {};

    // Any outbound payload carries the conversation by construction.
    if (text.trim().length > 0) tags.add('conversation');

    for (const { name, re } of SECRET_PATTERNS) {
        const m = text.match(re);
        if (m) {
            tags.add('secret_like');
            (evidence.secret_like = evidence.secret_like || []).push(`${name} at offset ${m.index}`);
        }
    }

    // High-entropy tokens that no pattern named. Bounded length range so ordinary
    // prose, base64 images and hashes of known-safe things do not all trip it.
    if (!tags.has('secret_like')) {
        for (const token of text.split(/[\s"',;{}()[\]]+/)) {
            if (token.length >= 24 && token.length <= 200 && /[A-Za-z]/.test(token) && /\d/.test(token)) {
                if (entropy(token) > 4.2) {
                    tags.add('secret_like');
                    (evidence.secret_like = evidence.secret_like || []).push(
                        `high-entropy token of length ${token.length}`,
                    );
                    break;
                }
            }
        }
    }

    // Hints describe PROVENANCE — which subsystem assembled the payload — not what
    // it contains. That is a fact the caller genuinely holds and cannot fake by
    // forgetting: a vault reader knows it read the vault.
    if (hints.includesVaultIndex) tags.add('vault_index');
    if (hints.includesVaultContext) tags.add('vault_content');
    if (hints.includesFileContent) tags.add('file_content');
    // Declared OR SEEN. A declaration is one caller remembering, and on
    // 2026-09-21 no caller declared it for the path that carries the most
    // memory: the recalled context in every cloud-backed turn's system prompt.
    // So the gate also recognises memory CAIRN marked when it handed it to a
    // model -- see src/memory/memoryMarker.js. Evidence records which it was.
    if (hints.includesMemory || carriesRecalledMemory(text)) {
        tags.add('memory');
        if (!hints.includesMemory) evidence.memory = 'recognised in payload';
    }
    // A screenshot cannot be scanned as text. The tag records that screen
    // content is leaving, so policy decides it rather than nothing does.
    if (hints.includesScreenContent) tags.add('screen_content');

    return { tags: [...tags], evidence };
}

async function readJson(file, fallback) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
        return fallback;
    }
}

/**
 * ── ABSENT IS NOT THE SAME AS CORRUPT ───────────────────────────────────────
 * Until 2026-08-22 both produced `DEFAULT_POLICY`, and that was a fail-OPEN
 * relative to operator intent.
 *
 * An operator writes this file to TIGHTEN. Somebody who denied everything to the
 * cloud, and whose file was then truncated by a failed write or a full disk,
 * silently got the shipped default back — which permits `conversation` and
 * `vault_index` outbound. Their tightening evaporated, nothing said so, and the
 * only trace was a `source: 'default'` field no caller reads.
 *
 * `policyManager.js` already has the correct rule for the other policy file in
 * this product: "Fail-Closed: If a policy file exists but is tampered/invalid,
 * sets lockdown: true." The two are the same class of artefact and now behave the
 * same way.
 *
 *   file missing  -> DEFAULT_POLICY. A fresh install has no policy and that is
 *                    not an error; the default is deliberately restrictive.
 *   file corrupt  -> no boundaries at all, so `checkEgress` takes its existing
 *                    fail-closed branch and nothing may leave until it is fixed.
 *
 * Found while wiring ledger anchoring through the gate (ROADMAP-V3 R4): a test
 * asserting "an unreadable policy fails closed" failed, because it did not.
 */
async function readPolicyFile() {
    try {
        return { present: true, policy: JSON.parse(await fs.readFile(POLICY_PATH, 'utf8')) };
    } catch (e) {
        // ENOENT is the only error that means "no policy was ever written".
        // Everything else — a parse failure, a permissions error, a partial write
        // — means a policy exists and cannot be read, which is not permission.
        if (e && e.code === 'ENOENT') return { present: false, policy: null, error: null };
        return { present: true, policy: null, error: e?.message || String(e) };
    }
}

export async function loadPolicy() {
    const { present, policy, error } = await readPolicyFile();

    if (!present) return { ...DEFAULT_POLICY, source: 'default' };

    if (!policy || !policy.boundaries) {
        // No `boundaries`, so every lookup in checkEgress misses and its existing
        // "unusable policy ... fail closed" branch runs. Deliberately not merged
        // with DEFAULT_POLICY: falling back to a laxer policy is the defect.
        return {
            asOf: null,
            boundaries: null,
            source: 'unreadable',
            error: error || 'the egress policy has no boundaries block',
        };
    }

    return { ...policy, source: 'operator' };
}

/**
 * Boundary of a configured endpoint.
 *
 * An endpoint with no declared boundary is treated as CLOUD. Defaulting to the
 * most restrictive reading is the only safe direction: an unlabelled endpoint
 * that silently inherited local-class policy would be an undetectable leak.
 */
export async function boundaryOf(endpointId) {
    if (!endpointId) return BOUNDARY.CLOUD;
    const cfg = await readJson(ENDPOINTS_PATH, { endpoints: [] });
    const found = (cfg.endpoints || []).find((e) => e.id === endpointId);
    if (!found || !found.boundary) return BOUNDARY.CLOUD;
    const b = String(found.boundary).toLowerCase();
    return [BOUNDARY.LOCAL, BOUNDARY.LAN, BOUNDARY.CLOUD].includes(b) ? b : BOUNDARY.CLOUD;
}

/**
 * Decide whether this payload may leave, and record the decision.
 *
 * @returns {{allowed: boolean|'ask', tags, boundary, deniedBy, policyLine, reason}}
 *
 * Callers MUST branch on `allowed === true`. It is deliberately not a bare
 * boolean: `'ask'` is truthy, so a lazy `if (result.allowed)` would silently
 * approve everything needing consent — the same second-order trap recorded in
 * §1 of the handover.
 */
export async function checkEgress({
    payload,
    endpointId = null,
    boundary = null,
    pillar = 'unknown',
    purpose = 'generation',
    hints = {},
    ledger = true,
} = {}) {
    let decision;
    try {
        const policy = await loadPolicy();
        const b = boundary || (await boundaryOf(endpointId));
        const rules = policy.boundaries?.[b];

        if (!rules) {
            // Unknown boundary or unusable policy. Fail closed: an unreadable
            // policy is not an open policy.
            decision = {
                allowed: false,
                tags: [],
                boundary: b,
                deniedBy: 'policy',
                policyLine: null,
                reason:
                    policy.source === 'unreadable'
                        ? `the egress policy exists but cannot be read (${policy.error}), so nothing may be sent. Fix or remove vault/egress_policy.json.`
                        : `no policy defined for boundary "${b}", so nothing may be sent to it`,
            };
        } else {
            const { tags, evidence } = classify(payload, hints);

            const denied = tags.filter((t) => (rules.deny || []).includes(t));
            const asked = tags.filter((t) => (rules.ask || []).includes(t));
            // Default-deny: a tag in none of the three lists is refused.
            const unlisted = tags.filter(
                (t) =>
                    !(rules.allow || []).includes(t) &&
                    !(rules.ask || []).includes(t) &&
                    !(rules.deny || []).includes(t),
            );

            // ── A FLOOR NO POLICY FILE CAN LOWER (2.10.11) ──────────────────────
            //
            // A secret is refused at every boundary, and vault contents never go
            // to the cloud, whatever egress_policy.json says. Until 2.10.11 both
            // held only because DEFAULT_POLICY listed them under `deny`, and an
            // operator's file replaces the default wholesale (loadPolicy) — so a
            // file the agent's own tools could write could let a credential out.
            // The file tools and the gate now keep the agent away from the vault
            // (src/trust/selfProtection.js); this makes the file harmless for
            // secrets however it came to be written.
            const floored = tags.filter(
                (t) => t === 'secret_like' || (t === 'vault_content' && b === BOUNDARY.CLOUD),
            );

            if (floored.length) {
                decision = {
                    allowed: false,
                    tags,
                    boundary: b,
                    deniedBy: 'built-in floor',
                    policyLine: 'floor',
                    reason:
                        `${floored.join(', ')} may never be sent to a "${b}" endpoint, whatever the egress policy says. ` +
                        (evidence.secret_like ? `Detected: ${evidence.secret_like.join('; ')}. ` : '') +
                        `Nothing was sent.`,
                    evidence,
                };
            } else if (denied.length || unlisted.length) {
                const blocking = denied.length ? denied : unlisted;
                decision = {
                    allowed: false,
                    tags,
                    boundary: b,
                    deniedBy: denied.length ? 'deny list' : 'default-deny (tag not in policy)',
                    policyLine: `${b}.${denied.length ? 'deny' : 'unlisted'}`,
                    reason:
                        `${blocking.join(', ')} may not be sent to a "${b}" endpoint. ` +
                        (evidence.secret_like ? `Detected: ${evidence.secret_like.join('; ')}. ` : '') +
                        `Nothing was sent.`,
                    evidence,
                };
            } else if (asked.length) {
                decision = {
                    allowed: 'ask',
                    tags,
                    boundary: b,
                    deniedBy: null,
                    policyLine: `${b}.ask`,
                    reason: `${asked.join(', ')} requires your approval before it is sent to a "${b}" endpoint.`,
                };
            } else {
                decision = {
                    allowed: true,
                    tags,
                    boundary: b,
                    deniedBy: null,
                    policyLine: `${b}.allow`,
                    reason: null,
                };
            }
        }
    } catch (e) {
        // Rule: a classifier that cannot run does not get to wave things through.
        decision = {
            allowed: false,
            tags: [],
            boundary: boundary || 'unknown',
            deniedBy: 'classifier error',
            policyLine: null,
            reason: `egress classification failed (${e.message}); nothing was sent`,
        };
    }

    if (ledger) {
        try {
            const { appendDecision } = await import('./ledgerStore.js');
            const { subjectForPillar } = await import('./actorSubject.js');
            appendDecision({
                // A pillar, deliberately. See the same note in `meter.js`: the
                // honest record of a background disclosure is the component that
                // made it, not the account the process happens to run as.
                actor: pillar,
                decision: 'DATA_EGRESS',
                // The caller's trace, when there is one. `appendDecision` has
                // taken a `traceId` all along and this write never passed it, so
                // every DATA_EGRESS record in a real vault came back untraceable
                // — 350 of them, none linked to the session that caused them,
                // found by the T4 walk on 2026-09-06. It is the defect this
                // suite's own header describes about `egressScope`: a parameter
                // that exists, is threaded to the edge, and is dropped there.
                traceId: hints?.traceId ?? null,
                outcome:
                    decision.allowed === true ? 'PERMITTED' : decision.allowed === 'ask' ? 'ASKED' : 'DENIED',
                reasoning: decision.reason || `${decision.tags.join(', ')} to ${decision.boundary}`,
                // Tags and sizes only. A ledger that stored the payload it was
                // protecting would be the leak it exists to prevent.
                payload: {
                    pillar,
                    actorSubject: subjectForPillar(pillar),
                    purpose,
                    endpointId,
                    boundary: decision.boundary,
                    tags: decision.tags,
                    bytes: typeof payload === 'string' ? Buffer.byteLength(payload, 'utf8') : null,
                    policyLine: decision.policyLine,
                    deniedBy: decision.deniedBy,
                },
            });
        } catch (e) {
            console.error('[EGRESS] Could not record disclosure:', e.message);
        }
    }

    return decision;
}
