import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fetch from 'node-fetch';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

import { getHardwareProfile } from '../../src/hardware/index.js';
import { negotiateFleetWithGemini } from '../../src/setup/index.js';
import { runCapabilityBenchmark } from '../../src/fleet/benchmark.js';
import fsPromises from 'fs/promises';

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434';

// Resolved, not assumed. `__dirname/../../vault` is the REPO vault, which on a
// packaged install is not where anything else reads or writes — so this
// timestamp would be written somewhere nothing looks and the updater would
// believe it had never run. See ADR-0012.
const { VAULT_DIR } = await import('../../config/index.js');
const TIMESTAMP_FILE = path.join(VAULT_DIR, 'fleet_updater_timestamp.txt');

async function pullModel(tag) {
    console.log(`[FLEET_UPDATER] Pulling new model: ${tag}...`);
    try {
        const response = await fetch(`${OLLAMA_URL}/api/pull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: tag, stream: false }),
        });
        if (!response.ok) throw new Error(`Ollama responded with ${response.status}`);
        console.log(`[FLEET_UPDATER] Successfully pulled ${tag}`);
        return true;
    } catch (e) {
        console.error(`[FLEET_UPDATER] Failed to pull ${tag}:`, e.message);
        return false;
    }
}

async function run() {
    console.log('[FLEET_UPDATER] Starting continual freshness check...');

    // Enforce 7-day cooldown
    try {
        const lastRunStr = await fsPromises.readFile(TIMESTAMP_FILE, 'utf8');
        const lastRun = parseInt(lastRunStr, 10);
        if (Date.now() - lastRun < 7 * 24 * 60 * 60 * 1000) {
            return; // Too soon, exit silently
        }
    } catch (e) {
        // File doesn't exist yet, proceed
    }

    if (!process.env.GEMINI_API_KEY) {
        console.log('[FLEET_UPDATER] No GEMINI_API_KEY found, skipping check.');
        return;
    }

    const profile = await getHardwareProfile();

    let installedModels = [];
    try {
        const res = await fetch(`${OLLAMA_URL}/api/tags`);
        if (res.ok) {
            const data = await res.json();
            installedModels = data.models.map((m) => m.name);
        }
    } catch {
        console.log('[FLEET_UPDATER] Cannot connect to Ollama. Exiting.');
        return;
    }

    // Call web-grounded negotiation silently
    let newFleet = null;
    try {
        newFleet = await negotiateFleetWithGemini(
            process.env.GEMINI_API_KEY,
            profile,
            installedModels,
            'The Ultimate All-Rounder', // Default goal
            'CAIRN',
            true, // automated = true (bypass user prompts)
        );
    } catch (e) {
        console.error('[FLEET_UPDATER] Negotiation failed:', e.message);
        return;
    }

    if (!newFleet) return;

    const modelsToPull = [];
    for (const f of newFleet) {
        if (!installedModels.includes(f.model)) {
            modelsToPull.push(f.model);
        }
    }

    if (modelsToPull.length > 0) {
        console.log(`[FLEET_UPDATER] Found ${modelsToPull.length} new models to pull.`);
        let pullSuccess = false;

        for (const model of modelsToPull) {
            const success = await pullModel(model);
            if (success) pullSuccess = true;
        }

        if (pullSuccess) {
            console.log('[FLEET_UPDATER] New models pulled. Triggering autonomous benchmark...');
            // We pass a mock broadcastMsg to capture logs
            await runCapabilityBenchmark((msg) => {
                if (msg.message) console.log(`[FLEET_UPDATER/BENCHMARK] ${msg.message}`);
            });
            console.log('[FLEET_UPDATER] Benchmark and fleet update complete.');
        }
    } else {
        console.log('[FLEET_UPDATER] Fleet is already up to date. No new models to pull.');
    }

    // Update timestamp
    await fsPromises.writeFile(TIMESTAMP_FILE, Date.now().toString(), 'utf8');
}

run().catch(console.error);
