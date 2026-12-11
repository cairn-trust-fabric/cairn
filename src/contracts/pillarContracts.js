/**
 * src/contracts/pillarContracts.js
 * --------------------------------
 * Commercial Trust Contract Chain for CAIRN.
 * Enforces JSON schema validity and contractual invariants across all 7 Enterprise Pillars:
 *   1. CAIRN    (Enterprise Trust & Security Gate)
 *   2. PATH     (Workflow Intelligence & Router)
 *   3. BEACON   (Operational Awareness & Live Chat)
 *   4. COMPASS  (Governance Intelligence & Audit Provenance)
 *   5. ATLAS    (Knowledge Infrastructure & RAG Memory)
 *   6. FORGE    (Integration Platform & Autonomous Coder)
 *   7. CRUCIBLE (Isolated Execution & Sandbox Verification Engine)
 */

import { logAudit } from '../utils/audit.js';
import { CRUCIBLE_TIERS } from '../forge/assuranceGrades.js';

export const PILLAR_SCHEMAS = {
    cairn: {
        required: ['toolName', 'approved'],
        types: { toolName: 'string', riskLevel: 'string', approved: 'boolean' },
    },
    path: {
        required: ['action'],
        types: { action: 'string', instruction: 'string' },
    },
    beacon: {
        required: ['message'],
        types: { message: 'string', status: 'string' },
    },
    compass: {
        required: ['reasoningChain', 'governancePassed'],
        types: { reasoningChain: 'string', governancePassed: 'boolean' },
    },
    atlas: {
        required: ['query'],
        types: { query: 'string', vectorMatches: 'object', memoryFacts: 'object' },
    },
    forge: {
        required: ['code', 'language', 'crucibleResult'],
        types: { code: 'string', language: 'string', targetPath: 'string', crucibleResult: 'object' },
    },
    crucible: {
        required: ['sandboxed', 'method', 'assuranceTier'],
        // assuranceTier is REQUIRED and blanket-required on purpose: every
        // CRUCIBLE result must state how strong its verification actually was.
        //   'sandbox_executed' — really ran in an isolated container (not a
        //                        correctness claim; see assuranceGrades.js)
        //   'static_only'      — syntax/pattern checks only, nothing executed
        // A result that doesn't declare its own strength is exactly the kind
        // of silent over-claim ADR-0006 exists to prevent.
        conditionalRequired: [
            { field: 'ranSuccessfully', when: (p) => p.sandboxed === true },
            // If nothing was executed, the result MUST say why. "static_only" with
            // no reason is an unexplained downgrade, and unexplained downgrades are
            // how a weak check comes to be read as a strong one.
            { field: 'reason', when: (p) => p.assuranceTier === 'static_only' },
        ],
        types: {
            sandboxed: 'boolean',
            method: 'string',
            assuranceTier: 'string',
            ranSuccessfully: 'boolean',
            reason: 'string',
        },
        // The two tiers that actually exist. Anything else is an over-claim.
        enums: { assuranceTier: CRUCIBLE_TIERS },
        nonEmpty: ['assuranceTier', 'method'],
    },
};

/**
 * Validates a payload against a specific pillar contract.
 * Returns { valid: boolean, errors: string[] }
 */
/**
 * Enforcement class per pillar — assessment finding H-5.
 *
 * Every contract was previously advisory: a violation was logged and execution
 * continued. BEACON went further and delivered the message anyway "under fail-safe
 * rule". A contract that cannot stop anything does not constrain behaviour, it
 * annotates it — and the audit trail then fills with recorded violations that
 * changed no outcome, which is arguably worse than no contract, because it looks
 * like governance.
 *
 * The split is drawn on one question: does a violation here mean something unsafe
 * or unverified is about to be trusted?
 *
 * BLOCKING  — CAIRN (security gate), FORGE (code about to be persisted/run) and
 * CRUCIBLE (the verification claim itself). If FORGE cannot state
 * what CRUCIBLE concluded, there is no basis for treating the code
 * as checked, so it must not proceed.
 *
 * This word was decorative until 2026-08-31. `enforcePillarContract`
 * — the only function implementing the BLOCKING/ADVISORY split — had
 * NO CALLER anywhere in the tree; every site called
 * `validatePillarContract`, which returns errors and blocks nothing.
 * Of the eight sites across the three blocking pillars, exactly one
 * refused, hand-rolled, in `verifier.js`. Found by the dead-export
 * checker (E1b, handover §88.2).
 *
 * All eight refuse now. A blocking violation stops the thing it
 * describes: egress is not sent, generated code is not returned as
 * verified, and a sandbox result that cannot declare its own strength
 * is demoted to `GRADE.UNVERIFIED` rather than passed on.
 *
 * ADVISORY  — PATH, BEACON, COMPASS, ATLAS. These shape or describe a response.
 * Refusing to answer a user because a routing record was malformed
 * would be a worse outcome than answering with the defect disclosed.
 *
 * Advisory means SURFACED, not silent — and that sentence was only
 * half true until 2026-08-31. `renderContractWarning` had ONE caller:
 * BEACON, from a function nested inside `#processIntentInner`, so it
 * ran on message #1 of a conversation and nothing after it. PATH,
 * COMPASS and ATLAS were validated, audited, and never shown to
 * anyone. Found by the enforcement checkers (E1b §88.2, E1c §89.3).
 *
 * All four surface now, by two routes to the same renderer:
 *   PATH, BEACON     evaluated in `#runTurn`, which owns the reply and
 *                    is the single exit BOTH turn routes pass through
 *   COMPASS, ATLAS   queued via `noteAdvisoryViolation` — they run
 *                    inside the planner and the memory provider, which
 *                    return a plan and a context, not text a user reads
 */
export const CONTRACT_ENFORCEMENT = {
    cairn: 'BLOCKING',
    forge: 'BLOCKING',
    crucible: 'BLOCKING',
    path: 'ADVISORY',
    beacon: 'ADVISORY',
    compass: 'ADVISORY',
    atlas: 'ADVISORY',
};

export function isBlockingPillar(pillarName) {
    return CONTRACT_ENFORCEMENT[String(pillarName || '').toLowerCase()] === 'BLOCKING';
}

/**
 * Enforce a contract. Throws for BLOCKING pillars on violation; returns a
 * disclosure string for ADVISORY pillars so the caller can show the user what
 * was wrong rather than swallowing it.
 *
 * @returns {{valid:boolean, blocked:boolean, errors:string[], disclosure:string|null}}
 */
export function enforcePillarContract(pillarName, payload, { throwOnBlock = true } = {}) {
    const result = validatePillarContract(pillarName, payload);
    if (result.valid) return { valid: true, blocked: false, errors: [], disclosure: null };

    if (isBlockingPillar(pillarName)) {
        const msg =
            `CONTRACT VIOLATION [${String(pillarName).toUpperCase()}]: ${result.errors.join('; ')}. ` +
            `This pillar is BLOCKING — execution stops rather than proceeding on an unverified result.`;
        if (throwOnBlock) throw new Error(msg);
        return { valid: false, blocked: true, errors: result.errors, disclosure: msg };
    }

    return {
        valid: false,
        blocked: false,
        errors: result.errors,
        disclosure: renderContractWarning(pillarName, result.errors),
    };
}

/**
 * Advisory violations raised by pillars that do not themselves return user text.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * The header above says "Advisory now means SURFACED, not silent". That was true
 * for BEACON and, after E3, for PATH — both are evaluated in `#runTurn`, which
 * owns the reply. It was FALSE for COMPASS and ATLAS: they validate deep inside
 * the planner and the memory provider, log an audit record, and return nothing a
 * user ever sees. `renderContractWarning` had exactly one caller (E1b, §88.2).
 *
 * So the claim held for half the advisory pillars and the sentence did not say so.
 * This is the channel that makes it true for all four: a pillar with no reply to
 * append to queues its note, and the orchestrator's single exit drains it.
 *
 * ── THE LEAK THIS AVOIDS ────────────────────────────────────────────────────
 * `consumeTurnRetrievals` carries a comment recording the same shape going wrong:
 * "a grade from one turn was rendered by the next". A note queued by a pillar
 * running OUTSIDE a turn would otherwise surface on whichever turn happened next,
 * attributing a defect to an answer that had nothing to do with it. `#runTurn`
 * therefore discards at entry as well as draining at exit.
 */
let advisoryNotes = [];

/** Queue an advisory violation for the orchestrator to disclose. */
export function noteAdvisoryViolation(pillarName, errors) {
    if (!Array.isArray(errors) || !errors.length) return;
    if (isBlockingPillar(pillarName)) return; // blocking pillars stop; they do not annotate
    advisoryNotes.push({ pillar: String(pillarName).toLowerCase(), errors });
}

/** Take and clear queued advisory notes. Clears on read, like turn retrievals. */
export function consumeAdvisoryNotes() {
    const n = advisoryNotes;
    advisoryNotes = [];
    return n;
}

/** Render every queued note, or null when there are none. */
export function renderQueuedAdvisoryNotes() {
    const notes = consumeAdvisoryNotes();
    if (!notes.length) return null;
    return notes.map((n) => renderContractWarning(n.pillar, n.errors)).join('');
}

/** User-facing disclosure for an advisory violation. Surfaced, not swallowed. */
export function renderContractWarning(pillarName, errors) {
    return (
        `\n\n> Contract note (${String(pillarName).toUpperCase()}): this response was produced despite a contract defect — ` +
        `${errors.join('; ')}. The answer is shown rather than withheld, but treat it with corresponding caution.`
    );
}

export function validatePillarContract(pillarName, payload) {
    const pillarKey = pillarName?.toLowerCase();
    const schema = PILLAR_SCHEMAS[pillarKey];

    if (!schema) {
        return { valid: true, errors: [] }; // Unconstrained payload
    }

    if (!payload || typeof payload !== 'object') {
        return { valid: false, errors: [`Payload for pillar [${pillarName}] must be a non-null object.`] };
    }

    const errors = [];

    // Required key validation
    for (const reqKey of schema.required) {
        if (payload[reqKey] === undefined || payload[reqKey] === null) {
            errors.push(`Missing required contract field '${reqKey}' for pillar [${pillarName}].`);
        }
    }

    // Conditionally-required fields — only enforced when the payload's own
    // state says the field should be present. See crucible's schema for why
    // this exists: a field can have a legitimate, honest null value under
    // some conditions (nothing ran, so there's no success/fail to report)
    // and a real requirement under others (something ran, its outcome MUST
    // be reported). Blanket-requiring it would penalize the honest case.
    for (const rule of schema.conditionalRequired || []) {
        if (rule.when(payload) && (payload[rule.field] === undefined || payload[rule.field] === null)) {
            errors.push(
                `Missing conditionally-required contract field '${rule.field}' for pillar [${pillarName}] (condition met, field still absent).`,
            );
        }
    }

    // Type validation
    for (const [key, expectedType] of Object.entries(schema.types)) {
        if (payload[key] !== undefined && payload[key] !== null) {
            const actualType = Array.isArray(payload[key]) ? 'object' : typeof payload[key];
            if (actualType !== expectedType) {
                errors.push(`Field '${key}' expected type '${expectedType}' but received '${actualType}'.`);
            }
        }
    }

    // Enum validation (H-5). Presence + typeof was the whole check, so
    // assuranceTier: "definitely_fine" satisfied the CRUCIBLE contract — the one
    // field whose entire purpose is to state honestly how strong the verification
    // actually was. A free-text field cannot carry that meaning; constrain it.
    for (const [key, allowed] of Object.entries(schema.enums || {})) {
        const val = payload[key];
        if (val !== undefined && val !== null && !allowed.includes(val)) {
            errors.push(`Field '${key}' must be one of: ${allowed.join(', ')}. Received '${val}'.`);
        }
    }

    // Non-empty string validation — an empty required string satisfies a presence
    // check while carrying no information.
    for (const key of schema.nonEmpty || []) {
        if (typeof payload[key] === 'string' && payload[key].trim() === '') {
            errors.push(`Field '${key}' is present but empty; it must carry a value.`);
        }
    }

    return {
        valid: errors.length === 0,
        errors,
    };
}

/**
 * Logs a contract evaluation event to the audit stream and emits a live terminal trace.
 */
export async function logPillarContractAudit(
    traceId,
    pillarName,
    payload,
    validationResult,
    modelUsed = 'unknown',
) {
    const pUpper = pillarName.toUpperCase();
    const pPadded = pUpper.padEnd(8, ' ');
    const shortTrace = (traceId || `trace-${Date.now()}`).slice(-6);
    const statusStr = validationResult.valid
        ? 'contract valid'
        : `INVALID: ${validationResult.errors.join('; ')}`;
    const modelStr = modelUsed ? ` (model: ${modelUsed}, trace: ${shortTrace})` : ` (trace: ${shortTrace})`;

    console.log(`[TRUST] ${pPadded} → ${statusStr}${modelStr}`);

    const entry = {
        traceId: traceId || `trace-${Date.now()}`,
        timestamp: new Date().toISOString(),
        pillar: pUpper,
        model: modelUsed,
        contractCompliant: validationResult.valid,
        errors: validationResult.errors,
        payloadSummary: typeof payload === 'object' ? Object.keys(payload) : typeof payload,
    };

    logAudit('PILLAR_CONTRACT_EVALUATION', entry);
    return entry;
}
