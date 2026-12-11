/**
 * src/alerts/dispatch.js
 * -----------------------
 * The delivery half of monitoring.
 *
 * A scheduled script that runs, finds something and tells nobody is not
 * monitoring. Before this module, `scheduler.js` ran vault scripts on a cron and
 * wrote the result to `console.log` — a surface with no reader on a packaged
 * desktop build. The recurring half of "monitor my PC and alert me" was silently
 * unmet in exactly the way ADR-0006 warns about: the machinery existed, so it
 * looked done.
 *
 * TWO SURFACES, DELIBERATELY.
 *
 *  - A Windows notification (plus tray balloon), because the operator will not
 *    have CAIRN open and an in-app panel they cannot see is not an alert.
 *  - An append-only log file, because a toast that appears while the machine is
 *    locked is gone forever. The log is what makes an alert survivable.
 *
 * Notification delivery is BEST EFFORT and is reported as such. node-notifier
 * shells out to a helper binary; Focus Assist, Do Not Disturb, notification
 * policy and a missing helper can all swallow a toast, and none of them raise an
 * error we can see. So `notified` in the return value means "handed to the OS",
 * NOT "the operator saw it" — a distinction the caller must preserve when it
 * reports upstream. The log write is the part we can actually assert.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

export const ALERTS_LOG = path.join(VAULT_DIR, 'alerts.log');

// Alert levels, in the order a human would triage them.
export const LEVEL = { INFO: 'INFO', WARN: 'WARN', CRITICAL: 'CRITICAL' };

/**
 * Append one line per alert, newest last, ISO timestamps.
 *
 * Plain text rather than JSON: this file exists to be opened by a person during
 * an incident, and the tray menu already offers "View Log File". A format that
 * needs a parser to read would fail its only purpose.
 */
async function appendToLog(entry) {
    const line =
        `${new Date(entry.at).toISOString()}  [${entry.level}]  ${entry.source}  ${entry.title}\n` +
        (entry.body
            ? `${entry.body
                  .split('\n')
                  .map((l) => `    ${l}`)
                  .join('\n')}\n`
            : '');

    await fs.mkdir(path.dirname(ALERTS_LOG), { recursive: true });
    await fs.appendFile(ALERTS_LOG, line, 'utf8');
    return ALERTS_LOG;
}

/**
 * Hand a notification to the OS. Resolves {attempted, error} — never throws and
 * never claims delivery.
 */
async function notifyDesktop(entry) {
    try {
        const notifier = (await import('node-notifier')).default;
        notifier.notify({
            title: entry.title,
            message: entry.body ? entry.body.slice(0, 240) : entry.title,
            sound: entry.level === LEVEL.CRITICAL,
            wait: false,
        });
        return { attempted: true, error: null };
    } catch (e) {
        return { attempted: false, error: e.message };
    }
}

/**
 * Send an alert.
 *
 * @param {object} alert
 * @param {string} alert.title   One line. This is what lands in the toast.
 * @param {string} [alert.body]  Detail. Goes to the log in full, truncated in the toast.
 * @param {string} alert.source  What raised it, e.g. 'system_monitor.ps1'.
 * @param {string} [alert.level] LEVEL.INFO | WARN | CRITICAL.
 * @param {function} [broadcast] Optional websocket broadcaster, for when the UI IS open.
 *
 * @returns {{delivered: boolean, loggedTo: string|null, notified: boolean, reason: string|null}}
 *   `delivered` is true only if the alert reached the durable log. A toast alone
 *   is not delivery, because nothing can confirm it was seen.
 */
export async function sendAlert(alert, broadcast = null) {
    const entry = {
        at: Date.now(),
        level: alert.level || LEVEL.INFO,
        source: alert.source || 'unknown',
        title: alert.title,
        body: alert.body || '',
    };

    let loggedTo = null;
    let logError = null;
    try {
        loggedTo = await appendToLog(entry);
    } catch (e) {
        logError = e.message;
    }

    const desktop = await notifyDesktop(entry);

    if (broadcast) {
        try {
            broadcast({ type: 'alert', ...entry });
        } catch (e) {
            /* the UI not being open is not an alert failure */
        }
    }

    return {
        delivered: loggedTo !== null,
        loggedTo,
        notified: desktop.attempted,
        reason: logError
            ? `alert could not be written to ${ALERTS_LOG}: ${logError}`
            : desktop.attempted
              ? null
              : `desktop notification unavailable: ${desktop.error}`,
    };
}

/**
 * Read back recent alerts so the agent can answer "what have you seen?" from the
 * record instead of from memory.
 */
export async function recentAlerts(limit = 50) {
    try {
        const raw = await fs.readFile(ALERTS_LOG, 'utf8');
        const lines = raw.split('\n').filter((l) => /^\d{4}-/.test(l));
        return { found: true, lines: lines.slice(-limit) };
    } catch (e) {
        // No file means no alert has ever been raised. That is not the same as the
        // monitor having found nothing, and must not be reported as though it were.
        return {
            found: false,
            lines: [],
            reason: e.code === 'ENOENT' ? 'no alerts have been raised yet' : e.message,
        };
    }
}
