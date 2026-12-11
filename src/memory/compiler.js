/**
 * compiler.js
 * -----------
 * CAIRN Memory Compiler — consolidation on idle.
 *
 * Runs on idle (startSleepCycle in index.js, started by src/api/server.js).
 * Turns groups of recorded episodes into knowledge notes, and decays recency.
 *
 * Pipeline:
 *   1. Collect   — unarchived episodes no note has been compiled from yet
 *   2. Cluster   — group them by project (at least MIN_EPISODES_TO_COMPILE)
 *   3. Summarise — the fleet's reasoning model merges each cluster into a note
 *   4. Extract   — named entities from the note
 *   5. Relate    — entity relationships, with source-episode provenance
 *   6. Knowledge — upsertKnowledgeNote(), carrying its provenance
 *   7. Record    — which episodes went into which note (episode_compilations)
 *   8. Decay     — recency decay across all active episodes
 *
 * ── WHAT CHANGED IN 2.10.15, AND WHY (HANDOVER §146.6, §155) ────────────────
 *
 * Until 2.10.15 nothing called this. When it was given a caller, reading it
 * found four things that would have gone wrong the moment it ran:
 *
 *   - It collected episodes with searchEpisodesFTS('*'). buildFtsQuery('*') is
 *     null, so it would have found none, ever, and only decayed.
 *   - It called the model with a bare fetch to inferenceBase(): no placement
 *     across the declared endpoints, no queue and NO EGRESS GATE, with the
 *     model chosen by name substring. Memory contents could have gone to a LAN
 *     host without checkEgress ever seeing them. It now goes through
 *     runLocalModel with the `reasoning` role, the path every other model call
 *     takes, at low priority so it waits behind the operator's own turns.
 *   - It ARCHIVED every source episode after one summary. Archived episodes
 *     leave recall, and the recall lens does not read knowledge notes, so the
 *     first compile would have taken those memories out of "what did we
 *     decide" and replaced them with a model-written note nothing there reads.
 *     The operator chose (2026-09-30) to keep episodes in recall: nothing is
 *     archived; episode_compilations records what was compiled instead.
 *   - Two compiles of one project on one day wrote the same note title, and
 *     upsert replaced the first note with the second. Titles are now unique.
 *
 * And running it for real, on the operator's desktop against the DGX Spark
 * (2026-09-30, HANDOVER §155), found three more:
 *
 *   - Its prompts carried episodes without the memory mark, so the egress gate
 *     recorded every call as `conversation`. Allowed to the LAN either way; but
 *     placed on a cloud model, memory would have left governed as ordinary
 *     conversation. Every prompt now carries MEMORY_RESULT_MARKER, so the
 *     policy's memory rule applies: allowed to local and LAN by default, ASKED
 *     for the cloud, which a background compile cannot answer, so refused.
 *   - qwen3.5:122b spent the default 2,048 tokens reasoning and wrote nothing.
 *     COMPILER_NUM_PREDICT gives it room.
 *   - Placement logged the compile as "beacon" (the model's registry role).
 *     It passes pillar 'compass' now.
 *
 * A compiled note is a MODEL'S SUMMARY. It says so in its own text, with the
 * model, the date and the episode ids, and the episodes stay the record.
 */

import {
    listProjects,
    listUncompiledEpisodes,
    recordCompilation,
    decayRecencyScores,
    COMPILED_NOTE_FOOTER_LEAD,
} from './db.js';
import { upsertKnowledgeNote } from './semantic.js';
import { rememberRelation, rememberEntity } from './graph.js';
import { MEMORY_RESULT_MARKER } from './memoryMarker.js';

const MIN_EPISODES_TO_COMPILE = 3; // Don't summarise fewer than this
const MAX_EPISODES_PER_NOTE = 40; // Bounds the prompt; the rest wait for the next run
const COLLECT_LIMIT = 400;

// ── THE BUDGET, SIZED FOR A REASONING MODEL (measured 2026-09-30) ───────────
// Live on the operator's DGX Spark, qwen3.5:122b spent the fleet's default
// 2,048 tokens reasoning about five episodes and never began the note; the
// fleet's thinking headroom would have added only 1,024. A note is at most
// ~300 words (~400 tokens), so the rest is room to think. runLocalModel still
// adds its headroom for a probed thinking model, capped at 8,192.
const COMPILER_NUM_PREDICT = 6144;

// ── The model call, through the governed path ────────────────────────────────

/**
 * The default runner: the fleet's reasoning model, through runLocalModel, so
 * placement, the queue and the egress gate apply exactly as they do to a chat
 * turn. Imported lazily because the fleet module is heavy and this runs rarely.
 * Returns { model, run(prompt) → text }, or throws if no model can do it.
 */
async function defaultRunner() {
    const fleet = await import('../fleet/index.js');
    const model = fleet.getBestModelForCapability('reasoning');
    if (!model) throw new Error('No reasoning model is available to compile memory.');
    return {
        model,
        run: (prompt) =>
            fleet.runLocalModel(
                model,
                [{ role: 'user', content: prompt }],
                '',
                null,
                null,
                null,
                false,
                null,
                {
                    priority: 'low',
                    // Named, so placement and the egress record say COMPASS rather
                    // than whichever pillar the model is registered under — the
                    // live run logged "beacon ran on DGX Spark" for a compile.
                    pillar: 'compass',
                    numPredict: COMPILER_NUM_PREDICT,
                },
            ),
    };
}

// ── Stage 2: Cluster ──────────────────────────────────────────────────────────

/** Groups episodes by project; keeps clusters with enough episodes to compile. */
export function clusterEpisodesByProject(episodes) {
    const clusters = {};
    for (const ep of episodes) {
        const key = ep.project_id || '__no_project__';
        (clusters[key] ??= []).push(ep);
    }
    return Object.entries(clusters)
        .filter(([, eps]) => eps.length >= MIN_EPISODES_TO_COMPILE)
        .map(([projectId, eps]) => ({ projectId, episodes: eps.slice(0, MAX_EPISODES_PER_NOTE) }));
}

// ── Stage 3: Summarise ────────────────────────────────────────────────────────

function summarisePrompt(episodes) {
    const episodeText = episodes
        .map(
            (ep, i) =>
                `${i + 1}. [${ep.date?.slice(0, 10)}] ${ep.summary}${ep.result ? ` → ${ep.result}` : ''}`,
        )
        .join('\n');

    return `You are CAIRN's memory compiler. Merge the following related episodes into one concise knowledge note.

Rules:
- Write in present tense ("The project uses X", not "We worked on X")
- Eliminate duplicates
- Extract key facts, decisions, and outcomes
- State only what the episodes say; do not add anything they do not contain
- Keep it under 300 words
- Do NOT include conversational filler

Episodes (${MEMORY_RESULT_MARKER}):
${episodeText}

Merged knowledge note:`;
}

// ── Stage 4: Extract Entities ─────────────────────────────────────────────────

async function extractEntities(run, text) {
    const prompt = `Extract all named entities from the following text. Output ONLY a JSON array of objects with "name" and "type" fields.
Types can be: project, tool, concept, person, system.
Return empty array [] if none found.

Text (${MEMORY_RESULT_MARKER}): ${text}

JSON:`;

    try {
        const raw = await run(prompt);
        const match = String(raw).match(/\[[\s\S]*\]/);
        if (!match) return [];
        const parsed = JSON.parse(match[0]);
        return Array.isArray(parsed) ? parsed.filter((e) => e && typeof e.name === 'string') : [];
    } catch (e) {
        console.warn(`[Compiler] Entity extraction failed: ${e.message}`);
        return [];
    }
}

// ── Stage 5: Relate ───────────────────────────────────────────────────────────

async function extractRelationships(run, text, entities, sourceEpisodeId) {
    if (entities.length < 2) {
        return { recorded: 0, refused: 0, reason: `fewer than two entities (${entities.length}) to relate` };
    }

    const entityNames = entities.map((e) => e.name).join(', ');
    const prompt = `Given these entities: ${entityNames}

And this context (${MEMORY_RESULT_MARKER}): ${text.slice(0, 500)}

List relationships between these entities as JSON array of {from, relation, to} objects.
Relations should be short verbs: uses, contains, owns, relates_to, depends_on, implements, replaces.
Return [] if none obvious.

JSON:`;

    const outcome = { recorded: 0, refused: 0, reason: null };
    let raw = '';
    try {
        raw = String((await run(prompt)) ?? '');
    } catch (e) {
        outcome.reason = `the model call failed: ${e.message}`;
        console.warn(`[Compiler] Relationships not extracted: ${outcome.reason}`);
        return outcome;
    }

    const parsed = parseRelationships(raw, entities);
    outcome.refused = parsed.refused.length;
    for (const rel of parsed.accepted) {
        try {
            rememberRelation(rel.from, rel.relation, rel.to, {
                fromType: rel.fromType,
                toType: rel.toType,
                confidence: 0.8, // LLM-inferred relationships get slightly lower confidence
                sourceEpisodeId,
            });
            outcome.recorded++;
        } catch (e) {
            // H-9: one malformed relationship must not abort the batch, and
            // must not vanish silently either.
            outcome.refused++;
            console.warn(
                `[Compiler] Relationship ${rel.from} -[${rel.relation}]-> ${rel.to} not stored: ${e.message}`,
            );
        }
    }

    // ── EVERY OUTCOME IS SAID, BECAUSE "0" HAD FOUR CAUSES AND NO VOICE ─────
    // The live runs of 2026-09-30 recorded 0 relationships with nothing
    // logged: an empty array, items without from/relation/to, or no array at
    // all were each silent, and the one that happened could not be recovered.
    // A zero now carries its reason and the start of the reply.
    outcome.reason = parsed.reason;
    const refusedNote = parsed.refused.length
        ? `; refused ${parsed.refused.length}: ${parsed.refused
              .slice(0, 5)
              .map((x) => x.why)
              .join('; ')}`
        : '';
    if (outcome.recorded === 0) {
        console.warn(
            `[Compiler] No relationships recorded (${parsed.reason || 'none accepted'}${refusedNote}). ` +
                `Reply began: ${JSON.stringify(raw.slice(0, 160))}`,
        );
    } else {
        console.log(`[Compiler] ${outcome.recorded} relationship(s) recorded${refusedNote}.`);
    }
    return outcome;
}

/**
 * Turns the model's reply into relationships between entities it was GIVEN.
 * Pure, so every refusal is testable. Returns
 * `{ accepted: [{from, relation, to, fromType, toType}], refused: [{item, why}], reason }`,
 * where `reason` explains an empty `accepted` that is not simply "the model said none".
 *
 * An endpoint must be one of the extracted entities (matched case-insensitively
 * and mapped to that entity's own spelling). Live, qwen2.5:7b returned nine
 * relationships of which five pointed at things it made up ("telemetry_data",
 * "version_11"), and upsertRelationship would have created each as a new
 * entity. The relation is normalised to snake_case.
 */
export function parseRelationships(raw, entities) {
    const out = { accepted: [], refused: [], reason: null };
    const text = String(raw ?? '');
    if (text.startsWith('[CAIRN:')) {
        out.reason = `the fleet reported: ${text.slice(0, 120)}`;
        return out;
    }
    // The first array that parses: a greedy match from the first '[' fails on
    // a reply that mentions a bracket before its JSON.
    let items = null;
    for (let at = text.indexOf('['); at !== -1 && items === null; at = text.indexOf('[', at + 1)) {
        const end = text.lastIndexOf(']');
        for (let stop = end; stop > at && items === null; stop = text.lastIndexOf(']', stop - 1)) {
            try {
                const v = JSON.parse(text.slice(at, stop + 1));
                if (Array.isArray(v)) items = v;
            } catch {
                /* try a shorter span */
            }
        }
    }
    if (items === null) {
        out.reason = 'the reply contained no JSON array';
        return out;
    }
    if (items.length === 0) {
        out.reason = 'the model returned an empty array';
        return out;
    }

    const byLower = new Map(entities.map((e) => [String(e.name).trim().toLowerCase(), e]));
    const seen = new Set();
    for (const item of items) {
        const from = typeof item?.from === 'string' ? item.from.trim() : '';
        const to = typeof item?.to === 'string' ? item.to.trim() : '';
        const relation =
            typeof item?.relation === 'string'
                ? item.relation
                      .trim()
                      .toLowerCase()
                      .replace(/[\s-]+/g, '_')
                      .replace(/[^a-z_]/g, '')
                : '';
        if (!from || !to || !relation) {
            out.refused.push({ item, why: 'missing from, relation or to' });
            continue;
        }
        const a = byLower.get(from.toLowerCase());
        const b = byLower.get(to.toLowerCase());
        if (!a || !b) {
            out.refused.push({ item, why: `"${!a ? from : to}" is not an extracted entity` });
            continue;
        }
        if (a === b) {
            out.refused.push({ item, why: `"${from}" related to itself` });
            continue;
        }
        const key = `${a.name}\u0000${relation}\u0000${b.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.accepted.push({
            from: a.name,
            relation: relation.slice(0, 40),
            to: b.name,
            fromType: a.type || 'concept',
            toType: b.type || 'concept',
        });
    }
    if (out.accepted.length === 0) out.reason = 'every relationship was refused';
    return out;
}

/** The note's own statement of what it is, so it can never pass for a record. */
export function provenanceFooter({ model, date, episodes }) {
    return (
        `\n\n---\n${COMPILED_NOTE_FOOTER_LEAD} on ${date} with ${model}, from ${episodes.length} ` +
        `episode(s): ${episodes.map((e) => e.id).join(', ')}. This is a model-written summary. The ` +
        `episodes it came from remain in memory and are the record.`
    );
}

// ── Main Pipeline ─────────────────────────────────────────────────────────────

/**
 * Runs the compiler once. Returns what it did, so a caller (and a test) can
 * see the outcome rather than infer it from logs.
 *
 * @param {{ runner?: { model: string, run: (prompt: string) => Promise<string> } }} [opts]
 *   `runner` replaces the fleet call; tests use it. Production passes nothing.
 */
export async function runMemoryCompiler({ runner = null } = {}) {
    console.log('[Compiler] Starting memory compilation pipeline...');
    const result = {
        collected: 0,
        clusters: 0,
        notes: [],
        episodesCompiled: 0,
        decayed: 0,
        relationships: 0,
        relationshipsRefused: 0,
        model: null,
        skipped: null,
    };

    try {
        // Stage 1 + 2: collect and cluster
        const episodes = listUncompiledEpisodes({ limit: COLLECT_LIMIT });
        result.collected = episodes.length;
        const clusters = clusterEpisodesByProject(episodes);
        result.clusters = clusters.length;

        if (clusters.length === 0) {
            result.skipped = `No project has ${MIN_EPISODES_TO_COMPILE} or more uncompiled episodes (${episodes.length} uncompiled in all).`;
            console.log(`[Compiler] ${result.skipped}`);
        } else {
            let r = runner;
            if (!r) {
                try {
                    r = await defaultRunner();
                } catch (e) {
                    result.skipped = `Not compiled: ${e.message}`;
                    console.warn(`[Compiler] ${result.skipped}`);
                }
            }

            if (r) {
                result.model = r.model;
                const projects = listProjects('active');
                for (const { projectId, episodes: eps } of clusters) {
                    console.log(`[Compiler] Processing cluster: ${projectId} (${eps.length} episodes)`);
                    try {
                        // Stage 3: summarise
                        const summary = String((await r.run(summarisePrompt(eps))) || '').trim();
                        if (!summary || summary.startsWith('[CAIRN:')) {
                            console.warn(
                                `[Compiler] Cluster "${projectId}": the model returned no summary; nothing written.`,
                            );
                            continue;
                        }

                        // Stage 4 + 5: entities and relationships
                        const entities = await extractEntities(r.run, summary);
                        for (const entity of entities) {
                            try {
                                rememberEntity(entity.name, entity.type || 'concept');
                            } catch (e) {
                                console.warn(`[Compiler] Skipped entity ${entity.name}: ${e.message}`);
                            }
                        }
                        const rels = await extractRelationships(r.run, summary, entities, eps[0]?.id);
                        result.relationships += rels.recorded;
                        result.relationshipsRefused += rels.refused;

                        // Stage 6: the note, saying what it is
                        const category = projects.find((p) => p.id === projectId)?.name || 'General';
                        const date = new Date().toISOString().slice(0, 10);
                        const title = `Compiled ${date} — ${eps.length} episodes from ${eps[0].id.slice(0, 8)}`;
                        await upsertKnowledgeNote(
                            category,
                            title,
                            summary + provenanceFooter({ model: r.model, date, episodes: eps }),
                            {
                                tags: [
                                    ...new Set(
                                        eps.flatMap((ep) => (ep.tag_list || '').split(',').filter(Boolean)),
                                    ),
                                ],
                                project: category,
                            },
                        );

                        // Stage 7: record, never archive
                        recordCompilation(
                            eps.map((e) => e.id),
                            { category, title, model: r.model },
                        );
                        result.notes.push({ category, title, episodes: eps.length });
                        result.episodesCompiled += eps.length;
                        console.log(`[Compiler] Cluster "${projectId}" compiled → "${title}".`);
                    } catch (err) {
                        console.error(`[Compiler] Failed to process cluster "${projectId}":`, err.message);
                    }
                }
            }
        }

        // Stage 8: decay, whatever else happened
        result.decayed = decayRecencyScores();
        console.log(
            `[Compiler] Done: ${result.notes.length} note(s) from ${result.episodesCompiled} episode(s); ` +
                `recency decayed on ${result.decayed} episode(s).`,
        );
    } catch (err) {
        result.skipped = `Pipeline error: ${err.message}`;
        console.error('[Compiler] Pipeline error:', err.message);
    }
    return result;
}
