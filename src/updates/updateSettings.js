/**
 * src/updates/updateSettings.js
 * -----------------------------
 * Whether CAIRN may contact the release feed, and what the last check said.
 *
 * ── WHY THIS IS SERVER-SIDE AND NOT localStorage ────────────────────────────
 * The speech setting lives in the browser because the browser is what speaks.
 * This one gates an OUTBOUND HTTP REQUEST FROM THE NODE PROCESS, so a preference
 * held in the renderer would be a preference the thing making the request cannot
 * read. A privacy control that lives on the wrong side of the boundary it governs
 * is not a control.
 *
 * ── OFF BY DEFAULT, AND FAILING TO READ MEANS OFF ───────────────────────────
 * Every error path here returns `updateCheckEnabled: false`. A missing file, a
 * corrupt file, an unreadable vault — all of them mean "do not make the request".
 * The alternative is a product sold on being local-first that phones home because
 * a JSON parse threw, which is exactly the silent-downgrade shape this codebase
 * keeps removing, pointed the other way.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

const SETTINGS_PATH = () => path.join(VAULT_DIR, 'update_settings.json');

/** The shape returned when nothing has been configured, or anything went wrong. */
export const DEFAULT_SETTINGS = Object.freeze({
    updateCheckEnabled: false,
    lastResult: null,
});

export async function readUpdateSettings() {
    try {
        const raw = JSON.parse(await fs.readFile(SETTINGS_PATH(), 'utf8'));
        return {
            // Strict equality, not truthiness. A file containing the string
            // "false" — which is what a hand-edited config often holds — must not
            // switch the check on.
            updateCheckEnabled: raw.updateCheckEnabled === true,
            lastResult: raw.lastResult ?? null,
        };
    } catch {
        return { ...DEFAULT_SETTINGS };
    }
}

/**
 * Turn the check on or off. Requires an explicit boolean.
 *
 * Consent is recorded with a timestamp because this is the moment an operator
 * permitted an outbound request, and "when did we start contacting that host"
 * is a question a procurement reviewer asks.
 */
export async function setUpdateCheckEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('setUpdateCheckEnabled requires a boolean.');

    const current = await readUpdateSettings();
    const next = {
        ...current,
        updateCheckEnabled: enabled,
        consentRecordedAt: new Date().toISOString(),
        // A stale result from before the setting was turned off would keep
        // rendering after the operator withdrew permission, which reads as the
        // check still running.
        lastResult: enabled ? current.lastResult : null,
    };
    await write(next);
    return next;
}

/** Cache the most recent result so a panel can render without a fresh request. */
export async function recordLastResult(result) {
    const current = await readUpdateSettings();
    // Never cache a result while disabled: it would be a record of a request that
    // should not have happened.
    if (!current.updateCheckEnabled) return current;
    const next = { ...current, lastResult: result ?? null };
    await write(next);
    return next;
}

async function write(settings) {
    await fs.mkdir(VAULT_DIR, { recursive: true });
    await fs.writeFile(SETTINGS_PATH(), JSON.stringify(settings, null, 2), 'utf8');
}
