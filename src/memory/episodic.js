/**
 * episodic.js
 * -----------
 * CAIRN Episodic Memory — "what happened."
 *
 * Every event is stored in two places:
 *   1. SQLite (primary retrieval via FTS5 + scoring)
 *   2. Markdown file (human-readable, git-friendly, diffable)
 *
 * vault/episodes/YYYY/MM/DD/{slug}.md
 *
 * The SQLite row is the source of truth for retrieval.
 * The Markdown file is the human interface — never read by the retrieval engine.
 */

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';
import {
    insertEpisode,
    searchEpisodesFTS,
    getRecentEpisodes,
    incrementFrequency,
    getProjectByName,
    getProjectById,
    upsertProject,
} from './db.js';
import { rankEpisodes, filterByScore } from './scorer.js';

const EPISODES_DIR = path.join(VAULT_DIR, 'episodes');

// ── Helpers ───────────────────────────────────────────────────────────────────

function slugify(text) {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .trim()
        .replace(/\s+/g, '_')
        .slice(0, 60);
}

function formatTagList(tagList) {
    if (!tagList) return [];
    return tagList.split(',').filter(Boolean);
}

/**
 * Writes a human-readable Markdown file for an episode.
 * Failures are non-fatal — the DB row is the source of truth.
 */
async function writeEpisodeMarkdown(
    id,
    { date, summary, task, result, tags, project_id, project, importance, confidence },
) {
    try {
        const [year, month, day] = date.slice(0, 10).split('-');
        const dir = path.join(EPISODES_DIR, year, month, day);
        await fs.mkdir(dir, { recursive: true });

        const slug = slugify(summary);
        const filePath = path.join(dir, `${slug}.md`);
        const tagLine = (tags || []).map((t) => `- ${t}`).join('\n');

        const content = `---
id: ${id}
title: ${summary}
date: ${date}
project: ${project || 'none'}
project_id: ${project_id || 'none'}
importance: ${importance}
confidence: ${confidence}
tags:
${tagLine || '- untagged'}
---

## Summary

${summary}

${task ? `## Task\n\n${task}\n` : ''}
${result ? `## Result\n\n${result}\n` : ''}
`;
        await fs.writeFile(filePath, content, 'utf8');
    } catch (err) {
        console.warn('[Episodic] Failed to write Markdown file:', err.message);
    }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Records a new episode in SQLite and writes a companion Markdown file.
 *
 * @param {object} data
 * @param {string} data.summary    - Required. What happened.
 * @param {string[]} [data.tags]     - Optional tags (normalised).
 * @param {string}   [data.project]  - Project name (auto-created if new).
 * @param {string}   [data.task]     - The task that was being performed.
 * @param {string}   [data.result]   - Outcome of the task.
 * @param {number}   [data.importance] - 1–10, default 5.
 * @param {number}   [data.confidence] - 0.0–1.0, default 1.0.
 * @returns {Promise<string>} Episode UUID
 */
export async function recordEpisode({
    summary,
    tags = [],
    project = null,
    task = null,
    result = null,
    importance = 5,
    confidence = 1.0,
}) {
    if (!summary || !summary.trim()) throw new Error('[Episodic] summary is required');

    const date = new Date().toISOString();

    // Resolve or create project
    let project_id = null;
    if (project) {
        const existing = getProjectByName(project);
        project_id = existing ? existing.id : upsertProject({ name: project });
    }

    const id = insertEpisode({ summary, date, project_id, task, result, importance, confidence, tags });

    // Write Markdown file asynchronously — do not block the response
    writeEpisodeMarkdown(id, {
        date,
        summary,
        task,
        result,
        tags,
        project_id,
        project,
        importance,
        confidence,
    }).catch(() => {});

    return id;
}

/**
 * Searches episodic memory using FTS5, then scores and ranks results.
 *
 * @param {string} query
 * @param {object} filters
 * @param {string}   [filters.project]       - Filter to a specific project name.
 * @param {string[]} [filters.tags]          - Filter to specific tags.
 * @param {number}   [filters.limit]         - Max results before scoring, default 30.
 * @param {number}   [filters.topK]          - Final top-K after scoring, default 5.
 * @param {number}   [filters.minScore]      - Minimum score threshold, default 0.3.
 * @param {boolean}  [filters.includeArchived]
 * @param {boolean}  [filters.reinforce]     - Increment frequency on the returned
 *                                             episodes, default true. Automatic
 *                                             recall passes false — see below.
 * @returns {Promise<object[]>} Scored and ranked episode rows.
 */
export async function searchEpisodes(
    query,
    {
        project = null,
        tags = [],
        limit = 30,
        topK = 5,
        minScore = 0.3,
        includeArchived = false,
        reinforce = true,
    } = {},
) {
    if (!query || !query.trim()) return [];

    let projectId = null;
    if (project) {
        const p = getProjectByName(project);
        projectId = p ? p.id : null;
    }

    const rows = searchEpisodesFTS(query, { projectId, tags, limit, includeArchived });
    const ranked = rankEpisodes(rows);

    // ── ONE FACT, ONE SLOT (review of the recall fix, 2026-09-28) ─────────────
    //
    // Deduplication was the memory compiler's job, and the compiler has never run
    // (HANDOVER §146.6). The operator's vault holds seven identical copies of one
    // security-policy episode, so the moment recall started working, "can you
    // check the build" filled all five slots with the same sentence five times.
    // Identical summaries are collapsed here, keeping the best-ranked, BEFORE
    // topK is taken — so the slots go to five different things.
    const seen = new Set();
    const distinct = ranked.filter((ep) => {
        const key = String(ep.summary ?? '')
            .trim()
            .replace(/\s+/g, ' ')
            .toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    const filtered = filterByScore(distinct, minScore).slice(0, topK);

    // ── ONLY A DELIBERATE SEARCH REINFORCES ───────────────────────────────────
    //
    // Frequency feeds the score through log1p, and every returned episode is
    // incremented. While recall matched nothing that loop was dormant. With
    // recall working it is not: measured on a copy of the operator's vault, 30
    // ordinary turns containing the word "check" took one policy episode from
    // frequency 1 to 33, after which "check the database failover RTO" no longer
    // recalled the failover episode AT ALL — five slots of the policy instead.
    // The 45-day decay meant to balance it lives in the compiler, which never runs.
    //
    // Automatic recall — HybridMemory.getContext, on every turn — is not the
    // operator or a model choosing an episode; it is the system retrieving one.
    // It passes `reinforce: false`. The search_memory tool and explicit searches
    // still reinforce, as they always did.
    if (reinforce) {
        for (const ep of filtered) {
            incrementFrequency(ep.id);
        }
    }

    return filtered.map((ep) => ({
        ...ep,
        tags: formatTagList(ep.tag_list),
    }));
}

/**
 * Returns the N most recent episodes without full-text search.
 * Used for "what did we do recently?" queries.
 *
 * @param {number} limit
 * @returns {Promise<object[]>}
 */
export async function getRecent(limit = 10) {
    return getRecentEpisodes(limit).map((ep) => ({
        ...ep,
        tags: formatTagList(ep.tag_list),
    }));
}

/**
 * Formats a list of episodes as a prompt-ready string.
 * @param {object[]} episodes
 * @returns {string}
 */
export function formatEpisodesForPrompt(episodes) {
    if (!episodes || episodes.length === 0) return '';
    // The project's NAME. This printed the project_id, so a model saw
    // "[edbbfea1-d187-…]" on every episode while the knowledge note beside them
    // said "[Orion]" — nothing told it those were the same project (seen live,
    // 2026-09-30, HANDOVER §156). One lookup per distinct project; the id is
    // shown only if its project row is gone.
    const names = new Map();
    const projectName = (id) => {
        if (!names.has(id)) names.set(id, getProjectById(id)?.name ?? `project ${id}`);
        return names.get(id);
    };
    const lines = episodes.map((ep) => {
        const dateStr = ep.date?.slice(0, 10) || 'unknown';
        const proj = ep.project_id ? ` [${projectName(ep.project_id)}]` : '';
        const score = ep.score != null ? ` (score: ${ep.score.toFixed(2)})` : '';
        return `[${dateStr}]${proj}${score} ${ep.summary}${ep.result ? `\n  → ${ep.result}` : ''}`;
    });
    return lines.join('\n');
}
