/**
 * vaultIndex.js
 * -------------
 * Reads the Automation Vault and Skill Vault at runtime and provides:
 *  - getVaultIndex()         — structured list of all saved scripts
 *  - getVaultContextString() — formatted string injected into Orchestrator prompts
 *
 * The context string now includes both executable scripts AND saved workflow skills,
 * giving the Orchestrator a complete picture of all reusable capabilities.
 */

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';

const SCRIPTS_DIR  = path.join(VAULT_DIR, 'scripts');
const META_PATH    = path.join(SCRIPTS_DIR, 'meta.json');
const SKILLS_DIR   = path.join(VAULT_DIR, 'skills');
const SKILLS_META  = path.join(SKILLS_DIR, 'meta.json');

/**
 * Returns a structured list of all saved vault scripts.
 * @returns {Promise<Array<{ name: string, description: string, type: string }>>}
 */
export async function getVaultIndex() {
    try {
        const files = await fs.readdir(SCRIPTS_DIR);
        const scripts = files.filter(f => f.endsWith('.ps1') || f.endsWith('.js'));

        let meta = {};
        try {
            const raw = await fs.readFile(META_PATH, 'utf8');
            meta = JSON.parse(raw);
        } catch { /* ignore missing meta */ }

        return scripts.map(name => ({
                    name,
                    description: meta[name] || `Script saved by ${process.env.AGENT_NAME || 'Cairn'}`,
                    type: name.endsWith('.ps1') ? 'powershell' : 'node'
        }));
    } catch {
        return [];
    }
}

/**
 * Returns a structured list of all saved workflow skills.
 * @returns {Promise<Array<{ name: string, description: string }>>}
 */
export async function getSkillsIndex() {
    try {
        const raw = await fs.readFile(SKILLS_META, 'utf8');
        const meta = JSON.parse(raw);
        return Object.entries(meta).map(([name, { description }]) => ({ name, description }));
    } catch {
        return [];
    }
}

/**
 * Returns a formatted context string listing all vault scripts AND saved skills,
 * ready to be injected into the Orchestrator's system prompt.
 * Returns an empty string if both vaults are empty.
 */
export async function getVaultContextString() {
    const [scripts, skills] = await Promise.all([getVaultIndex(), getSkillsIndex()]);

    let ctx = '';

    if (scripts.length > 0) {
        const lines = scripts.map(s => `  - ${s.name} [${s.type}]: ${s.description}`).join('\n');
        ctx += `\nAUTOMATION VAULT — Executable scripts (run via run_saved_script or run_daemon_script):\n${lines}\n`;
        ctx += `If the user's request matches any of the above scripts, prefer calling run_saved_script (or run_daemon_script if continuous) over writing new code.\n`;
    }

    if (skills.length > 0) {
        const lines = skills.map(s => `  - ${s.name}: ${s.description}`).join('\n');
        ctx += `\nSKILL VAULT — Saved workflow playbooks (retrieve via get_skill or search_skills):\n${lines}\n`;
        ctx += `Retrieve a skill with get_skill before planning any complex multi-step task that might match one of the above.\n`;
    }

    return ctx;
}
