#!/usr/bin/env node
/**
 * scripts/enforcement/first-run-cost.mjs
 * ---------------------------------------
 * What CAIRN asks of somebody before it can do anything.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * `docs/USABILITY-PLAN.md` T3. T1 walked a clean machine and could only
 * *describe* what it found. A description cannot be compared: it does not say
 * whether a change made the first hour better or worse, and "it feels simpler"
 * is not an argument anyone can check.
 *
 * So this counts, from the product's own artefacts, on a throwaway vault.
 *
 * ── WHAT IT REFUSES TO DO ───────────────────────────────────────────────────
 *
 * **It does not produce a score.** The plan names that as the thing that would
 * make this item wrong: a usability percentage on a trust product is the same
 * defect as a compliance percentage, and one number would invite exactly the
 * reading the register forbids. Every figure here means one thing and is
 * reported on its own.
 *
 * **It does not measure whether anyone likes CAIRN.** Nobody outside this
 * project has used it. Satisfaction needs people; these are costs, which are
 * countable without them.
 *
 * **It is not a gate that fails on growth.** A new capability may honestly add
 * a step. The baseline moves deliberately, the way `orphan-exports` moves — a
 * check that punishes honest work gets switched off, and an ignored check
 * enforces nothing.
 *
 * Exit 0 measured · 1 differs from the baseline · 2 UNCHECKED (could not look).
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASELINE = path.join(ROOT, 'scripts/enforcement/first-run-cost.baseline.json');
const UNCHECKED = 2;

function unchecked(why, ...detail) {
    console.error(`\n  UNCHECKED  ${why}\n`);
    for (const d of detail) console.error(`             ${d}`);
    console.error('');
    process.exit(UNCHECKED);
}

/**
 * The setup wizard's screens, read from the page rather than restated here.
 *
 * A second copy of the list would drift from the one the user sees, which is the
 * defect this project has hit in the fleet table, the formatter globs and the
 * status sections.
 */
export function setupScreens(html) {
    const m = /const STEPS = \[([\s\S]*?)\]/.exec(html);
    if (!m) return null;
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

/** Fields a person must type into before setup can proceed. */
export function setupInputs(html) {
    return (html.match(/<input[^>]*type="(?:text|password|number)"/g) || []).length;
}

/**
 * Measure against a vault that has never been used.
 *
 * A throwaway vault is the point: these are FIRST-run costs, and measuring
 * against a configured machine would report a number nobody new will ever see.
 */
async function measure() {
    const vault = path.join(os.tmpdir(), `cairn-first-run-${randomUUID().slice(0, 8)}`);
    await fs.mkdir(vault, { recursive: true });
    process.env.CAIRN_VAULT_DIR = vault;

    const counts = {};

    const { gatherConfigState, outstandingSteps } = await import('../../src/onboarding/firstRunGuide.js');
    const config = await gatherConfigState();

    // What the product itself says is left to do.
    counts.outstandingSteps = (await outstandingSteps(config)).length;

    // Pillars with no model on a fresh vault. This is **always all of them** —
    // a vault that has never been used carries no assignments until the fleet
    // assessment runs, whatever the machine has installed. Recorded because it
    // is the first-run cost that decides whether CAIRN can answer anything at
    // all, and compared because it is a fact about the PRODUCT rather than the
    // machine: if a future change gave a fresh vault a working default, this
    // number would move and should.
    counts.pillarsWithoutModel = config.pillars.filter((p) => !p.ready).length;
    counts.pillarsTotal = config.pillars.length;

    // Prerequisites this machine is missing. Depends on the machine, and is
    // reported for that reason: it is the cost a given operator actually pays.
    const { checkPrerequisites } = await import('../../src/hardware/system.js');
    const prereq = await checkPrerequisites();
    counts.prerequisitesMissing = Object.values(prereq).filter((p) => p?.status === 'MISSING').length;
    counts.prerequisitesChecked = Object.keys(prereq).length;

    // The wizard, read from the page.
    const setup = await fs.readFile(path.join(ROOT, 'public', 'setup.html'), 'utf8');
    const screens = setupScreens(setup);
    if (!screens) unchecked('The setup wizard step list could not be read from public/setup.html.');
    counts.setupScreens = screens.length;
    counts.setupInputs = setupInputs(setup);

    // The documented path, counted from the document a reader follows.
    const walkthrough = await fs.readFile(
        path.join(ROOT, 'docs', 'user', 'ENTERPRISE_INSTALLATION_WALKTHROUGH.md'),
        'utf8',
    );
    counts.documentedSections = (walkthrough.match(/^## /gm) || []).length;

    await fs.rm(vault, { recursive: true, force: true }).catch(() => {});
    return { counts, screens };
}

const LABELS = {
    outstandingSteps: 'things CAIRN says are left to do, on a fresh vault',
    pillarsWithoutModel: 'pillars with no model on a fresh vault',
    pillarsTotal: 'pillars in total',
    prerequisitesMissing: 'prerequisites missing on THIS machine',
    prerequisitesChecked: 'prerequisites checked for',
    setupScreens: 'screens in the setup wizard',
    setupInputs: 'fields a person must type into',
    documentedSections: 'sections in the installation walkthrough',
};

/**
 * Figures that depend on the machine rather than on the product.
 *
 * Only one qualifies. `pillarsWithoutModel` looked machine-dependent and is not:
 * a fresh vault has no assignments regardless of what is installed, so it is a
 * fact about CAIRN and is compared like the rest. Excluding it would have hidden
 * the very change worth noticing — a future default that gave a new vault a
 * working pillar.
 */
const MACHINE_DEPENDENT = new Set(['prerequisitesMissing']);

async function main() {
    const write = process.argv.includes('--write-baseline');
    const { counts, screens } = await measure();

    console.log('\n  First-run cost — measured against a vault that has never been used\n');
    for (const [k, v] of Object.entries(counts)) {
        const note = MACHINE_DEPENDENT.has(k) ? '  (varies by machine)' : '';
        console.log(`    ${String(v).padStart(3)}  ${LABELS[k] || k}${note}`);
    }
    console.log(`\n    setup wizard: ${screens.join(' → ')}\n`);

    if (write) {
        await fs.writeFile(BASELINE, JSON.stringify(counts, null, 4) + '\n', 'utf8');
        console.log(`  Baseline written to ${path.relative(ROOT, BASELINE)}\n`);
        return;
    }

    let baseline;
    try {
        baseline = JSON.parse(await fs.readFile(BASELINE, 'utf8'));
    } catch {
        console.log('  No baseline recorded. Run with --write-baseline to record this measurement.\n');
        return;
    }

    // Machine-dependent figures are reported and NOT compared. A developer
    // machine with Docker and a runtime installed would otherwise show a
    // "better" first run than a customer's, and the number would be measuring
    // the measurer.
    const moved = [];
    for (const [k, v] of Object.entries(counts)) {
        if (MACHINE_DEPENDENT.has(k)) continue;
        if (baseline[k] === undefined) moved.push(`${k}: new, now ${v}`);
        else if (baseline[k] !== v) moved.push(`${k}: ${baseline[k]} → ${v}`);
    }

    if (moved.length === 0) {
        console.log('  Unchanged from the baseline.\n');
        return;
    }

    console.error('  CHANGED from the baseline:\n');
    for (const m of moved) console.error(`    ${m}`);
    console.error(
        '\n  This is not automatically wrong: a new capability may honestly add a step.\n' +
            '  Decide whether the cost is worth it, then re-record with --write-baseline.\n',
    );
    process.exitCode = 1;
}

if (process.argv[1] && path.basename(process.argv[1]) === 'first-run-cost.mjs') {
    main().catch((e) => {
        console.error(`first-run-cost failed: ${e.message}`);
        process.exit(UNCHECKED);
    });
}
