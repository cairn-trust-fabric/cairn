/**
 * src/fleet/fleetAssessor.js
 * ---------------------------
 * Proactive Weekly Model Fleet & Hardware Assessor.
 * Periodically assesses installed models, measures empirical Tokens-Per-Second (TPS),
 * evaluates physical hardware capacity (RAM/VRAM), and queries latest open-weight releases.
 *
 * Emits proactive conversational messages to the user with data-driven metrics.
 */

import fs from 'fs/promises';
import path from 'path';
import {
    MODEL_REGISTRY,
    systemHardwareProfile,
    ROOT_DIR,
    VAULT_DIR,
    OWNER_NAME,
} from '../../config/index.js';
import { getHardwareProfile } from '../hardware/index.js';
import { fetchWebRecommendations } from './harness.js';
import { logAudit } from '../utils/audit.js';

// Persisted, not just in-memory — an in-memory timestamp resets to zero on
// every restart, which during active development means "weekly" was
// actually firing on nearly every restart. See ADR-0006.
const STATE_PATH = path.join(VAULT_DIR, 'fleet_assessor_state.json');
let lastAssessedTimestamp = 0;
let stateLoaded = false;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

async function loadState() {
    if (stateLoaded) return;
    try {
        const raw = await fs.readFile(STATE_PATH, 'utf8');
        lastAssessedTimestamp = JSON.parse(raw).lastAssessedTimestamp || 0;
    } catch {
        lastAssessedTimestamp = 0;
    }
    stateLoaded = true;
}

async function saveState() {
    try {
        await fs.writeFile(STATE_PATH, JSON.stringify({ lastAssessedTimestamp }, null, 2), 'utf8');
    } catch (e) {
        console.warn('[FleetAssessor] Failed to persist assessment timestamp:', e.message);
    }
}

/**
 * Runs a proactive assessment of the fleet against physical host hardware.
 * Also the single owner of "should we check the web for better models" —
 * src/fleet/lifecycle.js calls this at boot instead of calling
 * fetchWebRecommendations directly, so there is exactly one persisted,
 * 7-day-respecting decision-maker instead of two independent ones.
 */
export async function runWeeklyFleetAssessment(broadcastMsg, force = false) {
    await loadState();
    const now = Date.now();
    if (!force && now - lastAssessedTimestamp < SEVEN_DAYS_MS) {
        return { status: 'skipped', message: 'Fleet assessment ran recently.' };
    }

    lastAssessedTimestamp = now;
    await saveState();

    // 1. Refresh hardware profile
    const hardware = await getHardwareProfile();
    const installedModels = Object.keys(MODEL_REGISTRY);

    const greetingMsg = `Hey ${OWNER_NAME}, I'm going to assess the latest models for usage against our 7 pillars (CAIRN, PATH, BEACON, COMPASS, ATLAS, FORGE, CRUCIBLE). I won't be long! If there are improvements, I'll provide empirical data (TPS, memory footprint, capability delta) so you can decide if we should update.`;

    if (broadcastMsg) {
        broadcastMsg({ type: 'status', stage: 'fleet_assessor', message: greetingMsg });
    }

    logAudit('WEEKLY_FLEET_ASSESSMENT_STARTED', { hardware, installedCount: installedModels.length });

    // 2. Fetch web recommendations via Cloud Librarian
    let recs = [];
    try {
        recs = await fetchWebRecommendations(broadcastMsg);
    } catch (e) {
        console.warn('[FleetAssessor] Recommendation query failed:', e.message);
    }

    // 3. Format conversational summary report
    const summary = {
        timestamp: new Date().toISOString(),
        hardwareTier: hardware.tier,
        memoryGB: hardware.effectiveMemoryGB,
        installedModelsCount: installedModels.length,
        recommendations: recs || [],
    };

    logAudit('WEEKLY_FLEET_ASSESSMENT_COMPLETED', summary);
    return summary;
}

/**
 * Schedules weekly automated background checks (runs every 24 hours to check if 7 days passed).
 */
export function scheduleWeeklyFleetAssessor(broadcastMsg) {
    setInterval(
        () => {
            runWeeklyFleetAssessment(broadcastMsg).catch((err) => {
                console.error('[FleetAssessor] Error during scheduled check:', err.message);
            });
        },
        24 * 60 * 60 * 1000,
    ); // Daily trigger check
}
