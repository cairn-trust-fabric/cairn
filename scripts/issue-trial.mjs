#!/usr/bin/env node
/**
 * scripts/issue-trial.mjs
 * -----------------------
 * Mint an evaluation licence to hand to somebody assessing CAIRN.
 *
 * ── WHY THIS EXISTS, AND WHY IT IS A SCRIPT AND NOT AN ENDPOINT ─────────────
 *
 * `issueTrialLicense` has been in `licenseManager.js` since before v3 and **had
 * no caller anywhere** — §82's shape, in the one place with a direct commercial
 * cost: the two surfaces most likely to convince an evaluator, the inbound MCP
 * gateway and the auditor-ready evidence bundle, are exactly the two the free
 * edition withholds. An evaluator could see the gate and the ledger and not the
 * things that sell them.
 *
 * It is a script the PUBLISHER runs, not a self-service endpoint, and that is not
 * laziness. Issuing requires the issuer private key. A server that could mint a
 * licence on request is a server holding a signing key on a reachable port, and
 * the whole licensing design — offline, signed, verifiable — exists to avoid
 * that. The operator mints; the evaluator activates with `activate_licence`.
 *
 * ── IT REFUSES RATHER THAN IMPROVISING ──────────────────────────────────────
 *
 * No key, no licence. `assertIssuerAllowed` already refuses to sign in a
 * packaged build, and this adds nothing that could route around it.
 *
 *   node scripts/issue-trial.mjs --licensee "Acme Ltd"
 *   node scripts/issue-trial.mjs --licensee "Acme Ltd" --days 14 --out ./acme.json
 *   node scripts/issue-trial.mjs --licensee "Acme Ltd" --node-lock <fingerprint>
 */

import fs from 'fs/promises';
import path from 'path';
import {
    issueTrialLicense,
    inspectLicence,
    saveMintedCustomerLicense,
    CUSTOMER_LICENSE_OUTPUT_DIR,
    EDITION,
    FEATURES,
} from '../src/licensing/licenseManager.js';

function parseArgs(argv) {
    // Enterprise by default: a trial that withholds the evidence bundle asks an
    // evaluator to imagine half of what they came to see. See issueTrialLicense.
    const out = { licensee: null, days: 30, edition: EDITION.ENTERPRISE, nodeLock: null, out: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--licensee') out.licensee = argv[++i];
        else if (a === '--days') out.days = Number(argv[++i]);
        else if (a === '--edition') out.edition = String(argv[++i] || '').toLowerCase();
        else if (a === '--node-lock') out.nodeLock = argv[++i];
        else if (a === '--out') out.out = argv[++i];
    }
    return out;
}

const opts = parseArgs(process.argv.slice(2));

if (!opts.licensee) {
    console.error(
        'Usage: issue-trial --licensee "Their Name" [--days 30] [--edition professional]\n' +
            '                  [--node-lock <fingerprint>] [--out ./licence.json]\n\n' +
            'Mints a signed evaluation licence. Requires the issuer private key, which\n' +
            'lives with the publisher and never on a customer machine.',
    );
    process.exit(2);
}

if (!Number.isFinite(opts.days) || opts.days <= 0 || opts.days > 365) {
    // A trial with no end is not a trial, and one measured in years is a gift
    // nobody decided to give. The bound is here rather than in the mint so that
    // the refusal names the number that was typed.
    console.error(
        `--days must be between 1 and 365. Got: ${process.argv[process.argv.indexOf('--days') + 1]}`,
    );
    process.exit(2);
}

let licence;
try {
    licence = issueTrialLicense(
        { days: opts.days, licensee: opts.licensee, edition: opts.edition, nodeLock: opts.nodeLock },
        await readIssuerKey(),
    );
} catch (e) {
    console.error(`Could not issue: ${e.message}`);
    process.exit(1);
}

// Verified before it is handed over, with the public half. A licence that does
// not verify on the machine that made it will not verify on theirs either, and
// finding that out here costs nothing.
const check = await inspectLicence(JSON.stringify(licence));
if (!check.signatureVerified) {
    console.error(
        `The licence was signed and does NOT verify against config/licence-public.pem ` +
            `(${check.reason || 'no reason given'}). The issuer keypair and the shipped public key ` +
            `disagree — nothing has been written.`,
    );
    process.exit(1);
}

// ── WHERE A MINTED LICENCE GOES IS ALREADY DECIDED ──────────────────────────
//
// `saveMintedCustomerLicense` is the existing convention: the customer licence
// directory, with a fallback to the vault when that drive is not mounted, and a
// filename derived from the licensee. The first version of this script wrote to
// the working directory instead — a second place licences land, differing from
// the first in name and location.
//
// That is the two-routes-drift defect this codebase has hit in the fleet table,
// in `detectLanguage`, in the model advisor, in the version string and in the
// ledger actor. Reusing the existing writer means a trial is filed exactly where
// every other minted licence is, and the fallback comes for free.
const saved = await saveMintedCustomerLicense(
    licence,
    opts.out ? { outDir: path.dirname(opts.out), filename: path.basename(opts.out) } : {},
);
const target = saved.path;

const granted = [...(FEATURES[opts.edition] || [])].sort();

console.log(
    `\nEvaluation licence written to:\n  ${target}\n\n` +
        `  Licensee   ${opts.licensee}\n` +
        `  Edition    ${opts.edition}\n` +
        `  Expires    ${licence.expiresAt}  (${opts.days} days)\n` +
        `  Node lock  ${opts.nodeLock || 'none — it will run on any machine'}\n` +
        `  Entitles   ${granted.join(', ')}\n\n` +
        `Send them the FILE. They install it with the activate_licence tool, or by\n` +
        `copying it to their vault as licence.json.\n\n` +
        `WHAT HAPPENS WHEN IT EXPIRES, so nobody is surprised: CAIRN drops to\n` +
        `Community at the moment of expiry — re-checked on every read, not once at\n` +
        `startup — and says so by name. Nothing recorded is lost. The governance\n` +
        `gate, the hash-chained ledger, the policy engine and the audit trail are in\n` +
        `every edition, including the free one. What stops is the packaging and the\n` +
        `reach: the auditor-ready evidence bundle, and routing external agent\n` +
        `runtimes through the gate.\n`,
);

/**
 * The issuer private key, from where the publisher keeps it.
 *
 * Read here rather than accepted as an argument: a key path on a command line
 * ends up in a shell history, and a key VALUE on one ends up in the process
 * table where every other user on the machine can read it.
 */
async function readIssuerKey() {
    const { getKeyStatus } = await import('../src/licensing/licenseManager.js');
    const status = await getKeyStatus();
    if (!status.hasPrivateKey) {
        throw new Error(
            `No issuer private key at ${status.privateKeyPath}. Generate one with the licensing ` +
                `surface, or restore it from wherever it is kept. It is the publisher's, and it ` +
                `must never be on a customer machine.`,
        );
    }
    return fs.readFile(status.privateKeyPath, 'utf8');
}
