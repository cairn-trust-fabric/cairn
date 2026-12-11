// src/utils/locale.js
//
// THE single source of locale and time zone. See the vault-path resolver in
// config/index.js for the pattern and the reason: a value that can be computed
// from first principles in five places will be computed differently in five
// places, and the wrong one will be on the path the operator hits.
//
// WHAT WENT WRONG WITHOUT IT
// `get_datetime` in tools/executor.js hardcoded 'en-GB' AND `hour12: true`,
// which is not the en-GB convention — so the one place that had thought about
// locale still formatted 12-hour times for a 24-hour locale. tools/calendar.js
// hardcoded 'en-GB' twice, independently. Nothing read the operator's actual
// Windows regional settings, so a machine set to any other locale got British
// dates with American clocks and no way to change either.
//
// RESOLUTION ORDER, most explicit first
//   1. CAIRN_LOCALE / CAIRN_TIMEZONE     — set by src/desktop/main.js from
//                                          Electron's app.getSystemLocale(),
//                                          which reads the OS setting directly.
//                                          Same convention as CAIRN_VAULT_DIR.
//   2. agent_config.json locale/timeZone — an explicit operator override.
//   3. Intl.DateTimeFormat().resolvedOptions() — Node's ICU default.
//   4. 'en-GB' / 'UTC'                   — last resort, and reported as such by
//                                          describeLocale() rather than passed
//                                          off as the operator's real setting.
//
// WHAT THIS DELIBERATELY DOES NOT TOUCH
// Output captured from a sandbox run. Those bytes are evidence — the whole
// point of rendering them verbatim is that nothing between the container and
// the operator rewrites them. If a sandboxed script prints an American date,
// the correct fix is to change what the CONTAINER produces (see the TZ/LC_ALL
// environment passed in src/utils/sandbox.js), never to reformat the captured
// text afterwards. Reformatting evidence to look right is the failure this
// codebase keeps finding, wearing a helpful hat.

import fs from 'fs';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

let cached = null;

function readConfigLocale() {
    try {
        const raw = fs.readFileSync(path.join(VAULT_DIR, 'agent_config.json'), 'utf8');
        const cfg = JSON.parse(raw);
        return { locale: cfg.locale || null, timeZone: cfg.timeZone || null };
    } catch {
        return { locale: null, timeZone: null };
    }
}

function resolve() {
    if (cached) return cached;

    const cfg = readConfigLocale();
    let system = {};
    try {
        system = Intl.DateTimeFormat().resolvedOptions();
    } catch {
        /* ICU unavailable — fall through to the documented last resort */
    }

    const locale = process.env.CAIRN_LOCALE || cfg.locale || system.locale || 'en-GB';
    const timeZone = process.env.CAIRN_TIMEZONE || cfg.timeZone || system.timeZone || 'UTC';

    // Validate before caching. An invalid locale from a config file would
    // otherwise throw at every call site rather than once, here, where it can
    // be reported and replaced.
    let valid = true;
    try {
        new Intl.DateTimeFormat(locale, { timeZone }).format(new Date());
    } catch {
        valid = false;
    }

    cached = valid
        ? {
              locale,
              timeZone,
              source: process.env.CAIRN_LOCALE
                  ? 'operating system (via Electron)'
                  : cfg.locale
                    ? 'agent_config.json'
                    : system.locale
                      ? 'Node ICU default'
                      : 'built-in fallback',
          }
        : { locale: 'en-GB', timeZone: 'UTC', source: `built-in fallback ('${locale}' was not usable)` };

    return cached;
}

/** Clear the cache — for tests, and after the operator changes the setting. */
export function invalidateLocaleCache() {
    cached = null;
}

export function getLocale() {
    return resolve().locale;
}

export function getTimeZone() {
    return resolve().timeZone;
}

/**
 * Where the locale came from, in words. Used so a wrong date is diagnosable
 * without reading code — "en-GB from built-in fallback" and "en-GB from your
 * operating system" look identical on screen and mean very different things.
 */
export function describeLocale() {
    const r = resolve();
    return `${r.locale} / ${r.timeZone} (from ${r.source})`;
}

/**
 * Format a date for display to the operator.
 *
 * @param {Date|string|number} value
 * @param {'full'|'date'|'time'|'short'} style
 */
export function formatDateTime(value, style = 'full') {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return 'invalid date';

    const { locale, timeZone } = resolve();
    const opts = { timeZone };

    if (style === 'date') Object.assign(opts, { dateStyle: 'full' });
    else if (style === 'time') Object.assign(opts, { timeStyle: 'medium' });
    else if (style === 'short') Object.assign(opts, { dateStyle: 'short', timeStyle: 'short' });
    else Object.assign(opts, { dateStyle: 'full', timeStyle: 'long' });

    // hour12 is deliberately NOT set. The previous code forced `hour12: true`
    // alongside an en-GB locale, producing 12-hour times for a locale that uses
    // 24. Letting the locale decide is the entire point of having one.
    try {
        return new Intl.DateTimeFormat(locale, opts).format(d);
    } catch {
        return d.toISOString();
    }
}

/**
 * Environment passed INTO the sandbox container so a script's own date output
 * matches the operator's settings at the point it is produced.
 *
 * This is the honest half of the localisation fix: the container is what emits
 * the date, so the container is what gets configured. Nothing downstream edits
 * the bytes it returns.
 */
export function sandboxLocaleEnv() {
    const { locale, timeZone } = resolve();
    // POSIX wants en_GB.UTF-8, BCP-47 gives en-GB.
    const posix = `${locale.replace('-', '_')}.UTF-8`;
    return { TZ: timeZone, LANG: posix, LC_ALL: posix };
}
