/**
 * tests/metrics_harvest_honesty.test.js
 * --------------------------------------
 * The download dashboard is the one surface whose entire job is to report a
 * number, and on 2026-09-27 it reported five wrong ones at once. This suite is
 * the record of what went wrong and the guard against each of them returning.
 *
 * ── WHAT WAS FOUND ──────────────────────────────────────────────────────────
 *
 *   **A failed harvest overwrote the good record.** `apiFetch` returns
 *   `{ error: true }` on a 401 and every caller tests `Array.isArray(...)`,
 *   which is false for that object, so seven rejected requests produced a
 *   complete-looking snapshot of zeros — and those zeros were written straight
 *   over `cairn-metrics-latest.json` AND over `daily_snapshots[today]`, which
 *   is keyed by date. One refresh with a dead token replaced the day's real
 *   reading — 26 binaries, 2,516 verification files, 9 visitors, 45 cloners —
 *   with 0, and left nothing to restore from. **Losing a measurement is worse
 *   than not taking one**, so the writes are now conditional and this asserts
 *   the files do not move.
 *
 *   **The page could not say it had read nothing.** Fourteen KPI slots printed
 *   `0` under a green "Live Synced" badge. `data_quality` now travels with the
 *   snapshot and the page must be able to render it.
 *
 *   **A conversion rate of 288.9%.** All-time cumulative downloads divided by a
 *   14-day visitor count, labelled "Conversion Rate", on screen for as long as
 *   the panel has existed. A percentage above 100 is not a near-miss; it is
 *   proof the two sides measure different things. It is null now unless both
 *   sides cover the same fortnight, and this asserts a number is never produced
 *   without the delta that justifies it.
 *
 * The register does not carry the metrics tool as a claim — it is an operator
 * tool, not a product capability — so none of this is a CLAIMS.md row. It is
 * here because "the number was right, only the meaning was wrong" is the defect
 * class this codebase keeps meeting, and the only durable answer is a test.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA_DIR = path.join(ROOT, 'data');
const LATEST_FILE = path.join(DATA_DIR, 'cairn-metrics-latest.json');
const HISTORY_FILE = path.join(DATA_DIR, 'cairn-metrics-history.json');
const DASHBOARD = path.join(ROOT, 'tools', 'cairn-metrics', 'public', 'index.html');

/**
 * The operator's real harvest lives in `data/`. A PASSING run never touches it,
 * but a FAILING one is precisely the regression where the code writes anyway —
 * so the contents are held and put back regardless of outcome. A test that
 * destroys the thing it is protecting when it fails is not a safety net.
 */
let saved = null;

beforeAll(async () => {
    saved = {};
    for (const f of [LATEST_FILE, HISTORY_FILE]) {
        try {
            saved[f] = await fs.readFile(f, 'utf8');
        } catch {
            saved[f] = null; // absent is a state worth restoring to
        }
    }
});

afterAll(async () => {
    for (const [f, content] of Object.entries(saved || {})) {
        if (content === null) {
            await fs.rm(f, { force: true });
        } else {
            await fs.writeFile(f, content, 'utf8');
        }
    }
});

/** Every request rejected, exactly as a revoked token behaves. */
function stubAllUnauthorised() {
    const original = globalThis.fetch;
    globalThis.fetch = async () =>
        new Response('{"message":"Bad credentials"}', {
            status: 401,
            statusText: 'Unauthorized',
            headers: { 'Content-Type': 'application/json' },
        });
    return () => {
        globalThis.fetch = original;
    };
}

describe('a harvest that read nothing', () => {
    test('says so, names every failure, and is not mistaken for a reading of zero', async () => {
        const restore = stubAllUnauthorised();
        try {
            const { harvestCairnMetrics } = await import('../tools/cairn-metrics/fetch-metrics.js');
            const { snapshot } = await harvestCairnMetrics({ token: 'dead-token-for-this-test' });

            expect(snapshot.data_quality).toBeDefined();
            expect(snapshot.data_quality.unchecked).toBe(true);
            expect(snapshot.data_quality.releases_read).toBe(false);

            // The reason must survive to the caller. A failure the operator
            // cannot name is a failure they cannot fix.
            expect(snapshot.data_quality.fetch_errors.length).toBeGreaterThan(0);
            for (const e of snapshot.data_quality.fetch_errors) {
                expect(e.status).toBe(401);
                expect(typeof e.endpoint).toBe('string');
            }

            // The zeros are still in the payload — the shape must not change —
            // but they are now accompanied by the fact that nothing was read.
            expect(snapshot.metrics.downloads.unchecked).toBe(true);
            expect(snapshot.metrics.downloads.total_binary_downloads).toBe(0);
        } finally {
            restore();
        }
    });

    test('leaves the stored record exactly as it found it', async () => {
        // Give it something to destroy, so the assertion is about behaviour and
        // not about an absent file.
        await fs.mkdir(DATA_DIR, { recursive: true });
        const sentinelLatest = JSON.stringify({ sentinel: 'do-not-overwrite', n: 26 }, null, 2);
        const sentinelHistory = JSON.stringify(
            { daily_snapshots: { '2000-01-01': { total_binary_downloads: 26 } } },
            null,
            2,
        );
        await fs.writeFile(LATEST_FILE, sentinelLatest, 'utf8');
        await fs.writeFile(HISTORY_FILE, sentinelHistory, 'utf8');

        const restore = stubAllUnauthorised();
        try {
            const { harvestCairnMetrics } = await import('../tools/cairn-metrics/fetch-metrics.js');
            const result = await harvestCairnMetrics({ token: 'dead-token-for-this-test' });

            expect(result.persisted).toBe(false);
            await expect(fs.readFile(LATEST_FILE, 'utf8')).resolves.toBe(sentinelLatest);
            await expect(fs.readFile(HISTORY_FILE, 'utf8')).resolves.toBe(sentinelHistory);
        } finally {
            restore();
        }
    });
});

/**
 * Source assertions must read the CODE, not the prose around it.
 *
 * The first version of the 288.9% guard below failed on this file's own comment
 * explaining the bug — the fix documents the formula it removed, so a plain
 * substring search found it and called the defect present. A test that cannot
 * tell an implementation from an explanation of it would force every fix to
 * arrive undocumented, which is the wrong trade in a codebase that treats the
 * comment as part of the repair.
 */
function codeOnly(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

describe('the visitor-to-download rate', () => {
    test('is null rather than a number whenever the two sides cover different periods', async () => {
        const restore = stubAllUnauthorised();
        try {
            const { harvestCairnMetrics } = await import('../tools/cairn-metrics/fetch-metrics.js');
            const { snapshot } = await harvestCairnMetrics({ token: 'dead-token-for-this-test' });
            const f = snapshot.metrics.funnel;

            // With nothing read there is no window and therefore no rate. Zero
            // would be a claim that nobody converted, which is a different and
            // unsupported statement.
            expect(f.conversion_visitor_to_download_pct).toBeNull();
            expect(f.developer_cloner_ratio).toBeNull();
            expect(typeof f.conversion_basis).toBe('string');
            expect(f.conversion_basis.length).toBeGreaterThan(0);
        } finally {
            restore();
        }
    });

    test('never publishes a percentage without the windowed delta that produced it', async () => {
        const src = codeOnly(
            await fs.readFile(path.join(ROOT, 'tools', 'cairn-metrics', 'fetch-metrics.js'), 'utf8'),
        );

        // The specific arithmetic that produced 288.9%: the ALL-TIME total over
        // a 14-day count. If it comes back, it comes back through this line.
        expect(src).not.toMatch(/totalBinaryDownloads\s*\/\s*uniqueVisitors14d/);

        // And the honest version must still be the one in place.
        expect(src).toMatch(/downloads14d\s*\/\s*uniqueVisitors14d/);
        expect(src).toMatch(/binary_downloads_14d/);
    });

    test('a stored snapshot from outside the window cannot anchor the delta', async () => {
        const src = codeOnly(
            await fs.readFile(path.join(ROOT, 'tools', 'cairn-metrics', 'fetch-metrics.js'), 'utf8'),
        );
        // The second bug hid inside the first fix: anchoring on the newest
        // snapshot at or before the cutoff WHATEVER its age gave 211.1%.
        expect(src).toMatch(/anchorToleranceDays/);
        expect(src).toMatch(/anchorGapDays/);
    });
});

describe('the dashboard', () => {
    test('can render a failed harvest instead of a confident zero', async () => {
        const html = await fs.readFile(DASHBOARD, 'utf8');

        expect(html).toMatch(/harvest-failure-banner/);
        expect(html).toMatch(/These figures were not measured/);
        expect(html).toMatch(/data_quality/);

        // The status badge must not be able to say "Live Synced" from the
        // transport result alone — that was the line that made seven 401s look
        // like a successful sync.
        expect(html).not.toMatch(
            /renderDashboard\(globalSnapshot, globalHistory\);\s*\n\s*document\.getElementById\('sync-status-text'\)\.textContent = 'Live Synced';/,
        );
    });

    test('honours ?refresh=1, which the desktop shortcut relies on', async () => {
        const html = await fs.readFile(DASHBOARD, 'utf8');
        // `refreshMetrics(false)` on load ignored the parameter entirely, so the
        // shortcut's refresh was decorative and the page opened on stale cache.
        expect(html).toMatch(/URLSearchParams\(location\.search\)/);
        expect(html).not.toMatch(/\/\/ Auto-load on startup\s*\n\s*refreshMetrics\(false\);/);
    });

    test('a non-OK response from the metrics server is not silently swallowed', async () => {
        const html = await fs.readFile(DASHBOARD, 'utf8');
        // `if (res.ok) { ... }` had no else, so a 500 left the previous screen
        // standing under its old, reassuring badge.
        expect(html).toMatch(/Sync Failed/);
        expect(html).toMatch(/The metrics server refused the request/);
    });
});
