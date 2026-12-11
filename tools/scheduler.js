/**
 * scheduler.js
 * ------------
 * Cron-based task scheduler for CAIRN.
 * Wraps node-cron (already in package.json) with named, persistent schedules.
 *
 * Schedules are persisted to vault/schedules.json so they survive restarts
 * (the store is loaded on startup and jobs are re-registered).
 *
 * Tools exposed:
 * schedule_task(scriptName, cronExpr, label?) — register a cron job
 * list_schedules()                             — list active schedules
 * remove_schedule(id)                          — cancel and delete a schedule
 *
 * The cron job itself runs a vault script via the executor (run_saved_script).
 */

import cron from 'node-cron';
import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR } from '../config/index.js';

const SCHEDULES_PATH = path.join(VAULT_DIR, 'schedules.json');

// In-memory registry of active cron jobs: id → { task, meta }
const activeJobs = new Map();

// ── Persistence ────────────────────────────────────────────────────────────────

async function loadSchedules() {
    try {
        const raw = await fs.readFile(SCHEDULES_PATH, 'utf8');
        return JSON.parse(raw);
    } catch {
        return [];
    }
}

async function saveSchedules(schedules) {
    await fs.mkdir(path.dirname(SCHEDULES_PATH), { recursive: true });
    await fs.writeFile(SCHEDULES_PATH, JSON.stringify(schedules, null, 2), 'utf8');
}

function generateId() {
    return `sched_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

// ── Cron job runner ────────────────────────────────────────────────────────────

/**
 * Per-schedule memory, so a monitor can tell "this is new" from "this again".
 *
 * Without it there are only two possible behaviours, and both are useless: alert
 * every run (the operator mutes it within a day) or alert never. Precision means
 * alerting on CHANGE, which requires remembering the last thing seen.
 */
const STATE_PATH = path.join(VAULT_DIR, 'schedule_state.json');

async function loadState() {
    try {
        return JSON.parse(await fs.readFile(STATE_PATH, 'utf8'));
    } catch {
        return {};
    }
}

async function saveState(state) {
    await fs.mkdir(path.dirname(STATE_PATH), { recursive: true });
    await fs.writeFile(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

function hashOf(text) {
    // Small non-cryptographic digest. This compares one run to the previous run on
    // the same machine; it is not a security control and does not need to be.
    let h = 0;
    for (let i = 0; i < text.length; i++) {
        h = (h * 31 + text.charCodeAt(i)) | 0;
    }
    return String(h);
}

/**
 * Decide what, if anything, the operator should be told about this run.
 *
 * Returns an array of alerts. An empty array is the CORRECT and expected outcome
 * of a healthy monitoring run — silence here means "nothing changed", not
 * "nothing was checked", and the two are kept apart by the health alert below.
 */
function deriveAlerts(scriptName, output, prev) {
    const alerts = [];

    // 1. The monitor itself failing is the most important thing it can report. A
    //    monitor that has been dead for a week while the operator assumed it was
    //    watching is worse than no monitor, because it bought false confidence.
    //    Alert on the transition into failure only, not every run, or a broken
    //    monitor becomes an alert storm and gets muted — after which it is dead
    //    AND silent.
    const envFailure = /^(EXECUTION BLOCKED|EXECUTION TIMED OUT|Script failed:)/.test(output.trim());
    if (envFailure) {
        if (!prev.failing) {
            alerts.push({
                level: 'CRITICAL',
                title: `Monitor '${scriptName}' is not running`,
                body: `The scheduled run did not complete. Nothing is being checked until this is fixed.\n\n${output.trim().slice(0, 800)}`,
            });
        }
        return { alerts, nextState: { ...prev, failing: true, lastHash: prev.lastHash } };
    }

    // Recovery is worth exactly one line, so the operator knows the earlier
    // CRITICAL is closed.
    if (prev.failing) {
        alerts.push({
            level: 'INFO',
            title: `Monitor '${scriptName}' is running again`,
            body: 'The scheduled run completed normally.',
        });
    }

    // 2. Structured contract. A script that emits {"alerts":[{level,title,body}]}
    //    has already done the deciding, and its judgement beats ours — it has the
    //    thresholds and the watermarks. Parsing prose to guess at significance is
    //    how a monitor starts inventing findings.
    let structured = null;
    try {
        const firstBrace = output.indexOf('{');
        if (firstBrace !== -1) {
            const parsed = JSON.parse(output.slice(firstBrace));
            if (parsed && Array.isArray(parsed.alerts)) structured = parsed;
        }
    } catch {
        /* not structured output — fall through to change detection */
    }

    if (structured) {
        for (const a of structured.alerts) {
            alerts.push({
                level: a.level || 'INFO',
                title: a.title || `${scriptName} reported an event`,
                body: a.body || '',
            });
        }
        return { alerts, nextState: { ...prev, failing: false, lastHash: hashOf(output) } };
    }

    // 3. Unstructured fallback: alert only when the output DIFFERS from last time.
    //    Crude, and it will miss a change that happens to hash the same, but it is
    //    honest about being a change detector rather than pretending to understand
    //    the content.
    const hash = hashOf(output.trim());
    if (prev.lastHash && prev.lastHash !== hash) {
        alerts.push({
            level: 'WARN',
            title: `'${scriptName}' output changed`,
            body: `This scheduled check reported something different from its previous run:\n\n${output.trim().slice(0, 800)}`,
        });
    }

    return { alerts, nextState: { ...prev, failing: false, lastHash: hash } };
}

function startCronJob(meta) {
    const { id, scriptName, cronExpression } = meta;

    const task = cron.schedule(
        cronExpression,
        async () => {
            console.log(`[SCHEDULER] Running scheduled script: ${scriptName} (job: ${id})`);

            // The result used to go to console.log and nowhere else. On a packaged
            // desktop build nobody reads stdout, so every scheduled monitor in this
            // product ran perfectly and told no one anything. The scheduling existed;
            // the monitoring did not.
            let output;
            try {
                const { executeTool } = await import('./executor.js');
                output = await executeTool('run_saved_script', { scriptName }, [], null);
            } catch (err) {
                output = `Script failed: ${err.message}`;
            }

            try {
                const state = await loadState();
                const prev = state[id] || { failing: false, lastHash: null };
                const { alerts, nextState } = deriveAlerts(scriptName, String(output), prev);

                state[id] = { ...nextState, lastRun: Date.now(), lastOutput: String(output).slice(0, 4000) };
                await saveState(state);

                if (alerts.length) {
                    const { sendAlert } = await import('../src/alerts/dispatch.js');
                    for (const a of alerts) {
                        const res = await sendAlert(
                            { ...a, source: scriptName },
                            global.__cairnBroadcast || null,
                        );
                        if (!res.delivered) {
                            // If the alert could not be stored, say so loudly here —
                            // this is the one failure that cannot itself be alerted.
                            console.error(`[SCHEDULER] ALERT NOT DELIVERED for ${scriptName}: ${res.reason}`);
                        }
                    }
                }
            } catch (err) {
                console.error(`[SCHEDULER] alert handling failed for ${scriptName}:`, err.message);
            }
        },
        { scheduled: true, timezone: 'Europe/London' },
    );

    activeJobs.set(id, { task, meta });
    return task;
}

// Exported for tests: the decision logic is the part worth proving, and driving it
// through a live cron would test node-cron rather than this.
export { deriveAlerts };

// ── Bootstrap: re-register schedules on startup ────────────────────────────────

export async function bootstrapScheduler() {
    const schedules = await loadSchedules();
    let loaded = 0;
    for (const meta of schedules) {
        if (!cron.validate(meta.cronExpression)) {
            console.warn(`[SCHEDULER] Invalid cron expression for job ${meta.id}, skipping.`);
            continue;
        }
        startCronJob(meta);
        loaded++;
    }
    if (loaded > 0) console.log(`[SCHEDULER] Restored ${loaded} schedule(s) from vault.`);
}

// ── Tool Implementations ───────────────────────────────────────────────────────

/**
 * Register a new cron schedule to run a vault script.
 * @param {string} scriptName    — Name of the vault script (e.g. 'monitor_disk.ps1')
 * @param {string} cronExpression — Standard 5-field cron (e.g. '0 8 * * *' = daily 8am)
 * @param {string} label         — Optional human-readable label
 */
export async function scheduleTask(scriptName, cronExpression, label = '') {
    if (!cron.validate(cronExpression)) {
        // Prefixed so the caller cannot read this as a result.
        //
        // It previously returned a bare explanatory string, which is exactly what a
        // SUCCESSFUL call returns. The agent read "Invalid cron expression..." as a
        // tool result, carried on, and reported the task as scheduled — it was
        // never registered and would never run. A failure that looks identical to a
        // success is the recurring shape of the worst bugs in this codebase.
        return (
            `SCHEDULING FAILED: nothing has been scheduled. ` +
            `The cron expression "${cronExpression}" is not valid. ` +
            `Use five fields: minute hour day-of-month month day-of-week. ` +
            `Examples: "0 8 * * *" (daily 8am), "*/30 * * * *" (every 30 minutes), ` +
            `"0 9 * * 1-5" (weekdays 9am). Retry with a corrected expression.`
        );
    }

    const id = generateId();
    const meta = {
        id,
        scriptName,
        cronExpression,
        label: label || scriptName,
        createdAt: new Date().toISOString(),
        lastRun: null,
    };

    startCronJob(meta);

    const schedules = await loadSchedules();
    schedules.push(meta);
    await saveSchedules(schedules);

    return (
        `Schedule created (ID: ${id}):\n` +
        ` Script: ${scriptName}\n` +
        ` Cron: "${cronExpression}"\n` +
        ` Label: ${meta.label}\n\n` +
        `The script will run automatically. Use list_schedules to view all active schedules.`
    );
}

/**
 * List all currently registered schedules.
 */
export async function listSchedules() {
    const schedules = await loadSchedules();
    if (schedules.length === 0) {
        return 'No scheduled tasks. Use schedule_task to create one.';
    }

    const lines = schedules.map((s) => {
        const active = activeJobs.has(s.id) ? ' active' : ' inactive';
        return (
            `${active} ${s.label} (${s.scriptName})\n` +
            ` Cron: "${s.cronExpression}"\n` +
            ` ID: ${s.id} | Created: ${s.createdAt.split('T')[0]}`
        );
    });

    return `Scheduled Tasks (${schedules.length}):\n\n${lines.join('\n\n')}`;
}

/**
 * Cancel and remove a schedule.
 * @param {string} id — Schedule ID (from list_schedules)
 */
export async function removeSchedule(id) {
    const schedules = await loadSchedules();
    const idx = schedules.findIndex((s) => s.id === id || s.id.includes(id));
    if (idx === -1) return `Schedule not found: ${id}. Use list_schedules to see current IDs.`;

    const [removed] = schedules.splice(idx, 1);

    // Stop the active cron job
    const job = activeJobs.get(removed.id);
    if (job?.task) {
        job.task.stop();
        activeJobs.delete(removed.id);
    }

    await saveSchedules(schedules);
    return ` Schedule removed: "${removed.label}" (${removed.scriptName})`;
}
