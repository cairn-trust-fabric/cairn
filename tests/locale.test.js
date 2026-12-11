/**
 * tests/locale.test.js
 * --------------------
 * One locale resolver, honoured everywhere CAIRN formats a date itself —
 * and nowhere near output captured from a sandbox.
 *
 * WHAT WAS WRONG
 * `get_datetime` hardcoded 'en-GB' together with `hour12: true`, which is not
 * the en-GB convention: the single place that had thought about locale still
 * produced 12-hour clocks for a 24-hour locale, and no other locale was
 * reachable at all. tools/calendar.js hardcoded 'en-GB' twice more,
 * independently. Nothing read the operator's Windows regional settings.
 *
 * THE LINE THIS SUITE DEFENDS
 * Localisation applies to text CAIRN composes. It must never be applied to
 * bytes captured from a sandbox run: those are evidence, and the verbatim
 * block is only worth printing if nothing downstream rewrites it. The fix for
 * a sandboxed script printing an American date is to configure the CONTAINER
 * (TZ/LANG/LC_ALL), which is what sandboxLocaleEnv() exists for.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    getLocale,
    getTimeZone,
    formatDateTime,
    describeLocale,
    sandboxLocaleEnv,
    invalidateLocaleCache,
} from '../src/utils/locale.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WHEN = new Date('2026-08-05T17:37:28Z');

function withLocale(locale, timeZone, fn) {
    const prevL = process.env.CAIRN_LOCALE;
    const prevT = process.env.CAIRN_TIMEZONE;
    process.env.CAIRN_LOCALE = locale;
    process.env.CAIRN_TIMEZONE = timeZone;
    invalidateLocaleCache();
    try {
        return fn();
    } finally {
        if (prevL === undefined) delete process.env.CAIRN_LOCALE;
        else process.env.CAIRN_LOCALE = prevL;
        if (prevT === undefined) delete process.env.CAIRN_TIMEZONE;
        else process.env.CAIRN_TIMEZONE = prevT;
        invalidateLocaleCache();
    }
}

describe('Locale — resolved once, honoured everywhere', () => {
    afterEach(() => invalidateLocaleCache());

    test('the OS setting published by Electron wins over everything else', () => {
        withLocale('en-GB', 'Europe/London', () => {
            expect(getLocale()).toBe('en-GB');
            expect(getTimeZone()).toBe('Europe/London');
            expect(describeLocale()).toMatch(/operating system/i);
        });
    });

    test('en-GB formats day-first and uses a 24-hour clock', () => {
        withLocale('en-GB', 'Europe/London', () => {
            // The specific defect: 05/08 not 08/05, and 18:37 not 6:37 PM.
            expect(formatDateTime(WHEN, 'short')).toMatch(/^05\/08\/2026/);
            expect(formatDateTime(WHEN, 'short')).toMatch(/18:37/);
            expect(formatDateTime(WHEN, 'short')).not.toMatch(/PM/i);
        });
    });

    test('en-US still formats month-first — the resolver is not just "British"', () => {
        withLocale('en-US', 'America/New_York', () => {
            expect(formatDateTime(WHEN, 'short')).toMatch(/^8\/5\/26/);
            expect(formatDateTime(WHEN, 'short')).toMatch(/PM/i);
        });
    });

    test('an unusable locale falls back and SAYS it fell back', () => {
        // A silent fallback is indistinguishable from a correct resolution on
        // screen, and the two mean very different things when a date looks wrong.
        withLocale('not-a-locale-!!', 'Europe/London', () => {
            expect(getLocale()).toBe('en-GB');
            expect(describeLocale()).toMatch(/fallback/i);
            expect(describeLocale()).toContain('not-a-locale-!!');
        });
    });

    test('an invalid date is reported, not rendered as a plausible one', () => {
        expect(formatDateTime('clearly not a date')).toBe('invalid date');
    });

    test('sandbox env carries POSIX-form locale and the time zone', () => {
        withLocale('en-GB', 'Europe/London', () => {
            expect(sandboxLocaleEnv()).toEqual({
                TZ: 'Europe/London',
                LANG: 'en_GB.UTF-8',
                LC_ALL: 'en_GB.UTF-8',
            });
        });
    });
});

describe('Locale — no hardcoded locales left, and none near captured output', () => {
    test('no source file hardcodes a locale string in a formatter', async () => {
        const files = [];
        const walk = async (dir) => {
            for (const e of await fs.readdir(dir, { withFileTypes: true })) {
                if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
                const full = path.join(dir, e.name);
                if (e.isDirectory()) await walk(full);
                else if (e.name.endsWith('.js')) files.push(full);
            }
        };
        await walk(path.join(ROOT, 'src'));
        await walk(path.join(ROOT, 'tools'));

        const offenders = [];
        for (const f of files) {
            if (path.basename(f) === 'locale.js') continue; // defines the fallback
            const src = await fs.readFile(f, 'utf8');
            const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
            // A locale literal passed to a formatter — the exact shape that was
            // duplicated across three files.
            if (/(?:toLocale(?:Date|Time)?String|Intl\.DateTimeFormat)\(\s*['"]en-[A-Z]{2}['"]/.test(code)) {
                offenders.push(path.relative(ROOT, f));
            }
        }
        expect(offenders).toEqual([]);
    });

    test('the sandbox passes locale INTO the container and does not reformat output', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'utils', 'sandbox.js'), 'utf8');
        // Configured at the source of the date...
        expect(src).toContain('sandboxLocaleEnv()');
        // The locale env reaches the container. Asserted on the ARGV form: the
        // invocation used to be a shell command string containing the literal
        // "docker run", and matching that would now pass on a comment while the
        // real call had changed shape underneath it.
        expect(src).toMatch(/execFilePromise\('docker', dockerArgs/);
        expect(src).toMatch(/\.\.\.localeEnv/);

        // ...and nothing formats the captured text on its way to the result.
        //
        // This assertion previously pinned the LITERAL line
        // `const output = (stdout || stderr || '').trim()`, and duly broke the
        // moment stdout and stderr were separated — a change that strengthened
        // the very property this test exists to defend. A test that fails when
        // the code gets better is testing the implementation, not the rule, and
        // the cost is real: the honest response to a red build is to weaken the
        // change, which is exactly backwards.
        //
        // The rule is that no locale/date formatter touches the captured text.
        // That survives any refactor that keeps it true.
        //
        // The locator searches for the catch AFTER the capture, not from the top
        // of the file. It used to be `src.indexOf('} catch (e) {')` — an absolute
        // search — so adding any earlier try/catch elsewhere in the module (the
        // `docker image inspect` probe did exactly that) made `end < start`,
        // which `slice` answers with an empty string rather than an error. The
        // assertions below then passed vacuously on `''` and only the length
        // check noticed. A locator that can silently select nothing is the §1
        // pattern living inside a test.
        const captureStart = src.indexOf('const { stdout, stderr }');
        expect(captureStart).toBeGreaterThan(-1);
        const captureEnd = src.indexOf('} catch (e) {', captureStart);
        expect(captureEnd).toBeGreaterThan(captureStart);
        const capture = src.slice(captureStart, captureEnd);
        expect(capture.length).toBeGreaterThan(100);
        expect(capture).not.toMatch(/formatDateTime|toLocaleString|toLocaleDateString|Intl\.DateTimeFormat/);
        // The result carries the captured strings themselves, not derived ones.
        expect(capture).toMatch(/stdout: outText/);
        expect(capture).toMatch(/stderr: errText/);
    });

    test('the verification disclosure never localises captured output', async () => {
        const src = await fs.readFile(
            path.join(ROOT, 'src', 'orchestrator', 'verificationDisclosure.js'),
            'utf8',
        );
        expect(src).not.toMatch(/formatDateTime|toLocaleString|Intl\.DateTimeFormat/);
    });

    test('generated scripts are told to format dates for the current culture', async () => {
        const src = await fs.readFile(path.join(ROOT, 'src', 'orchestrator', 'index.js'), 'utf8');
        const start = src.indexOf('function buildLocalSystemPrompt(');
        const body = src.slice(start, start + 3000);
        expect(body).toMatch(/LOCALE:/);
        expect(body).toMatch(/CurrentCulture/);
        expect(body).toMatch(/Never write a literal MM\/DD\/YYYY/);
    });
});
