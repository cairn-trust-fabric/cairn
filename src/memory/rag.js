/**
 * rag.js — OPTIONAL VECTOR FALLBACK
 * -----------------------------------
 * DEPRECATED as the primary memory store.
 * This module is now only called by HybridMemory when:
 *   1. The Memory Lens sets vectors=true (recall intent), AND
 *   2. FTS5 search across episodic + semantic layers returns no results.
 *
 * Primary retrieval is now handled by SQLite FTS5 in episodic.js + semantic.js.
 * addRagMemory() is a no-op — new memories go through recordEpisode() instead.
 */
import { inferenceBase } from '../fleet/inferenceEndpoint.js';
// ATLAS's assignment, so this module stops deciding for itself what embeds.
// See resolveEmbeddingModel() below for why reading it is only safe as of §70.
import { getBestModelForCapability, capabilitiesOf } from '../fleet/index.js';
import fs from 'fs/promises';
import path from 'path';
import {
    ROOT_DIR,
    VAULT_DIR,
    OLLAMA_URL,
    CLOUD_PROVIDER,
    CLOUD_API_KEY,
    MODEL_REGISTRY,
} from '../../config/index.js';
import { generateCloudEmbeddings } from '../utils/cloud_adapter.js';

const RAG_STORE_PATH = path.join(VAULT_DIR, 'rag_memory.json');

// ── In-Memory Store (loaded once, kept warm) ─────────────────────────────────
// Eliminates the full 466KB file-read + JSON.parse on every message.
// Store is appended to in-memory on addRagMemory() and periodically flushed.

let _store = null; // null = not loaded yet
let _dirty = false;

async function getStore() {
    if (_store !== null) return _store;
    try {
        const data = await fs.readFile(RAG_STORE_PATH, 'utf-8');
        _store = JSON.parse(data);
    } catch {
        _store = [];
    }
    return _store;
}

/** Flush in-memory store to disk. Called after writes only. */
async function flushStore() {
    if (!_dirty || _store === null) return;
    try {
        await fs.mkdir(path.dirname(RAG_STORE_PATH), { recursive: true });
        await fs.writeFile(RAG_STORE_PATH, JSON.stringify(_store, null, 2), 'utf-8');
        _dirty = false;
    } catch (err) {
        console.error('[RAG] Failed to flush store to disk:', err.message);
    }
}

// Helper: Cosine Similarity
function cosineSimilarity(vecA, vecB) {
    if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
        dotProduct += vecA[i] * vecB[i];
        normA += vecA[i] * vecA[i];
        normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * The model ATLAS is actually backed by.
 *
 * ── THIS WAS HARDCODED, AND ATLAS WAS THEREFORE DECORATIVE ──────────────────
 * `model: 'nomic-embed-text'` was written here as a literal. ATLAS is the pillar
 * whose entire job is vector memory; it appears in the fleet panel, in `/status`,
 * in the boot banner and in the SOTA recommendations — and nothing in the product
 * read its assignment. An operator who assigned a better embedding model to ATLAS
 * changed a number on a screen and nothing else.
 *
 * Recorded as open in HANDOVER §69.8 and §70.6: §70 made the ATLAS *assignment*
 * honest by refusing a model that cannot embed. This is what makes it
 * load-bearing.
 *
 * ── WHY READING THE ASSIGNMENT IS ONLY SAFE NOW ─────────────────────────────
 * `getBestModelForCapability('atlas')` used to return any override unchecked, so
 * reading it here would have sent recall queries to whatever chat model happened
 * to be pinned — which is how a 122B ended up nominally holding this pillar. It
 * now enforces ATLAS's `requires: ['embedding']` before returning anything
 * (`installedModelMeetsRole` in src/fleet/index.js), so the value that arrives
 * here can only be a model that embeds. The two changes are one change; neither
 * is safe alone.
 *
 * Falls back to `nomic-embed-text` when the fleet resolves nothing at all — an
 * empty registry, Ollama not yet probed — because a named default is better than
 * a request with no model in it, and this is the model every recommendation path
 * in the product already proposes for ATLAS.
 */
export function resolveEmbeddingModel() {
    let assigned;
    try {
        assigned = getBestModelForCapability('atlas');
    } catch {
        // The fleet module reads config at import time and can be unavailable in
        // a bare test process. Recall degrading to the default is correct; recall
        // throwing because a lookup failed is not.
        return DEFAULT_EMBEDDING_MODEL;
    }

    if (!assigned) return DEFAULT_EMBEDDING_MODEL;

    // ── THE ANSWER IS VERIFIED, BECAUSE THE LAST RESORT IS NOT ROLE-AWARE ────
    // `getBestModelForCapability` is documented as never returning nothing —
    // `scoreEntries` names its highest scorer even when that model is
    // disqualified, and with an EMPTY registry the function ends at a literal
    // `'llama3:latest'`. That is a deliberate and defensible choice for a chat
    // pillar, where a wrong model answers badly. It is not defensible here,
    // where a chat model does not embed at all.
    //
    // Found by calling it: on a bare process with no probed registry this
    // returned `llama3:latest` for ATLAS. Sending that to `/api/embed` produces
    // an error at best and a vector from the wrong kind of model at worst.
    //
    // So the last-resort answer is checked rather than trusted, using the same
    // capability derivation the fleet ranks with. This is the consumer that
    // cannot tolerate a non-embedding model, so this is where the check belongs
    // — changing the shared function's "never return nothing" contract would
    // alter every other pillar to fix one.
    try {
        if (!capabilitiesOf(assigned, MODEL_REGISTRY[assigned] || {}).includes('embedding')) {
            console.warn(
                `[RAG] ATLAS resolved to '${assigned}', which is not an embedding model — ` +
                    `falling back to '${DEFAULT_EMBEDDING_MODEL}'. This means the fleet registry is ` +
                    `empty or unprobed; check that Ollama is reachable.`,
            );
            return DEFAULT_EMBEDDING_MODEL;
        }
    } catch {
        return DEFAULT_EMBEDDING_MODEL;
    }

    return assigned;
}

const DEFAULT_EMBEDDING_MODEL = 'nomic-embed-text';

// Helper: Get Embedding from Ollama or Fallback to Gemini
async function getEmbedding(text, model = resolveEmbeddingModel()) {
    try {
        const res = await fetch(`${inferenceBase()}/api/embed`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model,
                input: text,
                // num_gpu: 0 keeps the embedding model on CPU so it never evicts a
                // chat model from VRAM. Correct for a ~270MB model and the reason
                // it is here; if ATLAS is ever assigned something substantially
                // larger this is the line that will make recall slow rather than
                // wrong, and it is a deliberate trade rather than an oversight.
                keep_alive: '24h',
                options: { num_gpu: 0 },
            }),
            signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            throw new Error(`Ollama embedding failed: ${res.statusText} ${errBody}`);
        }
        const data = await res.json();
        // Ollama /api/embed returns { embeddings: [[...]] }
        return data.embeddings[0];
    } catch (err) {
        if (!CLOUD_API_KEY) throw new Error('Cloud API key is missing. Please add it in Settings.');

        // ── THE FALLBACK TO CLOUD IS EGRESS, AND IT WAS NOT GATED ───────────
        // Found by adversarial audit 2026-08-21, Finding 05. When the local
        // embedding model was unavailable — Ollama down, `nomic-embed-text` not
        // pulled, or a 15s timeout — this catch block sent the text straight to
        // Google or OpenAI. `generateCloudEmbeddings()` in cloud_adapter.js does
        // not call `checkEgress`, while `generateCloudResponse()` in the SAME
        // FILE does. So there was a second route to the cloud that the egress
        // gate never saw, which is precisely what the gate's own header says it
        // was written to end: "a control that governed nothing".
        //
        // ── AND THE PRIVACY CARD SAID OTHERWISE ─────────────────────────────
        // With a cloud key set and no cloud pillars, `privacyPosture.js` renders
        // "Every pillar — including conversation, governance, MEMORY and code
        // generation — runs on local models." That sentence was false on exactly
        // this path. It is the §15 "All reasoning stays local" defect returning
        // somewhere new, and it is the reason this is a security fix rather than
        // a tidy-up.
        //
        // ── WHAT ACTUALLY LEAVES, STATED PRECISELY ──────────────────────────
        // One string: the RECALL QUERY. `addRagMemory` is a no-op and the store
        // is read from disk, so the memory corpus itself is not sent. A query is
        // still sensitive — "what did we decide about the acquisition" reveals
        // the subject even without the answer — so it is tagged `memory` and the
        // default cloud policy puts `memory` on the ASK list.
        //
        // Anything other than an outright allow is refused here. There is no
        // broadcast channel on a background recall, so `requestApproval` would
        // deny immediately anyway; asking a question nobody can be shown is not
        // consent, and a silent recall is not a moment to interrupt someone.
        const { checkEgress } = await import('../trust/egressGate.js');
        const egress = await checkEgress({
            payload: text,
            boundary: 'cloud',
            pillar: 'ATLAS',
            purpose: 'embedding',
            hints: { includesMemory: true },
        });

        if (egress.allowed !== true) {
            const denial = new Error(
                `Local embedding was unavailable (${err.message}), and sending the recall query to ` +
                    `${CLOUD_PROVIDER} was refused by the egress gate: ${egress.reason}. ` +
                    `Nothing was sent. Retrieval falls back to keyword matching.`,
            );
            // Tagged so the caller can degrade rather than treating this as a
            // generic failure. A refusal that is indistinguishable from a crash
            // gets handled like a crash.
            denial.egressDenied = true;
            denial.egressTags = egress.tags;
            throw denial;
        }

        let embedProvider = CLOUD_PROVIDER;
        let embedKey = CLOUD_API_KEY;

        if (embedProvider.toLowerCase() === 'anthropic') {
            if (process.env.GEMINI_API_KEY) {
                embedProvider = 'gemini';
                embedKey = process.env.GEMINI_API_KEY;
            } else if (process.env.OPENAI_API_KEY) {
                embedProvider = 'openai';
                embedKey = process.env.OPENAI_API_KEY;
            } else {
                throw new Error(
                    'Anthropic does not support embeddings. Set GEMINI_API_KEY or OPENAI_API_KEY as a fallback, or ensure Ollama is running.',
                );
            }
        }

        return await generateCloudEmbeddings({
            provider: embedProvider,
            apiKey: embedKey,
            text,
        });
    }
}

/**
 * @deprecated — use recordEpisode() from episodic.js instead.
 * New memories are stored in SQLite via the Memory Fabric.
 * This function is a no-op retained for backward compatibility.
 */
export async function addRagMemory(_text) {
    // No-op. Memory is now recorded via episodic.js → db.js
    return true;
}

// Helper: Tokenize text into words for BM25
function tokenize(text) {
    if (!text) return [];
    return text
        .toLowerCase()
        .split(/\W+/)
        .filter((t) => t.length > 0);
}

// Helper: Calculate BM25 Scores
function calculateBM25Scores(query, documents, k1 = 1.5, b = 0.75) {
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0 || documents.length === 0) return documents.map(() => 0);

    const N = documents.length;
    const docTokens = documents.map((doc) => tokenize(doc.text));
    const docLengths = docTokens.map((tokens) => tokens.length);
    const avgdl = docLengths.reduce((acc, val) => acc + val, 0) / N || 1;

    const df = {};
    for (const token of queryTokens) {
        df[token] = docTokens.filter((tokens) => tokens.includes(token)).length;
    }

    return documents.map((_, docIdx) => {
        const tokens = docTokens[docIdx];
        const dl = docLengths[docIdx];

        let score = 0;
        for (const token of queryTokens) {
            if (!df[token]) continue;

            // Inverse Document Frequency (IDF)
            const idf = Math.log(1 + (N - df[token] + 0.5) / (df[token] + 0.5));

            // Term Frequency (TF)
            const tf = tokens.filter((t) => t === token).length;
            if (tf === 0) continue;

            score += (idf * (tf * (k1 + 1))) / (tf + k1 * (1 - b + b * (dl / avgdl)));
        }
        return score;
    });
}

/**
 * Searches the RAG vector store for relevant memories.
 * Uses a Hybrid Search blending Cosine Similarity (Semantic) and BM25 (Keyword).
 */
export async function searchRagMemory(query, topK = 3) {
    try {
        const fullStore = await getStore();
        const store = fullStore.filter((item) => !item.validUntil);
        if (store.length === 0) return [];

        // ── SEMANTIC IS PREFERRED, KEYWORD IS THE FLOOR ─────────────────────
        // The embedding can now be refused rather than merely fail: if the local
        // model is unavailable and the egress gate declines to send the query to
        // a cloud provider, there is no vector to compare against.
        //
        // Returning nothing would be the wrong answer twice over. The BM25
        // keyword scores below are computed from the store on this machine and
        // need no embedding at all — so a keyword-only result was always
        // available, and the old `catch { return [] }` threw it away. Worse, it
        // made "the gate refused to send your query" indistinguishable from "you
        // have no relevant memories", which is the failure-shaped-as-success
        // pattern with recall as the blast radius.
        const embeddingModel = resolveEmbeddingModel();

        let queryEmbedding = null;
        let semanticUnavailable = null;
        try {
            queryEmbedding = await getEmbedding(query, embeddingModel);
        } catch (e) {
            if (!e.egressDenied) throw e;
            semanticUnavailable = e.message;
            console.warn(`[RAG] Semantic recall unavailable — keyword only. ${e.message}`);
        }

        // ── A VECTOR IS ONLY COMPARABLE TO ONE FROM THE SAME MODEL ──────────
        // Making the embedding model configurable creates a hazard that did not
        // exist while it was a hardcoded literal: two models embed into two
        // different spaces. Cosine similarity across them is not a weak signal,
        // it is a meaningless number — and where the dimensions also differ,
        // `cosineSimilarity` returns 0 for every entry, so the whole store scores
        // zero and recall reports "nothing relevant" rather than "these memories
        // were written by a different model". That is the failure-shaped-as-
        // success pattern with recall as the blast radius, which is exactly what
        // the `basis` field below was added to prevent in the keyword-only case.
        //
        // An entry with no `model` recorded is attributed to nomic-embed-text.
        // That is an inference, and it is a safe one: this function passed that
        // literal on every call for the whole life of the store, so no vector in
        // it can have come from anything else.
        const comparable = (item) => (item.model || DEFAULT_EMBEDDING_MODEL) === embeddingModel;
        const foreignVectors = queryEmbedding ? store.filter((item) => !comparable(item)).length : 0;
        if (foreignVectors > 0) {
            console.warn(
                `[RAG] ${foreignVectors} of ${store.length} stored memories were embedded by a different model ` +
                    `than ATLAS currently uses (${embeddingModel}); they are scored by keyword only. ` +
                    `Re-embedding the store would restore semantic recall over them.`,
            );
        }

        // 1. Calculate Raw Scores
        const cosineScores = queryEmbedding
            ? store.map((item) => (comparable(item) ? cosineSimilarity(queryEmbedding, item.embedding) : 0))
            : store.map(() => 0);
        const bm25Scores = calculateBM25Scores(query, store);

        // 2. Normalize Scores (0 to 1 scale relative to the top result)
        const maxCosine = Math.max(...cosineScores, 0.0001);
        const maxBm25 = Math.max(...bm25Scores, 0.0001);

        // 3. Blend Scores (70% Semantic, 30% Exact Keyword)
        // With no embedding there is nothing semantic to weight, so the blend
        // collapses to keyword alone rather than scaling every result down by
        // 70% — which would have ranked correctly and scored meaninglessly.
        const ALPHA = queryEmbedding ? 0.7 : 0;

        const results = store.map((item, i) => {
            const normCosine = Math.max(0, cosineScores[i]) / maxCosine;
            const normBm25 = bm25Scores[i] / maxBm25;
            const hybridScore = normCosine * ALPHA + normBm25 * (1 - ALPHA);

            return {
                text: item.text,
                timestamp: item.timestamp,
                score: hybridScore,
                // Travels with every result, so a consumer cannot present a
                // keyword-only recall as though it were the full hybrid one.
                // The caller that forgets to check this still gets correct
                // results; the one that reports confidence gets the truth.
                // A result scored without a usable vector is keyword-only even
                // when the QUERY embedded fine — the entry's own vector is from
                // another model and contributed nothing. Reporting it as hybrid
                // because the query succeeded would be the same lie one level in.
                basis: queryEmbedding && comparable(item) ? 'hybrid' : 'keyword-only',
                ...(semanticUnavailable ? { semanticUnavailable } : {}),
                ...(queryEmbedding && !comparable(item)
                    ? {
                          semanticUnavailable: `This memory was embedded by ${item.model || DEFAULT_EMBEDDING_MODEL}; ATLAS now uses ${embeddingModel}. Vectors from two models are not comparable, so it was matched on keywords alone.`,
                      }
                    : {}),
            };
        });

        // Sort descending by hybrid score
        results.sort((a, b) => b.score - a.score);

        // Return top K
        return results.slice(0, topK);
    } catch (err) {
        console.error('[RAG] Search failed:', err.message);
        return [];
    }
}
