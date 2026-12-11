import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { enforcePillarContract, logPillarContractAudit } from '../contracts/pillarContracts.js';

export async function generateCloudCompletion({
    provider,
    modelName,
    apiKey,
    systemPrompt,
    contents,
    traceId = null,
    egressScope = 'low_risk', // 'low_risk' | 'high_context_memory' | 'export_vault'
    broadcastMsg = null,
    // Control-plane determinism (finding C-5). Callers on the routing/planning
    // path pass { deterministic: true } and optionally a responseSchema; callers
    // generating prose leave it unset so conversational output stays natural.
    generationOptions = {},
    // Spend attribution (ADR-0010 Phase 0). Defaulted rather than required so no
    // existing caller breaks, but a call attributed to 'unknown' is a gap in the
    // cost picture — pass these from any path that knows better.
    // `purpose` separates routing, generation, retry, repair and synthesis,
    // because an outcome's true price is the sum of all of them.
    pillar = 'unknown',
    purpose = 'generation',
    // Egress provenance, declared by the caller because only the caller knows
    // what it assembled. Unlike the old `egressScope`, this is a statement of
    // fact ("I included the vault index"), not a risk judgement.
    includesVaultIndex = false,
    // ── ADR-0010 PHASE 3 ────────────────────────────────────────────────────
    // Script BODIES, file contents, anything the operator's vault holds rather
    // than merely names. Previously derivable only from `egressScope ===
    // 'export_vault'`, which no answering path sets — so a cloud-backed answering
    // pillar carrying vault content would have been classified as if it carried
    // none, and the cloud policy's DENY on `vault_content` would never have fired.
    //
    // Declared by the caller because only the caller knows what it assembled. The
    // orchestrator's own note on `vaultScriptContext` names this parameter as the
    // thing whoever wires Phase 3 must pass.
    includesVaultContext = false,
}) {
    if (!apiKey) throw new Error(`${provider} API key is missing.`);

    const payloadText = (systemPrompt || '') + JSON.stringify(contents || []);
    const payloadSizeBytes = Buffer.byteLength(payloadText, 'utf8');

    // ── EGRESS GATE (ADR-0010 §2) ────────────────────────────────────────────
    // This replaces a size heuristic plus an `egressScope` parameter that NO
    // CALLER EVER PASSED. Every call took the `low_risk` default, only
    // `export_vault` prompted, and classification was by caller declaration
    // rather than by content — so the control was real code that governed
    // nothing. See src/trust/egressGate.js for the full account.
    //
    // The check is here, immediately before the provider dispatch, because this
    // is the path the data actually takes. `egressScope` is retained only as a
    // provenance HINT: "the caller knows it read the vault" is a fact a caller
    // genuinely holds, unlike "the caller believes this is low risk".
    const { checkEgress } = await import('../trust/egressGate.js');
    const egress = await checkEgress({
        payload: payloadText,
        boundary: 'cloud',
        pillar,
        purpose,
        hints: {
            // Declared truthfully by the caller. The routing prompt has always
            // carried the vault INDEX (script names and descriptions); saying so
            // is the difference between a classification and a fiction.
            includesVaultIndex: egressScope === 'routing' || includesVaultIndex,
            includesVaultContext: egressScope === 'export_vault' || includesVaultContext,
            includesMemory: egressScope === 'high_context_memory',
        },
    });

    // Branch on `=== true`. `'ask'` is truthy, so `if (egress.allowed)` would
    // approve everything needing consent — the second-order trap from §1.
    let approved = egress.allowed === true;

    if (egress.allowed === 'ask') {
        const { requestApproval } = await import('../api/approvals.js');
        const decision = await requestApproval(
            'cloud_data_egress',
            `${egress.tags.join(', ')} (${payloadSizeBytes}B) to ${provider}. ${egress.reason}`,
            'native_exec',
            'terminal',
            broadcastMsg,
        );
        approved = decision !== 'deny';
    }

    const cairnPayload = {
        toolName: 'cloud_data_egress',
        approved,
        riskLevel: egress.tags.includes('secret_like')
            ? 'SECRET_DETECTED'
            : egress.tags.includes('vault_content')
              ? 'HIGH_CONTEXT'
              : 'LOW_RISK',
    };

    // CAIRN is a BLOCKING pillar (E2). A malformed governance record means CAIRN
    // cannot state what it decided about this egress — and egress that cannot be
    // recorded must not proceed. The payload is built literally just above, so this
    // fires only if that construction is broken; a control whose only value is
    // catching a future edit is still worth its four lines here, because the edit
    // that breaks it will not be reviewed by anyone thinking about this contract.
    const cairnEnforcement = enforcePillarContract('cairn', cairnPayload, { throwOnBlock: false });
    await logPillarContractAudit(
        traceId,
        'CAIRN',
        cairnPayload,
        cairnEnforcement,
        `${provider}:${modelName}`,
    );
    if (cairnEnforcement.blocked) throw new Error(cairnEnforcement.disclosure);

    if (!approved) {
        // Says what was blocked and why, rather than a generic security message.
        // A refusal the operator cannot understand is a refusal they will route
        // around or switch off.
        throw new Error(
            `EGRESS BLOCKED: ${egress.reason || `denied by policy (${egress.policyLine})`} ` +
                `Nothing was sent to ${provider} (${modelName}).`,
        );
    }

    // ── BUDGET GATE (ADR-0010 Phase 1) ───────────────────────────────────────
    // Check spend limits against the ledger before dispatching cloud egress.
    // If a hard ceiling is breached, refuse with an explicit reason.
    const { checkBudget } = await import('../economics/budget.js');
    const budget = await checkBudget({ provider, model: modelName, pillar, purpose });
    if (!budget.allowed) {
        const cairnBudgetPayload = {
            toolName: 'cloud_budget_guard',
            approved: false,
            riskLevel: 'BUDGET_EXCEEDED',
        };
        const budgetEnforcement = enforcePillarContract('cairn', cairnBudgetPayload, {
            throwOnBlock: false,
        });
        await logPillarContractAudit(
            traceId,
            'CAIRN',
            cairnBudgetPayload,
            budgetEnforcement,
            `${provider}:${modelName}`,
        );
        if (budgetEnforcement.blocked) throw new Error(budgetEnforcement.disclosure);

        const err = new Error(
            `CLOUD BUDGET EXCEEDED: ${budget.reason}. Cloud execution blocked by Gateway Spend Policy.`,
        );
        err.budgetExceeded = true;
        err.action = budget.action;
        err.limitType = budget.limitType;
        throw err;
    }

    // ── METERING (ADR-0010 Phase 0) ──────────────────────────────────────────
    // One seam, every provider. All three paths already return {text, usage}; the
    // difference is that usage is now converted to currency, attributed to a
    // pillar and purpose, and written to the ledger.
    //
    // It matters that this wraps the switch rather than living in each provider
    // function: retries, repair loops and synthesis calls all arrive here too, and
    // metering only the headline generation call would produce a cost-per-outcome
    // that is confidently understated. A believed wrong number is worse than an
    // absent one.
    //
    // Metering NEVER blocks and never alters the result. Phase 0 measures and
    // discloses; enforcement is Phase 1.
    let outcome;
    // ── A RETIRED MODEL IS A DIFFERENT FAILURE FROM A FAILED CALL ───────────
    // Wrapped here, around the provider switch, so EVERY cloud caller benefits —
    // routing, planning, repair, synthesis and generation alike. A pillar pinned to
    // a model the provider has withdrawn would otherwise pay the same round trip on
    // every turn to be told the same thing, while the settings panel went on
    // displaying the assignment as live. Observed 2026-08-31 with
    // gemini-2.5-flash. See src/fleet/modelLifecycle.js.
    try {
        switch (provider.toLowerCase()) {
            case 'anthropic':
                outcome = await runAnthropic(modelName, apiKey, systemPrompt, contents, generationOptions);
                break;
            case 'openai':
            case 'chatgpt':
                outcome = await runOpenAI(modelName, apiKey, systemPrompt, contents, generationOptions);
                break;
            case 'gemini':
            default:
                outcome = await runGemini(modelName, apiKey, systemPrompt, contents, generationOptions);
                break;
        }
    } catch (err) {
        const { readLifecycleSignal, describeRetirement } = await import('../fleet/modelLifecycle.js');
        const { logAudit } = await import('./audit.js');
        const signal = readLifecycleSignal(err?.message);
        if (signal.retired) {
            const notice = describeRetirement({ provider, model: modelName, pillar, signal });
            await logAudit(
                traceId,
                'COMPASS',
                'MODEL_RETIRED_BY_PROVIDER',
                `${notice.headline} ${notice.recommendation}`,
                {
                    provider,
                    model: modelName,
                    pillar,
                    purpose,
                    successor: signal.successor,
                    providerSaid: signal.detail,
                },
                'COMPASS',
            ).catch(() => {});
            // Carried on the error so a caller that shows something to the operator
            // can say WHICH failure this was. Attached rather than thrown as a new
            // error, because the provider's own message is the evidence and
            // replacing it would lose the thing the operator needs to read.
            err.modelRetired = notice;
        }
        throw err;
    }

    try {
        const { recordSpend, formatCost } = await import('../economics/meter.js');
        const priced = await recordSpend({
            traceId,
            pillar,
            provider,
            model: modelName,
            usage: outcome?.usage || null,
            purpose,
        });

        outcome.cost = priced;

        if (broadcastMsg) {
            broadcastMsg({
                type: 'cost',
                pillar,
                purpose,
                provider,
                model: modelName,
                inputTokens: outcome?.usage?.inputTokens ?? null,
                outputTokens: outcome?.usage?.outputTokens ?? null,
                display: formatCost(priced),
                measured: priced.measured,
                rateSource: priced.rateSource || null,
                reason: priced.reason,
                asOf: priced.asOf,
            });
        }
    } catch (e) {
        // A metering failure must not fail the call it was measuring. It is
        // logged rather than swallowed, so an always-unpriced install is
        // discoverable instead of silently free-looking.
        console.error('[CLOUD ADAPTER] Metering failed (call itself succeeded):', e.message);
    }

    return outcome;
}

export async function generateCloudEmbeddings({ provider, apiKey, text }) {
    if (!apiKey) throw new Error(`${provider} API key is missing.`);

    switch (provider.toLowerCase()) {
        case 'openai':
        case 'chatgpt':
            const openai = new OpenAI({ apiKey });
            const response = await openai.embeddings.create({
                model: 'text-embedding-3-small',
                input: text,
            });
            return response.data[0].embedding;

        case 'anthropic':
            throw new Error('Anthropic does not currently provide a direct text embeddings API.');

        case 'gemini':
        default:
            const genAI = new GoogleGenerativeAI(apiKey);
            const model = genAI.getGenerativeModel({ model: 'text-embedding-004' });
            const result = await model.embedContent(text);
            return result.embedding.values;
    }
}

async function runGemini(modelName, apiKey, systemPrompt, contents, generationOptions = {}) {
    const genAI = new GoogleGenerativeAI(apiKey);

    const safetySettings = [
        { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
    ];

    // ── CONTROL-PLANE DETERMINISM (assessment finding C-5) ───────────────────
    // Routing and planning are the agent's control plane: the same request should
    // produce the same decision. Sampling defaults (temperature ~1.0) meant it
    // demonstrably did not. temperature 0 with topK 1 makes the decoding greedy,
    // which is the strongest determinism available over a hosted model.
    //
    // Deliberately scoped: this applies where the caller asks for it (router and
    // planner), NOT to conversational generation, where varied phrasing is wanted.
    // Determinism is a property of the control plane, not of the whole product —
    // claiming otherwise would be the kind of over-reach ADR-0006 exists to stop.
    const generationConfig = {};
    if (generationOptions.deterministic) {
        generationConfig.temperature = 0;
        generationConfig.topK = 1;
        generationConfig.candidateCount = 1;
    }
    if (generationOptions.responseSchema) {
        // Provider-native structured output: the model is constrained at decode
        // time, rather than us hoping prose happens to contain valid JSON.
        generationConfig.responseMimeType = 'application/json';
        generationConfig.responseSchema = generationOptions.responseSchema;
    }

    const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
        safetySettings,
        ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    });
    let result;
    try {
        result = await model.generateContent({ contents });
    } catch (err) {
        console.error('[CLOUD ADAPTER] Error generating content:', err);
        throw err;
    }

    // Attempt to extract token counts if available
    let usage = null;
    try {
        if (result.response && result.response.usageMetadata) {
            usage = {
                inputTokens: result.response.usageMetadata.promptTokenCount || 0,
                outputTokens: result.response.usageMetadata.candidatesTokenCount || 0,
            };
        }
    } catch (e) {}

    try {
        let responseText = '';
        if (result.response && result.response.candidates && result.response.candidates.length > 0) {
            responseText = result.response.text();
        } else if (result.response && result.response.promptFeedback) {
            responseText = `{"action":"reply_to_user", "result": "Request blocked by cloud provider policy: ${result.response.promptFeedback.blockReason}"}`;
        } else {
            responseText = `{"action":"reply_to_user", "result": "Cloud provider returned an empty response."}`;
        }

        return {
            text: responseText,
            usage,
        };
    } catch (e) {
        console.error(
            '[CLOUD ADAPTER] Error extracting text. Full response:',
            JSON.stringify(result, null, 2),
        );
        throw e;
    }
}

async function runAnthropic(modelName, apiKey, systemPrompt, contents, generationOptions = {}) {
    const anthropic = new Anthropic({ apiKey });

    const messages = contents.map((m) => {
        const role = m.role === 'model' || m.role === 'assistant' ? 'assistant' : 'user';
        const content = m.parts.map((p) => {
            if (p.text) return { type: 'text', text: p.text };
            if (p.inlineData) {
                return {
                    type: 'image',
                    source: {
                        type: 'base64',
                        media_type: p.inlineData.mimeType,
                        data: p.inlineData.data,
                    },
                };
            }
            return { type: 'text', text: '' };
        });
        return { role, content };
    });

    const response = await anthropic.messages.create({
        model: modelName,
        system: systemPrompt,
        messages: messages,
        max_tokens: 4096,
        // Greedy decoding for control-plane calls (C-5); left at provider default
        // for conversational generation.
        ...(generationOptions.deterministic ? { temperature: 0, top_k: 1 } : {}),
    });

    let usage = null;
    if (response.usage) {
        usage = {
            inputTokens: response.usage.input_tokens || 0,
            outputTokens: response.usage.output_tokens || 0,
        };
    }

    return {
        text: response.content[0].text,
        usage,
    };
}

async function runOpenAI(modelName, apiKey, systemPrompt, contents, generationOptions = {}) {
    const openai = new OpenAI({ apiKey });

    const messages = [];
    if (systemPrompt) {
        messages.push({ role: 'system', content: systemPrompt });
    }

    for (const m of contents) {
        const role = m.role === 'model' || m.role === 'assistant' ? 'assistant' : 'user';
        const content = m.parts.map((p) => {
            if (p.text) return { type: 'text', text: p.text };
            if (p.inlineData) {
                return {
                    type: 'image_url',
                    image_url: {
                        url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}`,
                    },
                };
            }
            return { type: 'text', text: '' };
        });
        messages.push({ role, content });
    }

    const response = await openai.chat.completions.create({
        model: modelName,
        messages: messages,
        // Greedy + fixed seed for control-plane calls (C-5). OpenAI's `seed` is
        // best-effort by design, so this reduces variance rather than abolishing
        // it — stated plainly rather than sold as a guarantee.
        ...(generationOptions.deterministic ? { temperature: 0, top_p: 1, seed: 42 } : {}),
        ...(generationOptions.responseSchema ? { response_format: { type: 'json_object' } } : {}),
    });

    let usage = null;
    if (response.usage) {
        usage = {
            inputTokens: response.usage.prompt_tokens || 0,
            outputTokens: response.usage.completion_tokens || 0,
        };
    }

    return {
        text: response.choices[0].message.content,
        usage,
    };
}
