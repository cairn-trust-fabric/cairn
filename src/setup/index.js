/**
 * src/setup/index.js
 *
 * Intelligent Onboarding Wizard — Cairn
 *
 * Runs on first boot (before the server starts) to configure:
 *   1. Agent name & owner name
 *   2. Gemini API key
 *   3. Hardware profile
 *   4. AI model fleet (negotiated with Gemini, pulled via Ollama)
 *
 * Saves to vault/agent_config.json and vault/fleet_config.json.
 * Subsequent boots skip the wizard if both files are present.
 */

import fs from 'fs/promises';
import path from 'path';
import { input, select } from '@inquirer/prompts';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import {
    ROOT_DIR,
    VAULT_DIR,
    OLLAMA_URL,
    setAgentName,
    setOwnerName,
    DEFAULT_CLOUD_MODEL,
} from '../../config/index.js';
import { getHardwareProfile } from '../hardware/index.js';
import { recommendFleet, PILLARS, ROLE_REQUIREMENTS } from '../fleet/modelAdvisor.js';
import { LIBRARY_SOURCE } from '../fleet/modelLibrary.js';
// One implementation of "is this the same model, newer", shared with
// src/fleet/harness.js's fallback matrix — see getStaticFallbackFleet below.
import { parseModelTag, compareVersions } from '../fleet/supersession.js';

const execAsync = promisify(exec);

const CONFIG_PATH = path.join(VAULT_DIR, 'agent_config.json');
const FLEET_PATH = path.join(VAULT_DIR, 'fleet_config.json');
const ENV_PATH = path.join(VAULT_DIR, '.env');

/**
 * Checks if the agent has already been configured.
 * Returns the agent config if complete, null otherwise.
 */
export async function isConfigured() {
    try {
        const [configRaw] = await Promise.all([
            fs.readFile(CONFIG_PATH, 'utf8'),
            fs.access(FLEET_PATH), // throws if missing
        ]);
        const config = JSON.parse(configRaw);
        if (config.agentName && config.ownerName) {
            setAgentName(config.agentName);
            setOwnerName(config.ownerName);
            return config;
        }
    } catch {
        // Not configured
    }
    return null;
}

/**
 * Main entry point. Runs the full onboarding wizard.
 * Returns the agent name when complete.
 */
export async function runSetupWizard() {
    // Ensure vault directory exists
    await fs.mkdir(VAULT_DIR, { recursive: true });

    console.clear();
    console.log('\x1b[35m================================================\x1b[0m');
    console.log('\x1b[35m AUTONOMOUS AGENT HUB -- FIRST RUN SETUP      \x1b[0m');
    console.log('\x1b[35m================================================\x1b[0m');
    console.log("\nWelcome! Let's get your agent configured.\n");

    // ── Phase 1: Identity ────────────────────────────────────────
    const agentName = await input({
        message: 'What would you like to name your AI Agent?',
        default: 'ARGUS',
        validate: (val) => (val.trim().length > 0 ? true : 'Agent name cannot be empty.'),
    });

    const ownerName = await input({
        message: 'What is your name? (Used to personalise your memory vault)',
        default: 'User',
        validate: (val) => (val.trim().length > 0 ? true : 'Owner name cannot be empty.'),
    });

    setAgentName(agentName.trim());
    setOwnerName(ownerName.trim());

    // ── Phase 2: Gemini API Key ──────────────────────────────────
    let geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey || geminiKey.trim() === '') {
        console.log(
            `\n\x1b[33m[NOTICE]\x1b[0m ${agentName} requires a Google Gemini API Key to orchestrate your local models.`,
        );
        console.log(' Get a free key at: \x1b[36mhttps://aistudio.google.com/app/apikey\x1b[0m\n');

        const openBrowser = await input({
            message: 'Open Google AI Studio now to get your key? (Y/N)',
            default: 'Y',
        });
        if (openBrowser.trim().toUpperCase().startsWith('Y')) {
            exec('start https://aistudio.google.com/app/apikey');
            console.log('\x1b[2m(Browser opened — paste your key below when ready)\x1b[0m\n');
        }

        geminiKey = await input({
            message: 'Paste your Gemini API Key (leave blank for Offline/Local-Only mode):',
            default: '',
        });

        // ── THE KEY GOES TO THE ENCRYPTED STORE, NOT TO vault/.env ──────────
        // This wrote `GEMINI_API_KEY=<value>` straight into vault/.env in
        // cleartext, bypassing `secretStore.js` entirely — the single most
        // valuable credential in the product, written by the one path that runs
        // before anything else on a fresh source install.
        //
        // `/api/system/set-api-key` in src/api/server.js already does this
        // correctly and has since H-3. This is the copy that was missed, and it
        // survived because it is the CLI wizard: reachable only from
        // `bootstrap.js` (`npm start`), which is NOT in electron-builder's `files`
        // list, so an installed CAIRN never runs it. Not a shipped exposure —
        // which is exactly why nobody found it — but it is what a developer or an
        // evaluator running from source hits, and it was one import away from
        // being shipped.
        //
        // Both names are written for the same reason the API route writes both:
        // `CLOUD_API_KEY` is what config/index.js reads, `GEMINI_API_KEY` is what
        // the older call sites read, and a wizard that sets only one leaves the
        // product half-configured.
        const trimmedKey = geminiKey.trim();
        if (trimmedKey) {
            const { setSecret } = await import('../security/secretStore.js');
            await setSecret('GEMINI_API_KEY', trimmedKey);
            await setSecret('CLOUD_API_KEY', trimmedKey);
        }

        // Strip any prior plaintext copy rather than leaving it beside the
        // encrypted one. A migration that encrypts a copy while the original stays
        // readable has improved nothing — secretStore.js's own rule.
        let envContent = '';
        try {
            envContent = await fs.readFile(ENV_PATH, 'utf8');
        } catch {
            /* no .env yet */
        }
        const stripped = envContent
            .split('\n')
            .filter((l) => !l.startsWith('GEMINI_API_KEY=') && !l.startsWith('CLOUD_API_KEY='))
            .join('\n')
            .trim();
        await fs.writeFile(ENV_PATH, stripped ? `${stripped}\n` : '', 'utf8');

        process.env.GEMINI_API_KEY = trimmedKey;
        process.env.CLOUD_API_KEY = trimmedKey;
    }

    // ── Phase 3: Docker & SearXNG Check ──────────────────────────
    console.log('\n\x1b[36m[Optional — Web Search Capabilities]\x1b[0m Checking Docker...');
    let hasDocker = false;
    try {
        await execAsync('docker --version');
        hasDocker = true;
        console.log(`  [+] Docker detected. ${agentName} will auto-launch SearXNG for web search.`);
    } catch {
        console.log(`\n\x1b[33m[NOTICE]\x1b[0m Docker Desktop was not detected.`);
        console.log(` Docker is strongly recommended so ${agentName} can securely search the live web.`);
        console.log(`         (Note: Docker Desktop DOES NOT require you to sign in to work with Cairn).`);
        console.log(` Download at: \x1b[36mhttps://www.docker.com/products/docker-desktop/\x1b[0m\n`);

        const openDockerBrowser = await input({
            message: 'Open Docker download page now? (Y/N)',
            default: 'N',
        });
        if (openDockerBrowser.trim().toUpperCase().startsWith('Y')) {
            exec('start https://www.docker.com/products/docker-desktop/');
            console.log(
                '\x1b[2m(Browser opened. You can install it later and restart Cairn to enable search)\x1b[0m\n',
            );
        }
    }

    // ── Phase 4: Hardware Profiling ──────────────────────────────
    console.log('\n\x1b[36m[1/3 — Hardware Profiling]\x1b[0m Scanning system resources...');
    const profile = await getHardwareProfile();
    console.log(`  [+] CPU  : ${profile.cpuBrand || 'not established'}`);
    console.log(`  [+] RAM  : ${profile.ramGB} GB`);
    console.log(`  [+] VRAM : ${profile.vramGB} GB`);
    console.log(
        `  [+] Tier : ${profile.tier} (${profile.tier === 'A' ? 'High-End' : profile.tier === 'B' ? 'Mid-Range' : 'Entry-Level'})`,
    );

    // ── Phase 5: Ollama Model Scan ───────────────────────────────
    console.log('\n\x1b[36m[2/3 — Scanning Local Assets]\x1b[0m Checking Ollama...');
    let installedModels = [];
    try {
        const res = await fetch(`${OLLAMA_URL}/api/tags`);
        if (res.ok) {
            const data = await res.json();
            installedModels = data.models.map((m) => m.name);
        }
    } catch {
        console.log('\x1b[31m  [!] Cannot connect to Ollama. Ensure Ollama is running before setup.\x1b[0m');
        console.log(' Download Ollama at: \x1b[36mhttps://ollama.com/download\x1b[0m\n');
    }

    if (installedModels.length > 0) {
        console.log(`  [+] Found models: ${installedModels.join(', ')}`);
    } else {
        console.log('  [-] No models installed yet - they will be downloaded after fleet selection.');
    }

    // ── Phase 6: Goal Selection ──────────────────────────────────
    const goalPreset = await select({
        message: `\nWhat is your primary goal for ${agentName}?`,
        choices: [
            { name: '[1] Heavy Coding & Autonomous Scripting', value: 'Coding & Scripts' },
            { name: '[2] Complex Reasoning & Deep Research', value: 'Research & Reasoning' },
            { name: '[3] Fast General Assistance', value: 'Fast General Chat' },
            { name: '[4] The Ultimate All-Rounder', value: 'All-Rounder' },
            { name: '[5] Custom (Type your own goal)', value: 'custom' },
        ],
    });

    let userGoal = goalPreset;
    if (goalPreset === 'custom') {
        userGoal = await input({ message: `Describe what you want to use ${agentName} for:` });
    }

    // ── Phase 6: Gemini Fleet Negotiation ───────────────────────
    console.log(
        '\n\x1b[36m[3/3 — Fleet Negotiation]\x1b[0m Consulting Gemini for the optimal model fleet...\n',
    );

    // ── ONE RESOLVER, NOT A SECOND IMPLEMENTATION ───────────────────────────
    // This file used to answer "which models should this machine run" itself,
    // with its own Gemini prompt, its own VRAM rule and its own static fallback,
    // while harness.js answered the same question for the Settings panel. The
    // provenance fix of 2026-08-12 landed on harness.js only, so first run — the
    // path an operator hits before they have any reason to trust the product —
    // kept the older behaviour. Two implementations of one decision is §11's
    // fleet-panel defect and §4's detectLanguage defect.
    //
    // The registry is asked first and the cloud is demoted to a LEAD: it may
    // reorder models the registry lists and can no longer introduce one it does
    // not, because a name beside an auto-provisioning pull is a promise this
    // function is about to try to keep.
    let finalFleet = await resolveFleetViaRegistry(profile, installedModels, userGoal, agentName);

    if (!finalFleet) {
        console.log(
            '\x1b[33m  [!] Falling back to the built-in compatibility list. It is matched to this\x1b[0m',
        );
        console.log('\x1b[33m      machine memory, and it is not a current recommendation.\x1b[0m');
        finalFleet = getStaticFallbackFleet(profile, installedModels);
        displayFleet(finalFleet, installedModels);
    }

    // ── Phase 7: Save Config & Auto-Provision ───────────────────
    const agentConfig = { agentName: agentName.trim(), ownerName: ownerName.trim() };
    await fs.writeFile(CONFIG_PATH, JSON.stringify(agentConfig, null, 2), 'utf8');

    const fleetConfigObj = {};
    const modelsToPull = [];
    finalFleet.forEach((f) => {
        fleetConfigObj[f.role] = f.model;
        if (!installedModels.includes(f.model)) {
            modelsToPull.push(f.model);
        }
    });
    await fs.writeFile(FLEET_PATH, JSON.stringify(fleetConfigObj, null, 2), 'utf8');

    if (modelsToPull.length > 0) {
        console.log(
            `\n\x1b[36m[Auto-Provisioning]\x1b[0m Downloading ${modelsToPull.length} model(s) via Ollama. This may take a while...\n`,
        );
        for (const model of modelsToPull) {
            console.log(`  >> Pulling ${model}...`);
            await pullModel(model);
        }
        console.log('\n\x1b[32m[Downloads Complete]\x1b[0m All fleet models installed!\n');
    } else {
        console.log('\n\x1b[32m[All Set]\x1b[0m All required models are already installed.\n');
    }

    console.log('\x1b[35m================================================\x1b[0m');
    console.log(`\x1b[35m   ${agentName} is ready. Starting up...\x1b[0m`);
    console.log('\x1b[35m================================================\x1b[0m\n');

    return agentName.trim();
}

// ─────────────────────────────────────────────────────────────
// FLEET NEGOTIATION
// ─────────────────────────────────────────────────────────────

/**
 * Ask the registry what this machine can run, optionally ordered by a cloud lead.
 *
 * Returns the same `[{role, model, reason}]` shape the rest of this file
 * expects, or null when the registry could not be reached — null rather than a
 * partial list, so the caller falls back deliberately instead of provisioning
 * half a fleet.
 */
async function resolveFleetViaRegistry(profile, installedModels, userGoal, agentName) {
    const host = {
        platformTags: profile.platformTags || [],
        headroomGB: profile.effectiveMemoryGB || profile.vramGB || profile.ramGB || 8,
        // Carried separately so first-run provisioning judges fit the same way the
        // settings panel does. Without these, setup would call an 18 GB dense
        // build a fit on a 10 GB card — and first run is the one place an operator
        // has no reason yet to doubt the answer.
        vramGB: profile.vramGB ?? null,
        systemMemoryGB: profile.effectiveMemoryGB ?? profile.ramGB ?? null,
        isUnifiedMemory: profile.isUnifiedMemory ?? null,
    };

    // The cloud step is optional and demoted. Its answer is a list of names to
    // PREFER, never a list of names to install.
    let leads = [];
    if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim() !== '') {
        console.log('  Consulting the cloud for suggestions, then checking them against the registry...');
        try {
            const suggested = await negotiateFleetWithGemini(
                process.env.GEMINI_API_KEY,
                profile,
                installedModels,
                userGoal,
                agentName,
            );
            leads = (suggested || []).map((f) => f.model).filter(Boolean);
        } catch {
            // A failed suggestion is not a failed setup. The registry answer
            // below stands on its own.
        }
    }

    console.log(`  Reading ${LIBRARY_SOURCE.label}...`);
    const advice = await recommendFleet(host, { leads });
    if (!advice.ok) {
        console.log(`\x1b[33m  [!] ${advice.reason}\x1b[0m`);
        return null;
    }

    const fleet = [];
    for (const role of PILLARS) {
        const top = advice.roles[role]?.candidates?.[0];
        if (!top) continue;
        fleet.push({
            role,
            model: top.name,
            reason: `${ROLE_REQUIREMENTS[role].note} Listed in the ${LIBRARY_SOURCE.label}${
                top.capabilities.length ? ` with ${top.capabilities.join(', ')}` : ''
            }.`,
        });
    }

    if (fleet.length === 0) return null;

    console.log(
        `\x1b[32m  Checked ${advice.scanned} models in the ${LIBRARY_SOURCE.label} against this machine.\x1b[0m\n`,
    );
    displayFleet(fleet, installedModels);
    return fleet;
}

export async function negotiateFleetWithGemini(
    geminiKey,
    profile,
    installedModels,
    userGoal,
    agentName,
    automated = false,
) {
    const genAI = new GoogleGenerativeAI(geminiKey);
    const model = genAI.getGenerativeModel({
        model: process.env.CLOUD_MODEL || DEFAULT_CLOUD_MODEL,
        tools: [{ googleSearch: {} }],
    });

    // ── THE PILLARS ARE DESCRIBED BY PROFILE, NOT BY PRODUCT NAME ───────────
    // Every one of these lines used to carry example tags — `qwen2.5-coder:32b`,
    // `gemma2:9b`, `llama3:latest`. The instruction below says SEARCH THE WEB
    // FIRST, and then seven lines of 2024-generation names told the model what
    // the answer looks like. It obliged. That is the mechanism behind the
    // operator's 2026-08-28 report that "the SOTA remains dated — it doesn't
    // recommend newer versions of models, ie Qwen 3.x over Qwen 2.x": the
    // freshest search in the world loses to an example the prompt supplied.
    //
    // What the examples were actually for is the SHAPE of each pillar's need —
    // a tiny fast classifier, a coding-tuned model, an embedding model — and
    // that is what is stated now. A shape does not date; a tag does. The one
    // name kept is `nomic-embed-text`, because ATLAS needs an embedding model
    // and naming the class is what stops a chat model landing in a vector slot.
    const basePrompt = `You are a Senior AI Hardware Architect for CAIRN Trust Fabric. Your job is to curate the optimal local AI fleet across CAIRN's 7 Enterprise Pillars:
1. "cairn": Enterprise Security & Gatekeeper — the smallest instruction-following model that classifies reliably; it gates every tool call, so sub-30ms latency matters more than capability.
2. "path": Workflow Intelligence & Task Router — structured/JSON output under a schema, tool-calling capable; a coding-tuned model is usually the strongest at this.
3. "beacon": Operational Awareness & Primary Conversational Chat — the most capable general conversational model the hardware can hold; this is the voice the operator talks to.
4. "compass": Governance Intelligence & Audit Reasoning — reasoning over short structured input; a reasoning-tuned model suits it.
5. "atlas": Knowledge Infrastructure & Vector RAG — MUST be a dedicated embedding model (e.g. nomic-embed-text). A chat model here produces vectors that are not vectors.
6. "forge": Integration Platform & Autonomous Coder — the strongest coding-tuned model that fits.
7. "crucible": Isolated Execution & Sandbox Defect Repair — reads sandbox output and proposes repairs; same profile as FORGE.

GENERATION RULE: name the NEWEST generation of each family that you can confirm exists today, not the one you know best. If you are about to write a version number, check it is the current one — recommending an older generation than the operator is already running is worse than recommending nothing.

USER HARDWARE:
- RAM: ${profile.ramGB} GB
- VRAM: ${profile.vramGB} GB
- Tier: ${profile.tier}

ALREADY INSTALLED MODELS:
[${installedModels.length > 0 ? installedModels.join(', ') : 'None'}]

USER'S PRIMARY GOAL:
"${userGoal}"

 INSTRUCTIONS:
  1. SEARCH THE WEB FIRST: Search for open-weight local LLM and embedding releases suitable for the 7 pillars.
  2. Map all 7 pillars explicitly. Recommend a high-capacity conversational model for BEACON on 16GB+ VRAM systems, and the fastest small model that still follows instructions for CAIRN. Prioritize ALREADY INSTALLED MODELS if suitable — but NEVER recommend an older generation of a model than one the user already has installed.
  3. Include "nomic-embed-text" or an equivalent embedding model for the ATLAS pillar.
  4. STRICT RAM RULE: You MUST differentiate between System RAM and VRAM (GPU Memory). System RAM is extremely slow for LLM inference. VRAM is extremely fast.
  5. CRITICAL VRAM RULE: To guarantee fast local inference, DO NOT recommend models whose parameter count in billions exceeds the user's VRAM in GB.
  6. Recommend the very best models available for the hardware tier, prioritising new models found via your web search.
  7. Include a brief reason for each choice.

Return STRICTLY raw JSON (no markdown, no backticks):
[
  {"role": "cairn", "model": "model_tag_here", "reason": "..."},
  {"role": "path", "model": "model_tag_here", "reason": "..."},
  {"role": "beacon", "model": "model_tag_here", "reason": "..."},
  {"role": "compass", "model": "model_tag_here", "reason": "..."},
  {"role": "atlas", "model": "model_tag_here", "reason": "..."},
  {"role": "forge", "model": "model_tag_here", "reason": "..."},
  {"role": "crucible", "model": "model_tag_here", "reason": "..."}
]`;

    let userFeedback = '';
    let finalFleet = null;

    while (!finalFleet) {
        const fullPrompt = userFeedback
            ? basePrompt +
              `\n\nUSER FEEDBACK ON PREVIOUS SUGGESTION:\n"${userFeedback}"\n\nAdjust your recommendation to accommodate this feedback.`
            : basePrompt;

        try {
            const result = await model.generateContent(fullPrompt);
            let text = result.response.text().trim();
            text = text
                .replace(/^```(?:json)?\s*/i, '')
                .replace(/\s*```$/, '')
                .trim();

            const fleet = JSON.parse(text);

            // Display the recommendation
            console.log('\x1b[32m--- Recommended Fleet Roster ---\x1b[0m\n');
            displayFleet(fleet, installedModels);

            let action = 'accept';
            if (!automated) {
                action = await select({
                    message: `Accept this fleet for ${agentName}?`,
                    choices: [
                        { name: '[Y] Yes - Accept and Provision', value: 'accept' },
                        { name: '[N] No  - Suggest Changes', value: 'suggest' },
                    ],
                });
            }

            if (action === 'accept') {
                finalFleet = fleet;
            } else {
                userFeedback = await input({
                    message: 'What would you like to change? (e.g. "I want a smaller model for chat")',
                });
                console.log('\n\x1b[36m[Re-Negotiating]\x1b[0m Consulting Gemini with your feedback...\n');
            }
        } catch (e) {
            console.error('\x1b[31m  [!] Gemini Fleet Negotiation Failed:\x1b[0m', e.message);
            console.log('\x1b[33m Falling back to static hardware-tier recommendations.\x1b[0m\n');
            finalFleet = getStaticFallbackFleet(profile, installedModels);
            displayFleet(finalFleet, installedModels);
        }
    }

    return finalFleet;
}

function displayFleet(fleet, installedModels = []) {
    fleet.forEach((f) => {
        const isInstalled = installedModels.includes(f.model);
        const statusTag = isInstalled
            ? '\x1b[32m(Already Installed)\x1b[0m'
            : '\x1b[33m(Will Download)\x1b[0m';
        console.log(`  \x1b[1mRole:\x1b[0m ${f.role.toUpperCase()}`);
        console.log(`  \x1b[1mModel:\x1b[0m \x1b[36m${f.model}\x1b[0m ${statusTag}`);
        if (f.reason) console.log(`  \x1b[2mReason: ${f.reason}\x1b[0m`);
        console.log('');
    });
}

/**
 * ── THE LAST-RESORT FLEET, CHOSEN BY SIZE CLASS RATHER THAN A ROTTING TABLE ──
 *
 * This runs only when BOTH the live library (`ollama.com/library`) and the cloud
 * web-search are unreachable — the fresh, offline path an operator hits before
 * they have any reason to trust this product. It must still produce a concrete,
 * pullable tag per role, because the caller pulls `entry.model`.
 *
 * The previous version was a table of literal tags per memory tier, and literal
 * tags date: it called `qwen2.5-coder:32b` "SOTA autonomous code synthesis" —
 * a false superlative on a model that was two generations old within months. A
 * `freshen()` helper narrowly swapped a same-family newer generation the operator
 * already had. This does better without pretending to be current offline:
 *
 *   1. Every role is a **size class + a capability**, scaled to the memory the
 *      accelerator actually gives (`bandFor`). The class is the durable part.
 *   2. **Installed models satisfy the class first.** Any installed model of the
 *      right capability that fits the band is preferred, newest generation first
 *      — not only a same-family newer tag. On a machine that has models, the fleet
 *      is built from what is actually there, and nothing rots.
 *   3. Only when no installed model fits does it name a **representative example**
 *      for the class — a conservative, definitely-pullable tag, dated, and framed
 *      as an example the live library supersedes. It never calls that example the
 *      best available, because offline it cannot know.
 *
 * `nameNothingUnconfirmed`: the representative tags are the stable, widely-mirrored
 * builds this code can be sure resolve, per the same discipline the rest of the
 * fleet layer holds — an offline path must not invent a tag it cannot verify.
 */
const FALLBACK_REVISED = '2026-09-17';

/** What each pillar needs from its model: a capability, a size band, and why. */
const ROLE_SPEC = {
    cairn: {
        cap: 'general',
        band: 'gate',
        why: 'the gate — small and fast, so a policy decision stays well under the budget',
    },
    path: { cap: 'coder', band: 'work', why: 'workflow routing and multi-step execution planning' },
    beacon: {
        cap: 'general',
        band: 'work',
        why: 'operational awareness and the primary conversational chat',
    },
    compass: { cap: 'general', band: 'work', why: 'governance reasoning and audit verification' },
    atlas: {
        cap: 'embedding',
        band: 'embed',
        why: 'a dedicated embedding model; a chat model here produces vectors that are not vectors',
    },
    forge: { cap: 'coder', band: 'work', why: 'code synthesis and refactoring' },
    crucible: { cap: 'coder', band: 'work', why: 'sandbox error analysis and defect repair' },
};

/** The parameter-count band (in billions) for a class, scaled to available memory. */
function bandFor(band, memGB) {
    if (band === 'embed') return [0, 2];
    if (band === 'gate') return [0, memGB < 16 ? 3 : 4];
    // 'work' — the reasoning/coding roles scale with the memory the machine has.
    if (memGB >= 32) return [20, 40];
    if (memGB >= 16) return [8, 18];
    return [2, 9];
}

/** Read a capability off a model name. Coarse, but enough to keep an embedding
 *  model out of a chat slot and a chat model out of the embedding slot. */
function capabilityOfName(name) {
    const s = String(name || '').toLowerCase();
    if (/embed/.test(s)) return 'embedding';
    if (/coder|codel|codegemma|code-|deepseek-coder|starcoder/.test(s)) return 'coder';
    return 'general';
}

const TIER = (memGB) => (memGB >= 32 ? 'large' : memGB >= 16 ? 'medium' : 'small');

/** Parameter count from a model tag's build suffix (`:16b`, `:7b-instruct`), in
 *  billions, or null. Independent of `parseModelTag`, which needs a numeric
 *  version in the FAMILY name and so drops `deepseek-coder`, `codellama`,
 *  `starcoder` — real coder families that must still fill a coder role. */
function paramsBFromTag(name) {
    const tag = String(name || '').split(':')[1] || '';
    const m = /(\d+(?:\.\d+)?)b\b/i.exec(tag);
    return m ? Number(m[1]) : null;
}

/** Representative examples, per class and tier. Dated, and superseded by the live
 *  library whenever it is reachable — which is whenever this function is NOT. */
const REPRESENTATIVE = {
    gate: 'llama3.2:1b',
    embedding: 'nomic-embed-text',
    coder: { large: 'qwen2.5-coder:32b', medium: 'qwen2.5-coder:14b', small: 'qwen2.5-coder:7b' },
    general: { large: 'qwen2.5:32b', medium: 'gemma2:9b', small: 'gemma2:2b' },
};

/** The best installed model for a role's class, or null. Prefers a model whose
 *  parameter count is inside the band, then the largest, then the newest version. */
function bestInstalledForRole(spec, memGB, installedModels) {
    const [min, max] = bandFor(spec.band, memGB);
    const matches = (installedModels || [])
        .filter((name) => capabilityOfName(name) === spec.cap)
        .map((name) => ({ name, paramsB: paramsBFromTag(name), meta: parseModelTag(name) }));

    if (matches.length === 0) return null;

    const score = (x) => {
        const p = x.paramsB;
        // Unknown size (`:latest`) can still serve, but a sized build that fits is
        // preferred over a build whose fit cannot be judged, and one over the band
        // is worse than one under it.
        const inBand =
            p !== null && p >= min && p <= max ? 2 : p !== null && p <= max ? 1 : p === null ? 0 : -1;
        return { inBand, params: p ?? -1 };
    };
    matches.sort((a, b) => {
        const sa = score(a);
        const sb = score(b);
        if (sa.inBand !== sb.inBand) return sb.inBand - sa.inBand;
        if (sa.params !== sb.params) return sb.params - sa.params;
        // Same size class: prefer the newer generation when both names carry a
        // comparable version; otherwise leave order stable.
        if (a.meta && b.meta) return compareVersions(b.meta.version, a.meta.version);
        return 0;
    });
    return matches[0].name;
}

export function getStaticFallbackFleet(profile, installedModels = []) {
    const memGB = profile.vramGB || profile.effectiveMemoryGB || profile.ramGB || 8;
    const tier = TIER(memGB);

    return Object.entries(ROLE_SPEC).map(([role, spec]) => {
        const installed = bestInstalledForRole(spec, memGB, installedModels);
        if (installed) {
            return {
                role,
                model: installed,
                reason: `${spec.why} — your installed ${installed}, which fits this machine's memory`,
            };
        }
        const rep =
            spec.band === 'gate'
                ? REPRESENTATIVE.gate
                : spec.cap === 'embedding'
                  ? REPRESENTATIVE.embedding
                  : REPRESENTATIVE[spec.cap][tier];
        return {
            role,
            model: rep,
            reason: `${spec.why} — no model of this class is installed; ${rep} is a representative example as of ${FALLBACK_REVISED}, and the live library supersedes it when reachable`,
        };
    });
}

// ─────────────────────────────────────────────────────────────
// OLLAMA MODEL PULL
// ─────────────────────────────────────────────────────────────

/**
 * ── THE SAME DEFECT, FIXED ONCE AND LEFT STANDING HERE (2026-09-19) ─────────
 *
 * This was `exec(\`ollama pull ${modelName}\`)` -- an UNQUOTED interpolation
 * into a shell command line. `modelName` is not a constant: it arrives as
 * `f.model` from the negotiated fleet, which is either scraped live from
 * ollama.com/library or returned by `negotiateFleetWithGemini`. A model name
 * carrying `;` or `$(...)` reached a shell as the installing user.
 *
 * src/api/server.js:434 carries a comment describing this exact defect as
 * FIXED -- "This ran `exec('ollama pull ' + model)`, a shell command line
 * built by..." -- because it was fixed there and not here. Found independently
 * by this session and by the first outside review on the same day.
 *
 * An LLM response reaching a shell unquoted is the precise class this product
 * exists to prevent, which is why it is worth this many lines.
 */
function pullModel(modelName) {
    return new Promise((resolve) => {
        const child = execFile('ollama', ['pull', modelName]);
        child.stdout.pipe(process.stdout);
        child.stderr.pipe(process.stderr);
        child.on('exit', () => resolve());
    });
}
