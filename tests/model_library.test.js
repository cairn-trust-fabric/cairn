/**
 * tests/model_library.test.js
 * ----------------------------
 * Resolution against the registry CAIRN actually installs from.
 *
 * WHAT THIS IS FOR
 * `fetchWebRecommendations` asks a cloud model which models are best, and a
 * model asked for a model name will always produce one. The 2026-08-12
 * provenance fix made that honest (`model_asserted`, rendered unverified) but
 * honest and useless is still useless. This module is the other half.
 *
 * THE FIXTURES ARE REAL
 * Both sets below were read off the live pages on 2026-08-12 and are kept
 * verbatim, because a parser tested only against strings written by its own
 * author tests the author's assumptions rather than the page.
 *
 * WHY THE VARIANT SUFFIX IS THE INTERESTING FIELD
 * Capability, freshness, popularity and size are all genuinely on the page and
 * all straightforward. The one that bites is the suffix, because it encodes a
 * PLATFORM constraint rather than a size/quality trade-off: `muse-glimmer:30b-mlx`
 * runs on Apple Silicon and nowhere else. An operator on a Windows host, filtered
 * only on the four obvious fields, is offered a build that will never load.
 */

import {
    classifyVariant,
    parseSizeToGB,
    parsePulls,
    parseRelativeAgeDays,
    splitBadges,
    assessVariant,
    selectVariantForHost,
    fetchLibraryPage,
    isPlausibleSizeGB,
} from '../src/fleet/modelLibrary.js';

// Read from https://ollama.com/library/muse-glimmer/tags on 2026-08-12.
const GLIMMER_VARIANTS = [
    { tag: '30b-q4_K_M', sizeGB: 18 },
    { tag: '30b-q8_0', sizeGB: 31 },
    { tag: '30b-bf16', sizeGB: 57 },
    { tag: '30b-mlx', sizeGB: 21 },
    { tag: '30b-mlx-bf16', sizeGB: 60 },
    { tag: '30b-nvfp4', sizeGB: 19 },
    { tag: '30b-mxfp8', sizeGB: 33 },
    { tag: '30b-q4_K_M-dflash', sizeGB: 20 },
];

const WINDOWS_128GB = { platformTags: ['amd'], headroomGB: 96 };
const APPLE_SILICON = { platformTags: ['darwin-arm64'], headroomGB: 96 };
const SMALL_NVIDIA = { platformTags: ['nvidia'], headroomGB: 20 };

describe('A tag suffix is a platform constraint, not a size preference', () => {
    test('GGUF quantisations are portable', () => {
        for (const tag of ['30b-q4_K_M', '30b-q8_0', 'q4_0']) {
            const c = classifyVariant(tag);
            expect(c.runtime).toBe('gguf');
            expect(c.portable).toBe(true);
        }
    });

    test('MLX is Apple Silicon only, and nvfp4 wants NVIDIA', () => {
        expect(classifyVariant('30b-mlx').platforms).toEqual(['darwin-arm64']);
        expect(classifyVariant('30b-nvfp4').platforms).toEqual(['nvidia']);
    });

    test('a mixed tag takes the narrowest constraint', () => {
        // 30b-mlx-bf16 carries both an MLX marker and a precision marker. The
        // platform-locked component is what stops it loading, so it must win;
        // reading bf16 first would report a Mac-only build as portable.
        const c = classifyVariant('30b-mlx-bf16');
        expect(c.runtime).toBe('mlx');
        expect(c.portable).toBe(false);
    });

    test('a model descriptor does not condemn the build it sits beside', () => {
        // ── FOUND BY AN OPERATOR, NOT BY THIS SUITE ──────────────────────────
        // "Any unrecognised component makes the whole tag unknown" was right
        // about `dflash` and catastrophically wrong about `instruct`. Every
        // llama3.2:1b-instruct-q4_K_M in the library came back "unclassified
        // build format" — eleven of fourteen builds on one model, excluded from
        // "runs here" for a token that says nothing about whether it runs.
        //
        // Caution in the wrong place is still a wrong answer. Every fixture in
        // this file passed while it was live, because they were all written from
        // the muse-glimmer tag list, which happens to carry no descriptors.
        for (const tag of [
            '1b-instruct-q2_K',
            '1b-instruct-q4_K_M',
            '3b-instruct-q8_0',
            '7b-chat-q5_1',
            '2b-text-q4_0',
        ]) {
            const c = classifyVariant(tag);
            expect(c.runtime).toBe('gguf');
            expect(c.portable).toBe(true);
        }
    });

    test('fp16 is a precision marker, in all three spellings it ships as', () => {
        // The rule listed f16 and bf16 only, so `1b-instruct-fp16` — an entirely
        // ordinary build — fell through to unclassified.
        for (const tag of ['1b-instruct-fp16', '30b-bf16', '7b-f16', '3b-fp32']) {
            expect(classifyVariant(tag).runtime).toBe('full-precision');
        }
    });

    test('a descriptor still cannot rescue a genuinely unknown marker', () => {
        // The fix must not become "ignore anything we do not recognise", which
        // is the over-promising direction the whole function exists to avoid.
        //
        // This used `1b-instruct-dflash`. `dflash` was learned on 2026-08-16 and
        // is now a recognised speculative-decoding build, so it no longer tests
        // anything — the EXAMPLE expired, not the property. Replaced with a marker
        // that is genuinely unknown, which is what this test was always about.
        const c = classifyVariant('1b-instruct-zqfmt9');
        expect(c.runtime).toBe('unknown');
        expect(c.portable).toBe(false);
    });

    test('an unrecognised suffix is unclassified, never assumed portable', () => {
        // Assuming compatibility for an unknown build format is the
        // over-promising direction, and it is the direction a parser drifts in.
        const c = classifyVariant('30b-someformat2027');
        expect(c.runtime).toBe('unknown');
        expect(c.portable).toBe(false);
        expect(c.reason).toMatch(/unclassified|unrecognised/i);
    });

    test('acceleration markers are recognised, and do not change the platform', () => {
        // `dflash` (speculative decoding) and `mtp` (multi-token prediction) are
        // decoding strategies, not hardware requirements. Until they were learned,
        // `selectVariantForHost` filtered out 5 of 15 Muse Glimmer tags and 3 of
        // 12 Qwen 3.8 tags — including the fast ones.
        expect(classifyVariant('30b-q4_K_M-dflash').portable).toBe(true);
        expect(classifyVariant('27b-mtp-q4_K_M').portable).toBe(true);
        // A platform-locked marker beside them still wins, because that is the
        // component that stops the build loading.
        expect(classifyVariant('30b-nvfp4-dflash').platforms).toEqual(['nvidia']);
    });
});

describe('Fields are read off the page, not inferred', () => {
    test('sizes parse across units and reject implausible values', () => {
        expect(parseSizeToGB('18GB')).toBe(18);
        expect(parseSizeToGB('4.7 GB')).toBe(4.7);
        expect(parseSizeToGB('970MB')).toBeCloseTo(0.947, 2);
        // A parser on the wrong column still produces a number.
        expect(parseSizeToGB('3000 TB')).toBeNull();
        expect(parseSizeToGB('93 Tags')).toBeNull();
        expect(isPlausibleSizeGB(0)).toBe(false);
    });

    test('pull counts scale, and are absent rather than zero when unreadable', () => {
        expect(parsePulls('118.4M Pulls')).toBe(118400000);
        expect(parsePulls('82M Pulls')).toBe(82000000);
        expect(parsePulls('1.2K Pulls')).toBe(1200);
        // Zero pulls and unknown pulls are different facts; only one is a number.
        expect(parsePulls('Updated 1 year ago')).toBeNull();
    });

    test('relative ages parse, and unreadable ones do not become fresh', () => {
        expect(parseRelativeAgeDays('Updated yesterday')).toBe(1);
        expect(parseRelativeAgeDays('Updated 2 days ago')).toBe(2);
        expect(parseRelativeAgeDays('Updated 12 months ago')).toBe(360);
        // A freshness filter that treats unparseable as 0 promotes exactly the
        // entries it failed to read.
        expect(parseRelativeAgeDays('Updated recently-ish')).toBeNull();
    });

    test('capability badges are extracted, and sizes are not mistaken for them', () => {
        // Real badge rows from the library index.
        expect(splitBadges('tools thinking 1.5b 7b 8b 14b 32b 70b 671b')).toEqual({
            capabilities: ['tools', 'thinking'],
            parameterSizes: ['1.5b', '7b', '8b', '14b', '32b', '70b', '671b'],
        });
        expect(splitBadges('vision 270m 1b 4b 12b 27b').capabilities).toEqual(['vision']);
        expect(splitBadges('embedding').parameterSizes).toEqual([]);
    });

    test('an unknown badge token is dropped, not promoted to a capability', () => {
        // The badge row is the only place capabilities are stated. Inventing one
        // from an unrecognised token would put a claim in the operator's filter
        // that the page never made.
        expect(splitBadges('tools quantum-reasoning 7b').capabilities).toEqual(['tools']);
    });
});

describe('Fit and runtime are two facts, never one badge', () => {
    test('a build that fits but targets another platform is not runnable', () => {
        const a = assessVariant({ tag: '30b-mlx', sizeGB: 21 }, WINDOWS_128GB);
        expect(a.fitsInMemory).toBe(true);
        expect(a.platformSupported).toBe(false);
        expect(a.reason).toMatch(/darwin-arm64/);
    });

    test('a supported runtime that does not fit is not runnable either', () => {
        const a = assessVariant({ tag: '30b-bf16', sizeGB: 57 }, SMALL_NVIDIA);
        expect(a.platformSupported).toBe(true);
        expect(a.fitsInMemory).toBe(false);
        // Wording changed when a third fit state was added: "against N GB" now
        // belongs to the SPILL case, where the two numbers being compared are the
        // build and the graphics memory. A build larger than the whole machine is
        // a different sentence, and conflating them was what let an 18 GB model be
        // called a fit on a 10 GB card.
        expect(a.reason).toMatch(/57 GB/);
        expect(a.reason).toMatch(/exceeds the 20 GB/);
    });

    test('an assumed headroom is never described as measured', () => {
        // ── ONE SCREEN, TWO CONTRADICTORY STATEMENTS ─────────────────────────
        // Observed live: the panel's status bar read "This machine has not been
        // probed... assume a conservative 8 GB" while every rejected build below
        // it read "Needs 18 GB against 8 GB of MEASURED headroom". Both from one
        // request. The honest label at the top was doing its job and this string
        // was quietly undoing it — §1, in text written during the session that
        // added the label.
        const unmeasured = { platformTags: [], headroomGB: 8, hostMeasured: false };
        const a = assessVariant({ tag: '30b-q4_K_M', sizeGB: 18 }, unmeasured);
        expect(a.reason).toContain('assumed headroom');
        expect(a.reason).not.toContain('measured headroom');

        const none = selectVariantForHost([{ tag: '30b-q8_0', sizeGB: 31 }], unmeasured);
        expect(none.reason).toContain('assumed headroom');

        // And a genuinely measured host still says measured.
        const measured = { platformTags: ['nvidia'], headroomGB: 24, hostMeasured: true };
        expect(assessVariant({ tag: '30b-bf16', sizeGB: 57 }, measured).reason).toContain(
            'measured headroom',
        );
    });

    test('unknown stays unknown, in both directions', () => {
        const a = assessVariant({ tag: '30b-mystery', sizeGB: 18 }, WINDOWS_128GB);
        expect(a.platformSupported).toBe('unknown');

        // Unmeasured headroom must not read as "fits".
        const b = assessVariant({ tag: '30b-q8_0', sizeGB: 31 }, { platformTags: ['amd'] });
        expect(b.fitsInMemory).toBeNull();
        expect(b.reason).toMatch(/unknown rather than assumed/);
    });
});

describe('The unit of recommendation is the tag, not the model', () => {
    test('Windows with 128GB gets the largest portable build that fits', () => {
        // muse-glimmer spans 18GB to 65GB. Recommending "muse-glimmer" without
        // naming a build is a recommendation the operator cannot act on.
        const { chosen } = selectVariantForHost(GLIMMER_VARIANTS, WINDOWS_128GB);
        expect(chosen.tag).toBe('30b-bf16');
        expect(chosen.runtime).toBe('full-precision');
    });

    test('the same model on Apple Silicon may legitimately choose an MLX build', () => {
        const { chosen } = selectVariantForHost(GLIMMER_VARIANTS, APPLE_SILICON);
        expect(['30b-mlx-bf16', '30b-bf16']).toContain(chosen.tag);
    });

    test('a small NVIDIA host gets a small build, not the headline one', () => {
        const { chosen } = selectVariantForHost(GLIMMER_VARIANTS, SMALL_NVIDIA);
        expect(chosen.sizeGB).toBeLessThanOrEqual(20);
    });

    test('no runnable build is stated as such, not returned as an empty success', () => {
        const { chosen, reason } = selectVariantForHost(GLIMMER_VARIANTS, {
            platformTags: ['amd'],
            headroomGB: 4,
        });
        expect(chosen).toBeNull();
        expect(reason).toMatch(/No build of this model/);
    });
});

describe('The parsers, against HTML captured from the live pages', () => {
    // ── THREE DEFECTS THAT ONLY REAL HTML COULD FIND ─────────────────────────
    // Every hand-written fixture in this file passed while all three were live.
    // The pages are captured verbatim in tests/fixtures precisely so a parser is
    // tested against the page rather than against its author's idea of the page.
    let index;
    let tags;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
        const { parseLibraryIndex, parseModelTags } = await import('../src/fleet/modelLibrary.js');
        index = parseLibraryIndex(await fs.readFile(path.join(DIR, 'ollama-library-index.html'), 'utf8'));
        tags = parseModelTags(
            await fs.readFile(path.join(DIR, 'ollama-muse-glimmer-tags.html'), 'utf8'),
            'muse-glimmer',
        );
    });

    test('the index parses without skipping entries', () => {
        expect(index.ok).toBe(true);
        expect(index.entries.length).toBeGreaterThanOrEqual(15);
        expect(index.skipped).toHaveLength(0);
    });

    test('the pull counter is not absorbed as a parameter size', () => {
        // Defect 1. Matching every <span> in a card picked up the pull counter,
        // which renders as <span>118.4M</span> and satisfies a size pattern. So
        // llama3.1 reported sizes "8b, 70b, 405b, 118.4m", and nomic-embed-text
        // — which publishes no parameter size at all — reported "82.1m".
        // A fabricated value in the exact shape of a real one.
        const llama = index.entries.find((e) => e.name === 'llama3.1');
        expect(llama.parameterSizes).toEqual(['8b', '70b', '405b']);
        expect(llama.pulls).toBe(118400000);

        const embed = index.entries.find((e) => e.name === 'nomic-embed-text');
        expect(embed.parameterSizes).toEqual([]);
        expect(embed.capabilities).toEqual(['embedding']);

        // The general property, so this cannot come back through another field.
        for (const e of index.entries) {
            expect(e.parameterSizes.join(' ')).not.toMatch(/\d{2,}\.\d[bm]/);
        }
    });

    test('freshness is read for every entry, not only short cards', () => {
        // Defect 2. The block text was sliced at a fixed 4000 characters, which
        // covered llama3.1 and cut deepseek-r1's "Updated ..." line off the end
        // because its nine size badges push it further down. Its freshness came
        // back null while its neighbours parsed. A magic offset is a silent
        // expiry date, and this one had already expired on the page it was
        // written against.
        expect(index.entries.filter((e) => e.ageDays === null)).toHaveLength(0);
        expect(index.entries.find((e) => e.name === 'deepseek-r1').ageDays).toBe(365);
    });

    test('tags parse with size, context and modality', () => {
        expect(tags.ok).toBe(true);
        expect(tags.entries.length).toBeGreaterThanOrEqual(10);
        const q4 = tags.entries.find((t) => t.tag === '30b-q4_K_M');
        expect(q4.sizeGB).toBe(18);
        expect(q4.contextLength).toBe('128K');
        // Multimodal input, which is an egress question before it is a feature.
        expect(q4.modalities).toEqual(['text', 'image']);
    });

    test('a recognised marker does not mask an unrecognised one', () => {
        // Defect 3, and the worst of the three because it was in the function
        // written to prevent exactly it. Testing the whole tag against each rule
        // classified `30b-bf16-dflash` as portable full-precision: `bf16`
        // matched and `dflash` was never considered. An unrecognised component
        // may carry any requirement, and a recognised neighbour is not evidence
        // about it.
        //
        // `dflash` was the original example and has since been learned, so the
        // property is now tested with a marker that is still unknown. The lesson
        // survives its example: a decomposed check is what makes learning a new
        // marker a one-line change instead of a re-audit.
        const c = classifyVariant('30b-bf16-zqfmt9');
        expect(c.runtime).toBe('unknown');
        expect(c.portable).toBe(false);
        expect(c.reason).toMatch(/zqfmt9/);
    });

    test('a tag with no build marker is the default build, not an unknown one', () => {
        // The other half of that fix. Treating "no marker" and "unknown marker"
        // alike would exclude `latest` and `30b` — the tags most operators pull —
        // from every recommendation, making the module useless in the name of
        // caution.
        for (const tag of ['latest', '30b']) {
            const c = classifyVariant(tag);
            expect(c.runtime).toBe('default');
            expect(c.portable).toBe(true);
        }
    });

    test('the real tag list resolves differently per host, and correctly', () => {
        const pick = (host) => selectVariantForHost(tags.entries, host).chosen;
        // Largest portable build that fits. The dflash sibling is now eligible
        // too — it is a speculative-decoding build of the same weights, not a
        // platform-locked one — and on a 128 GB host it is the larger of the two,
        // so it wins on the same "minimise quantisation loss" rule that has always
        // governed here. Before 2026-08-16 it was excluded as an unknown format.
        expect(pick(WINDOWS_128GB).tag).toBe('30b-bf16-dflash');
        expect(pick({ platformTags: ['darwin-arm64'], headroomGB: 96 }).tag).toBe('30b-mlx-bf16-dflash');
        expect(pick({ platformTags: ['nvidia'], headroomGB: 22 }).tag).toBe('30b-nvfp4-dflash');
        expect(pick({ platformTags: ['amd'], headroomGB: 32 }).tag).toBe('30b-q8_0');
    });

    test('a machine whose graphics memory is known reports the spill instead of a fit', () => {
        // The author's machine: 10 GB VRAM, 24 GB effective. Every build of every
        // current dense model is larger than the card. Judged on `headroomGB`
        // alone this returned an 18 GB build as fitting, in the words "measured
        // headroom".
        const smallCard = {
            platformTags: ['nvidia'],
            vramGB: 10,
            systemMemoryGB: 24,
            headroomGB: 24,
            isUnifiedMemory: false,
            hostMeasured: true,
        };
        const result = selectVariantForHost(tags.entries, smallCard);
        expect(result.chosen).toBeNull();
        expect(result.bestEffort).not.toBeNull();
        expect(result.reason).toMatch(/graphics memory/i);
        // The consequence is named, because "does not fit" understates it for a
        // dense model.
        expect(result.reason).toMatch(/dense|CPU/i);
    });

    test('a page these selectors cannot read is a parser failure, not an empty library', async () => {
        const { parseLibraryIndex, parseModelTags } = await import('../src/fleet/modelLibrary.js');

        // The single most important property here. These parsers read a rendered
        // marketing page and WILL break; the hazard is breaking quietly, because
        // zero matches is indistinguishable from "the library is empty" or "no
        // model matched your filter" to every caller downstream.
        const redesigned = parseLibraryIndex('<html><body><div>Coming soon</div></body></html>');
        expect(redesigned.ok).toBe(false);
        expect(redesigned.entries).toEqual([]);
        expect(redesigned.reason).toMatch(/layout has almost certainly changed|parser failure/i);

        const noTags = parseModelTags('<html><body>nothing here</body></html>', 'muse-glimmer');
        expect(noTags.ok).toBe(false);
        expect(noTags.reason).toMatch(/parsing failure/i);

        // And a page that parses a handful of entries is still a failure: every
        // real index carries hundreds, so a low count is a drifted selector
        // rather than a small library.
        const truncated = parseLibraryIndex(
            '<a href="/library/only-one" class="x"><span class="inline-flex rounded-md">tools</span><span>1 Pulls</span></a>',
        );
        expect(truncated.ok).toBe(false);
    });
});

describe('A failed fetch is not an empty library', () => {
    test('an unreachable registry says so', async () => {
        const r = await fetchLibraryPage('https://example.invalid/library', {
            fetchImpl: async () => {
                throw new Error('getaddrinfo ENOTFOUND');
            },
        });
        // Returning [] here would have meant "no models exist" to every caller,
        // which is the §1 shape: a failure indistinguishable from a real answer.
        expect(r.ok).toBe(false);
        expect(r.body).toBeNull();
        expect(r.reason).toMatch(/Could not reach/);
    });

    test('an HTTP error is reported with its status', async () => {
        const r = await fetchLibraryPage('https://ollama.com/library', {
            fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }),
        });
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/503/);
    });

    test('a good response returns its body', async () => {
        const r = await fetchLibraryPage('https://ollama.com/library', {
            fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'llama3.1' }),
        });
        expect(r.ok).toBe(true);
        expect(r.body).toBe('llama3.1');
    });
});
