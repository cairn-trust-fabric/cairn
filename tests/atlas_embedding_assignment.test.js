/**
 * tests/atlas_embedding_assignment.test.js
 * -----------------------------------------
 * ATLAS is the pillar whose entire job is vector memory. Until 2026-08-29
 * nothing in the product read its assignment: `getEmbedding()` in
 * src/memory/rag.js carried `model: 'nomic-embed-text'` as a literal, so an
 * operator who assigned a different embedding model to ATLAS changed a number on
 * a screen and nothing else. Recorded open in HANDOVER §69.8 and §70.6.
 *
 * Two halves, and neither is safe alone:
 *   §70  refuses an ATLAS assignment that cannot embed, so the value this module
 *        now reads can only be an embedding model.
 *   §71  reads it.
 *
 * The hazard the second half creates is asserted here too: making the model
 * configurable means two models can have written into one store, and cosine
 * similarity across two embedding spaces is not a weak signal — it is a
 * meaningless number, and where the dimensions differ it is silently zero for
 * every entry, which reads as "you have no relevant memories".
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { MODEL_REGISTRY } from '../config/index.js';
import { resolveEmbeddingModel } from '../src/memory/rag.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rag = fs.readFileSync(path.join(ROOT, 'src/memory/rag.js'), 'utf8');

describe('the embedding model comes from the ATLAS assignment', () => {
    test('the hardcoded literal is gone from the request body', () => {
        // The exact line that made ATLAS decorative.
        expect(rag).not.toMatch(/model:\s*'nomic-embed-text',/);
        // The request now carries whatever was resolved.
        expect(rag).toMatch(/async function getEmbedding\(text, model = resolveEmbeddingModel\(\)\)/);
        expect(rag).toMatch(/body: JSON\.stringify\(\{\s*\n\s*model,/);
    });

    test('it resolves through the fleet, not through a second copy of the decision', () => {
        expect(rag).toMatch(/getBestModelForCapability\('atlas'\)/);
    });

    test('a resolved model that cannot embed is refused, not used', () => {
        // getBestModelForCapability is documented as never returning nothing:
        // with an empty registry it ends at a literal 'llama3:latest'. That is
        // defensible for a chat pillar and not for this one. Measured — on a
        // bare process it really did return a chat model for ATLAS.
        expect(rag).toMatch(
            /capabilitiesOf\(assigned, MODEL_REGISTRY\[assigned\] \|\| \{\}\)\.includes\('embedding'\)/,
        );
    });

    test('with nothing probed, it falls back to the embedding default', () => {
        for (const key of Object.keys(MODEL_REGISTRY)) delete MODEL_REGISTRY[key];
        expect(resolveEmbeddingModel()).toBe('nomic-embed-text');
    });

    test('an embedding model the fleet resolves is used verbatim, tag and all', () => {
        // Only an embedding model installed, so every path through
        // getBestModelForCapability — override, pin, ranking, terminal fallback —
        // lands on the same answer, and the guard must pass it through unchanged
        // rather than substituting the bare default. `nomic-embed-text:latest`
        // and `nomic-embed-text` are different strings to Ollama.
        for (const key of Object.keys(MODEL_REGISTRY)) delete MODEL_REGISTRY[key];
        Object.assign(MODEL_REGISTRY, { 'nomic-embed-text:latest': { size: '274MB' } });
        expect(resolveEmbeddingModel()).toBe('nomic-embed-text:latest');
    });
});

describe('vectors from two models are never compared', () => {
    test('scoring is gated on the entry having come from the same model', () => {
        expect(rag).toMatch(/const comparable = \(item\) =>/);
        expect(rag).toMatch(/comparable\(item\) \? cosineSimilarity\(queryEmbedding, item\.embedding\) : 0/);
    });

    test('an entry with no recorded model is attributed to the historic default', () => {
        // Safe: this function passed that literal on every call for the whole
        // life of the store, so no vector in it can have come from anything else.
        expect(rag).toMatch(/item\.model \|\| DEFAULT_EMBEDDING_MODEL/);
    });

    test('a skipped entry is disclosed rather than silently scoring zero', () => {
        // Dimension mismatch already returned 0 from cosineSimilarity, so the
        // whole store scoring zero was indistinguishable from "nothing relevant".
        expect(rag).toMatch(/were embedded by a different model/);
        expect(rag).toMatch(/Vectors from two models are not comparable/);
    });
});
