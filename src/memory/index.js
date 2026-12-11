/**
 * memory/index.js
 * ---------------
 * CAIRN Memory Fabric — public API facade.
 *
 * This file is the ONLY memory entry point for the rest of the codebase.
 * All call sites (orchestrator, api/server, tools/executor) import from here.
 *
 * Public API (unchanged signatures — no call site modifications required):
 * getCoreMemory(messages)          → string  — builds full prompt context
 * manageMemoryAction(action, fact) → string  — records/reads memory
 * updateInteractionTime()          → void    — tracks idle time for sleep cycle
 * startSleepCycle()                → void    — starts nightly compiler on idle
 *
 * Internally delegates to HybridMemory (the default IMemoryProvider).
 * Swap the provider here to change the entire memory backend.
 */

import { initDb } from './db.js';
import { hybridMemory } from './providers/HybridMemory.js';
import { runMemoryCompiler } from './compiler.js';
import { defaultEOREngine } from '../trust/eorEngine.js';

// ── Initialise database on module load ────────────────────────────────────────
// node:sqlite opens the DB synchronously — this is fast and idempotent.
try {
    initDb();
    console.log('[Memory] SQLite memory database initialised.');
} catch (err) {
    console.error('[Memory] Failed to initialise memory database:', err.message);
}

// ── Active provider (swap here to change backend) ─────────────────────────────
const provider = hybridMemory;

// ── Idle tracking ─────────────────────────────────────────────────────────────
export let lastInteractionTime = Date.now();

export function updateInteractionTime() {
    lastInteractionTime = Date.now();
}

// ── Sleep Cycle / Memory Compiler ─────────────────────────────────────────────

let _compilerRunning = false;
let _lastCompilerRun = 0;
const IDLE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes idle
const COMPILER_COOLDOWN_MS = 12 * 60 * 60 * 1000; // 12 hours between runs

let _sleepCycle = null;

/**
 * Starts the idle check that runs the memory compiler. Called once, by
 * src/api/server.js at startup; until 2.10.15 nothing called it, so the
 * compiler and recency decay had never run in any release (HANDOVER §146.6).
 * Idempotent, and the timer does not keep the process alive.
 * @returns {boolean} true if this call started it
 */
export function startSleepCycle() {
    if (_sleepCycle) return false;
    console.log(
        `[Memory] Sleep cycle started: the memory compiler runs after ${IDLE_THRESHOLD_MS / 60000} min idle, ` +
            `at most once every ${COMPILER_COOLDOWN_MS / 3600000} h.`,
    );
    _sleepCycle = setInterval(async () => {
        const idleTime = Date.now() - lastInteractionTime;
        const timeSinceLastRun = Date.now() - _lastCompilerRun;

        if (idleTime > IDLE_THRESHOLD_MS && !_compilerRunning && timeSinceLastRun > COMPILER_COOLDOWN_MS) {
            _compilerRunning = true;
            _lastCompilerRun = Date.now();
            console.log('[Memory] System idle. Starting memory compiler...');
            try {
                await runMemoryCompiler();
            } catch (err) {
                console.error('[Memory] Compiler error:', err.message);
            } finally {
                _compilerRunning = false;
            }
        }
    }, 60 * 1000); // Check every minute
    _sleepCycle.unref?.();
    return true;
}

// ── Public API ────────────────────────────────────────────────────────────────

export { defaultEOREngine as eorEngine };

/**
 * Builds a prompt-ready context string from all relevant memory layers.
 * Uses the Memory Lens and CAIRN V2 EOR Engine to assemble trusted context.
 *
 * @param {object[]} messages - Conversation history (role/content pairs).
 * @returns {Promise<string>}
 */
export async function getCoreMemory(messages = []) {
    try {
        const baseContext = await provider.getContext(messages);
        const lastMsg = messages.length > 0 ? messages[messages.length - 1].content || '' : '';
        const eorContext = defaultEOREngine.buildEORPromptContext(lastMsg);

        return `${eorContext}\n\n${baseContext}`.trim();
    } catch (err) {
        console.error('[Memory] getCoreMemory failed:', err.message);
        return '';
    }
}

/**
 * Records or reads memory based on the action type.
 *
 * Actions:
 *   'append'           — record a simple episode (original compat)
 *   'record_episode'   — full episode with tags, project, importance, confidence
 *   'upsert_knowledge' — create/update a knowledge note in the vault
 *   'remember_entity'  — add an entity to the knowledge graph
 *   'relate'           — add a relationship to the knowledge graph
 *   'read' / 'search'  — return recent episodes as text
 *   'clear'            — no-op (Memory Fabric data is never bulk-deleted)
 *
 * @param {string} action
 * @param {string|object} fact - String for simple actions, object for structured ones.
 * @returns {Promise<string>}
 */
export async function manageMemoryAction(action, fact) {
    try {
        return await provider.record(action, fact);
    } catch (err) {
        console.error('[Memory] manageMemoryAction failed:', err.message);
        return `Memory action failed: ${err.message}`;
    }
}
