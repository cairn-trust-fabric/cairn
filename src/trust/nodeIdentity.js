/**
 * src/trust/nodeIdentity.js
 * --------------------------
 * Which node is this?
 *
 * v3 D1 T1, `docs/D1-CONTROL-PLANE-PLAN.md`.
 *
 * ── THE GAP THIS FILLS, MEASURED BEFORE IT WAS DESIGNED ─────────────────────
 *
 * Nothing in the product answered the question. `grep` for `nodeId` or
 * `nodeName` returned nothing at all. What existed was:
 *
 *   `nodeLock`            a licence bound to `machineFingerprint()`
 *   `vault/owner.json`    whose vault this is — a PERSON, not a machine
 *
 * A fingerprint is not a name. It is stable and opaque and means nothing to
 * whoever reads a report, and an organisation collecting evidence from twenty
 * machines needs to know which twenty.
 *
 * ── TWO FACTS, GRADED APART, BECAUSE THEY ARE NOT EQUALLY GOOD ──────────────
 *
 * ADR-0021 §1's rule with a machine as its subject:
 *
 *   **name**        `declared`. The operator wrote it in a file they govern. It
 *                   is useful, it is what a report should show, and anyone who
 *                   can write the vault can change it.
 *   **fingerprint** `derived`. Computed from platform, architecture, hostname
 *                   and memory. Not forgeable from inside CAIRN, and not a
 *                   secret either — it is an identifier, not a credential.
 *
 * Reporting them as one field would let a renamed node look like a different
 * machine, or two machines with the same declared name look like one. Both are
 * failures an aggregate cannot recover from afterwards, which is why the grading
 * is here rather than left to the reader.
 *
 * ── THE FILE IS CAIRN-AUTHORED, LIKE `owner.json` AND NOT LIKE `principal.json`
 *
 * `vaultOwner.js` records the reasoning and it applies unchanged: one file per
 * author. `principal.json` is what the OPERATOR declares and it refuses to carry
 * a username, because the username comes from the OS. This file is written by
 * CAIRN and is *about* a machine, so it is its own file rather than a section of
 * somebody else's.
 *
 * ── AND A DAMAGED FILE IS EVIDENCE ──────────────────────────────────────────
 *
 * `vaultOwner` rule 3, for the fourth time in this codebase: an unreadable
 * record is never overwritten and never degrades to a default. A node whose
 * identity file is corrupt is **unknown**, not unnamed — and those are different
 * facts that an aggregate must be able to tell apart.
 */

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { ATTRIBUTE_SOURCE } from './schemas.js';

const NODE_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'node.json');

/** How a read of the node record ended. */
export const NODE_STATE = Object.freeze({
    /** No record. Every node before D1, and every node nobody has named. */
    UNNAMED: 'UNNAMED',
    /** Read and understood. */
    NAMED: 'NAMED',
    /** A record exists and could not be read. Never overwritten, never assumed absent. */
    UNREADABLE: 'UNREADABLE',
});

/**
 * A node name is a label, not a path and not a sentence.
 *
 * The same rule `agentManifest.js` learned the hard way on 2026-09-04, applied in
 * advance: this value will be written into a signed manifest and read back by an
 * aggregator that may join on it, so a name containing a separator or a control
 * character is a problem waiting for a reader. Length is bounded because a
 * report has to render it.
 */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export function isValidNodeName(name) {
    return typeof name === 'string' && NAME_PATTERN.test(name) && !name.includes('..');
}

/**
 * The machine half. Derived, and deliberately the SAME computation the licence
 * node-lock uses — two fingerprints for one machine would be a second source of
 * truth for the one question this file exists to answer.
 */
export async function nodeFingerprint() {
    const { machineFingerprint } = await import('../licensing/licenseManager.js');
    return machineFingerprint();
}

/**
 * Read the node record. Never throws; every outcome is reportable.
 *
 * @param {object} [options]
 * @param {boolean} [options.withFingerprint] compute the derived half too. Off by
 *        default because it hashes host facts, and a caller that only wants to
 *        know whether a name exists should not pay for that.
 */
export async function readNodeIdentity({ withFingerprint = true } = {}) {
    const file = NODE_PATH();
    const fingerprint = withFingerprint ? await nodeFingerprint() : null;

    const base = {
        name: null,
        fingerprint,
        provenance: {
            // Stated even when absent, so a reader never has to infer the grade
            // of a field from whether it is populated.
            name: null,
            fingerprint: fingerprint ? ATTRIBUTE_SOURCE.OS : null,
        },
    };

    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch {
        return {
            ...base,
            state: NODE_STATE.UNNAMED,
            reason:
                'This node has no name. That is every node before v3 D1, and every node nobody has named — ' +
                'it is not an error, and an aggregate should show it as unnamed rather than inventing one.',
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return {
            ...base,
            state: NODE_STATE.UNREADABLE,
            reason: `This node's identity record is not valid JSON (${e.message}). It is left in place rather than replaced, and the node is UNKNOWN rather than unnamed — those are different facts.`,
        };
    }

    if (!isValidNodeName(parsed?.nodeName)) {
        return {
            ...base,
            state: NODE_STATE.UNREADABLE,
            reason: `This node's identity record names '${String(parsed?.nodeName).slice(0, 40)}', which is not a usable node name — letters, digits, space, dot, dash and underscore, up to 64 characters. It is left in place rather than replaced.`,
        };
    }

    return {
        state: NODE_STATE.NAMED,
        name: parsed.nodeName,
        fingerprint,
        provenance: {
            // The operator wrote it in a file they govern. Deliberate, traceable,
            // and not a check by anybody else — exactly what `vault` grades.
            name: ATTRIBUTE_SOURCE.VAULT,
            fingerprint: fingerprint ? ATTRIBUTE_SOURCE.OS : null,
        },
        // Carried through so a reader can see when the name was set without
        // trusting the filesystem's mtime, which a copy destroys.
        namedAt: typeof parsed.namedAt === 'string' ? parsed.namedAt : null,
        reason: null,
    };
}

/**
 * Name this node, once.
 *
 * Not idempotent in the way `adoptVault` is: renaming a node is a legitimate
 * operator act — machines get repurposed — so this overwrites a name that is
 * already there. What it will not do is overwrite a record it could not READ,
 * because that record is the only evidence of what happened to it.
 */
export async function nameNode(nodeName) {
    if (!isValidNodeName(nodeName)) {
        return {
            named: false,
            reason: `'${String(nodeName).slice(0, 40)}' is not a usable node name. Letters, digits, space, dot, dash and underscore, up to 64 characters — it goes into a signed manifest and is read back by an aggregator, so it is a label rather than free text.`,
        };
    }

    const existing = await readNodeIdentity({ withFingerprint: false });
    if (existing.state === NODE_STATE.UNREADABLE) {
        return {
            named: false,
            reason: `The existing identity record could not be read, and is not overwritten: ${existing.reason} Move or delete it deliberately if you mean to replace it.`,
        };
    }

    const record = {
        nodeVersion: 1,
        nodeName,
        namedAt: new Date().toISOString(),
        _note:
            'Written by CAIRN to name this node for evidence aggregation (v3 D1). The NAME is the operator’s ' +
            'declaration and anyone who can write this directory can change it; the fingerprint reported beside ' +
            'it is derived from the machine and is not stored here. This is ATTRIBUTION, not access control. ' +
            'See docs/D1-CONTROL-PLANE-PLAN.md.',
    };

    try {
        fs.mkdirSync(path.dirname(NODE_PATH()), { recursive: true });
        fs.writeFileSync(NODE_PATH(), JSON.stringify(record, null, 2), 'utf8');
    } catch (e) {
        return { named: false, reason: `Could not write the node identity record: ${e.message}` };
    }

    return {
        named: true,
        name: nodeName,
        previousName: existing.state === NODE_STATE.NAMED ? existing.name : null,
        reason: null,
    };
}

/**
 * The shape that goes into a signed evidence manifest.
 *
 * Deliberately small and deliberately explicit about absence: `name: null` on an
 * unnamed node rather than an omitted key, so a bundle from an unnamed node and a
 * bundle predating D1 are distinguishable from one another and from a bundle
 * whose name was stripped.
 */
export async function nodeIdentityForManifest() {
    const id = await readNodeIdentity();
    return {
        name: id.state === NODE_STATE.NAMED ? id.name : null,
        fingerprint: id.fingerprint,
        state: id.state,
        // The grade travels with the value. An aggregate that joined on a name
        // without knowing it was operator-declared would be presenting a
        // convention as an identity.
        nameBasis: id.provenance.name,
    };
}
