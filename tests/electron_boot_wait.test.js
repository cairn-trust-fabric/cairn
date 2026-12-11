/**
 * tests/electron_boot_wait.test.js
 * -----------------------------------
 * The Electron window must never navigate to a URL that has not been
 * confirmed to answer.
 *
 * ── THE DEFECT, REPORTED LIVE TWICE (2026-08-25) ─────────────────────────────
 *
 * "CAIRN isn't loading again." Both times, the pasted evidence was a server
 * log ending mid-boot — which looked like the cause and was not: the server
 * finishes booting successfully every time this was reproduced (verified by
 * polling `/api/health` directly against the real process). The actual defect
 * was on the CLIENT side, in `waitForServerAndLoadURL()` /
 * `waitForServerAndLoadSetup()`:
 *
 *     let attempts = 0;
 *     const maxAttempts = 30;                    // 30 * 400ms = 12 seconds
 *     ...
 *     if (attempts >= maxAttempts) {
 *         clearInterval(checkInterval);
 *         mainWindow.loadURL(targetUrl);          // loaded WHETHER OR NOT
 *     }                                           // the server had answered
 *
 * Measured live: MCP tool-server connection alone can take up to 15 seconds
 * PER SERVER before the HTTP server even starts listening —
 * `[MCP] Server 'x' unavailable ... timed out after 15000ms`, once per
 * configured server, ahead of `app.listen()`. A 12-second client-side ceiling
 * was racing a startup sequence with components that alone can exceed it. On
 * a boot slower than 12 seconds, the window loaded a URL nothing was serving
 * yet, showed nothing, and never retried — which is what "isn't loading"
 * actually was, both times.
 *
 * ── WHY THIS IS SOURCE INSPECTION, NOT A RUN ──────────────────────────────────
 * `src/desktop/main.js` imports `electron` at module scope, which does not
 * exist outside an Electron process — it cannot be imported into a Jest
 * worker. `windows_app_identity.test.js` and `desktop_icons.test.js` already
 * establish this file's testing shape for exactly that reason.
 */

import fs from 'fs/promises';

const MAIN = new URL('../src/desktop/main.js', import.meta.url);

/**
 * Comments quote the old and new behaviour at length; strip them before
 * matching code shape.
 *
 * Whole-line comments are dropped entirely. A TRAILING comment
 * (`code(); // why`) has its comment half cut rather than the whole line
 * dropped, because a mutation's own explanatory comment can otherwise contain
 * the exact token a test is checking for and pass by accident — found this
 * way once already: `onReady(); // MUTATION: clearInterval removed` kept
 * `clearInterval` in the filtered text purely as English prose, and a test
 * asserting its presence passed against code that no longer called it.
 *
 * The split requires a space before `//`, so `http://` inside a string is
 * left alone — nothing in this file needs to match text after a real `//` in
 * a URL, and this codebase's own comment style always has a space before it.
 */
function codeOnly(source) {
    return source
        .split('\n')
        .filter((l) => {
            const t = l.trim();
            return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
        })
        .map((l) => l.replace(/\s\/\/.*$/, ''))
        .join('\n');
}

/** The body of one named function, up to the next top-level function/const declaration. */
function functionBody(source, signature) {
    const start = source.indexOf(signature);
    if (start === -1) return null;
    const nextFn = source.slice(start + signature.length).search(/\n(async )?function \w|\nprocess\.on\(/);
    return nextFn === -1 ? source.slice(start) : source.slice(start, start + signature.length + nextFn);
}

describe('the window never loads a URL that has not been confirmed healthy', () => {
    test('there is no attempt counter that gives up and loads anyway', async () => {
        const src = codeOnly(await fs.readFile(MAIN, 'utf8'));
        // The exact shape of the regression: a bounded counter feeding a
        // condition that still calls loadURL. Absence of the counter is
        // absence of the class of bug, not just this instance of it.
        expect(src).not.toMatch(/maxAttempts/);
        expect(src).not.toMatch(/Force-loading target URL/);
    });

    test('both callers route through the shared poller rather than their own interval', async () => {
        const src = codeOnly(await fs.readFile(MAIN, 'utf8'));
        const setup = functionBody(src, 'async function waitForServerAndLoadSetup()');
        const main = functionBody(src, 'async function waitForServerAndLoadURL()');
        expect(setup).not.toBeNull();
        expect(main).not.toBeNull();

        // Two independent setInterval loops were the original defect's other
        // half — the duplication meant a fix applied to one silently left the
        // other's copy of the same bug in place, which is exactly what
        // happened here (both had the identical maxAttempts/force-load shape).
        expect(setup).not.toMatch(/setInterval/);
        expect(main).not.toMatch(/setInterval/);
        expect(setup).toMatch(/pollUntilHealthy\(/);
        expect(main).toMatch(/pollUntilHealthy\(/);
    });

    test('pollUntilHealthy calls onReady only from a successful health response', async () => {
        const src = codeOnly(await fs.readFile(MAIN, 'utf8'));
        const body = functionBody(src, 'function pollUntilHealthy(onReady)');
        expect(body).not.toBeNull();
        // The one call to onReady() must be gated on the health check's own
        // success condition, not on a timer expiring.
        const onReadyCalls = (body.match(/onReady\(\)/g) || []).length;
        expect(onReadyCalls).toBe(1);
        expect(body).toMatch(/statusCode === 200 \|\| res\.statusCode === 401/);
    });

    test('pollUntilHealthy has no upper bound on how long it keeps trying', async () => {
        const src = codeOnly(await fs.readFile(MAIN, 'utf8'));
        const body = functionBody(src, 'function pollUntilHealthy(onReady)');
        // The regression's shape again, generalised: ANY comparison against an
        // elapsed/attempt count that could stop retrying before success.
        expect(body).not.toMatch(/attempts\s*(>=|>)\s*\d/);
        expect(body).not.toMatch(/elapsedMs\s*(>=|>)\s*\d/);
    });

    test('a genuinely slow boot is disclosed, not silent', async () => {
        const src = codeOnly(await fs.readFile(MAIN, 'utf8'));
        const body = functionBody(src, 'function pollUntilHealthy(onReady)');
        // Console visibility while waiting — the thing missing from the
        // original 12-second window, which said nothing between "connecting"
        // and either success or the wrong kind of load.
        expect(body).toMatch(/console\.log/);
    });

    test('the poll actually stops once the server answers, rather than running forever', async () => {
        /*
         * ── FOUND LIVE, VERIFYING THIS SAME FIX ──────────────────────────────
         *
         * A first version left the interval running unconditionally, reasoned
         * as harmless because `onReady` is idempotent. Running the real
         * Electron app rather than trusting that reasoning found it running
         * every 400ms and logging "Still waiting for the server to answer"
         * for 41+ seconds AFTER the window had already transitioned — for the
         * rest of the session, unboundedly. Idempotent was never the property
         * that mattered; stopping was.
         *
         * `attempts`/`elapsedMs` are deliberately excluded from this check —
         * they are the GIVE-UP shape this file already forbids elsewhere. A
         * `clearInterval` reached from the SUCCESS branch is a different,
         * necessary thing: ending a loop whose job is done, not abandoning one
         * that hasn't finished.
         */
        const src = codeOnly(await fs.readFile(MAIN, 'utf8'));
        const body = functionBody(src, 'function pollUntilHealthy(onReady)');
        const successBranch = body.slice(body.indexOf('statusCode === 200'), body.indexOf('req.on('));
        expect(successBranch).toMatch(/clearInterval/);
    });
});

describe('the "taking longer than usual" notice depends on nothing the server would need to serve', () => {
    test('armBootTimeoutNotice loads a data: URL, not an http:// one', async () => {
        const src = codeOnly(await fs.readFile(MAIN, 'utf8'));
        const body = functionBody(src, 'function armBootTimeoutNotice(afterMs');
        expect(body).not.toBeNull();
        expect(body).toMatch(/loadURL\('data:text\/html,'/);
        // The one thing this notice must not do: point at the CAIRN server.
        // If it could reach http://127.0.0.1:3000, there would be nothing to
        // apologise for in the first place.
        expect(body).not.toMatch(/http:\/\/127\.0\.0\.1:3000/);
    });

    test('the notice is cancellable, so a late-arriving server still transitions away from it', async () => {
        const src = codeOnly(await fs.readFile(MAIN, 'utf8'));
        const body = functionBody(src, 'function armBootTimeoutNotice(afterMs');
        // Returns a canceller; both callers must invoke it once loaded, or the
        // timeout page could load OVER a real page that arrived just after it.
        expect(body).toMatch(/return \(\) => clearTimeout\(timer\)/);

        const setup = functionBody(src, 'async function waitForServerAndLoadSetup()');
        const main = functionBody(src, 'async function waitForServerAndLoadURL()');
        expect(setup).toMatch(/cancelNotice\(\)/);
        expect(main).toMatch(/cancelNotice\(\)/);
    });
});
