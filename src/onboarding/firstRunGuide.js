/**
 * src/onboarding/firstRunGuide.js
 * --------------------------------
 * The opening message, and the configuration it guides the operator through.
 *
 * WHAT WAS WRONG WITH THE OLD ONE
 * It was a hardcoded string that announced "All 7 Enterprise Pillars are online and
 * operational" before checking whether any of them were, and regardless of which
 * edition the licence actually granted. On an unlicensed Community install that is
 * simply false, and it is the worst possible sentence to open with: the first thing
 * the product ever says is a claim the operator can disprove. Everything cautious
 * and evidence-bound that follows then has to earn back trust the greeting spent.
 *
 * It also asked three personalisation questions and stopped. The two things that
 * genuinely change what CAIRN can do on day one — entering a licence and running the
 * first SOTA fleet assessment — were never mentioned, so a new operator had no way
 * of knowing they existed.
 *
 * WHAT THIS DOES INSTEAD
 * Reports measured state: the real edition, the pillars that actually have a model
 * assigned, and the configuration steps still outstanding. Then it offers to walk
 * through those steps conversationally, because an agent that can perform an action
 * should offer to perform it rather than describe where the settings screen is.
 *
 * Steps already satisfied are not mentioned again. A checklist that keeps asking for
 * something already done reads as not paying attention, and trains the operator to
 * skim past it — which is exactly when they will miss the item that mattered.
 *
 * No asterisks, no double hyphens. The output is passed through normaliseResponse so
 * the guarantee holds even if this file is later edited carelessly.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { normaliseResponse } from '../utils/responseStyle.js';
// Invitations are never written inline. Every phrase this file tells the operator
// to say comes from the scripted-command table, which is also what answers it — so
// an invitation cannot outlive its handler. `invitation()` throws on an unknown id,
// which turns a broken promise into a startup failure instead of a refusal the
// operator discovers by trusting the greeting.
import { invitation } from '../orchestrator/scriptedCommands.js';
import {
    assertScriptedCatalogue,
    gatherStarterContext,
    selectStarters,
    catalogueIds,
} from './starterPrompts.js';

const STATE_PATH = () => path.join(VAULT_DIR, 'onboarding_state.json');

export const STEP = {
    LICENCE: 'licence',
    SOTA: 'sota_assessment',
    PROFILE: 'operator_profile',
};

/*
 * ── A SUGGESTED PHRASE THAT REACHES A MODEL IS THE DEFECT ────────────────────
 *
 * "What can you do?" had been the first starter suggestion since this greeting
 * was written, with no handler behind it. On 2026-08-17 it returned: "I am CAIRN
 * Trust Fabric, and I am a large language model ... I am currently under
 * development ... I have been granted an OEM license." A wrong description of
 * what the product is, from the product's own opening question — made one click
 * away by the starter chips. (The OEM licence part was true; the machine holds
 * one. Nothing constrained which parts were grounded, which is the harder
 * problem.)
 *
 * The suggestions became context-derived in 2.2.3 — see src/onboarding/
 * starterPrompts.js — and this assertion moved with them rather than being
 * dropped, which is the outcome that mattered. It still runs at IMPORT, so a
 * phrase that stops matching its handler is a startup failure rather than a
 * fabrication a user discovers by trusting a chip, and it now also refuses a
 * phrase that is ASSEMBLED at request time while claiming to be checked.
 */
assertScriptedCatalogue();

/**
 * The suggestions this install is currently offering.
 *
 * ONE source, still: the greeting renders exactly this list and so does the chip
 * strip, so a chip whose label has drifted from the phrase the greeting names
 * remains impossible. What changed is that the list is now selected from a
 * catalogue against live context rather than being three constants.
 *
 * `remainingStarters()` records what it offered, because `markStarterUsed()`
 * refuses an id it does not recognise and a generated id would otherwise be
 * refused the moment it was clicked.
 */
export async function currentStarters() {
    const state = await loadOnboardingState();
    const ctx = await gatherStarterContext();
    return selectStarters(ctx, { used: state.startersUsed || {} });
}

/** Human-facing pillar descriptions. Kept here so the message has one source. */
const PILLARS = [
    ['CAIRN', 'Trust and security gate'],
    ['PATH', 'Workflow routing'],
    ['BEACON', 'Conversational interface'],
    ['COMPASS', 'Governance and audit'],
    ['ATLAS', 'Knowledge and memory'],
    ['FORGE', 'Autonomous coding'],
    ['CRUCIBLE', 'Sandboxed execution'],
];

export async function loadOnboardingState() {
    try {
        return JSON.parse(await fs.readFile(STATE_PATH(), 'utf8'));
    } catch {
        return { version: 1, completed: {}, lastPromptedAt: null, greetedAt: null };
    }
}

export async function saveOnboardingState(state) {
    await fs.mkdir(VAULT_DIR, { recursive: true });
    await fs.writeFile(STATE_PATH(), JSON.stringify(state, null, 2), 'utf8');
    return state;
}

/** Record a step as done so the operator is never asked for it twice. */
export async function markStepComplete(step, detail = null) {
    const state = await loadOnboardingState();
    state.completed[step] = { at: new Date().toISOString(), detail };
    return saveOnboardingState(state);
}

/**
 * Which starter prompts are still worth offering.
 *
 * A chip disappears once it has been USED, not once it has been seen — the
 * suggestion has served its purpose when the operator has actually run it, and
 * showing "Summarise what changed in my Downloads folder" to someone who ran it
 * last week is clutter offering nothing.
 */
export async function remainingStarters() {
    return currentStarters();
}

/**
 * Mark a starter as used, so it is not offered again.
 *
 * ── WHY THE ID IS CHECKED AGAINST THE CATALOGUE, NOT THE OFFER ──────────────
 * The check has to refuse an id the product does not have, because that is what
 * surfaces a client sending something the server never offered and what stops
 * this map accumulating keys for prompts that no longer exist. It must NOT be a
 * check against the three ids offered in this particular response: the strip is
 * re-rendered after every send, and a chip clicked from a slightly stale strip
 * is an ordinary race, not an attack. Refusing it would retire nothing and the
 * suggestion would come back on the next render.
 *
 * So the catalogue is the authority. Every id it can ever emit is known at
 * import; nothing generated escapes it.
 */
export async function markStarterUsed(id) {
    if (!catalogueIds().includes(id)) {
        throw new Error(`"${id}" is not a starter prompt.`);
    }
    const state = await loadOnboardingState();
    state.startersUsed = { ...(state.startersUsed || {}), [id]: new Date().toISOString() };
    return saveOnboardingState(state);
}

/**
 * Reset first-run guidance, so a re-run of guided setup starts genuinely fresh.
 *
 * Called from `/api/setup/complete`. Re-running the wizard means the operator
 * has reconfigured the fleet — possibly on new hardware, possibly with different
 * models — so the starter chips and the outstanding-step prompts should return.
 * Leaving them dismissed would give a freshly configured install the interface
 * of a long-used one, with no way to get the guidance back short of editing a
 * file in the vault.
 *
 * The licence step is unaffected in practice: `outstandingSteps()` tests the
 * live licence first, so a valid licence still suppresses that prompt regardless
 * of what this clears.
 */
export async function resetFirstRunGuidance() {
    const state = await loadOnboardingState();
    return saveOnboardingState({
        ...state,
        completed: {},
        startersUsed: {},
        greetedAt: null,
        lastPromptedAt: null,
        resetAt: new Date().toISOString(),
    });
}

/**
 * Measure what is actually true right now.
 *
 * Every field here is read from a real source — the licence file, the fleet config,
 * the assessor's own state. Nothing is inferred from the fact that setup finished,
 * because setup finishing is what the old greeting effectively assumed.
 */
export async function gatherConfigState() {
    const out = {
        edition: 'community',
        licenceValid: false,
        licenceReason: null,
        licensee: null,
        // ADR-free but the same rule as everywhere else here: a trial is a
        // different commercial fact from a purchase, and the surface an operator
        // reads must be able to say which.
        licenceTrial: false,
        licenceDaysRemaining: null,
        pillars: [],
        pillarsConfigured: 0,
        sotaLastRun: null,
        sotaDue: true,
        ownerName: null,
        cloudModel: null,
        cloudKeyPresent: false,
    };

    // Which cloud model is live, and is there a key at all. Stated in the greeting
    // because a hardcoded default silently expired once already and nothing in the
    // product ever mentioned which model it was using — the operator had no way to
    // notice until every reply started coming from a local model.
    try {
        const cfg = await import('../../config/index.js');
        out.cloudModel = cfg.CLOUD_MODEL || null;
        out.cloudKeyPresent = Boolean(cfg.CLOUD_API_KEY);
    } catch {}

    try {
        const { describeLicence } = await import('../licensing/licenseManager.js');
        const lic = await describeLicence();
        out.edition = lic.edition;
        out.licenceValid = Boolean(lic.valid);
        out.licenceReason = lic.reason || null;
        out.licensee = lic.licensee || null;
        out.licenceTrial = lic.trial === true;
        out.licenceDaysRemaining = lic.daysRemaining ?? null;
    } catch (e) {
        out.licenceReason = `Licence subsystem unavailable: ${e.message}`;
    }

    // Pillar readiness comes from the fleet config, not from an assumption that
    // "setup completed" means "models are assigned".
    let fleetCfg = {};
    try {
        fleetCfg = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'fleet_config.json'), 'utf8'));
    } catch {
        fleetCfg = {};
    }
    // ── ONE READING OF "WHAT IS THIS PILLAR SET TO" ─────────────────────────
    //
    // This read `fleetCfg[key].model` and NOTHING ELSE — never `overrides`.
    // Every other reader of this decision gives `overrides` precedence:
    // `resolveBacking`, `getBestModelForCapability`, and the Settings panel.
    //
    // So on 2026-09-02, asked "which model is currently assigned to the BEACON
    // pillar?", CAIRN answered **qwen3.8:latest** in a turn its own log records
    // as composed by **qwen3.5:122b on the DGX Spark**. Both in the same turn,
    // seconds apart:
    //
    //   [FLEET] beacon ran on DGX Spark ... qwen3.5:122b
    //   [TRUST] BEACON -> contract valid (model: qwen3.5:122b)
    //   answer:  "The model currently assigned to the BEACON pillar is qwen3.8:latest."
    //
    // That is the §76 defect exactly, and it is the most trust-destroying thing
    // this product can do: be confidently wrong about its OWN configuration. A
    // reader cannot tell that from a lie, and the layer they installed is the
    // thing that got it wrong.
    //
    // `pinnedModelFor` is imported rather than reimplemented, because two
    // readings of one decision is what produced this — a third would not be
    // safer for being newer.
    const { pinnedModelFor } = await import('../fleet/pinAudit.js');
    out.pillars = PILLARS.map(([name, role]) => {
        const key = name.toLowerCase();
        const model = pinnedModelFor(key, fleetCfg);
        return { name, role, model, ready: Boolean(model) };
    });
    out.pillarsConfigured = out.pillars.filter((p) => p.ready).length;

    try {
        const raw = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'fleet_assessor_state.json'), 'utf8'));
        if (raw.lastAssessedTimestamp) {
            out.sotaLastRun = new Date(raw.lastAssessedTimestamp).toISOString();
            out.sotaDue = Date.now() - raw.lastAssessedTimestamp >= 7 * 24 * 60 * 60 * 1000;
        }
    } catch {
        out.sotaLastRun = null;
        out.sotaDue = true;
    }

    try {
        const cfg = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'agent_config.json'), 'utf8'));
        out.ownerName = cfg.ownerName || null;
    } catch {}

    return out;
}

/**
 * Which configuration steps remain, in the order worth doing them.
 *
 * ── WHY THE LICENCE STEP IS LAST ────────────────────────────────────────────
 * It used to be first, and its own `why` text explains why that was the wrong
 * place: governance, the ledger, sandboxed execution and audit are never gated,
 * so nothing about CAIRN's behaviour is waiting on a licence. Leading with
 * "Activate a licence" told a Community operator, in the first thing they read,
 * that they were on a crippled build — which is both discouraging and untrue.
 *
 * The two steps that genuinely improve what CAIRN does for them come first. The
 * licence remains listed, because omitting it would be its own kind of dishonest
 * and a paying customer needs to find it.
 */
export async function outstandingSteps(config = null) {
    const c = config || (await gatherConfigState());
    const state = await loadOnboardingState();
    const steps = [];

    // The two that change what CAIRN can do for this operator, first.
    if (c.sotaDue && !state.completed[STEP.SOTA]) {
        steps.push({
            id: STEP.SOTA,
            title: c.sotaLastRun ? 'Re-run the SOTA fleet assessment' : 'Run the first SOTA fleet assessment',
            why: c.sotaLastRun
                ? `The last assessment was ${describeAge(c.sotaLastRun)}. Open-weight models move quickly, so the fleet chosen then may no longer be the best fit for this hardware.`
                : `Your fleet was matched to this hardware during setup, but has not yet been compared against what is currently available. The assessment reports measured figures, throughput and memory footprint, so any change is your decision rather than mine.`,
            action: `Say "${invitation('assessment')}" and I will start it and report what I find.`,
            short: `Say "${invitation('assessment')}".`,
        });
    }

    if (!state.completed[STEP.PROFILE]) {
        steps.push({
            id: STEP.PROFILE,
            title: 'Tell me how you work',
            why: `I route between local models and cloud reasoning. Knowing what you are trying to automate, and whether you would rather trade latency for precision, changes those decisions immediately rather than after I have guessed wrong a few times.`,
            action: 'Answer in a sentence or two whenever you like, or skip it.',
            short: 'Tell me what you are automating, whenever you like.',
        });
    }

    // Last, and deliberately. See the note above this function.
    if (!c.licenceValid && !state.completed[STEP.LICENCE]) {
        steps.push({
            id: STEP.LICENCE,
            title: 'Add a licence, if you bought one',
            why: `You are running the Community edition. Governance, the decision ledger, sandboxed execution and audit are all included and never gated, so nothing about CAIRN's safety behaviour changes without a licence. The GitHub connector, unlimited MCP servers, skills authoring and the inbound gateway are included too. What a licence adds is for an organisation: Team adds evidence export and signed policy distribution across your machines, with support; Enterprise adds priority support; Partner adds the right to run CAIRN for your clients.`,
            action: 'Upload your licence file here using the upload button below, and I will check it and tell you exactly what it grants before installing anything. You do not need to open the file or find its path.',
            short: 'Optional. CAIRN is free to use without one.',
        });
    }

    return steps;
}

function describeAge(iso) {
    const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
    if (days <= 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 14) return `${days} days ago`;
    return `${Math.floor(days / 7)} weeks ago`;
}

const EDITION_LABEL = {
    community: 'Community',
    developer: 'Developer',
    professional: 'Professional',
    team: 'Team',
    enterprise: 'Enterprise',
    partner: 'Partner',
    sovereign: 'Sovereign',
    oem: 'OEM',
};

/**
 * Build the opening message.
 *
 * Deliberately reports the pillar count as measured rather than asserting all seven
 * are "online and operational". A model being assigned to a pillar is a fact this
 * can check; the pillar being operational under load is not, and claiming it would
 * be the same overreach in a smaller sentence.
 */
export async function buildFirstRunMessage({ ownerName = null } = {}) {
    const config = await gatherConfigState();
    const steps = await outstandingSteps(config);
    const state = await loadOnboardingState();
    const starters = await currentStarters();

    const name = ownerName || config.ownerName || null;
    const hour = new Date().getHours();
    const period = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
    const greeting = name ? `Good ${period}, ${name}.` : `Good ${period}.`;

    const edition = EDITION_LABEL[config.edition] || config.edition;
    const lines = [];

    // ── RETURNING SESSION ────────────────────────────────────────────────────
    // The licence, the seven pillar assignments and the cloud model are worth
    // stating ONCE, when they are news. Repeating them every launch turns the
    // opening message into a wall the operator scrolls past, and anything that
    // genuinely needs attention gets scrolled past with it.
    //
    // So after the first greeting this reports only what is outstanding or has
    // changed. Everything else stays available on request via cairn_status.
    if (state.greetedAt) {
        lines.push(`${greeting}`);
        if (steps.length) {
            lines.push('');
            lines.push(
                steps.length === 1
                    ? 'One thing is still outstanding:'
                    : `${capitaliseCount(steps.length)} things are still outstanding:`,
            );
            // One line each. The full reasoning was given on the first greeting;
            // repeating it turns a reminder back into the wall it replaced.
            steps.forEach((s, i) => {
                lines.push(`${i + 1}. ${s.title} — ${s.short || s.action}`);
            });
            lines.push('');
            lines.push(
                `Or just ask me for something. Say "${invitation('status')}" any time for the full picture.`,
            );
        } else {
            lines.push('');
            lines.push(
                `Everything is configured. Ask me for something, or say "${invitation('status')}" for the full picture.`,
            );
        }
        return normaliseResponse(lines.join('\n'));
    }

    // ── FIRST GREETING ───────────────────────────────────────────────────────
    //
    // ── REWRITTEN 2026-08-16, FOR SOMEONE WHO HAS NEVER SEEN THIS ────────────
    // It used to open with the licence edition, then "Pillars with a model
    // assigned: 5 of 7" followed by seven invented proper nouns — CAIRN, PATH,
    // BEACON, COMPASS, ATLAS, FORGE, CRUCIBLE — and then cloud routing detail.
    //
    // Every line of that was true and well-sourced, and it was an ADMINISTRATOR'S
    // REPORT rather than an introduction. A stranger meeting it has to learn a
    // vocabulary before they can form the thought "what do I type". The
    // configuration facts still matter and are still here; they are just no
    // longer the first thing, because on first run they answer a question nobody
    // has asked yet.
    //
    // The order is now: what this is, what to try, what to know, then what is
    // outstanding.
    lines.push(`${greeting} This is CAIRN — an AI assistant that runs on your own machine.`);
    lines.push('');
    lines.push(
        'You can ask me to look things up, write and run scripts, or automate something on this computer. I check my own work before I report it, and I show you what I did.',
    );

    // ── SOMETHING TO TRY ────────────────────────────────────────────────────
    // Concrete and typeable. "Ask me for something" is not an instruction a new
    // user can act on; three examples are.
    lines.push('');
    lines.push('If you are not sure where to start, try one of these:');
    lines.push('');
    // The same call the chip strip makes, so the greeting and the chips cannot
    // say different things — the rule that has governed this list since the
    // chips were added, now that the list is chosen rather than fixed.
    for (const s of starters) lines.push(`  ${s.text}`);
    lines.push('');
    lines.push(
        'Type / to see the commands I answer directly — /help lists them all, /status tells you how I am set up, and /privacy tells you exactly what leaves this machine.',
    );

    // ── THE TWO THINGS WORTH KNOWING UP FRONT ───────────────────────────────
    lines.push('');
    lines.push('Two things worth knowing before you start:');
    lines.push('');
    lines.push(
        '  I ask before I act. Anything that changes a file, runs a command or reaches the internet stops and waits for you the first time.',
    );
    if (config.cloudKeyPresent && config.cloudModel) {
        lines.push(
            `  Work runs locally; deciding what to do does not. To choose which tool to use I send your message to ${config.cloudModel}. Everything else — running code, checking it, and the audit record — stays on this machine. Say /privacy for the detail.`,
        );
    } else {
        lines.push(
            '  Nothing leaves this machine. No cloud service is configured, so every part of this runs on models installed here.',
        );
    }

    // ── HOW IT IS SET UP ────────────────────────────────────────────────────
    // Kept, because it is true and useful — moved below the introduction, and
    // the pillar names are explained rather than listed. A reader who does not
    // care can stop before this; a reader who does now has the context to read
    // it.
    const ready = config.pillars.filter((p) => p.ready);
    const notReady = config.pillars.filter((p) => !p.ready);
    lines.push('');
    lines.push('How I am set up');
    lines.push('');
    // Pluralised properly. The first draft read "7 of 7 of those jobs has a model
    // chosen for it", which is the kind of seam that makes generated text read as
    // generated — and this is the first paragraph a stranger reads.
    lines.push(
        'I use several local models rather than one, each doing the job it is best at — routing, conversation, writing code, checking that code, and remembering things.',
    );
    lines.push(
        notReady.length === 0
            ? `All ${config.pillars.length} of those jobs have a model chosen for them.`
            : `${ready.length} of ${config.pillars.length} have a model chosen; ${notReady.length === 1 ? 'the other does' : `the other ${notReady.length} do`} not.`,
    );
    if (notReady.length) {
        lines.push('Those fall back to a general-purpose model, which works but is not tuned for the task.');
    }
    lines.push('Model Fleet in the sidebar shows all of it.');
    if (config.licenceValid) {
        lines.push(
            `Licence: ${edition}${config.licensee ? `, issued to ${config.licensee}` : ''}. All entitlements for this edition are active.`,
        );
    } else {
        lines.push(
            `Licence: ${edition}. Governance, the decision ledger, sandboxed execution and audit are never gated and are fully available. A licence adds enterprise connectors, unlimited MCP servers and metrics export.`,
        );
    }

    // The half-configured cloud case is the one that fails silently, so it keeps
    // its own line. The other two are covered above, where they belong — under
    // what the operator needs to know rather than under configuration.
    if (config.cloudKeyPresent && !config.cloudModel) {
        lines.push(
            'A cloud key is configured but no model is set, so routing runs on local models until you pick one under Settings, Cloud.',
        );
    }

    if (steps.length) {
        lines.push('');
        lines.push(
            steps.length === 1
                ? 'One thing is worth setting up when you have a moment, and I can do it from here:'
                : `${capitaliseCount(steps.length)} things are worth setting up when you have a moment, and I can do them from here:`,
        );
        steps.forEach((s, i) => {
            lines.push('');
            lines.push(`${i + 1}. ${s.title}`);
            lines.push(`   ${s.why}`);
            lines.push(`   ${s.action}`);
        });
        lines.push('');
        lines.push(
            'None of it is urgent. Tell me to set everything up and I will work through it in order, checking with you before anything changes — or ignore all of it and just ask me for something.',
        );
    }

    // Enforced rather than trusted: strips emphasis markers and filler even if the
    // text above is later edited to reintroduce them.
    return normaliseResponse(lines.join('\n'));
}

function capitaliseCount(n) {
    return ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six'][n] || String(n);
}

/** Marks the greeting as delivered so it is not repeated every reconnect. */
export async function markGreeted() {
    const state = await loadOnboardingState();
    state.greetedAt = new Date().toISOString();
    return saveOnboardingState(state);
}
