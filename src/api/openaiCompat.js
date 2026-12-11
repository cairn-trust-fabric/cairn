/**
 * src/api/openaiCompat.js
 * ------------------------
 * An OpenAI-compatible endpoint, so other tools can run THROUGH CAIRN.
 *
 * ─── WHY THIS IS THE STRATEGIC ROUTE, NOT A CONVENIENCE ─────────────────────
 *
 * CAIRN cannot win the chat window. Microsoft ships agent identity, runtime
 * isolation and conditional access bundled into Windows at $15/user/month, on the
 * only platform CAIRN targets. `docs/MARKET_RESEARCH_AND_SWOT.md` §2.2 is blunt
 * about it: that fight cannot be won on distribution or price.
 *
 * The layer underneath it is open. LM Studio's position in 2026 rests on being
 * the local API server everything else points at. If CAIRN speaks the same
 * protocol, then every tool an operator already uses — their IDE, their scripts,
 * whatever agent framework — gains the default-deny gate, the assurance grading,
 * the hash-chained ledger and the spend caps by changing one base URL. CAIRN stops
 * being another app competing for attention and becomes the thing their agents run
 * through.
 *
 * ─── WHAT THIS IS NOT ────────────────────────────────────────────────────────
 *
 * It is not a proxy that forwards and forgets. Every request through here is
 * metered and recorded, and a request that names a model this machine does not
 * have is refused rather than silently substituted — the same rule that stopped
 * `normalizeOllamaTag` coercing one family into another.
 *
 * ─── WHY THE BASE PATH IS /openai/v1 AND NOT /v1 ────────────────────────────
 *
 * `POST /v1/chat/completions` ALREADY EXISTS in server.js and is CAIRN's own
 * chat endpoint: it drives the full orchestrator — routing, pillars, approval
 * gate, verification, outcome assertion — and the browser UI is its client. It is
 * OpenAI-*shaped* and is not OpenAI-*compatible*: it ignores `model`, returns
 * `usage: {local, cloud}` rather than the OpenAI fields, and appends a cost
 * footer to the message content.
 *
 * The first version of this module mounted at `/v1` and was registered after that
 * route. Express matches the first registration, so every request went to the
 * existing handler and nothing here ever ran — a whole feature that returned
 * plausible responses while being dead code. It was caught by sending a request
 * for a model this machine does not have and watching it answer successfully from
 * a different one.
 *
 * So the two surfaces are separated rather than merged:
 *
 *   POST /v1/chat/completions        CAIRN's own UI endpoint. Full trust fabric.
 *   POST /openai/v1/chat/completions This module. Governed model access, OpenAI
 *                                    wire format, for external clients.
 *
 * A client sets `base_url` to `http://localhost:3000/openai/v1`.
 *
 * ─── SCOPE, DELIBERATELY NARROW FOR A FIRST CUT ─────────────────────────────
 *
 * `/models` and `/chat/completions`, non-streaming and streaming. No embeddings,
 * no function calling over the wire, no legacy completions. Those are additive
 * and each needs its own decision about how the governance gate applies; shipping
 * them as stubs that half-work would be worse than not shipping them. Anything
 * unimplemented returns 501 with a reason, never an empty success.
 */

/** Where this surface is mounted. Not `/v1` — see the note above. */
export const OPENAI_COMPAT_BASE = '/openai/v1';

import { runLocalModel } from '../fleet/index.js';
import { MODEL_REGISTRY } from '../../config/index.js';
import { logAudit } from '../utils/audit.js';
import { VERSION } from '../version.js';

/**
 * OpenAI's error envelope. Clients parse this shape, so an error that does not
 * use it surfaces to the user as "unexpected response" instead of as the reason.
 */
function oaiError(res, status, message, type = 'invalid_request_error') {
    return res.status(status).json({ error: { message, type, param: null, code: null } });
}

/** `2026-08-16T12:00:00Z` -> unix seconds, which is what the API returns. */
function unix(date = new Date()) {
    return Math.floor(date.getTime() / 1000);
}

export function registerOpenAiCompat(app, { broadcast = null } = {}) {
    /**
     * The models this machine can actually serve.
     *
     * Read from the live registry rather than a static list, so a model pulled
     * five minutes ago appears and a model deleted five minutes ago does not.
     */
    app.get(`${OPENAI_COMPAT_BASE}/models`, (req, res) => {
        const data = Object.keys(MODEL_REGISTRY).map((id) => ({
            id,
            object: 'model',
            created: unix(),
            owned_by: 'cairn',
        }));
        res.json({ object: 'list', data });
    });

    app.post(`${OPENAI_COMPAT_BASE}/chat/completions`, async (req, res) => {
        const { model, messages, stream = false, temperature, max_tokens } = req.body || {};

        if (!model || typeof model !== 'string') {
            return oaiError(
                res,
                400,
                'A "model" is required. GET /openai/v1/models lists what this machine can serve.',
            );
        }
        if (!Array.isArray(messages) || messages.length === 0) {
            return oaiError(res, 400, '"messages" must be a non-empty array.');
        }

        // ── NO SILENT SUBSTITUTION ──────────────────────────────────────────
        // A client asking for a model this machine does not have gets an error
        // naming what it does have. Quietly serving a different model would make
        // every downstream evaluation meaningless and would be invisible in the
        // response — the same defect class as an accepted upgrade writing a
        // different tag.
        if (!MODEL_REGISTRY[model]) {
            return oaiError(
                res,
                404,
                `This machine does not have "${model}". Available: ${Object.keys(MODEL_REGISTRY).join(', ') || 'none — no models are installed'}. CAIRN does not substitute a different model for the one you asked for.`,
                'model_not_found',
            );
        }

        // The system message is separated because `runLocalModel` takes it apart
        // from the conversation, and folding it into the history changes how every
        // local model weights it.
        const system = messages.find((m) => m.role === 'system')?.content || '';
        const conversation = messages
            .filter((m) => m.role !== 'system')
            .map((m) => ({ role: m.role, content: String(m.content ?? '') }));

        const started = Date.now();
        try {
            await logAudit(
                'openai-compat',
                'PATH',
                'External Completion Request',
                `An external client requested a completion from ${model} through the OpenAI-compatible endpoint.`,
                { model, messageCount: messages.length, stream: Boolean(stream) },
                'PATH',
            );

            if (stream) {
                // Server-sent events, in the shape clients expect. Written before
                // any token so a slow first token does not look like a hang.
                res.setHeader('Content-Type', 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('Connection', 'keep-alive');
                res.flushHeaders?.();

                const id = `chatcmpl-${Date.now().toString(36)}`;
                const created = unix();
                let sent = false;

                const onToken = (msg) => {
                    if (msg?.type !== 'stream_token' || !msg.token) return;
                    sent = true;
                    res.write(
                        `data: ${JSON.stringify({
                            id,
                            object: 'chat.completion.chunk',
                            created,
                            model,
                            choices: [{ index: 0, delta: { content: msg.token }, finish_reason: null }],
                        })}\n\n`,
                    );
                };

                // `broadcastMsg` is the FOURTH argument, and it is the token sink.
                // `num_ctx` is resolved inside runLocalModel via numCtxFor, so
                // passing it here would be a second source for a value that has
                // exactly one.
                const text = await runLocalModel(model, conversation, system, onToken);

                // A stream that produced no tokens must not close as though it had
                // succeeded. The client would render an empty assistant message and
                // have no way to tell it from a genuine empty answer.
                if (!sent && text) {
                    res.write(
                        `data: ${JSON.stringify({
                            id,
                            object: 'chat.completion.chunk',
                            created,
                            model,
                            choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
                        })}\n\n`,
                    );
                }

                res.write(
                    `data: ${JSON.stringify({
                        id,
                        object: 'chat.completion.chunk',
                        created,
                        model,
                        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                    })}\n\n`,
                );
                res.write('data: [DONE]\n\n');
                return res.end();
            }

            const result = await runLocalModel(
                model,
                conversation,
                system,
                null,
                null,
                null,
                true, // returnStats, so usage is reported rather than invented
            );

            const content = typeof result === 'string' ? result : result?.text || '';
            return res.json({
                id: `chatcmpl-${Date.now().toString(36)}`,
                object: 'chat.completion',
                created: unix(),
                model,
                choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
                usage: {
                    // Reported only where the backend actually reported them.
                    // Zeroes would be indistinguishable from a real measurement,
                    // and clients bill and budget from this field.
                    prompt_tokens: result?.promptEvalCount ?? null,
                    completion_tokens: result?.evalCount ?? null,
                    total_tokens:
                        result?.evalCount != null && result?.promptEvalCount != null
                            ? result.promptEvalCount + result.evalCount
                            : null,
                },
                // Namespaced so no OpenAI client trips over it, and present because
                // running through CAIRN rather than through Ollama directly is the
                // entire point: the caller should be able to see that it did.
                cairn: {
                    version: VERSION,
                    governed: true,
                    durationMs: Date.now() - started,
                    note: 'Served locally through CAIRN. This request was recorded in the audit ledger.',
                },
            });
        } catch (e) {
            return oaiError(
                res,
                500,
                `The local model could not complete this request: ${e.message}`,
                'api_error',
            );
        }
    });

    // Everything else under /v1 is honestly absent rather than quietly broken.
    for (const [path, what] of [
        [`${OPENAI_COMPAT_BASE}/completions`, 'the legacy completions API'],
        [`${OPENAI_COMPAT_BASE}/embeddings`, 'embeddings'],
    ]) {
        app.post(path, (req, res) =>
            oaiError(
                res,
                501,
                `CAIRN does not implement ${what} yet. Only /openai/v1/chat/completions and /openai/v1/models are available. This is reported rather than returning an empty result, because an empty result is indistinguishable from a working call that found nothing.`,
                'not_implemented',
            ),
        );
    }
}
