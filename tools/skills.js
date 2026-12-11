/**
 * skills.js
 * ---------
 * Skill Vault for CAIRN — Hermes-inspired procedural memory.
 *
 * A "skill" is a named Markdown workflow file (not executable code) that describes
 * HOW to accomplish a type of task using CAIRN's available tools. Skills are stored
 * at vault/skills/{name}.md and indexed in the RAG system for semantic retrieval.
 *
 * This allows CAIRN to improve over time: successful workflows become reusable
 * patterns the model retrieves and follows in future conversations.
 *
 * Tools exposed:
 * save_skill(name, description, workflowMd) — write skill file + RAG index
 * list_skills()                             — enumerate all saved skills
 * search_skills(query)                      — semantic RAG search over skills
 * get_skill(name)                           — retrieve a specific skill's content
 */

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR } from '../config/index.js';
import { addRagMemory, searchRagMemory } from '../src/memory/rag.js';

const SKILLS_DIR = path.join(VAULT_DIR, 'skills');
const SKILLS_META_PATH = path.join(SKILLS_DIR, 'meta.json');

// ── Helpers ───────────────────────────────────────────────────────────────────

async function ensureSkillsDir() {
    await fs.mkdir(SKILLS_DIR, { recursive: true });
}

async function loadSkillsMeta() {
    try {
        const raw = await fs.readFile(SKILLS_META_PATH, 'utf8');
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

async function saveSkillsMeta(meta) {
    await ensureSkillsDir();
    await fs.writeFile(SKILLS_META_PATH, JSON.stringify(meta, null, 2), 'utf8');
}

function sanitizeName(name) {
    if (!name || typeof name !== 'string') return '';
    return name
        .trim()
        .replace(/[^a-z0-9_\-\s]/gi, '_')
        .replace(/\s+/g, '_')
        .toLowerCase();
}

// ── Tool Implementations ───────────────────────────────────────────────────────

/**
 * Save a workflow skill to vault/skills/{name}.md and index it in RAG.
 *
 * @param {string} name         — Skill name (e.g. "daily_briefing")
 * @param {string} description  — One-line description of what this skill does
 * @param {string} workflowMd   — Markdown content describing the step-by-step workflow
 */
export async function saveSkill(name, description, workflowMd, ...args) {
    if (!name || typeof name !== 'string' || !name.trim()) {
        throw new Error('Skill name is required to save a skill.');
    }

    // LLMs often hallucinate parameter names. Let's make it robust:
    if (!workflowMd) {
        // If they passed it as a single object or hallucinated 'content'
        if (args.length > 0 && typeof args[0] === 'object') {
            workflowMd = args[0].content || args[0].workflow || '';
        } else if (typeof description === 'string' && description.includes('#') && !workflowMd) {
            // They might have passed the markdown as the description
            workflowMd = description;
            description = 'No description provided';
        }
    }

    workflowMd = workflowMd || '';
    description = description || 'No description provided';

    await ensureSkillsDir();
    const safeName = sanitizeName(name);
    if (!safeName) return 'Invalid skill name. Use letters, numbers, hyphens or underscores.';

    const filePath = path.join(SKILLS_DIR, `${safeName}.md`);
    const timestamp = new Date().toISOString();

    const content = `# Skill: ${name}\n\nDescription: ${description}\nSaved: ${timestamp}\n\n---\n\n${workflowMd}\n`;
    await fs.writeFile(filePath, content, 'utf8');

    // Update meta index
    const meta = await loadSkillsMeta();
    meta[safeName] = { description, savedAt: timestamp };
    await saveSkillsMeta(meta);

    // Index in RAG for semantic retrieval
    await addRagMemory(`[SKILL:${safeName}] ${description}\n${workflowMd.slice(0, 500)}`);

    return `PASS Skill '${safeName}' saved to vault/skills/${safeName}.md and indexed in memory.`;
}

/**
 * List all saved skills with their descriptions.
 */
export async function listSkills() {
    await ensureSkillsDir();

    const meta = await loadSkillsMeta();
    const names = Object.keys(meta);

    if (names.length === 0) {
        return 'No skills saved yet. Use save_skill to create reusable workflow patterns.';
    }

    const lines = names.map((n) => {
        const { description, savedAt } = meta[n];
        return ` ${n} — ${description}\n Saved: ${savedAt.split('T')[0]}`;
    });

    return `Saved Skills (${names.length}):\n\n${lines.join('\n\n')}`;
}

/**
 * Retrieve the full content of a specific skill.
 * @param {string} name — Skill name (exact or partial match)
 */
export async function getSkill(name) {
    if (!name || typeof name !== 'string' || !name.trim()) {
        return "Error: You must provide a 'name' argument to get a skill.";
    }

    await ensureSkillsDir();
    const safeName = sanitizeName(name);

    const filePath = path.join(SKILLS_DIR, `${safeName}.md`);
    try {
        return await fs.readFile(filePath, 'utf8');
    } catch {
        // Partial match
        const meta = await loadSkillsMeta();
        const match = Object.keys(meta).find((k) => k.includes(safeName));
        if (match) {
            const mp = path.join(SKILLS_DIR, `${match}.md`);
            return await fs.readFile(mp, 'utf8');
        }
        return `Skill '${name}' not found. Use list_skills to see available skills.`;
    }
}

/**
 * Semantic search over saved skills using the RAG store.
 * @param {string} query — Natural language query
 */
export async function searchSkills(query) {
    const results = await searchRagMemory(`[SKILL] ${query}`, 5);
    const skillResults = results.filter((r) => r.text.startsWith('[SKILL:'));

    if (skillResults.length === 0) {
        return `No skills found matching "${query}". Use list_skills to see all saved skills.`;
    }

    const lines = skillResults.map(
        (r, i) => `${i + 1}. [score: ${r.score.toFixed(2)}] ${r.text.split('\n')[0]}`,
    );
    return `Skills matching "${query}":\n\n${lines.join('\n')}`;
}

/**
 * Returns the skills directory path and meta for injection into vault context.
 * Called by vaultIndex.js to build the orchestrator context string.
 */
export async function getSkillsContextString() {
    await ensureSkillsDir();
    const meta = await loadSkillsMeta();
    const names = Object.keys(meta);
    if (names.length === 0) return '';

    const lines = names.map((n) => `  - ${n}: ${meta[n].description}`).join('\n');
    return `\nSKILL VAULT — Reusable workflow patterns (retrieve via get_skill or search_skills):\n${lines}`;
}
