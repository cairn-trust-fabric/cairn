import {
    inferenceBase,
    baseForModel,
    endpointForUrl,
    endpointsForModel,
    loadInferenceEndpoints,
    resolveForPillar,
    setModelIndex,
    hostFromEndpoint,
    authHeadersFor,
    noteEndpointUnreachable,
    LOCAL_ENDPOINT_ID,
} from './inferenceEndpoint.js';
import {
    OLLAMA_URL,
    MODEL_REGISTRY,
    setModelRegistry,
    systemHardwareProfile,
    METRICS,
    isModelCold,
    markModelWarm,
    updateLocalTokens,
    ROOT_DIR,
    VAULT_DIR,
} from '../../config/index.js';
import { logAudit } from '../utils/audit.js';
import {
    parseContextLength,
    parseModelfileNumCtx,
    contextCeilingForMemory,
    resolveContextWindow,
    numCtxFor,
} from './contextWindow.js';
// Role requirements live in modelAdvisor.js and are the single expression of what
// each pillar needs. Imported here rather than restated, because a second copy is
// how the settings panel and the selector came to disagree in the first place.
import { ROLE_REQUIREMENTS } from './modelAdvisor.js';
import {
    budgetFor,
    exhaustedByThinking,
    renderThinkingExhaustion,
    stopSequencesFor,
} from './thinkingBudget.js';
import { PINNED_LOCAL } from './pillarBacking.js';
import { loadContextDemand, saveContextDemand, recordPromptTokens, demandFloorFor } from './contextDemand.js';
import { parseParamsB, parseSizeGB, benchmarkIsCurrent } from './benchmarkPlausibility.js';
// The calibrated params-to-bytes figure, for CAIRN's size ceiling when a tag
// states no parameter count. See installedModelMeetsRole.
import { GB_PER_BILLION_PARAMS } from './recommendationFit.js';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { spawn, exec } from 'child_process';
import util from 'util';
import { AsyncLocalStorage } from 'node:async_hooks';

const execPromise = util.promisify(exec);

const PROBE_CACHE = {};

/**
 * Capability probes still running, by model name. Set by `refreshModels` Phase 3,
 * each entry removed when its probe settles.
 */
const _pendingProbes = new Map();

/**
 * The longest a call waits for its model's capability probe. Longer than either
 * probe's own limit (4.5 s local, 8 s remote), so a probe that is going to
 * finish is waited for, and a probe that has hung does not hold a call for ever.
 */
export const CAPABILITY_PROBE_WAIT_MS = 10_000;

/**
 * Wait, bounded, for this model's capability probe if one is still running.
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────
 *
 * `refreshModels` returns BEFORE its probes finish (Phase 3 is deliberately
 * non-blocking, so startup is not held for every host). Until a model's probe
 * completes, `MODEL_REGISTRY[name].thinks` is unset, and `budgetFor` treats the
 * model as non-thinking: no headroom, and the conversational stop strings a
 * reasoning model is known to trip on. Measured live 2026-09-30 against
 * qwen3.5:122b on the DGX Spark: a call dispatched 0.4 s before "All capability
 * probes complete" was sent 2048 tokens, spent all of them reasoning, and gave no
 * answer. The same prompt is what the operator's BEACON gets on a first turn.
 *
 * Waits only for THIS model's probe, so startup and every other model are
 * unaffected, and returns at once when no probe is pending.
 *
 * @returns {Promise<{waited:boolean, settled:boolean}>}
 */
export async function awaitCapabilityProbe(modelName, { timeoutMs = CAPABILITY_PROBE_WAIT_MS } = {}) {
    const pending = _pendingProbes.get(modelName);
    if (!pending) return { waited: false, settled: true };
    let timer;
    const expired = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const settled = await Promise.race([
        pending.then(
            () => true,
            () => true,
        ),
        expired,
    ]);
    clearTimeout(timer);
    return { waited: true, settled };
}

/**
 * Read a model's real capabilities over the HTTP API rather than the local CLI.
 *
 * `probeModelCapabilities` shells out to `ollama show`, which reads the model
 * store on THIS machine — so it cannot describe a model that only exists on an
 * accelerator. Ollama's `POST /api/show` returns the same GGUF metadata for a
 * remote host, and is what makes a remote model a first-class fleet member
 * rather than a name in a list.
 *
 * ── THE FALLBACK IS "UNKNOWN", NEVER 4096 ───────────────────────────────────
 *
 * The local probe carries a scar worth not repeating: it once matched only
 * `PARAMETER num_ctx`, a line most models do not carry, so six of seven models
 * fell through to a 4096 default — including a coder with 32768 and two with
 * 131072. A window CAIRN cannot read is reported as unread, because a default
 * published as a fact is the failure this whole file is shaped around.
 */
async function probeRemoteCapabilities(modelName, baseUrl) {
    try {
        const res = await fetch(`${baseUrl}/api/show`, {
            method: 'POST',
            // ONE headers key. This object literal had TWO, and the second
            // silently overwrote the first — so `authHeadersFor` was called,
            // the language threw its Bearer token away, and every capability
            // probe against an AUTHENTICATED endpoint answered 401.
            //
            // That is the shape this codebase keeps finding: a control that is
            // written, called, and reaches nothing. It cost nothing so far only
            // because the SSH bridge needs no credential — the Open WebUI route
            // would have failed with a perfectly good key in place, reporting a
            // context window it never managed to read.
            headers: { 'Content-Type': 'application/json', ...authHeadersFor(baseUrl) },
            body: JSON.stringify({ model: modelName }),
            signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
            return {
                numCtx: null,
                contextBasis: 'not_probed',
                contextReason: `${baseUrl} answered HTTP ${res.status} for /api/show.`,
                architectureMaxCtx: null,
                nativeToolCalling: false,
            };
        }
        const body = await res.json();

        // The architecture's own context length. The key is namespaced by
        // architecture — `qwen35moe.context_length`, `llama.context_length` — so
        // it is found by suffix rather than by a list of architectures nobody
        // will remember to extend.
        const info = body?.model_info || {};
        const ctxKey = Object.keys(info).find((k) => k.endsWith('.context_length'));
        const architectureMaxCtx = ctxKey ? Number(info[ctxKey]) || null : null;

        // An explicit num_ctx in the modelfile, where one exists. Taken as a
        // MINIMUM against the architecture max for the same reason the local
        // probe does: one model here declares 8192 against an architecture
        // maximum of 2048, and trusting either alone gets it wrong.
        const params = String(body?.parameters || '');
        const m = /^\s*num_ctx\s+(\d+)/m.exec(params);
        const modelfileOverride = m ? Number(m[1]) || null : null;

        const candidates = [architectureMaxCtx, modelfileOverride].filter(
            (n) => typeof n === 'number' && n > 0,
        );
        const numCtx = candidates.length ? Math.min(...candidates) : null;

        return {
            numCtx,
            contextBasis: numCtx ? 'probed_remote' : 'not_probed',
            contextReason: numCtx
                ? `Read from ${baseUrl} via /api/show${ctxKey ? ` (${ctxKey})` : ''}.`
                : `${baseUrl} reported no context length for ${modelName}.`,
            architectureMaxCtx,
            // Ollama reports this directly on a remote show, which the local CLI
            // path has to infer from the template.
            nativeToolCalling: Array.isArray(body?.capabilities) && body.capabilities.includes('tools'),
            // Reasoning and the answer share ONE `num_predict`. A model that
            // thinks needs headroom or it stops on "length" having produced
            // reasoning and no answer at all — see thinkingBudget.js. Probed
            // from the capability list, never inferred from the tag.
            thinks: Array.isArray(body?.capabilities) && body.capabilities.includes('thinking'),
        };
    } catch (e) {
        return {
            numCtx: null,
            contextBasis: 'not_probed',
            contextReason: `Could not reach ${baseUrl} to describe ${modelName}: ${e.message}`,
            architectureMaxCtx: null,
            nativeToolCalling: false,
            // Unprobed is FALSE rather than unknown-treated-as-true, which
            // reproduces the previous behaviour exactly instead of guessing on
            // a value that changes how many tokens every call is allowed.
            thinks: false,
        };
    }
}

async function probeModelCapabilities(modelName) {
    if (PROBE_CACHE[modelName]) return PROBE_CACHE[modelName];

    // ── READ THE ARCHITECTURE, NOT ONLY THE MODELFILE ────────────────────────
    // This probed `--modelfile` alone and matched `PARAMETER num_ctx`, a line
    // present only when a model's author set it explicitly. Six of the seven
    // models installed on this machine carry no such line, so they all fell
    // through to 4096 — including a coder with a 32768 window and two models
    // with 131072. See src/fleet/contextWindow.js for the measurements.
    //
    // Plain `ollama show` reports the architecture's real context length from
    // GGUF metadata, for every model. Both are read now, and the resolver takes
    // a minimum rather than trusting either: the one model here that does
    // declare num_ctx declares 8192 against an architecture maximum of 2048.
    let architectureMax = null;
    let modelfileOverride = null;
    let nativeToolCalling = false;
    let thinks = false;
    let probed = false;

    try {
        const probeWork = (async () => {
            const [modelfile, show] = await Promise.all([
                execPromise(`ollama show "${modelName}" --modelfile`, { timeout: 4000 }),
                execPromise(`ollama show "${modelName}"`, { timeout: 4000 }),
            ]);
            if (modelfile.stdout.includes('.Tools')) nativeToolCalling = true;
            // `ollama show` prints a Capabilities block. Word-bounded so a
            // model whose DESCRIPTION mentions thinking is not mistaken for
            // one that declares the capability.
            if (/\bthinking\b/i.test(show.stdout)) thinks = true;
            modelfileOverride = parseModelfileNumCtx(modelfile.stdout);
            architectureMax = parseContextLength(show.stdout);
            probed = true;
        })();
        // Rejects rather than resolves. Resolving meant a slow probe returned
        // the defaults as though it had measured them, and then CACHED them for
        // the life of the process — a `checked: false` silently becoming an
        // assertion, on a value that governs how much of the prompt survives.
        const timeout = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('probe timed out')), 4500),
        );
        await Promise.race([probeWork, timeout]);
    } catch (e) {
        probed = false;
    }

    // Model size is what KV cost scales with, so it is passed in. Without it
    // the ceiling is null and the architecture maximum stands, rather than a
    // guessed constraint being applied to a real model.
    //
    // ── WHICH MEMORY FIGURE, AND WHY NOT THE BIGGEST ONE ────────────────────
    // This passed `effectiveMemoryGB`, which `hardware/index.js` defines as
    // `Math.max(vramGB, floor(ramGB * 0.8))`. On a machine with a discrete GPU
    // that is the SYSTEM figure whenever system RAM is larger — 24GB on a host
    // whose GPU holds 12 — so the window was sized against memory the KV cache
    // cannot be placed in. Ollama fills VRAM first and spills the remainder to
    // the CPU, and a spilled KV cache is the difference between 30 tokens/sec
    // and 1.
    //
    // So: where VRAM is discrete, that is the budget. Where memory is unified
    // (Apple Silicon, or a host reporting no separate VRAM) there is one pool
    // and `effectiveMemoryGB` already describes it. `isUnifiedMemory` was
    // computed for exactly this distinction and then never read by anything.
    //
    // ── AND A MODEL TOO BIG FOR THE GPU IS SIZED AGAINST WHERE IT WILL RUN ──
    // Sizing against VRAM only makes sense while the model fits in VRAM. A 14.5GB
    // model on a 10GB card runs in system memory whatever CAIRN does, and pricing
    // its KV cache against a card it will never occupy squeezes the window to
    // nothing for the models that need it most.
    //
    // ── WHAT THIS RULE USED TO SAY, AND WHY IT WAS WRONG ────────────────────
    // The test was "do the weights AND a 4,096-token window fit", falling back to
    // system memory when they did not. That rescued qwen2.5-coder:14b from a
    // 4,096-token ceiling to 27,306 — and then measurement showed its real
    // prompts were 600 to 800 tokens. The rule was spending 7.5GB of KV cache,
    // spilled off the card, on context nothing was using: a smaller copy of the
    // 25GB spill this whole area was rebuilt to remove.
    //
    // The test is now what it can honestly be: do the WEIGHTS fit. If they do,
    // the card is the budget and the window follows from what is left. If they do
    // not, the model is running in system memory regardless and is priced there.
    // Whether the resulting window is big enough for the work is a different
    // question with a different answer — `contextDemand` measures it, and
    // `numCtxFor` raises the floor where the evidence says so.
    const hw = systemHardwareProfile;
    const sizeText = MODEL_REGISTRY[modelName]?.size ?? null;
    const modelGB = parseFloat(sizeText) || 0;
    const systemGB = hw?.effectiveMemoryGB || hw?.ramGB || null;
    const vramGB = hw?.vramGB || null;

    const kvMemoryGB =
        hw?.isUnifiedMemory || !vramGB || (modelGB > 0 && modelGB >= vramGB) ? systemGB || vramGB : vramGB;
    const memoryCeiling = contextCeilingForMemory(kvMemoryGB, sizeText);
    const resolved = resolveContextWindow({ architectureMax, modelfileOverride, memoryCeiling });

    const result = {
        numCtx: resolved.tokens,
        // Carried so the panel and the digest can say what decided it. A bare
        // number invites the reader to assume it was measured, and for six of
        // seven models here it was not.
        contextBasis: resolved.basis,
        contextReason: resolved.reason,
        architectureMaxCtx: resolved.architectureMax,
        nativeToolCalling,
        thinks,
    };

    // A probe that did not complete is not cached. It would otherwise pin the
    // fallback for the whole session on one slow `ollama show`.
    if (probed) PROBE_CACHE[modelName] = result;
    return result;
}

/**
 * What can this INSTALLED model do?
 *
 * The library publishes capability badges for models it lists. An installed model
 * has no badges, so the same four facts have to be derived from what the probe
 * measured plus the tag itself.
 *
 * Kept honest about the difference: `tools` comes from the probe reading `.Tools`
 * in the modelfile, which is a measurement. `embedding` and `thinking` come from
 * the tag, which is a convention. That is weaker evidence and it is used only to
 * ADD a capability, never to remove one — a model wrongly denied `tools` would be
 * excluded from PATH and FORGE entirely.
 *
 * `embedding` is the one that must not be got wrong in either direction: an
 * embedding model in a chat slot produces vectors where prose was expected, and a
 * chat model in ATLAS produces prose where vectors were expected. Both are
 * detectable from the name in practice, because embedding models are named for
 * it, and `nomic-embed-text` being offered for FORGE is the defect that prompted
 * this.
 */
export function capabilitiesOf(name, meta = {}) {
    const n = String(name || '').toLowerCase();
    const caps = [];

    if (meta?.nativeToolCalling) caps.push('tools');
    if (/embed/.test(n)) caps.push('embedding');
    if (/-r1|r1[:-]|reason|think/.test(n)) caps.push('thinking');
    if (/vision|vl\b|llava|minicpm-o/.test(n)) caps.push('vision');

    return caps;
}

/**
 * The largest model CAIRN's trust gate may be backed by, in billions of parameters.
 *
 * Not a performance preference. `PINNED_LOCAL.cairn` in pillarBacking.js records
 * the reason: the gate runs on every tool call, must fail closed with no network,
 * and has a sub-30ms budget. A dense 27B cannot meet that on the hardware CAIRN
 * targets, and the previous name-substring table would have assigned one for
 * containing the letters "qwen".
 *
 * ── MOVED 2026-08-22 ────────────────────────────────────────────────────────
 * The number now lives in `ROLE_REQUIREMENTS.cairn.maxParamsB` in modelAdvisor.js,
 * beside the pillar's other requirements, because it was enforced HERE and absent
 * THERE — so `recommendFleet` could recommend a 32B model for CAIRN that the two
 * functions below would then refuse to assign.
 *
 * Re-exported rather than deleted: it is part of this module's public surface and
 * `tests/fleet_role_selection.test.js` imports it. Read through the table so there
 * is exactly one number, and changing it there changes it everywhere.
 */
export const CAIRN_MAX_PARAMS_B = ROLE_REQUIREMENTS.cairn.maxParamsB;

/**
 * Pillar assignments set aside because they failed the pillar's own contract.
 *
 * Kept so the operator can be TOLD, which is the whole point — `/status`, the
 * fleet panel and the launch banner all read this. A refusal nobody surfaces is
 * a silent substitution, which is the thing being fixed, not a fix.
 *
 * Keyed by `role`, so a role holds only its current refusal: once the operator
 * corrects the assignment the entry stops being written and ages out of the map
 * on the next config reload.
 *
 * @type {Map<string, {role:string, model:string, source:string, reason:string, at:number}>}
 */
const rejectedPillarOverrides = new Map();

/** Every pillar assignment currently being ignored, and why. */
export function getRejectedPillarOverrides() {
    return [...rejectedPillarOverrides.values()];
}

/** Cleared when the config is reloaded — a corrected assignment must stop warning. */
export function clearRejectedPillarOverrides() {
    rejectedPillarOverrides.clear();
}

/**
 * Report once, not on every call.
 *
 * `getBestModelForCapability` runs several times per turn. Logging a refusal at
 * the call site would put hundreds of identical lines in the audit trail for one
 * misconfiguration and bury everything else in it — the audit log's value is
 * inversely proportional to how much of it is the same sentence.
 */
function reportRejectedPillarOverride(role, model, source, reason) {
    const existing = rejectedPillarOverrides.get(role);
    if (existing && existing.model === model) return;

    rejectedPillarOverrides.set(role, { role, model, source, reason, at: Date.now() });

    console.warn(
        `\x1b[33m[FLEET] ${role.toUpperCase()} ${source} '${model}' was NOT applied: ${reason} Falling back to the best model that does meet the requirement.\x1b[0m`,
    );

    logAudit(
        'system',
        'fleet',
        'PILLAR_ASSIGNMENT_REFUSED',
        `${role.toUpperCase()} ${source} '${model}' does not satisfy the pillar's declared requirements and was not applied: ${reason}`,
        { role, model, source, reason },
        'BEACON',
    ).catch(() => {});
}

/**
 * Does an INSTALLED model satisfy a pillar's hard requirements?
 *
 * ── THE GAP THIS CLOSES: AN OVERRIDE WAS NEVER CHECKED AGAINST ANYTHING ─────
 *
 * `ROLE_REQUIREMENTS` is applied on the ranking path — `requires`, `excludes` and
 * `maxParamsB` all cost a candidate 10,000 points there, which is a refusal in
 * everything but name. `getBestModelForCapability` returns a user override or a
 * pillar pin BEFORE reaching any of it, and returned it unconditionally. So the
 * one path an operator can steer was the one path with no requirements at all.
 *
 * Found live on the author's own machine, 2026-08-29, in `vault/fleet_config.json`:
 *
 *     overrides.atlas = "qwen3.5:122b"   ATLAS *requires* `embedding`
 *     overrides.cairn = "qwen3.8:latest" CAIRN is capped at 4B; measured 10 tok/s
 *
 * ATLAS is the vector-memory pillar. A chat model there returns prose where the
 * pillar needs vectors — `capabilitiesOf` says as much in its own comment, and
 * the ranking path has refused exactly this since 2026-08-22. CAIRN gates every
 * tool call with a sub-30ms budget; the override put the slowest model in the
 * fleet on the hottest path in the product, roughly forty times slower than the
 * 1B the pillar was pinned to.
 *
 * ── WHY REFUSE RATHER THAN WARN ─────────────────────────────────────────────
 *
 * Because `ROLE_REQUIREMENTS` calls these requirements, not preferences, and says
 * so in each note: "A hard requirement is a filter, not a preference." A model
 * that cannot embed does not embed *less well* in ATLAS; it produces output of
 * the wrong kind. The size ceiling is written in the table as "Not a performance
 * preference" for the same reason. Honouring a choice that the product's own
 * declared contract says cannot work is not respecting the operator — it is
 * executing their mistake silently, which is the failure mode this codebase
 * exists to remove.
 *
 * ── AND WHY IT IS ALWAYS DISCLOSED ──────────────────────────────────────────
 *
 * The operator set that value deliberately and must be told it was set aside,
 * which model was used instead, and why. Silently substituting would trade one
 * invisible wrong answer for another. The caller audits and broadcasts; this
 * function only decides, and returns the sentence the operator will read.
 *
 * Reads `capabilitiesOf` and `parseParamsB` — the same two functions the ranking
 * path uses — rather than re-deriving either, so an override and a ranked
 * candidate can never be judged by different rules.
 *
 * @returns {{ok: boolean, reason: string|null}}
 */
export function installedModelMeetsRole(name, role) {
    const spec = ROLE_REQUIREMENTS[role];
    if (!spec) return { ok: true, reason: null };

    const meta = MODEL_REGISTRY[name] || {};
    const caps = capabilitiesOf(name, meta);

    // ── AN UNMEASURED CAPABILITY IS ABSENT EVIDENCE, NOT ABSENT CAPABILITY ──
    //
    // `capabilitiesOf` is honest about its two sources: `embedding` and
    // `thinking` come from the TAG, which is always available, while `tools`
    // comes from `meta.nativeToolCalling` — a MEASUREMENT taken by
    // `probeModelCapabilities`, which runs after the registry is populated.
    //
    // Refusing on a missing `tools` before that probe has run is refusing on a
    // field that is undefined rather than false. Caught by running the packaged
    // build, 2026-08-29: on the boot pass, PATH, FORGE and CRUCIBLE all had their
    // operator pin of `qwen2.5-coder:14b` rejected for "does not provide tools",
    // logged three times, seconds before the same run printed "All capability
    // probes complete". The model calls tools perfectly well. The check was
    // reading a blank.
    //
    // This is the rule this codebase applies everywhere else — a superseded
    // benchmark is absent rather than low, an unmeasured host yields no ceiling
    // rather than a guessed one — arriving in the one place that had just started
    // making a refusal out of it. So a requirement whose evidence has not been
    // gathered cannot fail the check; it is re-evaluated on the next resolution,
    // once the probe has run.
    // `nativeToolCalling` is SEEDED `false` when the registry is built and only
    // becomes true once `probeModelCapabilities` has run — which it does
    // asynchronously, after `refreshModels()` has already returned. So `false`
    // here means "not measured yet" as often as it means "no". Measured on the
    // live fleet, six seconds apart, same process:
    //
    //     immediately after refreshModels:  nativeToolCalling false, contextBasis "not_probed"
    //     after the probe completed:        nativeToolCalling true
    //
    // `contextBasis: 'not_probed'` is the registry's own honest marker for the
    // window between the two, set by the same probe that sets the capability. It
    // is the field to read; the boolean cannot distinguish its two meanings.
    const unprobed = meta.nativeToolCalling === undefined || meta.contextBasis === 'not_probed';
    const missing = spec.requires.filter((c) => {
        if (caps.includes(c)) return false;
        if (c === 'tools' && unprobed) return false;
        return true;
    });
    if (missing.length) {
        return {
            ok: false,
            reason: `${role.toUpperCase()} requires ${missing.join(' and ')}, and '${name}' does not provide ${missing.length > 1 ? 'those capabilities' : 'that capability'}.`,
        };
    }

    const disqualifying = (spec.excludes || []).filter((c) => caps.includes(c));
    if (disqualifying.length) {
        return {
            ok: false,
            reason: `${role.toUpperCase()} cannot be backed by a model whose job is ${disqualifying.join(' and ')} — '${name}' would return vectors where this pillar needs prose.`,
        };
    }

    if (spec.maxParamsB) {
        const params = parseParamsB(name);
        if (params !== null && params > spec.maxParamsB) {
            return {
                ok: false,
                reason: `${role.toUpperCase()} runs on every tool call and is capped at ${spec.maxParamsB}B; '${name}' is ${params}B.`,
            };
        }

        // ── A `:latest` TAG STATES NO SIZE, AND THAT IS THE CASE THIS MISSED ──
        // The ranking path checks `parseParamsB` alone, which returns null for
        // `latest` — honestly, because the tag carries no size. But the CAIRN
        // override found on the author's machine was `qwen3.8:latest`, so the
        // parameter check passed it and a model measured at 10 tok/s went on the
        // sub-30ms path. A ceiling that any model can clear by being tagged
        // `latest` is not a ceiling.
        //
        // The on-disk size IS measured — Ollama reports it — and this codebase
        // already sanctions using it as the stand-in axis when a tag names no
        // parameters (`costAxis` in benchmarkPlausibility.js). Converted with
        // recommendationFit.js's `GB_PER_BILLION_PARAMS`, which is calibrated
        // against five real builds rather than assumed.
        //
        // Doubled, deliberately. That conversion's own comment records that it
        // runs LOW on models under about 3B — llama3.2:1b is 1.3 GB against an
        // estimate of 0.6 — which is exactly the size class this ceiling must
        // not refuse. At 4B the bound is therefore ~5 GB: generous enough for any
        // genuine 4B build at any quantisation, and nowhere near an 8B. A false
        // refusal here costs the operator their chosen gate model; a false pass
        // costs every tool call in the session. The asymmetry is small either
        // way, and the tolerance goes to the operator.
        if (params === null) {
            const sizeGB = parseSizeGB(MODEL_REGISTRY[name]?.size);
            const ceilingGB = spec.maxParamsB * GB_PER_BILLION_PARAMS * 2;
            if (sizeGB !== null && sizeGB > ceilingGB) {
                return {
                    ok: false,
                    reason:
                        `${role.toUpperCase()} runs on every tool call and is capped at ${spec.maxParamsB}B. ` +
                        `'${name}' states no parameter count, and its weights are ${sizeGB} GB on disk — far above the ~${Math.round(ceilingGB)} GB a ${spec.maxParamsB}B build occupies.`,
                };
            }
        }
    }

    return { ok: true, reason: null };
}

let fleetConfig = {};

/**
 * The live fleet configuration, as this module already holds it.
 *
 * Added for ADR-0010 Phase 3: the answering path has to resolve a pillar's
 * backing on every turn, and the alternative was re-reading `fleet_config.json`
 * from disk each time — a second source of truth for a file this module already
 * owns, loads and reloads. Two readers of one file eventually disagree about
 * which version is in force, and the one on the answering path would be the one
 * deciding whether a turn leaves the machine.
 *
 * Returned by reference deliberately: callers read it, and a defensive copy on a
 * per-turn path would cost more than it protects. No caller writes to it.
 */
export function getFleetConfig() {
    return fleetConfig;
}

async function loadFleetConfig() {
    try {
        const raw = await fs.readFile(path.join(VAULT_DIR, 'fleet_config.json'), 'utf8');
        fleetConfig = JSON.parse(raw);
        // A refusal describes the config that was in force when it was recorded.
        // Keeping it across a reload would go on warning about an assignment the
        // operator has just corrected, which teaches them to ignore the warning.
        clearRejectedPillarOverrides();
        const hasBenchmarks = Object.values(fleetConfig).some((m) => m && m.benchmarks);
        console.log('[FLEET] Loaded fleet config, benchmarks present:', hasBenchmarks);
    } catch {
        fleetConfig = {};
        clearRejectedPillarOverrides();
    }
}

// Load fleet config on startup
loadFleetConfig();

// Bounded per-role sliding-scale weight preferences (see getBestModelForCapability).
// Deliberately a small, fixed shape — { speedWeight, accuracyWeight } per
// role — not a free-form definition the user writes themselves. See the
// design discussion in src/fleet/lifecycle.js for why.
let rolePreferences = {};
const ROLE_PREF_PATH = path.join(VAULT_DIR, 'role_preferences.json');

function clampWeight(value) {
    const n = typeof value === 'number' && !isNaN(value) ? value : 1.0;
    return Math.min(2.0, Math.max(0.5, n));
}

async function loadRolePreferences() {
    try {
        const raw = await fs.readFile(ROLE_PREF_PATH, 'utf8');
        rolePreferences = JSON.parse(raw);
    } catch {
        rolePreferences = {};
    }
}

export async function saveRolePreference(role, { speedWeight, accuracyWeight } = {}) {
    await loadRolePreferences(); // don't clobber other roles' preferences saved elsewhere
    rolePreferences[role] = {
        speedWeight: clampWeight(speedWeight),
        accuracyWeight: clampWeight(accuracyWeight),
    };
    await fs.writeFile(ROLE_PREF_PATH, JSON.stringify(rolePreferences, null, 2), 'utf8');
    return rolePreferences[role];
}

export function getRolePreferences() {
    return rolePreferences;
}

loadRolePreferences();

/** Is Ollama answering right now? */
async function ollamaResponding(timeoutMs = 2000) {
    try {
        const base = inferenceBase();
        const res = await fetch(`${base}/api/tags`, {
            headers: authHeadersFor(base),
            signal: AbortSignal.timeout(timeoutMs),
        });
        return res.ok;
    } catch {
        return false;
    }
}

/**
 * Where Ollama might be, most specific first.
 *
 * Exported so the candidate list can be asserted without launching anything, and
 * so the disclosure can name the paths that were actually tried rather than a
 * list someone retyped into a message.
 */
export function ollamaCandidatePaths(env = process.env, platform = process.platform) {
    const candidates = [];
    if (env.CAIRN_OLLAMA_PATH) candidates.push(env.CAIRN_OLLAMA_PATH);
    if (env.OLLAMA_PATH) candidates.push(env.OLLAMA_PATH);
    candidates.push('ollama'); // standard PATH lookup

    if (platform === 'win32') {
        if (env.LOCALAPPDATA) {
            candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe'));
        }
        if (env.ProgramFiles) {
            candidates.push(path.join(env.ProgramFiles, 'Ollama', 'ollama.exe'));
        }
    }
    return candidates;
}

/**
 * Try to launch `<binPath> serve`, and report whether the process actually started.
 *
 * WHY THIS IS NOT A try/catch AROUND spawn()
 *
 * It was, and the catch was dead code. `child_process.spawn` does not throw for a
 * missing binary — it emits `'error'` asynchronously, after the synchronous
 * try/catch has already completed. With `shell: true` it does not even do that:
 * the shell always exists and starts cleanly, then fails to find `ollama` and
 * exits, with the message thrown away by `stdio: 'ignore'`.
 *
 * So `spawned = true` was set unconditionally, the loop broke on the FIRST
 * candidate, and the remaining paths were never tried. On the ordinary Windows
 * setup this list exists for — Ollama installed under %LOCALAPPDATA% and not on
 * PATH — CAIRN launched nothing, waited ten seconds, and told the operator
 * "Ollama did not respond, ensure it is installed and running". Ollama was
 * installed. CAIRN had the right path in its own list and never reached it.
 *
 * `shell: true` is also gone. It bought nothing and it interpolated
 * CAIRN_OLLAMA_PATH into a shell command line.
 *
 * Resolves `{started, reason}`. `started: true` means the process is running —
 * not that Ollama is ready, which is a separate question the caller polls for.
 * Conflating launch with readiness is the `run_daemon_script` defect.
 */
function trySpawnOllama(binPath, settleMs = 400) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn(binPath, ['serve'], { detached: true, stdio: 'ignore' });
        } catch (e) {
            // Rare, but spawn can still throw synchronously (e.g. EACCES on some
            // platforms). Kept because "cannot happen" is how the last one hid.
            resolve({ started: false, reason: `${e.code || 'spawn failed'}: ${e.message}` });
            return;
        }

        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };

        child.once('error', (e) => {
            finish({
                started: false,
                reason:
                    e.code === 'ENOENT' ? 'no executable at this path' : `${e.code || 'error'}: ${e.message}`,
            });
        });

        // An immediate non-zero exit is a failed launch, not a running server.
        child.once('exit', (code, signal) => {
            finish({
                started: false,
                reason: signal
                    ? `exited immediately on signal ${signal}`
                    : `exited immediately with code ${code}`,
            });
        });

        // Still alive after a short settle: treat as launched and stop listening,
        // or the long-running server's eventual exit would keep this handle open.
        const timer = setTimeout(() => {
            child.removeAllListeners('exit');
            child.removeAllListeners('error');
            child.unref();
            finish({ started: true, reason: null });
        }, settleMs);
    });
}

/**
 * Ensure Ollama is up, starting it if necessary.
 *
 * Returns `{ok, reason, attempts, alreadyRunning}` — an object, not a boolean.
 * The three outcomes an operator has to tell apart are "it was already running",
 * "we started it", and "we could not start it, here is what we tried"; a bare
 * `false` collapsed the last two into the same value and the message that came
 * with it named the wrong cause.
 *
 * `waitMs` is 10s at boot, where the app degrades honestly and must stay
 * responsive, and longer on an explicit retry, where the operator has asked for
 * this specifically and a cold Windows start can take a while. Same reasoning as
 * the 90-second bound in sandboxLifecycle.js: unbounded is indistinguishable from
 * hung, but too short is indistinguishable from broken.
 */
/**
 * Is ANY declared inference host reachable?
 *
 * ── ONE HOST BEING DOWN USED TO BLANK THE WHOLE FLEET ───────────────────────
 *
 * `refreshModels` enumerates every declared endpoint — ADR-0022 §8, and the
 * comment there records why. It does that AFTER `ensureOllamaService`, which
 * gated on `ollamaResponding()`, which probes `inferenceBase()`: the DEFAULT
 * endpoint alone. So when the default was unreachable the function returned
 * before the enumeration ran, and hosts that were perfectly reachable were never
 * asked.
 *
 * Found by running the packaged 2.8.0 build, 2026-08-29. The operator's default
 * is `dgx-spark`; the Spark was off. `127.0.0.1:11434` answered 200 with ten
 * models throughout. CAIRN reported:
 *
 *     [FLEET VERIFICATION] Ollama registry empty or offline. Preserving configured overrides.
 *
 * and every pillar had no model — with a working Ollama on the same machine,
 * declared in the registry, holding every model the pillars name. A correct
 * enumeration sitting behind a gate that never let it run.
 *
 * There is a second, quieter fault in the same place: because the probe failed,
 * `ensureOllamaService` went on to try SPAWNING a local Ollama binary. A LAN
 * accelerator being switched off is not a reason to launch a process on this
 * desktop, and the attempt failed with "exited immediately with code 1" because
 * Ollama was of course already running. The log then reported a launch failure,
 * which points the operator at their local install when nothing is wrong with it.
 *
 * So: reachability is a property of the FLEET, not of one host, and a local
 * spawn is attempted only when the LOCAL endpoint is the one that is down.
 */
async function reachableEndpoints(timeoutMs = 2000) {
    const endpoints = loadInferenceEndpoints().endpoints || [];
    const results = await Promise.all(
        endpoints.map(async (e) => {
            try {
                const res = await fetch(`${e.url}/api/tags`, {
                    headers: authHeadersFor(e),
                    signal: AbortSignal.timeout(timeoutMs),
                });
                return res.ok ? e : null;
            } catch {
                return null;
            }
        }),
    );
    return results.filter(Boolean);
}

export async function ensureOllamaService({ waitMs = 10_000 } = {}) {
    if (await ollamaResponding()) {
        return { ok: true, alreadyRunning: true, reason: null, attempts: [] };
    }

    // The default is down. Before concluding anything about "the fleet", ask
    // every other host the operator declared — see reachableEndpoints above for
    // the live run where this was the difference between ten models and none.
    const reachable = await reachableEndpoints();
    if (reachable.length > 0) {
        const names = reachable.map((e) => `${e.label || e.id} (${e.url})`).join(', ');
        console.warn(
            `\x1b[33m[FLEET] The default inference host is not responding, but ${reachable.length} other declared host(s) are: ${names}. ` +
                `Continuing with those. Models that live only on the unreachable host will not be available.\x1b[0m`,
        );
        return {
            ok: true,
            alreadyRunning: true,
            reason: null,
            attempts: [],
            degraded: true,
            reachable: reachable.map((e) => e.id),
        };
    }

    // Only now is a local spawn the right move: nothing declared is answering,
    // which includes this machine.
    console.log('[FLEET] No declared inference host is responding. Searching for a local Ollama binary...');

    const attempts = [];
    let launchedFrom = null;

    for (const binPath of ollamaCandidatePaths()) {
        console.log(`[FLEET] Attempting to spawn Ollama via: ${binPath}`);
        const { started, reason } = await trySpawnOllama(binPath);
        attempts.push({ path: binPath, started, reason });
        if (started) {
            launchedFrom = binPath;
            break;
        }
        console.warn(`[FLEET] Could not launch from ${binPath}: ${reason}`);
    }

    if (!launchedFrom) {
        // Reachable now. This message was unreachable before, which is why the
        // operator only ever saw the timeout one.
        const tried = attempts.map((a) => `${a.path} (${a.reason})`).join('; ');
        const reason =
            `Could not launch Ollama from any known location. Tried: ${tried}. ` +
            `If Ollama is installed somewhere else, set CAIRN_OLLAMA_PATH to the full path of the executable. ` +
            `Nothing about your models has been established — this is a launch failure, not a report on the fleet.`;
        console.error(`[FLEET] ${reason}`);
        return { ok: false, alreadyRunning: false, reason, attempts };
    }

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        if (await ollamaResponding(1500)) {
            console.log('[FLEET] PASS Ollama service successfully initialised and responding.');
            return { ok: true, alreadyRunning: false, reason: null, attempts };
        }
    }

    // Distinct from the branch above, and the distinction is the whole point:
    // the process DID start, it just is not answering yet.
    const reason =
        `Ollama was launched from ${launchedFrom} but did not accept connections within ${Math.round(waitMs / 1000)} seconds. ` +
        `The process started, so this is a slow or failing startup rather than a missing installation. ` +
        `Check whether another Ollama instance is already bound to ${inferenceBase()}.`;
    console.error(`[FLEET] FAIL ${reason}`);
    return { ok: false, alreadyRunning: false, reason, attempts };
}

/**
 * Why the fleet is empty, when it is. Read by /api/system/health so the operator
 * is told what actually happened rather than "No Ollama models found", which
 * points at Ollama when the truth may be that CAIRN never managed to launch it.
 *
 * Null once a refresh succeeds — a stale reason outliving the condition it
 * described is its own version of this bug.
 */
let lastOllamaFailure = null;
export function getLastOllamaFailure() {
    return lastOllamaFailure;
}

/**
 * Make sure this process has actually measured the machine.
 *
 * ── THE SECOND HALF OF THE num_ctx DEFECT ───────────────────────────────────
 * `getHardwareProfile()` sets `systemHardwareProfile`, and in the server process
 * NOTHING CALLED IT. It ran from the setup wizard's POST, the weekly assessor and
 * `describeHost()` — none of which are on the path between booting the server and
 * probing every model's context window. So `systemHardwareProfile` was null when
 * `probeModelCapabilities` read it, the memory ceiling came back null, and every
 * model was handed its architecture maximum.
 *
 * Fixing `Number("5.2GB")` in contextWindow.js was necessary and was not
 * sufficient: with the parse repaired the ceiling still never ran, because its
 * other input was missing too. Verified by reading `/api/system/health` from the
 * running server and seeing deepseek-r1:8b still reporting numCtx 131072 with
 * basis `architecture` — the symptom unchanged after a fix that was correct.
 *
 * `describeHost()` in hardware/host.js already carries the probe-on-demand for
 * exactly this reason, and its comment records the same defect on the model-size
 * path: "in an ordinary session nothing had set the profile and every size verdict
 * on a 128 GB machine was computed against 8 GB." The same omission, one directory
 * away, on a different consumer of the same value.
 *
 * Cheap: `getHardwareProfile` caches into the config module, so this costs one
 * probe per process and is a property read thereafter.
 */
async function ensureHardwareProfile() {
    if (systemHardwareProfile?.effectiveMemoryGB || systemHardwareProfile?.vramGB) return;
    try {
        const { getHardwareProfile } = await import('../hardware/index.js');
        await getHardwareProfile();
    } catch (e) {
        // An unmeasured host yields no ceiling rather than a guessed one, which
        // is the same rule contextWindow.js applies to an unknown model size.
        console.warn(
            `[FLEET] Hardware not probed (${e.message}); context windows will not be capped by memory.`,
        );
    }
}

export async function refreshModels(opts = {}) {
    await loadFleetConfig();
    // Observed prompt sizes from previous sessions. Loaded before the probes
    // because `numCtxFor` consults it, and a demand record that arrives after the
    // windows are resolved is a measurement nobody read.
    await loadContextDemand();
    // Before the probes, because the probes read it. A context ceiling computed
    // against a null profile is no ceiling at all.
    await ensureHardwareProfile();
    // `.ok`, not the object. This used to be `const isOnline = await
    // ensureOllamaService()` against a boolean return; changing the return type
    // to an object without changing this line would leave `if (!isOnline)` false
    // forever, because every object is truthy. That is the second-order trap in
    // handover §1, and it is why the return type change was grepped for callers.
    const status = await ensureOllamaService(opts);
    if (!status.ok) {
        lastOllamaFailure = status.reason;
        return;
    }
    lastOllamaFailure = null;

    try {
        // ── EVERY DECLARED HOST, NOT JUST ONE (ADR-0022 §8) ─────────────────
        //
        // This enumerated `inferenceBase()` alone, so a model on an accelerator
        // was invisible to the fleet: it could not be assigned to a pillar,
        // benchmarked, or chosen by the model advisor. The accelerator was
        // reachable and its models were unusable, which is a strange halfway
        // state to leave an operator in.
        //
        // LOCAL IS ENUMERATED FIRST and the order is load-bearing: `baseForModel`
        // prefers the first host recorded as holding a model, so a model present
        // both here and on an accelerator runs here. Sending work across a network
        // when the same weights are on this machine would be a slower answer for
        // no gain.
        const registryEndpoints = loadInferenceEndpoints().endpoints;
        const ordered = [
            ...registryEndpoints.filter((e) => e.id === LOCAL_ENDPOINT_ID),
            ...registryEndpoints.filter((e) => e.id !== LOCAL_ENDPOINT_ID),
        ];

        const newRegistry = {};
        const modelIndex = new Map();
        const reached = [];
        const unreachable = [];

        for (const ep of ordered) {
            let data;
            try {
                const res = await fetch(`${ep.url}/api/tags`, {
                    headers: authHeadersFor(ep),
                    signal: AbortSignal.timeout(5_000),
                });
                if (!res.ok) {
                    unreachable.push(`${ep.id} (HTTP ${res.status})`);
                    continue;
                }
                data = await res.json();
            } catch (e) {
                // A host that is switched off is a fact to report, not a reason to
                // abandon the enumeration — the other endpoints still have models.
                unreachable.push(`${ep.id} (${e.name === 'TimeoutError' ? 'no response' : e.message})`);
                continue;
            }
            if (!Array.isArray(data?.models)) {
                unreachable.push(`${ep.id} (not an Ollama model list)`);
                continue;
            }
            reached.push({ id: ep.id, count: data.models.length });

            for (const model of data.models) {
                const name = model.name;
                if (!name) continue;

                // Where it lives. Order preserved: local first, then declared order.
                const holders = modelIndex.get(name) || [];
                if (!holders.includes(ep.id)) holders.push(ep.id);
                modelIndex.set(name, holders);

                // The FIRST host to report a model defines its entry. A later host
                // only adds itself as a holder — it does not overwrite a size or a
                // probed context window measured somewhere else, because those are
                // observations about a specific host's copy.
                if (newRegistry[name]) {
                    newRegistry[name].endpoints = holders.slice();
                    continue;
                }

                const sizeGB = (model.size / 1e9).toFixed(1) + 'GB';
                const benchmarkStats = fleetConfig[name]?.benchmarks;
                newRegistry[name] = {
                    size: sizeGB,
                    role: null,
                    // Seeded from cache when a probe has already run, otherwise
                    // left explicitly unestablished. `|| 4096` here would have
                    // published a default as a fact before anything was read.
                    numCtx: PROBE_CACHE[name]?.numCtx || null,
                    contextBasis: PROBE_CACHE[name]?.contextBasis || 'not_probed',
                    architectureMaxCtx: PROBE_CACHE[name]?.architectureMaxCtx || null,
                    nativeToolCalling: PROBE_CACHE[name]?.nativeToolCalling || false,
                    // Seeded from the cache like the fields above, because a
                    // cached model is SKIPPED by Phase 3 and nothing else would
                    // set it. Without this, every refresh after the first — the
                    // WebSocket welcome runs one per connection — left a local
                    // reasoning model with `thinks` undefined for the rest of
                    // the process, and no thinking headroom on any call.
                    // Measured 2026-09-30: qwen3.8:latest and deepseek-r1:8b
                    // true after the first refresh, undefined after the second.
                    // Absent (not false) when uncached, so "not yet probed"
                    // stays distinguishable from "probed, does not think".
                    ...(PROBE_CACHE[name] ? { thinks: PROBE_CACHE[name].thinks === true } : {}),
                    benchmarks: benchmarkStats,
                    // Which hosts hold it, so the fleet panel can say so and
                    // `baseForModel` can route generation without the operator
                    // having to pin an endpoint as well as a model.
                    endpoints: holders.slice(),
                    endpointBoundary: ep.boundary,
                };
            }
        }

        if (!Object.keys(newRegistry).length) {
            console.warn(
                `[FLEET] No models found on any declared endpoint.` +
                    (unreachable.length ? ` Unreachable: ${unreachable.join(', ')}.` : ''),
            );
            return;
        }

        if (reached.length > 1 || unreachable.length) {
            console.log(
                `[FLEET] Models from ${reached.map((r) => `${r.id}:${r.count}`).join(', ')}` +
                    (unreachable.length ? ` — unreachable: ${unreachable.join(', ')}` : ''),
            );
        }

        setModelIndex(modelIndex);
        setModelRegistry(newRegistry);

        // Phase 2: Assign roles immediately based on seeded registry
        _assignPillarRoles();

        // Phase 3: Run capability probes in background (non-blocking)
        // Updates registry entries in-place as each probe completes.
        // Every model the fleet now knows about, not one host's list. A model on
        // an accelerator that was never probed would sit in the registry with an
        // unknown context window for ever, and `numCtxFor` would keep reporting
        // `basis: 'unknown'` — correct, and useless.
        //
        // Each probe is recorded in `_pendingProbes` while it runs, so a call
        // dispatched inside this window can wait for ITS model's probe rather
        // than being budgeted as a non-thinking model — see awaitCapabilityProbe.
        Promise.all(
            Object.keys(newRegistry).map((name) => {
                if (PROBE_CACHE[name]) return undefined; // Already cached — skip the probe
                const probeDone = (async () => {
                    const holders = modelIndex.get(name) || [];
                    const isLocal = holders.includes(LOCAL_ENDPOINT_ID);
                    // The local CLI reads this machine's model store, so a model that
                    // is not here has to be described over the API of the host that
                    // does hold it.
                    const probe = isLocal
                        ? await probeModelCapabilities(name)
                        : await probeRemoteCapabilities(name, baseForModel(name));
                    if (MODEL_REGISTRY[name]) {
                        MODEL_REGISTRY[name].numCtx = probe.numCtx;
                        MODEL_REGISTRY[name].contextBasis = probe.contextBasis;
                        MODEL_REGISTRY[name].contextReason = probe.contextReason;
                        MODEL_REGISTRY[name].architectureMaxCtx = probe.architectureMaxCtx;
                        MODEL_REGISTRY[name].nativeToolCalling = probe.nativeToolCalling;
                        MODEL_REGISTRY[name].thinks = probe.thinks === true;
                    }
                })();
                _pendingProbes.set(name, probeDone);
                // Only this refresh's entry is removed. A later refresh may have
                // replaced it with a newer probe, which is the one to wait for.
                const forget = () => {
                    if (_pendingProbes.get(name) === probeDone) _pendingProbes.delete(name);
                };
                probeDone.then(forget, forget);
                return probeDone;
            }),
        )
            .then(() => {
                _assignPillarRoles();
                console.log('[FLEET] PASS All capability probes complete. Registry fully updated.');
            })
            .catch(() => {});
    } catch (e) {
        console.error('[FLEET] Failed to fetch Ollama model tags:', e.message);
    }
}

function autoAssignSotaFleetRoles() {
    const installed = Object.keys(MODEL_REGISTRY);
    if (installed.length === 0) return;

    let modified = false;
    const assignIfUnsetOrMissing = (role, matcher) => {
        const currentModel = fleetConfig[role]?.model;
        const currentValid = currentModel ? matchOverrideModel(currentModel, MODEL_REGISTRY) : null;
        if (!currentValid) {
            // The ORIGINAL name, not a lowercased copy. The matchers used to be
            // substring tests and only needed the text; they now look the model up
            // in MODEL_REGISTRY, whose keys are the tags as Ollama reports them.
            // Passing a lowercased key silently missed every mixed-case tag.
            const found = installed.find((m) => matcher(m));
            if (found) {
                fleetConfig[role] = { ...(fleetConfig[role] || {}), model: found };
                modified = true;
            }
        }
    };

    // ── ASSIGNED ON CAPABILITY, NOT ON VENDOR NAMES ─────────────────────────
    // These were substring matchers over model names — `qwen`, `gemma`, `llama3.2`,
    // `1b` — which meant a model whose name happened to contain the right letters
    // won a pillar, and a model that did not could never win one. `muse-glimmer`
    // matched nothing at all across all seven roles.
    //
    // `getBestModelForCapability` now scores by capability against ROLE_REQUIREMENTS, so
    // this delegates to it rather than keeping a second, worse copy of the same
    // decision.
    for (const role of Object.keys(ROLE_REQUIREMENTS)) {
        assignIfUnsetOrMissing(role, (candidateName) => {
            const caps = capabilitiesOf(candidateName, MODEL_REGISTRY[candidateName] || {});
            const spec = ROLE_REQUIREMENTS[role];
            if (spec.requires.some((c) => !caps.includes(c))) return false;
            // ATLAS is the only role with a hard requirement that most models
            // fail, so everything else falls through to "any model will do" here
            // and the SCORE in getBestModelForCapability decides which. That is the right
            // division: this function only has to avoid an impossible assignment.
            //
            // Read from the spec rather than spelled out. This line was
            // `role !== 'atlas' && caps.includes('embedding')`, and it was the
            // ONLY place the rule existed — getBestModelForCapability had no equivalent,
            // so the rule held for auto-assignment and not for selection.
            if ((spec.excludes || []).some((c) => caps.includes(c))) return false;
            // Read from the spec, like `requires` and `excludes` above it. This was
            // `if (role === 'cairn')` with the constant inlined, which meant a size
            // ceiling on any OTHER pillar would have to be added here as a second
            // special case — and `recommendFleet` would not have known about it.
            const cap = spec.maxParamsB;
            if (cap) {
                const params = parseParamsB(candidateName);
                if (params !== null && params > cap) return false;
            }
            return true;
        });
    }

    if (modified) {
        console.log('\n[FLEET] Automated SOTA Role Verification & Fleet Assignment Completed:');
        console.log(`   ├─ CAIRN    (Security Gate):     ${fleetConfig.cairn?.model || 'auto-resolved'}`);
        console.log(`   ├─ PATH     (Workflow Router):   ${fleetConfig.path?.model || 'auto-resolved'}`);
        console.log(`   ├─ BEACON   (Live Chat):         ${fleetConfig.beacon?.model || 'auto-resolved'}`);
        console.log(`   ├─ COMPASS  (Governance/Audit):  ${fleetConfig.compass?.model || 'auto-resolved'}`);
        console.log(`   ├─ ATLAS    (Knowledge/RAG):     ${fleetConfig.atlas?.model || 'auto-resolved'}`);
        console.log(`   ├─ FORGE    (Integration/Coder): ${fleetConfig.forge?.model || 'auto-resolved'}`);
        console.log(
            `   └─ CRUCIBLE (Sandbox Verifier):  ${fleetConfig.crucible?.model || 'auto-resolved'}\n`,
        );

        fs.writeFile(
            path.join(VAULT_DIR, 'fleet_config.json'),
            JSON.stringify(fleetConfig, null, 2),
            'utf8',
        ).catch(() => {});
    }
}

function _assignPillarRoles() {
    autoAssignSotaFleetRoles();

    const activeCairn = getBestModelForCapability('cairn');
    const activePath = getBestModelForCapability('path');
    const activeBeacon = getBestModelForCapability('beacon');
    const activeCompass = getBestModelForCapability('compass');
    const activeAtlas = getBestModelForCapability('atlas');
    const activeForge = getBestModelForCapability('forge');
    const activeCrucible = getBestModelForCapability('crucible');

    for (const [name, meta] of Object.entries(MODEL_REGISTRY)) {
        const roles = [];
        if (name === activeCairn) roles.push('cairn');
        if (name === activePath) roles.push('path');
        if (name === activeBeacon) roles.push('beacon');
        if (name === activeCompass) roles.push('compass');
        if (name === activeAtlas) roles.push('atlas');
        if (name === activeForge) roles.push('forge');
        if (name === activeCrucible) roles.push('crucible');
        meta.role = roles.length > 0 ? roles.join(', ') : 'unassigned';
    }
}

// NOTE: this used to be polled on a perpetual setInterval (originally every
// 15s, later reduced to 60s to lower overhead — see git history). That was
// never actually necessary: probeModelCapabilities() spawns a real
// `ollama show`/`ollama ps` subprocess per installed model, and running
// that forever in the background served none of the three moments that
// actually need a fresh registry — first install, app start, and a manual
// benchmark request. refreshModels() is now called explicitly by
// src/fleet/lifecycle.js at boot, and by the manual benchmark trigger.
// If you need to pick up a model pulled via `ollama pull` mid-session
// without restarting, that's a deliberate manual refresh, not a background
// poll — see the "Refresh Fleet" action wired in server.js.
// ── Hardware-Aware Priority Queue ─────────────────────────────────────────────

/** Exported as a test seam — the module keeps one live instance, `ollamaQueue`, below. */
export class FleetQueue {
    constructor() {
        this.queue = [];
        this.executing = new Set();
        this.activeVram = 0;
        // Marks a call as originating from INSIDE a task this queue is already
        // running — see the note in `enqueue()` on why this replaced
        // `this.executing.size > 0` rather than only adding to it.
        this._reentrancy = new AsyncLocalStorage();
    }

    enqueue(modelName, priority, taskFn, sessionId = null, bypassQueue = false) {
        // ── EXPLICIT BYPASS AND AMBIENT BYPASS WERE NEVER THE SAME CLAIM ─────
        //
        // `bypassQueue: true` is a caller stating, out loud, that this call must
        // not wait — `agentRunner.js`'s history-summarisation call is the one
        // production use, made mid-flight from inside an outer task's own
        // `taskFn` to avoid that task deadlocking behind itself. Kept exactly as
        // it was.
        //
        // `this.executing.size > 0` was meant to catch that SAME case without
        // the caller having to say so, and instead caught every unrelated one
        // too: it is true the instant ANYTHING is executing, with no way to
        // tell "this is a sub-step of the thing that's running" from "this is a
        // brand new, independent request that happens to have arrived while
        // something else is busy". A live report on 2026-08-25 named the
        // consequence: a manual capability benchmark occupying the accelerator
        // and an ordinary chat turn assigned to the same host ran concurrently
        // with NO capacity check on either, because the chat call matched this
        // condition despite having nothing to do with the benchmark.
        //
        // The corrected test is whether THIS call is running inside the async
        // context `startTask()` opens around the currently-executing task's own
        // `taskFn`. AsyncLocalStorage propagates through every `await` and
        // nested async call inside that context, so a genuine re-entrant
        // sub-call is still recognised without the caller doing anything — and
        // an independent second request, which is not inside anyone's context,
        // now queues and waits its turn as the VRAM budget intends.
        if (bypassQueue || this._reentrancy.getStore()) {
            return taskFn();
        }
        return new Promise((resolve, reject) => {
            const task = {
                modelName,
                priority,
                taskFn,
                resolve,
                reject,
                sessionId,
                queuedAt: Date.now(),
            };
            this.queue.push(task);

            if (sessionId) {
                logAudit(sessionId, 'fleet', 'Task Queued', `Model ${modelName} added to FleetQueue.`, {
                    priority,
                    activeVram: this.activeVram,
                });
            }

            this.sortQueue();
            this.processQueue();
        });
    }

    sortQueue() {
        const pLevel = { high: 3, normal: 2, low: 1 };
        this.queue.sort((a, b) => {
            if (pLevel[a.priority] !== pLevel[b.priority]) {
                return pLevel[b.priority] - pLevel[a.priority];
            }
            return a.queuedAt - b.queuedAt;
        });
    }

    processQueue() {
        if (this.queue.length === 0) return;

        const sysVram = systemHardwareProfile?.vramGB || 0;

        for (let i = 0; i < this.queue.length; i++) {
            const task = this.queue[i];
            const sizeGB = parseFloat(MODEL_REGISTRY[task.modelName]?.size) || 0;
            const requiredVram = sizeGB + 1.5; // 1.5GB buffer for context overhead

            let canStart = false;

            if (sysVram === 0) {
                // CPU mode: strict sequential to prevent thread thrashing
                if (this.executing.size === 0) canStart = true;
            } else {
                // GPU mode: run concurrently if fits in VRAM, OR if it's the only task
                if (this.executing.size === 0 || this.activeVram + requiredVram <= sysVram) {
                    canStart = true;
                }
            }

            if (canStart) {
                this.queue.splice(i, 1);
                i--; // adjust index after removal
                this.startTask(task, requiredVram);
            }
        }
    }

    async startTask(task, requiredVram) {
        this.executing.add(task);
        this.activeVram += requiredVram;

        if (task.sessionId) {
            logAudit(
                task.sessionId,
                'fleet',
                'Model Executing',
                `Model ${task.modelName} is now executing.`,
                { vramCost: requiredVram, totalActiveVram: this.activeVram },
            );
        }

        try {
            // Every `enqueue()` call made from inside `taskFn` — directly, or
            // through any number of awaited nested functions — runs inside this
            // context and is recognised as re-entrant above.
            const result = await this._reentrancy.run(task, () => task.taskFn());
            task.resolve(result);
        } catch (e) {
            task.reject(e);
        } finally {
            this.executing.delete(task);
            this.activeVram -= requiredVram;
            this.processQueue();
        }
    }
}

const ollamaQueue = new FleetQueue();

export async function unloadModel(modelName) {
    // High priority to quickly clear VRAM for incoming requests
    return ollamaQueue.enqueue(modelName, 'high', async () => {
        try {
            await fetch(`${baseForModel(modelName)}/api/generate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeadersFor(baseForModel(modelName)) },
                body: JSON.stringify({ model: modelName, keep_alive: 0 }),
            });
            console.log(`[FLEET] Unloaded model: ${modelName}`);
        } catch (e) {
            console.error(`[FLEET] Failed to unload ${modelName}:`, e.message);
        }
    });
}

/**
 * Load one model into a host's memory ahead of a request that will need it.
 *
 * ── IT HAS NO CALLERS, ON PURPOSE, AND THAT IS RECORDED RATHER THAN HIDDEN ──
 *
 * `applyFleetState()` called this for all seven pillars at boot and no longer
 * does: boot is the moment CAIRN knows least about which model and which host,
 * so the load belongs on the first turn instead, where both are settled.
 *
 * Kept rather than deleted because it is a correct primitive and the reasoning
 * below is expensive to rediscover — a warm-up at the wrong context window is
 * not a warm-up. **But an unused export is exactly the class this codebase keeps
 * finding** (`requireFeature`, `defaultIdentityEngine`, `isModelCold`, and
 * `resolveForPillar` itself, which was unused while the product misrouted every
 * turn), so it is named here: if a future change wants eager loading, it should
 * argue for it against §59.3 rather than notice this sitting here and assume it
 * was meant to be called.
 */
/**
 * Which pillar's host assignment applies to a turn using this model?
 *
 * ── `meta.role` IS NOT A PILLAR KEY, AND WAS BEING USED AS ONE ──────────────
 *
 * `_assignPillarRoles` writes `meta.role = roles.join(', ')` — so a model
 * backing two pillars carries `"forge, crucible"`, and one backing none carries
 * the literal string `"unassigned"`. Passing either straight to
 * `resolveForPillar()` looks up `reg.pillars["forge, crucible"]`, misses, and
 * silently falls through to the default.
 *
 * It fails safe and it fails silently, which is the combination this codebase
 * keeps paying for: **an operator who pinned FORGE to an accelerator got the
 * default whenever their FORGE model also backed another pillar**, with the
 * panel showing the pin as saved. The single-role case worked, which is why it
 * would have survived any amount of testing on a machine with enough models.
 *
 * A PINNED role wins over an unpinned one when a model backs both: the pin is
 * the operator's explicit instruction and the alternative is choosing by list
 * order, which is not a decision anybody made.
 */
export function pillarForRouting(modelName) {
    const raw = MODEL_REGISTRY[modelName]?.role;
    if (!raw || raw === 'unassigned') return null;
    const roles = String(raw)
        .split(',')
        .map((r) => r.trim().toLowerCase())
        .filter(Boolean);
    if (!roles.length) return null;
    const pillars = loadInferenceEndpoints().pillars || {};
    return roles.find((r) => pillars[r]) || roles[0];
}

export async function warmModel(modelName, pillar = null) {
    // Low priority to prevent blocking interactive generations
    return ollamaQueue.enqueue(modelName, 'low', async () => {
        // Resolved once, so the host that is warmed and the host recorded as warm
        // cannot be different ones — the shape of the VRAM-flush defect in §58.5.
        const base = baseForModel(modelName, pillar);
        const warmOn = endpointForUrl(base)?.id || LOCAL_ENDPOINT_ID;
        try {
            await fetch(`${base}/api/generate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeadersFor(base) },
                // ── WARM AT THE SIZE THE REAL REQUEST WILL USE ───────────
                // Ollama loads a model AT a context size. Warming at its default
                // and then asking for 131,072 forces a reload on the first real
                // request, which undoes the warm-up this call exists to perform.
                // Housekeeping calls do not need a window; this one does,
                // precisely because its whole purpose is that the next call is
                // fast.
                body: JSON.stringify({
                    model: modelName,
                    prompt: '',
                    keep_alive: '24h',
                    // The demand floor included, for the same reason: the real
                    // request will use it, and warming at a different window is
                    // not warming.
                    options: {
                        num_ctx: numCtxFor(modelName, MODEL_REGISTRY, {
                            demandFloor: demandFloorFor(modelName),
                        }).tokens,
                    },
                }),
            });
            console.log(`[FLEET] Warming up model: ${modelName} on ${warmOn}`);
            markModelWarm(modelName, warmOn);
        } catch (e) {
            console.error(`[FLEET] Failed to warm ${modelName}:`, e.message);
        }
    });
}

function matchOverrideModel(overrideModel, modelRegistry) {
    if (!overrideModel || !modelRegistry) return null;
    if (modelRegistry[overrideModel]) return overrideModel;
    const cleanOverride = overrideModel.toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const key of Object.keys(modelRegistry)) {
        const cleanKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (
            cleanKey === cleanOverride ||
            cleanKey.includes(cleanOverride) ||
            cleanOverride.includes(cleanKey)
        ) {
            return key;
        }
    }
    return null;
}

/**
 * MODEL_REGISTRY as the operator should see it: the window each model will
 * ACTUALLY be given, and a benchmark shown only if it still counts.
 *
 * ── WHY THIS EXISTS RATHER THAN A SECOND FIELD ──────────────────────────────
 * The observed-demand floor is applied inside `numCtxFor`, at the moment a call
 * is made. Serving the raw `numCtx` alongside that would put one model's window
 * on screen as 4,096 while its requests went out at 8,544 — a figure that is
 * correct nowhere, shown to the person trying to work out why a model behaves as
 * it does. That is the same shape as the panel and the selector naming different
 * models for one role, which this area has already been rebuilt once to fix.
 *
 * So the served fields ARE the effective ones. `architectureMaxCtx` still carries
 * what the model could do, and the basis says which input decided it — including
 * `observed_demand`, so a raised window is legible as a raised window rather than
 * appearing as an unexplained number.
 */
export function effectiveModelRegistry() {
    const out = {};
    for (const [name, meta] of Object.entries(MODEL_REGISTRY || {})) {
        const resolved = numCtxFor(name, MODEL_REGISTRY, { demandFloor: demandFloorFor(name) });

        // ── A SUPERSEDED BENCHMARK IS NOT DISPLAYED AS A CURRENT ONE ────────
        // `getBestModelForCapability` now ignores results from an older grader, and a
        // panel still showing "30.0 t/s · 71%" for a figure selection refuses to
        // use puts the operator's explanation of the fleet at odds with the
        // fleet. The existing "not benchmarked" rendering already carries a
        // reason field for precisely this — a refused benchmark and a missing one
        // are both "not benchmarked", and only one has something to act on — so
        // this reuses it rather than adding a second way to say the same thing.
        const supersededBenchmarks =
            meta?.benchmarks && !benchmarkIsCurrent(meta.benchmarks)
                ? {
                      ...meta.benchmarks,
                      tps: null,
                      tpsRejectedReason:
                          'Recorded by an earlier version of the benchmark, which graded differently — half its assertions were never checked. Re-run the fleet benchmark to get a comparable figure.',
                      passed: null,
                      total: null,
                      scores: null,
                      superseded: true,
                  }
                : null;
        // Untouched where the probe has not produced a window yet: `numCtxFor`
        // returns its disclosed default in that case, and writing the default
        // into the field would turn "probing…" into a stated measurement.
        if (!Number.isFinite(meta?.numCtx) || meta.numCtx <= 0) {
            out[name] = supersededBenchmarks ? { ...meta, benchmarks: supersededBenchmarks } : meta;
            continue;
        }
        out[name] = {
            ...meta,
            numCtx: resolved.tokens,
            contextBasis: resolved.basis,
            contextReason: resolved.reason ?? meta.contextReason ?? null,
            ...(supersededBenchmarks ? { benchmarks: supersededBenchmarks } : {}),
        };
    }
    return out;
}

/**
 * Settle which model each pillar uses, and free what nothing needs.
 *
 * ── THIS WAS THE SECOND BOOT WARM-LOAD, AND THE ONE THAT MATTERED ───────────
 *
 * Found by RUNNING the server after the splash pre-warm had already been
 * removed, which is the only reason it was found at all — reading the boot block
 * gave every appearance of a node that loads nothing. The log said otherwise:
 *
 *     [FLEET] Warming up model: llama3.2:1b on local
 *     [FLEET] Warming up model: qwen2.5-coder:14b on local
 *     [FLEET] Warming up model: llama3.1:8b on local
 *     [FLEET] VRAM Budget cap (20.4GB) reached. Model qwen3.5:35b-a3b (23.9GB)
 *             deferred to JIT warm loading.
 *
 * Standing lesson 1, paid for again inside the sitting that quotes it.
 *
 * ── THREE DEFECTS, AND THE SECOND IS THE OPERATOR'S REPORT ──────────────────
 *
 * 1. **It warmed all seven pillars' models at boot**, for the same reason the
 *    splash block did and with the same answer: boot is the moment it knows
 *    least about which model and which host. The load belongs on the first turn.
 *
 * 2. **One VRAM budget, computed from THIS machine, charged for every host.**
 *    `qwen3.5:35b-a3b` in the log above lives on the accelerator and was
 *    deferred because this desktop's 20.4GB was "full" — of models that are also
 *    not all here. So the accelerator's own memory went unused while its models
 *    were rationed against a number describing a different computer, and a local
 *    model could be deferred because a remote one had spent the budget.
 *
 * 3. **The unload sweep reached other people's hardware.** `unloadModel()`
 *    resolves through `baseForModel()`, so every model on the accelerator that
 *    was not in this node's active set got `keep_alive: 0` — at every boot, on a
 *    host CAIRN is a guest on. Same defect as the pre-warm's VRAM flush, in a
 *    second place, found the same way.
 *
 * What it does now: resolve the allocation, report it per host, and free VRAM on
 * THIS machine only. Nothing is loaded — `runLocalModel` loads a model on the
 * host resolved for the turn that needs it.
 */
export async function applyFleetState() {
    await refreshModels();
    const activeModelsList = [
        getBestModelForCapability('cairn'),
        getBestModelForCapability('path'),
        getBestModelForCapability('beacon'),
        getBestModelForCapability('compass'),
        getBestModelForCapability('atlas'),
        getBestModelForCapability('forge'),
        getBestModelForCapability('crucible'),
    ].filter(Boolean);

    const activeModels = new Set(activeModelsList);

    // Per host, because memory is. The budget is only computable for this
    // machine — Ollama does not report a remote host's memory — so a remote
    // host's allocation is reported as a size, not measured against a ceiling
    // CAIRN would have to invent. A number you cannot compute is never zero.
    const hostMem =
        systemHardwareProfile?.effectiveMemoryGB ||
        systemHardwareProfile?.vramGB ||
        systemHardwareProfile?.ramGB ||
        16;
    const localBudgetGB = Math.max(12, hostMem * 0.85);
    const byHost = new Map();

    for (const model of activeModels) {
        const sizeGB = parseFloat(MODEL_REGISTRY[model]?.size) || 0;
        const host = endpointForUrl(baseForModel(model))?.id || LOCAL_ENDPOINT_ID;
        const entry = byHost.get(host) || { models: [], totalGB: 0 };
        entry.models.push(model);
        entry.totalGB += sizeGB;
        byHost.set(host, entry);
    }

    for (const [host, entry] of byHost) {
        const where = host === LOCAL_ENDPOINT_ID ? 'this machine' : host;
        const over =
            host === LOCAL_ENDPOINT_ID && entry.totalGB > localBudgetGB
                ? ` — over this machine's ${localBudgetGB.toFixed(1)}GB working budget, so they will not all stay resident at once`
                : '';
        console.log(
            `[FLEET] Allocated on ${where}: ${entry.models.join(', ')} (${entry.totalGB.toFixed(1)}GB)${over}. Loaded on first use.`,
        );
    }

    // ── FREEING VRAM IS SCOPED TO THIS MACHINE ──────────────────────────────
    //
    // Reclaiming memory here is worth doing: a benchmark leaves several models
    // resident and this node owns that VRAM. Reclaiming it on an accelerator is
    // not the same act — CAIRN cannot tell its own stale model from one another
    // client is mid-generation on, and guessing costs somebody else their work.
    for (const model of Object.keys(MODEL_REGISTRY)) {
        if (model.toLowerCase().includes('embed')) continue;
        if (activeModels.has(model)) continue;
        const host = endpointForUrl(baseForModel(model))?.id || LOCAL_ENDPOINT_ID;
        if (host !== LOCAL_ENDPOINT_ID) continue;
        await unloadModel(model);
    }
    console.log(`[FLEET] Fleet allocation applied across ${byHost.size} host(s). No model was loaded.`);
}

// Map capability to fleet role across the Enterprise Pillars.
// Module-scoped so outcome-based routing can resolve the same role a capability
// would have resolved to, and therefore honour the same user overrides.
/** Reported once per model, not once per call: this is configuration, not an event. */
const _thinkingBudgetReported = new Set();

const CAPABILITY_TO_ROLE = {
    cairn: 'cairn',
    security: 'cairn',
    whitelist: 'cairn',
    path: 'path',
    workflow: 'path',
    routing: 'path',
    orchestration: 'path',
    beacon: 'beacon',
    general: 'beacon',
    chat: 'beacon',
    compass: 'compass',
    governance: 'compass',
    audit: 'compass',
    reasoning: 'compass',
    atlas: 'atlas',
    rag: 'atlas',
    memory: 'atlas',
    knowledge: 'atlas',
    forge: 'forge',
    coding: 'forge',
    crucible: 'crucible',
    execution: 'crucible',
    sandbox: 'crucible',
    os: 'forge',
    // Backward compatibility mappings
    planner: 'path',
    synthesiser: 'compass',
};

export function getBestModelForCapability(requiredCapability) {
    let bestModel = null;
    let maxScore = -Infinity;
    const fallback = Object.keys(MODEL_REGISTRY)[0] || 'llama3:latest';

    const preferredRole = CAPABILITY_TO_ROLE[requiredCapability] || 'beacon';

    const rolePrefs = (rolePreferences && rolePreferences[preferredRole]) || {};
    const speedWeight = clampWeight(rolePrefs.speedWeight);
    const accuracyWeight = clampWeight(rolePrefs.accuracyWeight);

    // ── AN OPERATOR CHOICE IS HONOURED, BUT NOT AGAINST THE PILLAR CONTRACT ──
    // Every `return matched` below used to be unconditional. See
    // installedModelMeetsRole for what that let through on a live machine — a
    // 122B chat model in the embedding pillar and a 30B model gating every tool
    // call. Refusals are reported once per (role, model) so the operator is told
    // rather than quietly corrected, and reported ONCE rather than on every one
    // of the hundreds of calls this function takes per session.
    const acceptOverride = (candidate, source) => {
        const matched = matchOverrideModel(candidate, MODEL_REGISTRY);
        if (!matched) return null;
        const fit = installedModelMeetsRole(matched, preferredRole);
        if (fit.ok) return matched;
        reportRejectedPillarOverride(preferredRole, matched, source, fit.reason);
        return null;
    };

    // 1. Check for explicit user overrides or role configurations in fleetConfig
    if (fleetConfig.overrides && fleetConfig.overrides[preferredRole]) {
        const accepted = acceptOverride(fleetConfig.overrides[preferredRole], 'override');
        if (accepted) return accepted;
    }
    if (fleetConfig[preferredRole] && fleetConfig[preferredRole].model) {
        const accepted = acceptOverride(fleetConfig[preferredRole].model, 'pillar pin');
        if (accepted) return accepted;
    }
    // Backward compatibility fallback check for older 3-role overrides
    if (preferredRole === 'beacon' && fleetConfig.overrides?.chat) {
        const accepted = acceptOverride(fleetConfig.overrides.chat, 'legacy chat override');
        if (accepted) return accepted;
    }
    if (preferredRole === 'compass' && fleetConfig.overrides?.synthesiser) {
        const accepted = acceptOverride(fleetConfig.overrides.synthesiser, 'legacy synthesiser override');
        if (accepted) return accepted;
    }
    if ((preferredRole === 'path' || preferredRole === 'forge') && fleetConfig.overrides?.planner) {
        const accepted = acceptOverride(fleetConfig.overrides.planner, 'legacy planner override');
        if (accepted) return accepted;
    }

    const availableMem =
        systemHardwareProfile?.effectiveMemoryGB ||
        systemHardwareProfile?.vramGB ||
        systemHardwareProfile?.ramGB ||
        8;

    /**
     * Score every candidate in `entries` and return the best, or null if none
     * clears the disqualification floor. Identical to the single pass this
     * function used to make over the whole registry — factored out so it can be
     * run TWICE: once narrowed to a pinned host, once over everything, rather
     * than becoming two copies of one scoring decision that drift apart the
     * first time somebody edits only one of them.
     */
    /**
     * @returns {{name: string|null, score: number}} `name` is null only when
     *   `entries` is empty. Otherwise it is always the highest-scoring
     *   candidate, DISQUALIFIED OR NOT — matching this function's behaviour
     *   before the pinned-host pass existed, where a fully-disqualified
     *   registry still returned its least-bad member rather than nothing.
     *   Callers that need to know whether the winner actually cleared a
     *   requirement read `score` themselves; see the pinned-host branch below,
     *   which is the one place that has ever needed to.
     */
    function scoreEntries(entries) {
        let bestModel = null;
        let maxScore = -Infinity;

        for (const [name, meta] of entries) {
            let score = 0;
            const sizeGB = parseFloat(meta.size) || 0;

            // ── WHOSE MEMORY IS THE LIMIT? (ADR-0022 §8) ─────────────────────────
            //
            // Both terms below measure a model against THIS machine's memory. That
            // was the only memory there was until the fleet learned to enumerate
            // more than one host — and then the registry filled up with models
            // living on an accelerator while these two lines went on judging them
            // against the desktop that will never load them.
            //
            // The effect was total, not marginal: -10000 is the disqualification
            // score, so **every model too large for this machine was unselectable no
            // matter which machine it was on.** An operator who bought an
            // accelerator specifically to run a 122B could not have it assigned to
            // any pillar, and `/api/system/health` told them why in a sentence about
            // their desktop's RAM. The accelerator was reachable, enumerated,
            // benchmarkable and unusable.
            //
            // ── THE REMOTE EQUIVALENT NOW EXISTS WHERE IT IS DECLARED ────────────
            //
            // CAIRN still has no MEASUREMENT of an accelerator's memory — Ollama's
            // API does not report it, and inventing a number is standing lesson 3
            // in the flesh. But `hostFromEndpoint()` (ADR-0022, item 11) gives an
            // operator a place to STATE it, which is not a guess, the same way
            // `principal.json` lets them state a role CAIRN cannot otherwise check.
            // An endpoint with no declared hardware still gets no term at all: a
            // model too large for an undeclared host fails at generation with
            // Ollama's own allocation message, which names the shortfall precisely
            // and remains a better answer than a number made up here.
            const candidateEndpoint = endpointForUrl(baseForModel(name, preferredRole));
            const runsHere = (candidateEndpoint?.id || LOCAL_ENDPOINT_ID) === LOCAL_ENDPOINT_ID;

            if (runsHere) {
                // 1. HARDWARE LIMITER (Dynamic Effective Memory limit)
                if (sizeGB > availableMem - 1) {
                    score -= 10000;
                }

                // 2. Size Penalty (Reward efficiency unless high-mem workstation)
                if (availableMem < 32) {
                    score -= sizeGB * 2;
                }
            } else {
                const remoteHeadroomGB = hostFromEndpoint(candidateEndpoint)?.headroomGB;
                if (remoteHeadroomGB) {
                    if (sizeGB > remoteHeadroomGB - 1) {
                        score -= 10000;
                    }
                    if (remoteHeadroomGB < 32) {
                        score -= sizeGB * 2;
                    }
                }

                if (PINNED_LOCAL[preferredRole]) {
                    // ── A PILLAR THAT CANNOT LEAVE THIS MACHINE CANNOT BE ASSIGNED A
                    //    MODEL THAT ISN'T ON IT ──────────────────────────────────────
                    //
                    // Removing the memory penalty from a remote model (above) was
                    // correct for every pillar EXCEPT this one: it was never a
                    // statement that a remote model is fine for CAIRN, only that this
                    // machine's memory is the wrong axis to judge it on. Nothing
                    // filled the gap that left, and a remote model with a strong
                    // benchmark could out-score every local candidate on ordinary
                    // merit — found live, verifying this exact fix, when a
                    // Spark-resident model with real benchmark data won CAIRN's slot
                    // outright. `PINNED_LOCAL` already states why this pillar cannot
                    // leave; a model it cannot reach without a network round trip is
                    // disqualified the same way a missing capability is, not merely
                    // deprioritised.
                    score -= 10000;
                }
            }

            // ── 3. ROLE FIT, FROM CAPABILITY RATHER THAN FROM THE NAME ───────────
            //
            // This was a table of `name.includes(...)` bonuses, and it failed in both
            // directions at once when two dense agentic models arrived in August 2026:
            //
            //   muse-glimmer:30b   matched NONE of the seven roles' substrings, so it
            //                      could never be auto-assigned whatever it scored.
            //   qwen3.8:27b        contained "qwen", which was +1500 for CAIRN — the
            //                      trust gate with a sub-30ms budget.
            //
            // It was also wrong about models already installed: `nomic-embed-text` was
            // offered for FORGE, and `phi` scored for ATLAS because "phi" appears in
            // the ATLAS substring list, not because it embeds anything.
            //
            // `ROLE_REQUIREMENTS` in modelAdvisor.js already expresses each role as
            // capabilities — ATLAS *requires* `embedding`, PATH and FORGE *require*
            // `tools` — and the advisor has used it since 2026-08-12. Two
            // implementations of one decision, with the honest one not on the path the
            // operator hits: the same shape as `detectLanguage` in handover §4.
            const n = name.toLowerCase();
            let hasDomainBonus = false;

            const caps = capabilitiesOf(name, meta);
            const spec = ROLE_REQUIREMENTS[preferredRole];

            if (spec) {
                // A hard requirement is a filter, not a preference. An embedding model
                // in a chat slot produces vectors where prose was expected, and a
                // model with no tool calling in PATH cannot route.
                const missing = spec.requires.filter((c) => !caps.includes(c));
                // `excludes` is read HERE as well as in autoAssignSotaFleetRoles.
                // The exclusion used to exist only in that function, so this one —
                // the one that actually picks the model at runtime — would rank
                // nomic-embed-text for BEACON on score alone. See the note on
                // ROLE_REQUIREMENTS for why it is declared once rather than written
                // out in each place that needs it.
                const disqualified = (spec.excludes || []).some((c) => caps.includes(c));
                if (missing.length > 0 || disqualified) {
                    score -= 10000;
                } else {
                    const preferred = spec.prefers.filter((c) => caps.includes(c)).length;
                    if (preferred > 0) {
                        score += preferred * 1500;
                        hasDomainBonus = true;
                    }
                }

                // ── CAIRN'S LATENCY CEILING IS A REQUIREMENT, NOT A TASTE ────────
                // The trust gate is on every tool call with a sub-30ms budget and is
                // pinned local precisely because it must not wait. A 27B dense model
                // cannot meet that on consumer hardware, and the old table would have
                // put one there for containing "qwen".
                // Read from the table, so this and `autoAssignSotaFleetRoles` and
                // `meetsRole` are all consulting one number rather than three copies of
                // it that agreed until somebody changed one.
                const roleCap = ROLE_REQUIREMENTS[preferredRole]?.maxParamsB;
                if (roleCap) {
                    const params = parseParamsB(name);
                    if (params !== null && params > roleCap) {
                        score -= 10000;
                    }
                }
            }

            // Coding is the one capability the registry publishes no badge for, so it
            // cannot be read structurally. Tier 2 outcome routing is the honest
            // discriminator and takes over once this machine has evidence; until then
            // a name hint is better than nothing, and is deliberately small enough to
            // be overturned by one real measurement.
            if ((preferredRole === 'forge' || preferredRole === 'crucible') && /coder|code/.test(n)) {
                score += 1200;
                hasDomainBonus = true;
            }

            // 4. Empirical Benchmarks (Speed & Accuracy)
            //
            // ── A RESULT FROM A SUPERSEDED GRADER IS ABSENT, NOT LOW ─────────────
            // `benchmarks` was read whenever it existed. On 2026-08-10 the harness
            // gained real tool-argument capture — before it, `expectedArgsRegex` on
            // eight of sixteen tasks was never checked and those tasks passed on a
            // tool-name match alone — and the suite changed size the same day. Scores
            // from before and after are not the same measurement, and both were in
            // this column: a July 12/17 at 71% ranked above an August 2/16 at 13%
            // because of when it ran, not because of the model.
            //
            // Absent is a state this function already handles honestly, three lines
            // down. A stale number dressed as a current one is not.
            const benchmarks = benchmarkIsCurrent(meta.benchmarks) ? meta.benchmarks : null;
            if (benchmarks) {
                // ── AND AN UNMEASURED SPEED IS NOT A SPEED OF ZERO ───────────────
                // This was `meta.benchmarks.tps || 0`, and `persistModelResult`
                // refuses to WRITE a zero for exactly this reason, in a comment that
                // names this line: "getBestModelForCapability multiplies tps into its score,
                // and 0 is a legitimate-looking value that silently penalises a model
                // whose benchmark failed for reasons that have nothing to do with the
                // model." The write path was careful and the read path then did the
                // thing the write path had refused.
                //
                // Nine of fourteen recorded models carry `tps: null`. Each took a 0
                // here while one model with a measurement took +1113 — larger than
                // the coding bonus and comparable to a capability bonus, awarded for
                // having been benchmarked rather than for being fast.
                //
                // A model with no measurement is neither rewarded nor punished: the
                // speed term does not apply to it, and the rest of the score decides.
                if (
                    typeof benchmarks.tps === 'number' &&
                    Number.isFinite(benchmarks.tps) &&
                    benchmarks.tps > 0
                ) {
                    score += benchmarks.tps * 10 * speedWeight;
                }

                // Reward correctness with domain-specific accuracy and sample-size confidence
                let passRate = 0;
                let totalTasks = benchmarks.total || 0;

                const domainKey =
                    preferredRole === 'forge' || preferredRole === 'crucible'
                        ? 'coding'
                        : preferredRole === 'compass'
                          ? 'reasoning'
                          : preferredRole === 'atlas'
                            ? 'memory'
                            : null;
                if (domainKey && benchmarks.scores && benchmarks.scores[domainKey]) {
                    const ds = benchmarks.scores[domainKey];
                    if (ds.total > 0) {
                        passRate = ds.passed / ds.total;
                        totalTasks = ds.total;
                    }
                } else if (typeof benchmarks.passed === 'number' && totalTasks > 0) {
                    passRate = benchmarks.passed / totalTasks;
                }

                if (totalTasks > 0) {
                    const confidence = Math.min(1.0, totalTasks / 10);
                    score += passRate * confidence * 2500 * accuracyWeight;
                }

                if (hasDomainBonus) score += 1000;
            } else {
                // Fallback heuristics if no benchmark data exists yet
                if (hasDomainBonus) score += 1000;
            }

            if (score > maxScore) {
                maxScore = score;
                bestModel = name;
            }
        }
        return { name: bestModel, score: maxScore };
    }

    // ── A HOST PIN IS A DECISION, AND SELECTION USED TO IGNORE IT ────────────
    //
    // "Which host runs which role" pins PATH/BEACON/COMPASS/ATLAS/FORGE/CRUCIBLE
    // to `dgx-spark`. This function is what actually picks each pillar's MODEL,
    // and it never consulted that pin at all — it scored the whole registry on
    // capability and benchmarks alone. So CRUCIBLE, pinned to the accelerator,
    // was assigned `qwen2.5-coder:14b`: a model that exists ONLY on this
    // desktop. Nothing was wrong with the pick in isolation — it is the best
    // local coder available — but the operator's host decision had zero pull on
    // it, and the SOTA panel showing "local desktop models only" is the same
    // gap in the cloud-recommendation path (see `fetchWebRecommendations`).
    //
    // Reported live, 2026-08-25, from a screenshot of exactly this: a pillar
    // pinned to the Spark, running a model that has never been near it.
    //
    // ── WHY A PREFERENCE PASS RATHER THAN A HARD FILTER ──────────────────────
    //
    // A hard filter — "this pillar may ONLY use a model resident on its pinned
    // host" — can leave a pillar with nothing at all, the day the operator pins
    // a host before pulling anything onto it. This codebase's standing rule is
    // the opposite of that: `loadInferenceEndpoints()` falls back to local
    // rather than refusing, discovery never adds without consent, and an
    // unreachable assignment fails over rather than fails closed. Consistent
    // with that, the pinned host gets FIRST REFUSAL — scored on its own,
    // exactly as the full registry is — and only if nothing there clears the
    // hard-requirement floor does this fall through to the ordinary,
    // whole-registry pass. A model that fails a hard requirement (ATLAS needs
    // `embedding`, PATH needs `tools`) is disqualified there exactly as it
    // would be here; the pin narrows WHERE to look first, not WHAT counts.
    // ── AN UNPINNED PILLAR FOLLOWS THE OPERATOR'S DEFAULT TOO ────────────────
    //
    // The live report's own registry has only FORGE and CRUCIBLE in `pillars`
    // explicitly; PATH, BEACON, COMPASS and ATLAS carry no per-pillar entry at
    // all and show as "Default (dgx-spark)" in the panel — they run on the
    // Spark because `resolveForPillar()`/`baseForModel()` already fall back to
    // `reg.defaultId` for an unassigned pillar. Reading only `pillars[role]`
    // here would have left those four exactly as blind as CRUCIBLE was: this
    // is the SAME effective host resolution the routing layer uses, applied to
    // which model gets picked rather than only to where the call goes.
    //
    // Safe to reuse: `reg.defaultId` can only be non-local because an operator
    // explicitly set it — a remote `OLLAMA_URL` or a `default` field naming a
    // removed endpoint both resolve to `local` (ADR-0022 §9-era guarantee), so
    // this never treats a guess as a decision.
    const reg = loadInferenceEndpoints();
    const pinnedHostId = reg.pillars?.[preferredRole] || reg.defaultId || null;
    // ── FALLING BACK TO THE DEFAULT MUST NOT REACH A PILLAR THAT CANNOT LEAVE
    //    THIS MACHINE ─────────────────────────────────────────────────────────
    // `reg.pillars.cairn` can never legitimately be remote — the registry
    // refuses that entry at load, per ADR-0010 §1 — but falling back to
    // `reg.defaultId` above has no such refusal built in, and the operator's
    // default IS remote in the exact configuration this fix was written for.
    // Without this line, CAIRN's own gate would have been offered the Spark's
    // models the moment the desktop stopped being the default — the trust gate
    // must fail closed with no network and has a sub-30ms budget, so it stays
    // pinned regardless of what the fallback resolves to elsewhere.
    if (pinnedHostId && pinnedHostId !== LOCAL_ENDPOINT_ID && !PINNED_LOCAL[preferredRole]) {
        const onPinnedHost = Object.entries(MODEL_REGISTRY).filter(([name]) =>
            endpointsForModel(name).includes(pinnedHostId),
        );
        const pinned = scoreEntries(onPinnedHost);
        // ── A DISQUALIFIED WINNER IS NOT A WINNER ────────────────────────────
        //
        // `scoreEntries` always names its highest scorer, even a disqualified
        // one — that is what lets the WHOLE-REGISTRY pass below keep its
        // original behaviour of never returning nothing. The pinned-host pass
        // is the one place that distinction actually matters: without this
        // check, a pillar pinned to a host holding only models that fail its
        // hard requirement (wrong capability, over the size ceiling) would be
        // assigned one of them anyway, instead of falling through to a local
        // model that actually qualifies.
        //
        // Every disqualification in this function is `score -= 10000`, alone
        // or stacked; every legitimate score for a REMOTE candidate starts at
        // 0 (the local memory/size terms above are skipped for it) and only
        // ever goes up. `-1000` sits with room on both sides of that line.
        const DISQUALIFIED_FLOOR = -1000;
        if (pinned.name && pinned.score > DISQUALIFIED_FLOOR) return pinned.name;
    }

    return scoreEntries(Object.entries(MODEL_REGISTRY)).name || fallback;
}

/**
 * Choose a model using MEASURED outcomes where the evidence supports it, falling
 * back to `getBestModelForCapability` where it does not.
 *
 * Two rules keep this honest:
 *
 * 1. An explicit user override always wins. If the operator pinned a model to a
 *    role, silently routing around it because CAIRN believes it knows better would
 *    make the setting a lie. Measurement informs the default, not the instruction.
 *
 * 2. The basis of the choice is returned, not hidden. `basis: 'heuristic'` means
 *    "this is a guess from the model's name"; `basis: 'measured'` means "this model
 *    has actually passed verification more often for this kind of work". Callers
 *    can say which, and the operator can tell an inference from a record.
 *
 * @returns {{model: string, basis: 'heuristic'|'override'|'measured', reason: string}}
 */
export function getRoutedModel(requiredCapability, { source = null, role: explicitRole = null } = {}) {
    // ── WHY THE ROLE CAN BE STATED RATHER THAN INFERRED ──────────────────────
    // `CAPABILITY_TO_ROLE` is an inverse of a many-to-one map, so it cannot be
    // right for every caller: two pillars share `coding` (FORGE, CRUCIBLE) and two
    // share `general` (CAIRN, BEACON), and the table has to pick one of each. That
    // is fine when the caller only has a capability. It is wrong when the caller
    // knows precisely which pillar it is running, which the agent runner does.
    //
    // Before this parameter existed, a CRUCIBLE step resolved to COMPASS and read
    // COMPASS's pin — so an operator who pinned CRUCIBLE was routed around, which
    // is the one thing the pin exists to prevent.
    //
    // The capability still selects the EVIDENCE. Only the role — whose pin, whose
    // preferences — is taken from the caller when it knows.
    const role = explicitRole || CAPABILITY_TO_ROLE[requiredCapability] || 'beacon';
    const heuristic = () => getBestModelForCapability(explicitRole || requiredCapability);

    const pinned = fleetConfig?.overrides?.[role] || fleetConfig?.[role]?.model;
    if (pinned && matchOverrideModel(pinned, MODEL_REGISTRY)) {
        return {
            model: heuristic(),
            basis: 'override',
            reason: `${role} is pinned to '${pinned}' in fleet settings; measured routing does not override an explicit choice.`,
        };
    }

    // A pillar with no capability has no evidence pool to consult — ATLAS declares
    // `capability: null` because an embedding model has no ReAct competence to
    // measure. Said explicitly rather than left to `WHERE capability = NULL`
    // matching nothing in SQL and arriving at the same place by accident, which
    // would have been a correct-looking answer nobody could account for.
    if (!requiredCapability) {
        return {
            model: heuristic(),
            basis: 'heuristic',
            reason: `${role} declares no measurable capability, so there is no outcome evidence to route on; using name/role heuristics.`,
        };
    }

    try {
        const { selectModel } = _routingModule || {};
        if (!selectModel) {
            // Not loaded yet. Start loading so the NEXT call can be measured, and be
            // explicit that this one was not.
            initOutcomeRouting().catch(() => {});
            return {
                model: heuristic(),
                basis: 'heuristic',
                reason: 'Outcome routing not initialised yet; using name/role heuristics.',
            };
        }
        // `source` scopes the evidence to the question actually being asked. The
        // capability vocabulary is deliberately NOT overloaded to carry it (no
        // 'agent:coding' keys): CAPABILITY_TO_ROLE is keyed on these names and an
        // unrecognised one silently resolves to 'beacon', which would have checked
        // the wrong role's pin and quietly broken "a pinned model is never routed
        // around" on exactly the path this parameter exists to serve.
        return selectModel(requiredCapability, heuristic, Object.keys(MODEL_REGISTRY), { source });
    } catch (e) {
        return {
            model: heuristic(),
            basis: 'heuristic',
            reason: `Outcome routing unavailable (${e.message}); using name/role heuristics.`,
        };
    }
}

let _routingModule = null;
let _routingInit = null;

/** Called once at startup. Keeps getRoutedModel synchronous for existing callers. */
export async function initOutcomeRouting() {
    if (_routingModule) return true;
    if (!_routingInit) {
        _routingInit = (async () => {
            try {
                const mod = await import('../learning/outcomeRouting.js');
                mod.initRouting();
                _routingModule = mod;
                return true;
            } catch (e) {
                console.warn(`[FLEET] Outcome routing disabled: ${e.message}`);
                _routingModule = null;
                _routingInit = null; // allow a later retry
                return false;
            }
        })();
    }
    return _routingInit;
}

/**
 * Record a verified outcome against the model that produced it.
 *
 * Async and self-initialising rather than a no-op when routing has not been booted.
 * Outcomes are the scarce input here — they arrive only when real work completes,
 * and one silently dropped because a module had not loaded is one the system can
 * never recover. Reading a stale routing table is a mild cost; losing evidence is
 * a permanent one.
 */
export async function recordModelOutcome(payload) {
    try {
        if (!_routingModule) await initOutcomeRouting();
        return _routingModule?.recordOutcome(payload) ?? false;
    } catch (e) {
        console.warn(`[FLEET] Outcome not recorded: ${e.message}`);
        return false;
    }
}

/** Operator-facing view of what the routing evidence currently says. */
export function getRoutingReport() {
    try {
        return _routingModule?.routingReport() ?? {};
    } catch {
        return {};
    }
}

/**
 * Below this length a repeat is not yet evidence of a loop.
 *
 * Short answers legitimately repeat: a list with a recurring stem, a table, a
 * code block. The threshold has to sit past the point where a genuine answer
 * would have finished, or the detector truncates good work.
 */
const LOOP_SCAN_MIN_CHARS = 1200;

/** Shortest and longest repeating unit worth looking for. */
const LOOP_MIN_PERIOD = 8;
const LOOP_MAX_PERIOD = 600;

/**
 * How many times a block of a given length must repeat before it counts.
 *
 * Short blocks repeat innocently — "the ", a bullet stem, an indent — so they
 * have to repeat more often to mean anything. A 400-character passage appearing
 * twice back to back is already a loop.
 */
function minRepeatsForPeriod(period) {
    // A very short cycle — "Yes. ", "I think " — has to run a long way before it
    // is anything but ordinary English. Twenty consecutive repeats of an
    // eight-character block is a hundred and sixty characters of nothing else,
    // which no legitimate answer produces.
    if (period < 24) return 20;
    if (period < 60) return 6;
    if (period < 150) return 4;
    if (period < 400) return 3;
    return 2;
}

/**
 * Is the tail of this text a block repeating itself?
 *
 * Answers the question `repeat_last_n` cannot. Ollama's repetition penalty works
 * over a token lookback — 64 by default, 512 as CAIRN now sets it — so a model
 * cycling a block longer than that window is never penalised for it and will
 * produce the same passage until something else stops it.
 *
 * ── THE FIRST VERSION OF THIS GUESSED THE PERIOD, AND SO FOUND NOTHING ───────
 * It tested a fixed list of block lengths (30, 60, 120, 300, 800) and asked
 * whether the tail repeated at exactly one of them. Real loops do not oblige: a
 * sentence a model gets stuck on is whatever length that sentence happens to be.
 * Checked against a 55-character sentence repeated 40 times — the plainest
 * possible case — it returned null, as it did for every other loop tried. It was
 * shipped-shaped and detected nothing.
 *
 * So the period is SEARCHED, not assumed: the shortest p for which the last p
 * characters equal the p before them. Then the repeat is extended backwards to
 * count how long the cycle has been running.
 *
 * Deliberately conservative in what it will act on. A false positive truncates a
 * legitimate answer, which is worse than a loop the operator can see and stop,
 * so only EXACT repeats count. Near-repeats — the same sentence with one number
 * changed — are left alone.
 *
 * @returns {{length:number, repeats:number, sample:string}|null}
 */
export function detectTailRepetition(text) {
    const s = String(text || '');
    if (s.length < LOOP_SCAN_MIN_CHARS) return null;

    // Only the tail is examined. A block repeated early and then abandoned is not
    // a runaway, and scanning the whole text would make the cost grow with the
    // response while answering a question about its end.
    const tail = s.slice(-4000);
    const maxPeriod = Math.min(LOOP_MAX_PERIOD, Math.floor(tail.length / 2));

    for (let period = LOOP_MIN_PERIOD; period <= maxPeriod; period++) {
        const block = tail.slice(-period);
        if (tail.slice(-period * 2, -period) !== block) continue;

        // Whitespace, or a block built from one or two distinct characters, is
        // formatting rather than a loop — a code fence's indentation and a rule
        // of dashes both land here.
        if (!/\S/.test(block)) continue;
        if (new Set(block.replace(/\s/g, '')).size <= 2) continue;

        let repeats = 2;
        while (
            tail.length >= period * (repeats + 1) &&
            tail.slice(-period * (repeats + 1), -period * repeats) === block
        ) {
            repeats++;
        }

        if (repeats >= minRepeatsForPeriod(period)) {
            return { length: period, repeats, sample: block.trim().slice(0, 80) };
        }
        // A shorter period that did not repeat often enough does not rule out a
        // longer one: "ab ab ab cd" repeats at 3 twice and at 12 not at all, and
        // the answer for a loop is whichever period actually sustains. Keep going.
    }
    return null;
}

/**
 * Run a local Ollama model and return the full text response.
 *
 * @param {string} modelName    - Ollama model identifier
 * @param {Array} messages     - Chat messages array
 * @param {string} systemPrompt - Optional system prompt
 * @param {function} broadcastMsg - Optional WebSocket broadcast fn for token streaming
 * @param {object} format       - Optional JSON schema for structured output (Ollama format field)
 * @returns {Promise<string>} Full generated text
 * @param {boolean} returnStats  - Return an object with text and telemetry instead of just text
 * @param {AbortSignal} globalAbortSignal - Optional external signal to cancel generation
 */
/**
 * Was this a "the host is not there" failure, or something the host said?
 *
 * Only a CONNECT-level failure is worth failing over from. An HTTP error is the
 * host answering — a bad model tag, an allocation it could not satisfy — and
 * re-sending that request to a different machine would ask a second host the same
 * bad question and produce a second identical failure, having burned the time.
 *
 * Node's fetch wraps connect errors in a TypeError whose `cause` carries the code,
 * so the code is read from `cause` first and the message only as a fallback for
 * runtimes that do not populate it.
 */
export function isHostUnreachableError(e) {
    const code = e?.cause?.code || e?.code || '';
    if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE'].includes(code)) {
        return true;
    }
    const msg = String(e?.message || '');
    return /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|socket hang up|network|other side closed/i.test(
        msg,
    );
}

/**
 * A host stopped answering mid-turn. Find somewhere else to run, or admit there
 * is nowhere.
 *
 * Returns the endpoint to retry on, or null — and null means "let the original
 * error stand", which is the honest outcome when the fleet really is down.
 *
 * ── THE FALLBACK IS ANNOUNCED, NOT ABSORBED ─────────────────────────────────
 * Same rule `resolveForPillar` states at length: a 122B on an accelerator and a
 * 2B on this desktop are not interchangeable, and an operator who believes they
 * got the first has been misled by silence. A mid-session failover is the case
 * where that matters MOST, because nothing about the operator's request changed —
 * they asked the same question twice and would have no way to account for two
 * different answers.
 */
export async function recoverFromDeadHost({ error, endpoint, pillar, modelName, broadcastMsg }) {
    if (!isHostUnreachableError(error)) return null;

    noteEndpointUnreachable(endpoint.id, `request failed: ${error.message}`);

    let next = null;
    try {
        const placement = await resolveForPillar(pillar, { model: modelName });
        next = placement?.endpoint || null;
    } catch {
        return null;
    }

    // Re-resolving to the SAME dead host means the chain has nowhere else to go.
    // Retrying it would produce the identical failure a second time and delay the
    // error the operator needs to see.
    if (!next || next.id === endpoint.id) return null;

    const notice =
        `${endpoint.label} (${endpoint.url}) stopped responding mid-session, so this turn ran on ` +
        `${next.label} (${next.url}) instead. The model that answered may not be the one that was assigned.`;
    console.warn(`[FLEET] ${notice}`);
    if (broadcastMsg) broadcastMsg({ type: 'status', stage: 'generating', message: notice });

    return next;
}

export async function runLocalModel(
    modelName,
    messages,
    systemPrompt = '',
    broadcastMsg = null,
    format = null,
    tools = null,
    returnStats = false,
    globalAbortSignal = null,
    options = {},
) {
    if (!modelName) {
        modelName = getBestModelForCapability('beacon') || Object.keys(MODEL_REGISTRY)[0] || 'llama3:latest';
        console.warn(
            `[FLEET] runLocalModel invoked without modelName. Auto-resolved fallback model: [${modelName}].`,
        );
    }
    const priority = options.priority || 'normal';
    const sessionId = options.sessionId || null;
    const bypassQueue = options.bypassQueue || false;

    // Before the queue, not inside it: a call waiting on its model's probe must
    // not hold the slot another model's call could be using. See
    // awaitCapabilityProbe for the measured defect.
    const probeWait = await awaitCapabilityProbe(modelName);
    if (!probeWait.settled) {
        console.warn(
            `[FLEET] ${modelName}'s capability probe had not finished after ${CAPABILITY_PROBE_WAIT_MS / 1000}s; ` +
                `this call is budgeted as though it does not reason, and may run out of tokens before answering.`,
        );
    }

    return ollamaQueue.enqueue(
        modelName,
        priority,
        async () => {
            const ollamaMessages = systemPrompt
                ? [{ role: 'system', content: systemPrompt }, ...messages]
                : messages;
            const body = {
                model: modelName,
                messages: ollamaMessages,
                stream: !tools, // tools API doesn't fully support streaming tool_calls yet in Ollama
                keep_alive: '24h',
            };

            // Structured output: enforce JSON schema at inference level (eliminates parse failures in agents)
            // CRITICAL: Reasoning models (like deepseek-r1) must output <think> blocks. Enforcing JSON schema
            // via Ollama's grammar engine prevents this and crashes the server with status 500.
            const isReasoningModel =
                modelName.toLowerCase().includes('r1') ||
                modelName.toLowerCase().includes('reason') ||
                modelName.toLowerCase().includes('think');

            if (format && !isReasoningModel) body.format = format;
            if (tools && !isReasoningModel) body.tools = tools;

            // Resolved through the shared helper, not inline. `|| 4096` here was
            // a silent default whenever the probe had not finished or had
            // failed, and a silent 4096 is indistinguishable from a model that
            // genuinely has one.
            // A reasoning model spends part of this budget before its answer
            // begins. Raised here, once, rather than at each caller that would
            // otherwise have to remember — and REPORTED, because a token budget
            // that silently differs from what a caller asked for is exactly the
            // kind of adjustment that becomes folklore.
            const requestedPredict = options.numPredict || 2048;
            const thinkingBudget = budgetFor(modelName, MODEL_REGISTRY, requestedPredict);
            const numPredict = thinkingBudget.numPredict;
            if (thinkingBudget.adjusted && !_thinkingBudgetReported.has(modelName)) {
                _thinkingBudgetReported.add(modelName);
                console.log(`[FLEET] ${thinkingBudget.reason}`);
            }
            const { tokens: numCtx } = numCtxFor(modelName, MODEL_REGISTRY, {
                // What this model's prompts have actually needed. The floor may
                // only raise the window, and only within the architecture
                // maximum — see numCtxFor.
                demandFloor: demandFloorFor(modelName, numPredict),
                reservedForOutput: numPredict,
            });
            body.options = {
                num_ctx: numCtx,
                num_predict: numPredict,
                // Withheld from reasoning models: Ollama matches these against the
                // THINKING stream too, and ends generation before the answer starts.
                // Measured at 50% of turns on qwen3.5:122b — see stopSequencesFor.
                stop: stopSequencesFor(modelName, MODEL_REGISTRY, [
                    '<|endoftext|>',
                    '<|im_end|>',
                    '<|im_start|>',
                    '<|eot_id|>',
                    '</s>',
                    '<|end_of_text|>',
                    '<|end|>',
                    'User:',
                    '\n\nUser:',
                    'ARGUS:',
                ]),
            };

            // ── REPETITION CONTROL ─────────────────────────────────────────────────
            // Nothing here set `repeat_penalty` or `repeat_last_n`, so both took
            // Ollama's defaults — and the default `repeat_last_n` is 64 TOKENS.
            // A model repeating a word inside that window is penalised; a model
            // repeating a sentence, a paragraph, or a whole answer is not,
            // because by the time the repeat comes round the original has fallen
            // out of the lookback. Long-range looping is exactly the failure that
            // 64 tokens cannot see, and it is the one the operator reported:
            // responses degenerating into repeated text until they read as
            // gibberish.
            //
            // 512 covers a paragraph-scale loop while staying far below any
            // window CAIRN asks for. 1.15 is a light touch — heavy penalties
            // damage code and structured output, where real repetition
            // (indentation, keywords, JSON keys) is correct.
            //
            // NOT applied to deterministic calls. `repeat_penalty` reshapes the
            // logits, so it changes what greedy decoding picks; adding it there
            // would silently alter the routing and planning decisions that
            // `deterministic` exists to make reproducible. The control plane
            // keeps greedy decoding and the short default window — it emits
            // short structured answers, which is not where looping happens.
            if (!options.deterministic) {
                body.options.repeat_penalty = 1.15;
                body.options.repeat_last_n = 512;
            }

            // ── CONTROL-PLANE DETERMINISM (assessment finding C-5) ───────────────────
            // Callers on the routing/planning path pass { deterministic: true }. Ollama
            // honours an explicit seed, so with temperature 0 and top_k 1 the local
            // control plane is genuinely reproducible for a fixed model version —
            // stronger than the hosted case, where seeding is best-effort.
            //
            // Scoped on purpose: conversational generation keeps sampling, because
            // identical phrasing every time would be a worse product, and determinism is
            // a property we claim for decisions, not for prose.
            if (options.deterministic) {
                body.options.temperature = 0;
                body.options.top_k = 1;
                body.options.top_p = 1;
                body.options.seed = options.seed ?? 42;
            }

            // Adaptive timeout: large models (32B+) need longer for cold-start GPU loading.
            // The timeout resets on each received token — it's an inactivity timeout, not a total cap.
            // Small models (<10B): 120s | Medium (10-30B): 180s | Large (32B+): 360s
            const sizeGB = parseFloat(MODEL_REGISTRY[modelName]?.size) || 0;
            const INACTIVITY_TIMEOUT_MS = sizeGB >= 30 ? 360_000 : sizeGB >= 10 ? 180_000 : 120_000;

            let inactivityTimer = null;
            let abortController = new AbortController();

            if (globalAbortSignal) {
                globalAbortSignal.addEventListener('abort', () => abortController.abort());
                if (globalAbortSignal.aborted) abortController.abort();
            }

            const resetInactivityTimer = () => {
                if (inactivityTimer) clearTimeout(inactivityTimer);
                inactivityTimer = setTimeout(() => {
                    console.warn(
                        `[FLEET] No response from ${modelName} for ${INACTIVITY_TIMEOUT_MS / 1000}s — aborting.`,
                    );
                    abortController.abort();
                }, INACTIVITY_TIMEOUT_MS);
            };

            // ── DOES THIS CONVERSATION MAY LEAVE THIS MACHINE? (ADR-0022 §4) ──
            //
            // Inference to a host that is not this one is egress, and until now it
            // was the only egress path in CAIRN that never passed the gate — the
            // cloud adapter has checked since it existed, and local inference was
            // exempt because it was genuinely local. Making the host configurable
            // removed that exemption without anyone moving the check.
            //
            // AT `lan` THIS DENIES NOTHING NEW. The policy is identical to `local`,
            // so an operator who declares an accelerator sees no new refusals. What
            // it adds is a record: which endpoint a generation went to, at which
            // boundary, under which policy line — and `secret_like`, which is
            // denied at EVERY boundary including this machine, now actually stops a
            // credential in a conversation from crossing a network.
            //
            // ── AND WHY LOCAL IS NOT RECORDED ────────────────────────────────
            //
            // Loopback inference is not egress, so recording it would inflate the
            // ledger with non-events — the mistake §54-era CAIRN made when opening
            // the Trust tab wrote to the record the tab was reporting on. The
            // number of DATA_EGRESS records is therefore proportional to how often
            // data ACTUALLY left, not to how busy the node was. A local-only
            // installation gains nothing here at all.
            // ── WHERE THIS TURN RUNS, RESOLVED ONCE ──────────────────────────
            //
            // `endpointForUrl(baseForModel(modelName))` — no pillar, no probe.
            // Three consequences, all of them the reported defect:
            //
            //   * `baseForModel(model)` with the pillar left off meant
            //     `reg.pillars` was consulted with `null` and could never match.
            //     An operator who pinned FORGE to an accelerator got the default
            //     for every generation, and the panel showed the pin as saved.
            //   * `resolveForPillar()` — the entire disclosed-failover chain, its
            //     eight tests, and the "the model that answered is not the one
            //     that was assigned" sentence — was called by NOTHING outside its
            //     own test file. Standing lesson 4, in its purest form: the
            //     mechanism existed, was correct, and was not on the path.
            //   * an unreachable host was found by the `fetch` below timing out,
            //     which is not a failover, and reported as a model error.
            //
            // The pillar comes from the model's assigned role, which is what the
            // egress check below already used for the same purpose — one answer
            // to "which pillar is this", not two.
            const pillar = options.pillar || pillarForRouting(modelName);
            const placement = await resolveForPillar(pillar, { model: modelName });

            if (!placement.endpoint) {
                // Every declared host was tried. Saying "the model failed" here
                // would point the operator at the model.
                throw new Error(placement.reason || 'No declared inference endpoint could run this model.');
            }
            const inferenceEndpoint = placement.endpoint;

            // Disclosed, never absorbed. A 36B on an accelerator and a 2B here are
            // not interchangeable, and an operator who believes they got the first
            // has been misled by silence.
            if (placement.fellBack) {
                console.warn(`[FLEET] ${placement.reason}`);
                if (broadcastMsg) {
                    broadcastMsg({ type: 'status', stage: 'generating', message: placement.reason });
                }
            }

            if (inferenceEndpoint && inferenceEndpoint.boundary !== 'local') {
                const { checkEgress } = await import('../trust/egressGate.js');
                const egress = await checkEgress({
                    // What is actually about to be sent, not a summary of it.
                    payload: messages.map((m) => m?.content || '').join('\n'),
                    endpointId: inferenceEndpoint.id,
                    boundary: inferenceEndpoint.boundary,
                    // The pillar resolved above, the one placement used. This was
                    // `MODEL_REGISTRY[modelName]?.role` — the model's roles JOINED —
                    // so a disclosure COMPASS made to the Spark was written into the
                    // hash chain as `actor: "beacon, compass, forge, crucible"`,
                    // naming four pillars for one pillar's act, while the placement
                    // line two statements up said "compass ran on DGX Spark".
                    // Found 2026-09-30 live-testing the memory compiler. The comment
                    // above promises one answer to "which pillar is this"; this is
                    // where there were two.
                    pillar: pillar || 'inference',
                    purpose: 'generation',
                });

                // `allowed` is deliberately not a boolean: 'ask' is truthy, and a
                // lazy `if (egress.allowed)` would approve everything needing
                // consent. Branch on `=== true`.
                if (egress.allowed !== true) {
                    throw new Error(
                        `Refused to send this turn to ${inferenceEndpoint.label} (${inferenceEndpoint.url}): ` +
                            `${egress.reason || 'the egress policy did not permit it'}. ` +
                            `The model did not run. Assign this pillar to this machine to continue.`,
                    );
                }
            }

            // ── THE FIRST TURN IS WHERE A MODEL LOADS NOW ────────────────────
            //
            // Nothing is loaded at boot any more (see `src/api/server.js`), so
            // this is the cold start rather than a second one. Two things changed
            // with it:
            //
            //   * it fires for any cold model, not only for `sizeGB >= 20`. The
            //     threshold made sense when boot had already loaded the working
            //     set and this was the exception; now it is the rule.
            //   * it names the HOST. "Loading into GPU" while the GPU in question
            //     is in another room is the same sentence-stopped-being-true
            //     defect ADR-0022 was written for.
            if (broadcastMsg && isModelCold(modelName, inferenceEndpoint.id)) {
                const where =
                    inferenceEndpoint.id === LOCAL_ENDPOINT_ID
                        ? 'this machine'
                        : `${inferenceEndpoint.label} (${inferenceEndpoint.url})`;
                // ── LOADING IS ITS OWN STAGE ────────────────────────────
                //
                // This was `stage: 'generating'`, and the UI maps a stage to a
                // SHORT WORD — so the whole sentence became the single word
                // GENERATING and the detail was moved to a tooltip nobody hovers.
                //
                // An operator therefore watched an unchanging GENERATING for the
                // entire cold load and reported the product as unresponsive. On
                // this fleet that is 21 seconds of silence for an 81GB model,
                // measured 2026-09-03 — the wait is real, expected, and was the
                // one status where the detail IS the message.
                //
                // The facts travel as FIELDS rather than only inside prose, so the
                // panel can compose its own label without parsing a sentence.
                broadcastMsg({
                    type: 'status',
                    stage: 'loading',
                    model: modelName,
                    // The NAME for the label; the full address stays in `message`,
                    // which becomes the tooltip. Sending only `where` put
                    // "(http://127.0.0.1:57383)" in a status strip, where a port
                    // number nobody can act on crowds out the two facts that matter.
                    host:
                        inferenceEndpoint.id === LOCAL_ENDPOINT_ID
                            ? 'this machine'
                            : inferenceEndpoint.label || inferenceEndpoint.id,
                    hostDetail: where,
                    sizeGB: sizeGB || null,
                    remote: inferenceEndpoint.id !== LOCAL_ENDPOINT_ID,
                    message:
                        `Loading ${modelName}${sizeGB ? ` (${Math.round(sizeGB)}GB)` : ''} on ${where}` +
                        (sizeGB >= 20 ? ' — a cold start on a model this size takes a while.' : '...'),
                });
            }

            resetInactivityTimer(); // Start the inactivity timer before the initial fetch

            let res;
            const startTime = Date.now();
            // Which host actually answered. Reassigned by the failover below, and
            // read afterwards by markModelWarm — marking the ORIGINAL endpoint warm
            // after failing over to a different one would record a model as loaded
            // on a host that never ran it.
            let answeringEndpoint = inferenceEndpoint;
            try {
                // The endpoint the egress check above was made against. Calling
                // `baseForModel()` a second time here would resolve independently
                // — so a registry edited between the two calls would gate one host
                // and send the turn to another.
                res = await fetch(`${inferenceEndpoint.url}/api/chat`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', ...authHeadersFor(inferenceEndpoint) },
                    body: JSON.stringify(body),
                    signal: abortController.signal,
                });
            } catch (e) {
                if (e.name === 'AbortError') {
                    clearTimeout(inactivityTimer);
                    const timeoutSec = Math.round(INACTIVITY_TIMEOUT_MS / 1000);
                    throw new Error(`TIMEOUT:${modelName}:${timeoutSec}`);
                }

                // ── THE HOST WENT AWAY MID-SESSION ──────────────────────────
                //
                // Item 7, §71.3. 2.8.1 fixed the BOOT case — one unreachable host
                // no longer blanks the fleet — and this is the case it did not
                // reach. `resolveForPillar` does fall back, but it decides from a
                // probe cached for 15 seconds, so a host that dies after that probe
                // is still chosen, and this catch simply rethrew the connect error.
                // The operator lost the turn and got a raw ECONNREFUSED.
                //
                // A failed request is BETTER EVIDENCE than a probe — it is the
                // actual question rather than a proxy for it — so it is recorded,
                // the placement is resolved again, and the turn is retried ONCE on
                // whatever the chain offers next.
                //
                // ONCE, and only onto a DIFFERENT endpoint. A retry loop over a
                // fleet that is entirely down turns one honest failure into a long
                // silence, which is the failure mode item 2 was about.
                const failover = await recoverFromDeadHost({
                    error: e,
                    endpoint: inferenceEndpoint,
                    pillar,
                    modelName,
                    broadcastMsg,
                });
                if (!failover) {
                    clearTimeout(inactivityTimer);
                    throw e;
                }
                try {
                    res = await fetch(`${failover.url}/api/chat`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...authHeadersFor(failover) },
                        body: JSON.stringify(body),
                        signal: abortController.signal,
                    });
                    answeringEndpoint = failover;
                } catch (e2) {
                    clearTimeout(inactivityTimer);
                    if (e2.name === 'AbortError') {
                        const timeoutSec = Math.round(INACTIVITY_TIMEOUT_MS / 1000);
                        throw new Error(`TIMEOUT:${modelName}:${timeoutSec}`);
                    }
                    // The FIRST error is what the operator needs — it names the host
                    // they configured and expected to be answering. The second is a
                    // consequence of the first and naming it alone would send them
                    // to inspect a machine that was only ever the fallback.
                    noteEndpointUnreachable(failover.id, `request failed: ${e2.message}`);
                    throw new Error(
                        `${inferenceEndpoint.label} (${inferenceEndpoint.url}) did not answer: ${e.message}. ` +
                            `CAIRN then tried ${failover.label} (${failover.url}), which also failed: ${e2.message}.`,
                    );
                }
            }

            if (!res.ok) {
                clearTimeout(inactivityTimer);
                // ── READ THE BODY. OLLAMA ALWAYS SAYS WHY ───────────────────
                // This threw `Ollama returned status ${res.status}` and dropped
                // the response body on the floor. Ollama answers a failed
                // request with `{"error": "..."}`, and for the failure the
                // operator actually hit — a 500 on a model that runs perfectly
                // when started by hand — that string is the entire diagnosis:
                // it names the allocation that could not be satisfied. Without
                // it "500" is indistinguishable from a crashed daemon, a bad
                // tag, or a corrupt manifest, so the first move is always to go
                // and check something that is fine.
                //
                // The window CAIRN asked for is included because it is the most
                // likely cause and it is the one thing the operator cannot see
                // from Ollama's side: `ollama run` uses the daemon's own
                // default, CAIRN sends `num_ctx` explicitly, and that
                // difference is why the same model behaves differently in the
                // two places.
                let detail = '';
                try {
                    const raw = await res.text();
                    try {
                        detail = JSON.parse(raw).error || raw;
                    } catch {
                        detail = raw;
                    }
                } catch {
                    /* body already consumed or unreadable; the status still stands */
                }
                detail = String(detail || '')
                    .trim()
                    .slice(0, 400);
                const msg =
                    `Ollama returned status ${res.status} for ${modelName}` +
                    (detail ? `: ${detail}` : '') +
                    ` (CAIRN requested a ${numCtx.toLocaleString()}-token context)`;
                console.error(`[Ollama] ${msg}`);
                throw new Error(msg);
            }

            if (!body.stream) {
                const data = await res.json();
                clearTimeout(inactivityTimer);
                const durationMs = Date.now() - startTime;
                if (data.eval_count) {
                    // USAGE counts prompt + generated. TELEMETRY counts generated
                    // only, because it measures throughput.
                    //
                    // Only eval_count was recorded, so the local total was
                    // GENERATED tokens while the cloud total (planner.js and the
                    // orchestrator's routing call) is inputTokens + outputTokens.
                    // The header therefore compared generated-only against total
                    // and made local look ~10x cheaper than it is: CAIRN's local
                    // prompts are the large ones — vault context, the tool list,
                    // core memory, the verification gag, and a synthesiser prompt
                    // carrying every task output. prompt_eval_count was available
                    // on the same response and simply unread.
                    updateLocalTokens(modelName, (data.prompt_eval_count || 0) + data.eval_count);
                    logTelemetry(modelName, data.eval_count, durationMs);
                }
                // Ollama's own tokeniser count of what this model was actually
                // shown. Read here for years to bill tokens, and thrown away —
                // while `num_ctx` was decided from architecture specs and memory
                // arithmetic, neither of which knows anything about the work.
                recordPromptTokens(modelName, data.prompt_eval_count);
                markModelWarm(modelName, answeringEndpoint.id);
                if (returnStats) {
                    return {
                        text: data.message?.content || '',
                        evalCount: data.eval_count || 0,
                        // Reported so the OpenAI-compatible endpoint can state
                        // prompt tokens rather than sending a zero, which clients
                        // bill and budget from and cannot tell from a measurement.
                        promptEvalCount: data.prompt_eval_count ?? null,
                        durationMs,
                        // ── WALL CLOCK IS NOT GENERATION TIME ────────────────
                        // `durationMs` is host wall clock across the whole
                        // request: queueing in FleetQueue, cold-loading the
                        // weights, evaluating the prompt, and only then
                        // generating. Dividing eval_count by it answers "how fast
                        // was this request", not "how fast is this model", and the
                        // two differ by more than an order of magnitude on a cold
                        // load.
                        //
                        // Measured consequence: the 2026-08-14 benchmark run
                        // recorded 0.48-1.11 t/s for five models, including a 1B
                        // at 0.79 t/s on a host where an 8B had measured 30 t/s
                        // warm. Those numbers then fed getBestModelForCapability's score
                        // (`score += tps * 10 * speedWeight`), so a cold-start
                        // artefact was steering model selection.
                        //
                        // Ollama reports both separately and always has. In
                        // nanoseconds, hence the divisor.
                        evalDurationMs: data.eval_duration ? data.eval_duration / 1e6 : null,
                        loadDurationMs: data.load_duration ? data.load_duration / 1e6 : null,
                    };
                }
                return data.message; // Returns { role: 'assistant', content: '...', tool_calls: [...] }
            }

            // Read stream — reset inactivity timer on each received token
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let fullText = '';
            let evalCount = 0;
            let promptEvalCount = 0;
            let streamBuffer = '';
            // Repetition scan state. `loopDetected` carries the cycle out of the
            // loop so the caller is TOLD, rather than handed a truncated wall of
            // text that looks like a considered answer.
            let lastLoopScanAt = 0;
            let loopDetected = null;
            let truncatedAtCap = false;
            // Generation time as Ollama measures it, kept apart from host wall
            // clock for the reason given on the non-streaming path.
            let evalDurationNs = 0;
            let loadDurationNs = 0;
            // A reasoning model emits `message.thinking` beside `message.content`,
            // and BOTH are drawn from `num_predict`. Neither was read, so a model
            // that reasoned past its budget arrived here as an empty answer with
            // nothing to say why. See thinkingBudget.js.
            let thinkingText = '';
            let doneReason = null;

            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) {
                        if (streamBuffer.trim()) {
                            try {
                                const parsed = JSON.parse(streamBuffer);
                                if (parsed.message?.content) fullText += parsed.message.content;
                                if (parsed.message?.thinking) thinkingText += parsed.message.thinking;
                                if (parsed.done_reason) doneReason = parsed.done_reason;
                                if (parsed.eval_count) evalCount = parsed.eval_count;
                                if (parsed.prompt_eval_count) promptEvalCount = parsed.prompt_eval_count;
                                if (parsed.eval_duration) evalDurationNs = parsed.eval_duration;
                                if (parsed.load_duration) loadDurationNs = parsed.load_duration;
                            } catch (e) {}
                        }
                        break;
                    }

                    resetInactivityTimer(); // Reset on each chunk — prevents timeout mid-stream

                    streamBuffer += decoder.decode(value, { stream: true });
                    const lines = streamBuffer.split('\n');
                    streamBuffer = lines.pop(); // Keep incomplete trailing line in buffer for next chunk

                    for (const line of lines) {
                        if (!line.trim()) continue;
                        try {
                            const parsed = JSON.parse(line);
                            if (parsed.message?.thinking) thinkingText += parsed.message.thinking;
                            if (parsed.done_reason) doneReason = parsed.done_reason;
                            if (parsed.message?.content) {
                                const token = parsed.message.content;
                                fullText += token;
                                // Stream token to UI via WebSocket if broadcastMsg provided
                                if (broadcastMsg && token) {
                                    broadcastMsg({ type: 'stream_token', token });
                                }
                            }
                            if (parsed.eval_count) {
                                evalCount = parsed.eval_count;
                                if (parsed.prompt_eval_count) promptEvalCount = parsed.prompt_eval_count;
                                if (parsed.eval_duration) evalDurationNs = parsed.eval_duration;
                                if (parsed.load_duration) loadDurationNs = parsed.load_duration;
                            }
                        } catch (e) {
                            // Ignore incomplete chunks, standard for streaming JSON
                        }
                    }

                    // ── LOOPING IS DETECTED, NOT WAITED OUT ────────────────────
                    // The only guard here was the 12,000-character cap below, and
                    // a cap is not a detector. A model that had begun repeating
                    // itself went on producing tokens until it hit the cap, and
                    // every one of those characters was streamed to the operator
                    // and then RETURNED as the answer, unmarked. That is the
                    // "stuck in a loop of gibberish" they reported: not a
                    // rendering fault, the actual generation, faithfully shown.
                    //
                    // Checked on a stride rather than per token: this runs inside
                    // the read loop, and a tail scan on every chunk is work
                    // proportional to the square of the response length for no
                    // benefit — a loop that exists at 4,000 characters still
                    // exists at 4,256.
                    if (fullText.length >= LOOP_SCAN_MIN_CHARS && fullText.length - lastLoopScanAt >= 256) {
                        lastLoopScanAt = fullText.length;
                        const cycle = detectTailRepetition(fullText);
                        if (cycle) {
                            loopDetected = cycle;
                            console.warn(
                                `[FLEET/FENCING] ${modelName} is repeating a ${cycle.length}-character block (${cycle.repeats}x). Stopping generation.`,
                            );
                            break;
                        }
                    }

                    if (fullText.length > 12000) {
                        console.warn(
                            `[FLEET/FENCING] Model ${modelName} exceeded 12,000 char response cap. Truncating stream to prevent token runaway.`,
                        );
                        truncatedAtCap = true;
                        break;
                    }
                }
            } finally {
                clearTimeout(inactivityTimer);
                // Cancel the request whenever we stopped reading early. `break`
                // alone abandons the reader and leaves Ollama generating into a
                // socket nobody is draining — the model stays busy and every
                // request queued behind it waits for a response that has already
                // been discarded. Aborting AFTER the loop rather than inside it
                // matters: aborting mid-loop makes `reader.read()` reject, which
                // would throw away the text we stopped in order to keep.
                if (loopDetected || truncatedAtCap) abortController.abort();
            }
            const durationMs = Date.now() - startTime;
            if (evalCount) {
                // See the non-streaming path: usage includes the prompt,
                // throughput telemetry does not.
                updateLocalTokens(modelName, promptEvalCount + evalCount);
                logTelemetry(modelName, evalCount, durationMs);
            }
            // See the non-streaming path. Recorded on BOTH, because the chat
            // route streams and the agent route does not — measuring only one
            // would leave the window sized from half the workload.
            recordPromptTokens(modelName, promptEvalCount);

            markModelWarm(modelName, answeringEndpoint.id);

            // ── A CUT-SHORT ANSWER SAYS SO ─────────────────────────────────
            // The runaway text was previously returned with nothing marking it,
            // so a response the fence had chopped mid-loop was indistinguishable
            // from one the model chose to end. The operator saw repetition
            // trailing off into a hard stop and had no way to tell whether the
            // model had produced nonsense or CAIRN had mangled it.
            //
            // The repeated block is CUT, not just annotated. Leaving it in
            // streams the loop into the transcript, and the transcript becomes
            // the next turn's context — a model shown its own loop is being
            // invited to continue it.
            if (loopDetected) {
                const keep = Math.max(0, fullText.length - loopDetected.length * loopDetected.repeats);
                fullText =
                    fullText.slice(0, keep).trimEnd() +
                    `

[CAIRN stopped ${modelName} here: it had begun repeating the same ` +
                    `${loopDetected.length}-character passage (${loopDetected.repeats} times) and was not ` +
                    `progressing. The repeated text has been removed. The answer above is what it produced ` +
                    `before the loop started, and may be incomplete.]`;
            }

            // ── REASONED TO THE LIMIT, NEVER STARTED THE ANSWER ────────────
            //
            // Distinct from an ordinary empty answer, and the distinction is the
            // point: this one is a budget CAIRN chose, not a fault of the model.
            // Reporting it as "the model returned nothing at all" sent the
            // operator to inspect a model that had behaved correctly.
            //
            // Written in the same bracketed form the loop detector uses: this is
            // CAIRN speaking, clearly attributed, and never mistakable for the
            // model's own words.
            if (exhaustedByThinking({ content: fullText, thinking: thinkingText, doneReason })) {
                console.warn(`[FLEET] ${renderThinkingExhaustion(modelName, numPredict)}`);
                fullText = `[CAIRN: ${renderThinkingExhaustion(modelName, numPredict)}]`;
            }

            if (returnStats) {
                return {
                    text: fullText,
                    evalCount,
                    promptEvalCount: promptEvalCount || null,
                    durationMs,
                    evalDurationMs: evalDurationNs ? evalDurationNs / 1e6 : null,
                    loadDurationMs: loadDurationNs ? loadDurationNs / 1e6 : null,
                    // Carried so a caller scoring this model's outcomes can tell a
                    // degenerate generation from a poor but genuine one. They are
                    // different facts about the model and must not average together.
                    loopDetected: loopDetected || null,
                };
            }
            return fullText;
        },
        sessionId,
    );
}

// Fire-and-forget telemetry logger
async function logTelemetry(modelName, tokens, durationMs) {
    try {
        const tps = tokens / (durationMs / 1000);
        const entry = {
            timestamp: new Date().toISOString(),
            model: modelName,
            tokens,
            durationMs,
            tps: parseFloat(tps.toFixed(2)),
            memFreeGB: parseFloat((os.freemem() / 1e9).toFixed(2)),
        };
        const telPath = path.join(VAULT_DIR, 'telemetry.json');
        await fs.appendFile(telPath, JSON.stringify(entry) + '\n', 'utf8');
    } catch {
        /* non-fatal */
    }
}

/**
 * Pre-warm models by sending a tiny dummy inference to load them into VRAM.
 * Called at startup to eliminate cold-start latency on the first real request.
 * @param {string[]} modelNames  - List of model names to pre-warm
 * @param {function} broadcastFn - Optional WebSocket broadcast function for progress updates
 * @param {Array} customTasks - Optional list of extra tasks to wait on
 */
export async function preWarmModels(modelNames, broadcastFn = null, customTasks = []) {
    const broadcast = broadcastFn || (() => {});
    let warmedCount = 0;
    // Progress, kept SEPARATE from success. The bar has to advance on a failed
    // model too, and merging the two is what let a failure count as ready.
    let attemptedCount = 0;
    const totalItems = modelNames.length + customTasks.length;

    // 0. Clean VRAM Reset: flush stale models from previous sessions before starting.
    //
    // PER HOST, and both calls to the same one. A flush is `keep_alive: 0` against
    // the machine whose VRAM holds the model, so asking this machine what is
    // loaded and then telling a different one to unload it would report a reset
    // that never happened — and leave the accelerator's memory exactly as it was.
    //
    // ── AND ONLY THE HOSTS THIS CALL IS ABOUT TO USE ────────────────────────
    //
    // It swept EVERY declared endpoint, which was defensible while the only
    // endpoint was loopback and CAIRN owned all of its VRAM. It is not defensible
    // against a shared accelerator: "flush stale models from previous sessions"
    // becomes "evict whatever a colleague is using", from a machine that has no
    // way to tell the difference. An accelerator is a first-class deployment
    // (§58.3) and CAIRN is a guest on it.
    //
    // So the reset is scoped to the hosts this call will load onto. A host CAIRN
    // is not about to use has nothing stale from CAIRN's point of view.
    const flushIds = new Set(modelNames.map((m) => endpointForUrl(baseForModel(m))?.id).filter(Boolean));
    for (const ep of loadInferenceEndpoints().endpoints.filter((e) => flushIds.has(e.id))) {
        try {
            const psRes = await fetch(`${ep.url}/api/ps`, {
                headers: authHeadersFor(ep),
                signal: AbortSignal.timeout(3000),
            });
            if (!psRes.ok) continue;
            const psData = await psRes.json();
            if (!psData.models?.length) continue;
            console.log(
                `[FLEET] Clean VRAM Reset: flushing ${psData.models.length} stale model(s) on ${ep.id}...`,
            );
            for (const m of psData.models) {
                await fetch(`${ep.url}/api/generate`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', ...authHeadersFor(ep) },
                    body: JSON.stringify({ model: m.model, keep_alive: 0 }),
                    signal: AbortSignal.timeout(3000),
                }).catch(() => {});
            }
        } catch (e) {
            // One unreachable host must not stop the others being reset.
            console.warn(`[FLEET] VRAM reset skipped on ${ep.id}: ${e.message}`);
        }
    }

    broadcast({
        type: 'warmup_progress',
        phase: 'start',
        total: totalItems,
        warmed: 0,
        models: [
            ...modelNames.map((name) => ({
                name,
                sizeGB: parseFloat(MODEL_REGISTRY[name]?.size) || 0,
                status: 'pending',
            })),
            ...customTasks.map((t) => ({
                name: t.name,
                sizeGB: t.sizeGB,
                status: 'pending',
            })),
        ],
    });

    // 1. Warm up Ollama models
    for (const modelName of modelNames) {
        const sizeGB = parseFloat(MODEL_REGISTRY[modelName]?.size) || 0;
        broadcast({
            type: 'warmup_progress',
            phase: 'loading',
            model: modelName,
            sizeGB,
            warmed: warmedCount,
            total: totalItems,
            status: 'loading',
        });

        // Resolved once and reused for the record below, so the host that loads
        // the model and the host recorded as holding it warm are the same one.
        const warmBase = baseForModel(modelName);
        const warmOn = endpointForUrl(warmBase)?.id || LOCAL_ENDPOINT_ID;

        try {
            console.log(`[FLEET] Pre-warming model: ${modelName} on ${warmOn}...`);
            const res = await fetch(`${warmBase}/api/generate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeadersFor(warmBase) },
                body: JSON.stringify({
                    model: modelName,
                    prompt: 'ACKNOWLEDGE',
                    stream: false,
                    keep_alive: '24h',
                    // Same reason as warmModel: loading at the default and then
                    // serving a larger window reloads the model, so the pre-warm
                    // buys nothing on exactly the big models it matters for. The
                    // demand floor is included for the same reason — warming at a
                    // window the real request will not use is not warming.
                    options: {
                        num_ctx: numCtxFor(modelName, MODEL_REGISTRY, {
                            demandFloor: demandFloorFor(modelName),
                        }).tokens,
                    },
                }),
                signal: AbortSignal.timeout(300_000), // 5-minute ceiling for huge models
            });

            // ── A NON-OK RESPONSE IS A FAILURE ───────────────────────────
            // `if (res.ok)` used to guard the BODY PARSE only. Everything after it
            // — markModelWarm, the counter, the "pre-warmed and ready" line — ran
            // unconditionally, so Ollama answering 404 "model not found" produced
            // a model marked warm and reported ready.
            //
            // Observed 2026-08-22 in the container (ROADMAP-V3 R5a), against an
            // Ollama with an empty registry. CAIRN logged, in this order:
            //
            //     [FLEET VERIFICATION] Ollama registry empty or offline.
            //     [Harness] No models found in registry. Is Ollama running?
            //     [FLEET] Model llama3:latest pre-warmed and ready.
            //     [FLEET] Pre-warm complete: 2/2 tasks ready.
            //
            // It detected the empty registry TWICE and then reported success. It
            // was invisible on a developer machine because Ollama there has models.
            if (!res.ok) {
                const detail = await res.text().catch(() => '');
                throw new Error(`Ollama returned ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
            }
            await res.json();

            markModelWarm(modelName, warmOn);
            warmedCount++;
            attemptedCount++;
            console.log(`[FLEET] Model ${modelName} pre-warmed and ready on ${warmOn}.`);
            broadcast({
                type: 'warmup_progress',
                phase: 'loaded',
                model: modelName,
                sizeGB,
                warmed: warmedCount,
                attempted: attemptedCount,
                total: totalItems,
                status: 'ready',
            });
        } catch (err) {
            console.error(`[FLEET] Failed to pre-warm ${modelName}:`, err.message);
            // NOT warmedCount. It used to be, in this branch and the three others,
            // which made `warmed/total` an ATTEMPT count wearing the word "ready"
            // — structurally incapable of reporting a shortfall.
            attemptedCount++;
            broadcast({
                type: 'warmup_progress',
                phase: 'failed',
                model: modelName,
                sizeGB,
                warmed: warmedCount,
                attempted: attemptedCount,
                total: totalItems,
                status: 'failed',
                error: err.message,
            });
        }
    }

    // 2. Warm up custom tasks (like Kokoro TTS)
    for (const task of customTasks) {
        broadcast({
            type: 'warmup_progress',
            phase: 'loading',
            model: task.name,
            sizeGB: task.sizeGB,
            warmed: warmedCount,
            total: totalItems,
            status: 'loading',
        });

        try {
            console.log(`[FLEET] Waiting for custom task: ${task.name}...`);
            const timeoutPromise = new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`${task.name} timed out after 50 seconds`)), 50000),
            );
            await Promise.race([task.promise, timeoutPromise]);
            warmedCount++;
            attemptedCount++;
            console.log(`[FLEET] Custom task ${task.name} ready.`);
            broadcast({
                type: 'warmup_progress',
                phase: 'loaded',
                model: task.name,
                sizeGB: task.sizeGB,
                warmed: warmedCount,
                attempted: attemptedCount,
                total: totalItems,
                status: 'ready',
            });
        } catch (err) {
            console.error(`[FLEET] Custom task ${task.name} failed:`, err.message);
            attemptedCount++;
            broadcast({
                type: 'warmup_progress',
                phase: 'failed',
                model: task.name,
                sizeGB: task.sizeGB,
                warmed: warmedCount,
                attempted: attemptedCount,
                total: totalItems,
                status: 'failed',
                error: err.message,
            });
        }
    }

    const failedCount = totalItems - warmedCount;
    broadcast({
        type: 'warmup_complete',
        warmed: warmedCount,
        failed: failedCount,
        total: totalItems,
    });
    console.log(
        failedCount > 0
            ? `[FLEET] Pre-warm complete: ${warmedCount}/${totalItems} ready, ${failedCount} FAILED.`
            : `[FLEET] Pre-warm complete: ${warmedCount}/${totalItems} tasks ready.`,
    );
}
