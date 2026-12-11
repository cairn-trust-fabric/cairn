/**
 * tests/recommendation_generation.test.js
 * ----------------------------------------
 * CAIRN must never recommend an OLDER generation of a model than one the
 * operator already has installed.
 *
 * THE OPERATOR'S REPORT, 2026-08-28
 * "The SOTA remains dated — it doesn't recommend newer versions of models, ie
 * Qwen 3.x over Qwen 2.x." Their fleet held qwen3.5 and qwen3.8 while both
 * static fallback tables — src/fleet/harness.js's hardware matrix and
 * src/setup/index.js's first-run fleet — still named qwen2.5-coder and gemma2.
 * Those paths run whenever there is no cloud key, the search times out, or the
 * machine is offline, and the panel puts a SOTA heading over the result.
 *
 * The tables cannot be fixed by editing the tags in them: whatever generation is
 * written is right for one release and wrong after it. They are fixed by
 * preferring a newer generation of the same model that is ALREADY ON THE FLEET —
 * a fact available with no network, which can only ever name a tag Ollama has
 * confirmed exists because the operator has it installed.
 *
 * The conservatism is the point and is asserted in both directions. A
 * substitution that crosses variant, size class or family is a recommendation
 * the machine may not be able to load, and is refused.
 */

import { newerInstalledGeneration, parseModelTag } from '../src/fleet/supersession.js';
import { getHardwareFallbackRecs } from '../src/fleet/harness.js';
import { getStaticFallbackFleet } from '../src/setup/index.js';

describe('newerInstalledGeneration', () => {
    test('prefers a later generation of the same model at the same size', () => {
        const found = newerInstalledGeneration('qwen2.5-coder:14b', ['qwen3-coder:14b', 'llama3.2:1b']);
        expect(found).not.toBeNull();
        expect(found.tag).toBe('qwen3-coder:14b');
    });

    test('picks the NEWEST candidate, not the first one that beats it', () => {
        const found = newerInstalledGeneration('gemma2:9b', ['gemma3:9b', 'gemma4:9b', 'gemma2:2b']);
        expect(found.tag).toBe('gemma4:9b');
    });

    test('never crosses variant — a coder model is not an upgrade of a chat model', () => {
        expect(newerInstalledGeneration('qwen2.5:7b', ['qwen3-coder:7b'])).toBeNull();
        expect(newerInstalledGeneration('qwen2.5-coder:7b', ['qwen3:7b'])).toBeNull();
    });

    test('never crosses size class — the smaller model is often the only one that fits', () => {
        // 7B against 122B is not "the same model, newer"; on the machine that
        // needed the 7B it is a recommendation that cannot load.
        expect(newerInstalledGeneration('qwen2.5:7b', ['qwen3.5:122b'])).toBeNull();
        // 7B against 8B IS the same class — families rename across generations.
        expect(newerInstalledGeneration('qwen2.5:7b', ['qwen3:8b'])?.tag).toBe('qwen3:8b');
    });

    test('an unknown size is never compared against a known one', () => {
        // `qwen3.8:latest` carries no parameter count, so nothing here can say
        // whether it is the same size as qwen2.5:7b. Guessing would be how a
        // 122B lands on a laptop.
        expect(newerInstalledGeneration('qwen2.5:7b', ['qwen3.8:latest'])).toBeNull();
    });

    test('never goes backwards, and never sideways', () => {
        expect(newerInstalledGeneration('qwen3:8b', ['qwen2.5:7b'])).toBeNull();
        expect(newerInstalledGeneration('qwen3:8b', ['qwen3:8b'])).toBeNull();
        expect(newerInstalledGeneration('qwen3:8b', ['llama3.1:8b'])).toBeNull();
    });

    test('a tag with no version at all cannot be superseded by anything', () => {
        // parseModelTag returns null for these deliberately — see its comment.
        expect(parseModelTag('nomic-embed-text:latest')).toBeNull();
        expect(newerInstalledGeneration('nomic-embed-text', ['nomic-embed-text-v2'])).toBeNull();
    });

    test('constructs no names — every result came from the candidate list', () => {
        const candidates = ['qwen3-coder:32b', 'gemma3:27b'];
        for (const proposed of ['qwen2.5-coder:32b', 'gemma2:27b', 'llama3.2:1b']) {
            const found = newerInstalledGeneration(proposed, candidates);
            if (found) expect(candidates).toContain(found.tag);
        }
    });
});

describe('the hardware fallback matrix does not propose a downgrade', () => {
    test('with a newer generation installed, the newer one is recommended', () => {
        const recs = getHardwareFallbackRecs(64, ['qwen3-coder:32b', 'gemma3:27b']);
        const forge = recs.find((r) => r.role === 'forge');
        expect(forge.model).toBe('qwen3-coder:32b');
        // The substitution is disclosed on the card, which the panel caches away
        // from any envelope that could carry the explanation separately.
        expect(forge.reason).toContain('older generation');
    });

    test('with nothing newer installed, the table is unchanged', () => {
        const before = getHardwareFallbackRecs(64);
        const after = getHardwareFallbackRecs(64, ['llama3.2:1b', 'nomic-embed-text']);
        expect(after.map((r) => r.model)).toEqual(before.map((r) => r.model));
    });

    test('every role still gets a model, whatever was substituted', () => {
        const recs = getHardwareFallbackRecs(64, ['qwen3-coder:32b', 'gemma3:27b']);
        expect(recs.map((r) => r.role).sort()).toEqual(
            ['atlas', 'beacon', 'cairn', 'compass', 'crucible', 'forge', 'path'].sort(),
        );
        for (const r of recs) expect(typeof r.model).toBe('string');
    });
});

describe('the first-run fleet does not propose a downgrade either', () => {
    // Both tables, not one. A fix applied to the fleet panel while first run kept
    // the old behaviour is the exact shape modelAdvisor.js was written to end:
    // "the 2026-08-12 provenance fix touched only the first, so first run — the
    // path an operator hits before they have any reason to trust the product —
    // kept the older behaviour."
    test('a newer installed generation wins on the first-run path too', () => {
        const fleet = getStaticFallbackFleet({ vramGB: 64 }, ['qwen3-coder:32b']);
        expect(fleet.find((r) => r.role === 'forge').model).toBe('qwen3-coder:32b');
        expect(fleet.find((r) => r.role === 'crucible').model).toBe('qwen3-coder:32b');
    });

    test('with nothing newer installed it is unchanged', () => {
        const fleet = getStaticFallbackFleet({ vramGB: 64 }, []);
        expect(fleet.find((r) => r.role === 'forge').model).toBe('qwen2.5-coder:32b');
    });

    test('applies at every memory tier, not only the largest', () => {
        for (const [vramGB, expected] of [
            [64, 'qwen3-coder:32b'],
            [24, 'qwen3-coder:14b'],
            [8, 'qwen3-coder:7b'],
        ]) {
            const fleet = getStaticFallbackFleet({ vramGB }, [expected]);
            expect(fleet.find((r) => r.role === 'forge').model).toBe(expected);
        }
    });
});

describe('the fallback is chosen by size class, installed models first', () => {
    // The point of the class-sized rewrite: a role is a capability + a size band,
    // satisfied from what is actually installed before any literal tag is named.

    test('an installed coder of ANY family fills the coder roles, not only a same-family newer tag', () => {
        // Nothing in the qwen2.5-coder family is installed; a different-family coder
        // that fits the band should still win over the representative example.
        const fleet = getStaticFallbackFleet({ vramGB: 24 }, ['deepseek-coder:16b']);
        expect(fleet.find((r) => r.role === 'forge').model).toBe('deepseek-coder:16b');
        expect(fleet.find((r) => r.role === 'crucible').model).toBe('deepseek-coder:16b');
    });

    test('capability is respected: an embedding model never fills a chat role, nor a chat model the embedding role', () => {
        // Only an embedding model and a chat model are installed. The embedding slot
        // must take the embedding model; the chat roles must not.
        const fleet = getStaticFallbackFleet({ vramGB: 16 }, ['nomic-embed-text', 'gemma2:9b']);
        expect(fleet.find((r) => r.role === 'atlas').model).toBe('nomic-embed-text');
        expect(fleet.find((r) => r.role === 'beacon').model).toBe('gemma2:9b');
        // The coder roles have no installed coder, so they fall to a representative,
        // never to the embedding model.
        expect(fleet.find((r) => r.role === 'forge').model).not.toBe('nomic-embed-text');
    });

    test('a build too large for the band is not chosen when a fitting one is installed', () => {
        // On an 8 GB machine (small band, 2–9B), a 32B coder must not be preferred
        // over a 7B one.
        const fleet = getStaticFallbackFleet({ vramGB: 8 }, ['qwen2.5-coder:32b', 'qwen2.5-coder:7b']);
        expect(fleet.find((r) => r.role === 'forge').model).toBe('qwen2.5-coder:7b');
    });

    test('with nothing installed, the representative is dated and framed as an example, not a superlative', () => {
        const fleet = getStaticFallbackFleet({ vramGB: 64 }, []);
        const forge = fleet.find((r) => r.role === 'forge');
        expect(forge.reason).toMatch(/representative example as of \d{4}-\d{2}-\d{2}/);
        expect(forge.reason).toMatch(/live library supersedes it/);
        // The false superlative the old table carried must not return.
        expect(forge.reason).not.toMatch(/\bSOTA\b/);
    });
});

describe('the first-run cloud prompt does not teach a stale generation', () => {
    // The prompt says "SEARCH THE WEB FIRST" and then used to supply seven lines
    // of 2024-generation example tags. A model shown what the answer looks like
    // will produce that, whatever it finds. The pillars are described by profile
    // now; the only product name kept is the embedding model, because naming
    // that class is what stops a chat model landing in a vector slot.
    let source;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        source = await fs.readFile(path.join(root, 'src/setup/index.js'), 'utf8');
    });

    test('the pillar list names no dated model tags', () => {
        const start = source.indexOf('const basePrompt =');
        const end = source.indexOf('USER HARDWARE:', start);
        const pillarList = source.slice(start, end);

        for (const dated of ['qwen2.5', 'gemma2', 'llama3.2', 'llama3:latest', 'deepseek-r1']) {
            expect(pillarList).not.toContain(dated);
        }
        // The one name that must stay: ATLAS needs an embedding model.
        expect(pillarList).toContain('nomic-embed-text');
    });

    test('the prompt states the generation rule explicitly', () => {
        expect(source).toContain('GENERATION RULE');
        expect(source).toContain('NEVER recommend an older generation');
    });
});
