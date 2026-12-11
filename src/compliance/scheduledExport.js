/**
 * src/compliance/scheduledExport.js
 * ----------------------------------
 * Evidence leaves the node on its own, to a directory the operator declares.
 *
 * v3 D2 T1 + T2, `docs/D2-COLLECTION-PLAN.md`. Follows D1 and ADR-0023.
 *
 * ── THE GAP THIS FILLS ──────────────────────────────────────────────────────
 *
 * D1 made an estate legible: many nodes' signed bundles can be read together and
 * every one is verified before it is counted. It did not get a bundle anywhere.
 * `POST /api/compliance/export` was the ONLY way to produce one, it had to be
 * called by hand on every machine, and it wrote to the local vault and nowhere
 * else. `CLAIMS.md` recorded that honestly as *"collection remains the
 * operator's problem"* — which is the difference between a capability and a
 * demonstrable one.
 *
 * ── CAIRN WRITES, THE ORGANISATION MOVES ────────────────────────────────────
 *
 * **No transport is built here, deliberately.** A destination is a directory: a
 * UNC share, a synced folder, a mount an S3 agent watches. Whatever the
 * organisation already uses to move files moves this one, and the aggregator
 * reads the far end.
 *
 * A push client would mean credentials, an endpoint, retry state and a network
 * trust decision — all to move a file the organisation can already move — and it
 * would put CAIRN on the delivery path, where a lost bundle becomes CAIRN's
 * fault and CAIRN's word. That is ADR-0023 §1's reasoning one layer out.
 *
 * **The destination never takes a key, a token or a URL.** The moment it does,
 * this has become the push client the plan declined to build.
 *
 * ── IT ASKS WHETHER IT IS DUE; IT IS NOT A CRON JOB ─────────────────────────
 *
 * `tools/scheduler.js` exists and runs vault scripts on `node-cron`. It is the
 * wrong mechanism here for a reason this codebase has already paid for twice:
 * an in-process cron fires only while the process is running, so on a desktop
 * that is off at 02:00 the export simply never happens and nothing says so.
 *
 * So this follows `priceWatch.js`, whose comment records the lesson: *"decides
 * for itself whether it is due, from a timestamp in the VAULT rather than a
 * module variable — fleetAssessor's weekly cadence was broken by exactly that
 * and fired on nearly every restart."* A machine that was off for a week exports
 * when it next runs, which is the behaviour an auditor wants.
 *
 * ── AND A FAILED EXPORT IS NEVER SILENT ─────────────────────────────────────
 *
 * A scheduled job that has stopped working looks exactly like a node with
 * nothing to report — the rule D1 spent a whole task enforcing, with a new
 * subject. Every failure is recorded in the state file, written to the audit
 * trail, and surfaced. **The local copy is always written first**, so a
 * destination that cannot be reached costs the estate a copy and never costs
 * the node its evidence.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

const CONFIG_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'evidenceExport.json');
const STATE_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'evidence_export_state.json');

/** How a read of the export configuration ended. */
export const EXPORT_CONFIG_STATE = Object.freeze({
    /** No file. The default, and not an error: evidence stays in the vault. */
    NOT_CONFIGURED: 'NOT_CONFIGURED',
    /** Read and understood. */
    CONFIGURED: 'CONFIGURED',
    /** A file exists and could not be read. Never overwritten, never assumed absent. */
    UNREADABLE: 'UNREADABLE',
});

const DEFAULT_EVERY_DAYS = 7;

/**
 * A destination is a directory path and nothing else.
 *
 * Rejecting a URL here is the fence, not a formatting rule: `s3://`, `https://`
 * or `ssh://` in this field would be somebody asking for the push client, and
 * accepting it silently — then writing a directory called `https:` — would be
 * worse than refusing.
 */
export function isPlausibleDestination(dest) {
    if (typeof dest !== 'string' || !dest.trim()) return false;
    // A Windows drive letter (`D:\evidence`) is a path; a scheme (`s3://`) is not.
    if (/^[A-Za-z][A-Za-z0-9+.-]+:\/\//.test(dest)) return false;
    return true;
}

/**
 * Read the export configuration. Never throws; every outcome is reportable.
 *
 * `vault/evidenceExport.json`:
 *   {
 *     "enabled": true,
 *     "everyDays": 7,
 *     "destination": "\\\\fileserver\\cairn-evidence"
 *   }
 */
export async function readExportConfig() {
    const base = { enabled: false, everyDays: DEFAULT_EVERY_DAYS, destination: null };

    let raw;
    try {
        raw = await fs.readFile(CONFIG_PATH(), 'utf8');
    } catch {
        return {
            ...base,
            state: EXPORT_CONFIG_STATE.NOT_CONFIGURED,
            reason:
                'No scheduled evidence export is configured. Bundles are produced only when asked for, and ' +
                'they stay in this vault. That is the default and it is not an error.',
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return {
            ...base,
            state: EXPORT_CONFIG_STATE.UNREADABLE,
            reason: `The scheduled export configuration is not valid JSON (${e.message}). It is left in place rather than replaced, and NO export is scheduled — a destination that cannot be read is not a destination to guess at.`,
        };
    }

    if (parsed?.destination != null && !isPlausibleDestination(parsed.destination)) {
        return {
            ...base,
            state: EXPORT_CONFIG_STATE.UNREADABLE,
            reason: `The scheduled export destination '${String(parsed.destination).slice(0, 60)}' is not a directory path. CAIRN writes evidence to a directory and the organisation moves it; a URL here would be asking for a transport that is deliberately not built. See docs/D2-COLLECTION-PLAN.md §3.`,
        };
    }

    const everyDays = Number(parsed?.everyDays);
    return {
        state: EXPORT_CONFIG_STATE.CONFIGURED,
        enabled: parsed?.enabled === true,
        everyDays: Number.isFinite(everyDays) && everyDays > 0 ? everyDays : DEFAULT_EVERY_DAYS,
        destination: parsed?.destination ?? null,
        reason: null,
    };
}

/** Read the state file — when the last export ran, and whether it worked. */
export async function readExportState() {
    try {
        const parsed = JSON.parse(await fs.readFile(STATE_PATH(), 'utf8'));
        return {
            lastExportAt: typeof parsed?.lastExportAt === 'string' ? parsed.lastExportAt : null,
            lastAttemptAt: typeof parsed?.lastAttemptAt === 'string' ? parsed.lastAttemptAt : null,
            lastFailure: parsed?.lastFailure ?? null,
            lastDestination: parsed?.lastDestination ?? null,
        };
    } catch {
        return { lastExportAt: null, lastAttemptAt: null, lastFailure: null, lastDestination: null };
    }
}

async function writeExportState(next) {
    const state = { ...(await readExportState()), ...next };
    try {
        await fs.mkdir(path.dirname(STATE_PATH()), { recursive: true });
        await fs.writeFile(STATE_PATH(), JSON.stringify(state, null, 2), 'utf8');
    } catch {
        /* a state file that cannot be written makes the next run due, which is the safe direction */
    }
    return state;
}

/**
 * Is a scheduled export due?
 *
 * Deliberately the shape `priceWatch.shouldCheckNow` uses, including its
 * unreadable-means-due rule: an export that runs twice costs a duplicate bundle,
 * and D1 deduplicates on record id, so the cost is nothing. An export that never
 * runs costs the estate its evidence. The asymmetry decides the default.
 */
export async function shouldExportNow({ now = Date.now() } = {}) {
    const config = await readExportConfig();

    if (config.state === EXPORT_CONFIG_STATE.UNREADABLE) {
        return { due: false, reason: config.reason, config };
    }
    if (config.state === EXPORT_CONFIG_STATE.NOT_CONFIGURED || !config.enabled) {
        return { due: false, reason: 'Scheduled evidence export is not enabled.', config };
    }

    const state = await readExportState();
    if (!state.lastExportAt) {
        return { due: true, reason: 'No scheduled export has been recorded yet.', config };
    }

    const then = Date.parse(state.lastExportAt);
    if (!Number.isFinite(then)) {
        return { due: true, reason: 'The recorded last-export time could not be read.', config };
    }

    const days = (now - then) / 86_400_000;
    return days >= config.everyDays
        ? { due: true, reason: `${days.toFixed(1)} day(s) since the last export.`, config }
        : { due: false, reason: `Exported ${days.toFixed(1)} day(s) ago.`, config };
}

/**
 * Where this node's bundles land in a shared destination.
 *
 * The node's name is in the directory name so that a share collecting from
 * twenty machines does not collide — **and the aggregator does not read it.**
 * It groups on the fingerprint inside the signed manifest, so a relabelled or
 * renamed directory changes nothing about what the report says. The name here is
 * for the human browsing the share.
 */
export async function destinationNameFor(bundleDir, { now = new Date() } = {}) {
    let label = 'unnamed-node';
    try {
        const { readNodeIdentity, NODE_STATE } = await import('../trust/nodeIdentity.js');
        const id = await readNodeIdentity();
        if (id.state === NODE_STATE.NAMED) label = id.name.replace(/[^A-Za-z0-9._-]+/g, '-');
        else if (id.fingerprint) label = `node-${id.fingerprint.slice(0, 12)}`;
    } catch {
        /* an unnameable node still exports; it lands under `unnamed-node` */
    }
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    return `${label}--${path.basename(bundleDir)}--${stamp}`;
}

/**
 * Copy a finished bundle to the declared destination.
 *
 * The local copy already exists and is never touched. A destination that cannot
 * be written is reported and costs the estate a copy, never the node its
 * evidence.
 */
export async function deliverBundle(bundleDir, destination, { now = new Date() } = {}) {
    if (!destination) return { delivered: false, reason: 'No destination is declared.', path: null };
    if (!isPlausibleDestination(destination)) {
        return { delivered: false, reason: `'${destination}' is not a directory path.`, path: null };
    }

    const target = path.join(destination, await destinationNameFor(bundleDir, { now }));
    try {
        await fs.mkdir(destination, { recursive: true });
        await fs.cp(bundleDir, target, { recursive: true });
        return { delivered: true, reason: null, path: target };
    } catch (e) {
        return {
            delivered: false,
            reason: `Could not write the evidence bundle to '${destination}': ${e.message}. The local copy in the vault is intact.`,
            path: null,
        };
    }
}

/**
 * Run the scheduled export if it is due.
 *
 * `performExport` is injected rather than imported so this stays the SAME code
 * path the manual route uses: the route and the schedule must produce the same
 * artefact, or the bundle an auditor checks is not the bundle the estate
 * collects.
 */
export async function runScheduledExport({
    performExport,
    now = Date.now(),
    force = false,
    log = null,
} = {}) {
    const verdict = await shouldExportNow({ now });
    if (!verdict.due && !force) return { ran: false, reason: verdict.reason, config: verdict.config };

    const at = new Date(now).toISOString();
    await writeExportState({ lastAttemptAt: at });

    let result;
    try {
        result = await performExport({ reason: 'Scheduled evidence export (v3 D2)' });
    } catch (e) {
        const failure = { at, stage: 'export', message: e.message };
        await writeExportState({ lastFailure: failure });
        if (log) await log(failure);
        return { ran: false, failed: true, reason: e.message, config: verdict.config };
    }

    const delivery = await deliverBundle(result.dir, verdict.config.destination, { now: new Date(now) });

    await writeExportState({
        // The export RAN even if delivery failed, and the timestamp says so.
        // Retrying the export because a share was offline would rebuild an
        // identical bundle and change nothing.
        lastExportAt: at,
        lastDestination: delivery.delivered ? delivery.path : null,
        lastFailure: delivery.delivered ? null : { at, stage: 'delivery', message: delivery.reason },
    });

    if (!delivery.delivered && log) {
        await log({ at, stage: 'delivery', message: delivery.reason });
    }

    return {
        ran: true,
        dir: result.dir,
        delivered: delivery.delivered,
        deliveredTo: delivery.path,
        reason: delivery.reason,
        config: verdict.config,
    };
}

/**
 * One line an operator can be shown about the state of collection.
 *
 * Three outcomes are kept apart on purpose: not configured, configured and
 * working, and configured and FAILING. The third looks like the first from the
 * far end — a share with no new bundles in it — which is the whole reason this
 * exists.
 */
export async function describeExportSchedule({ now = Date.now() } = {}) {
    const config = await readExportConfig();
    const state = await readExportState();

    if (config.state === EXPORT_CONFIG_STATE.UNREADABLE) {
        return { state: 'UNREADABLE', healthy: false, summary: config.reason, config, lastExportAt: null };
    }
    if (config.state === EXPORT_CONFIG_STATE.NOT_CONFIGURED || !config.enabled) {
        return {
            state: 'OFF',
            healthy: true,
            summary:
                'Scheduled evidence export is off. Bundles are produced on request and stay in this vault. ' +
                'That is the default, and it means no other machine can see this node\u2019s evidence.',
            config,
            lastExportAt: state.lastExportAt,
        };
    }

    if (state.lastFailure) {
        return {
            state: 'FAILING',
            healthy: false,
            summary: `Scheduled evidence export is FAILING: ${state.lastFailure.message} A share with no new bundles looks exactly like a node with nothing to report, so this is not left quiet.`,
            config,
            lastExportAt: state.lastExportAt,
        };
    }

    const ageDays = state.lastExportAt ? (now - Date.parse(state.lastExportAt)) / 86_400_000 : null;
    return {
        state: 'ON',
        healthy: true,
        summary: state.lastExportAt
            ? `Evidence is exported every ${config.everyDays} day(s) to ${config.destination}. Last export ${ageDays.toFixed(1)} day(s) ago.`
            : `Evidence export is scheduled every ${config.everyDays} day(s) to ${config.destination}. Nothing has been exported yet.`,
        config,
        lastExportAt: state.lastExportAt,
    };
}
