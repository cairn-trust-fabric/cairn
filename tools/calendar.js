/**
 * Calendar Tool (C7)
 * ------------------
 * Reads and writes calendar events using the ICS (iCalendar) format.
 * Works entirely locally with .ics files — no external API needed.
 *
 * The default calendar file is stored at:
 * vault/calendar/jarvis.ics
 *
 * Events are read by parsing the ICS format manually (no npm dep needed).
 * Events are written by appending VEVENT blocks to the ICS file.
 *
 * Future extension: Google Calendar API or Outlook Graph API can be added
 * by checking for GOOGLE_CALENDAR_API_KEY or OUTLOOK_CLIENT_ID in .env.
 */

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR } from '../config/index.js';
import { getLocale, getTimeZone } from '../src/utils/locale.js';

const DEFAULT_CALENDAR = path.join(VAULT_DIR, 'calendar', 'jarvis.ics');
const CALENDAR_DIR = path.join(VAULT_DIR, 'calendar');

/** Ensure the calendar directory and default ICS file exist */
async function ensureCalendar(filePath) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try {
        await fs.access(filePath);
    } catch {
        // Create a blank ICS calendar
        const header = [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'PRODID:-//CAIRN//AI Calendar//EN',
            'CALSCALE:GREGORIAN',
            'METHOD:PUBLISH',
            'END:VCALENDAR',
        ].join('\r\n');
        await fs.writeFile(filePath, header + '\r\n', 'utf8');
    }
}

/** Format a date as ICS YYYYMMDDTHHMMSS */
function toICSDate(dateStr) {
    const d = new Date(dateStr);
    return d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

/** Parse ICS format into event objects */
function parseICS(ics) {
    const events = [];
    const lines = ics.split(/\r?\n/);
    let current = null;

    for (const line of lines) {
        if (line === 'BEGIN:VEVENT') {
            current = {};
        } else if (line === 'END:VEVENT' && current) {
            events.push(current);
            current = null;
        } else if (current) {
            const colon = line.indexOf(':');
            if (colon > 0) {
                const key = line.slice(0, colon).split(';')[0]; // strip params
                const val = line.slice(colon + 1).trim();
                current[key] = val;
            }
        }
    }
    return events;
}

/** Convert ICS date string to JS Date */
function fromICSDate(icsDate) {
    if (!icsDate) return null;
    // Handles: 20251015T143000Z or 20251015
    const clean = icsDate.replace('Z', '').replace('T', '');
    const year = clean.slice(0, 4);
    const month = clean.slice(4, 6);
    const day = clean.slice(6, 8);
    const hour = clean.slice(8, 10) || '00';
    const min = clean.slice(10, 12) || '00';
    return new Date(`${year}-${month}-${day}T${hour}:${min}:00Z`);
}

/**
 * Query upcoming calendar events.
 * @param {number} days         - Number of days ahead to look
 * @param {string} calendarFile - Path to ICS file (uses default if omitted)
 * @returns {Promise<string>}   - Formatted event list for LLM injection
 */
export async function calendarQuery(days = 7, calendarFile = null) {
    const filePath = calendarFile || DEFAULT_CALENDAR;
    await ensureCalendar(filePath);

    let ics;
    try {
        ics = await fs.readFile(filePath, 'utf8');
    } catch (e) {
        return `Could not read calendar file: ${e.message}`;
    }

    const events = parseICS(ics);
    const now = new Date();
    const cutoff = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

    const upcoming = events
        .map((e) => ({ ...e, _start: fromICSDate(e['DTSTART'] || e['DTSTART;VALUE=DATE']) }))
        .filter((e) => e._start && e._start >= now && e._start <= cutoff)
        .sort((a, b) => a._start - b._start);

    if (upcoming.length === 0) {
        return `No calendar events found in the next ${days} days. Calendar file: ${filePath}`;
    }

    const lines = upcoming.map((e) => {
        const startStr = e._start.toLocaleString(getLocale(), {
            dateStyle: 'full',
            timeStyle: 'short',
            timeZone: getTimeZone(),
        });
        return `• ${e['SUMMARY'] || 'Untitled'} — ${startStr}${e['LOCATION'] ? ' @ ' + e['LOCATION'] : ''}${e['DESCRIPTION'] ? '\n Note: ' + e['DESCRIPTION'].slice(0, 100) : ''}`;
    });

    return `Upcoming events (next ${days} days):\n\n${lines.join('\n\n')}`;
}

/**
 * Create a new calendar event.
 * @param {string} title       - Event title
 * @param {string} start       - ISO 8601 start datetime
 * @param {string} end         - ISO 8601 end datetime
 * @param {string} description - Optional description
 * @param {string} location    - Optional location
 * @returns {Promise<string>}  - Confirmation message
 */
export async function calendarCreateEvent({ title, start, end, description = '', location = '' }) {
    const filePath = DEFAULT_CALENDAR;
    await ensureCalendar(filePath);

    const uid = `jarvis-${Date.now()}@local`;
    const now = toICSDate(new Date().toISOString());
    const dtStart = toICSDate(start);
    const dtEnd = toICSDate(end);

    const vevent = [
        'BEGIN:VEVENT',
        `UID:${uid}`,
        `DTSTAMP:${now}`,
        `DTSTART:${dtStart}`,
        `DTEND:${dtEnd}`,
        `SUMMARY:${title}`,
        description ? `DESCRIPTION:${description.replace(/\n/g, '\\n')}` : null,
        location ? `LOCATION:${location}` : null,
        'END:VEVENT',
    ]
        .filter(Boolean)
        .join('\r\n');

    // Insert VEVENT before the END:VCALENDAR line
    let ics = await fs.readFile(filePath, 'utf8');
    ics = ics.replace('END:VCALENDAR', vevent + '\r\nEND:VCALENDAR');
    await fs.writeFile(filePath, ics, 'utf8');

    const startFormatted = new Date(start).toLocaleString(getLocale(), {
        dateStyle: 'full',
        timeStyle: 'short',
        timeZone: getTimeZone(),
    });
    return `PASS Calendar event created: "${title}" on ${startFormatted}${location ? ' at ' + location : ''}. Saved to ${filePath}`;
}
