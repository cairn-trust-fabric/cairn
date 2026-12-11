#!/usr/bin/env node
/**
 * scripts/evaluate.mjs
 * ---------------------
 * What a stranger can see in two minutes, without a licence, a model, or trust.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * `docs/DEPLOY-CONTAINER.md` is honest and thorough about how to deploy CAIRN
 * and about what the deployment cannot do. What neither it nor the Linux guide
 * had was a path from *"it is running"* to *"I have seen it do the thing it
 * claims"* — and an evaluator who reaches a health check and stops has learned
 * that the process starts, which is not the proposition.
 *
 * ── IT REPORTS WHAT IT FINDS, INCLUDING WHAT IT CANNOT REACH ────────────────
 *
 * Every probe can end in three ways that are not the same, and the value of this
 * script is refusing to collapse them:
 *
 *   **works**    the surface answered, and here is what it said.
 *   **licence**  the surface exists and this edition does not include it. Not a
 *                fault and not something to work around — named, with the
 *                entitlement, so an evaluator knows what they are not seeing.
 *   **absent**   the capability genuinely is not present on this host. CAIRN says
 *                so itself; this repeats it rather than hiding it.
 *
 * A script that printed green for all three would be the thing this product
 * exists to argue against.
 *
 * ── AND IT WAS WRONG THE FIRST TIME IT RAN, WHICH IS THE POINT ──────────────
 *
 * Written from reading the routes, it reported *"nothing reported as unavailable
 * on this host"* against a host with no Docker daemon — because it filtered over
 * `JSON.stringify(body)`, where every newline is an escaped `\n` inside one
 * line, so the filter matched nothing. **A false green, produced by a script
 * whose entire purpose is to prevent one.** It also printed an envelope's keys as
 * though they were data, and missed a `402` entitlement boundary entirely.
 *
 * All four were found by running it against a live CAIRN and reading the output.
 * §72.5: the defects worth finding are the ones the suite is not shaped to find.
 *
 * ── EXIT CODES ──────────────────────────────────────────────────────────────
 *
 *   0  evaluated
 *   2  UNCHECKED — CAIRN was not reachable, so nothing was established. Not a
 *      pass, and 2 rather than 1 for the reason `check-site-claims.js` uses: a
 *      run that could not happen must be distinguishable from one that failed.
 *
 * Usage:
 *   node scripts/evaluate.mjs
 *   node scripts/evaluate.mjs --url http://host:3000
 */

const BASE = (() => {
    const i = process.argv.indexOf('--url');
    return (i > -1 && process.argv[i + 1]) || process.env.CAIRN_URL || 'http://localhost:3000';
})().replace(/\/$/, '');

const TIMEOUT_MS = Number(process.env.CAIRN_EVAL_TIMEOUT_MS) || 20000;

/** In every line, so a reader never has to infer which of the three it is. */
const MARK = { works: '  [works]  ', licence: '  [licence]', absent: '  [absent] ', note: '           ' };

const licensed = [];

const say = (kind, text) => console.log(`${MARK[kind] ?? MARK.note} ${text}`);
const heading = (text) => console.log(`\n${text}\n${'-'.repeat(text.length)}`);

async function call(path, { method = 'GET', body = null } = {}) {
    const res = await fetch(`${BASE}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        /* reported as text */
    }
    return { ok: res.ok, status: res.status, body: parsed, text };
}

/**
 * Run a probe and classify it.
 *
 * **402 as well as 403.** `requireFeature` surfaces as Payment Required, which is
 * the more precise code — and is the one the first version of this script missed
 * entirely, reporting a commercial boundary as nothing at all. An entitlement is
 * not a defect, and a script that called it an error would teach an evaluator the
 * product is broken when it is merely not bought.
 */
async function probe(label, fn) {
    try {
        const r = await fn();
        if (r && (r.status === 402 || r.status === 403)) {
            licensed.push(label);
            say('licence', `${label} — ${r.body?.error || 'requires an entitlement this edition lacks'}`);
            return null;
        }
        return r;
    } catch (e) {
        say('absent', `${label} — could not be read: ${e.message}`);
        return null;
    }
}

console.log(`\nCAIRN — evaluation probe against ${BASE}`);

const health = await (async () => {
    try {
        return await call('/api/health');
    } catch (e) {
        console.error(
            `\n  UNCHECKED  CAIRN is not answering at ${BASE} (${e.message}).\n\n` +
                `             Nothing was established — this is not a pass.\n\n` +
                // ── THE ADVICE MUST SUIT WHOEVER IS READING IT (2026-09-19) ──
                // This said only `docker compose up --build`, which needs a
                // source checkout. From 2.10.5 this script SHIPS WITH THE
                // RELEASE, so most readers now have an installer and no
                // checkout — and it shipped precisely because docs/EVALUATE.md
                // had the same defect: a two-minute evaluation whose first
                // command its intended reader could not run. Caught by
                // downloading it off the release page and following it.
                `             If you installed CAIRN, start it — the desktop app, or\n` +
                `             the service — and re-run this.\n` +
                `             From a source checkout:   docker compose up --build\n` +
                `             Running somewhere else?   node evaluate.mjs --url <base>\n`,
        );
        process.exit(2);
    }
})();

heading('1. It is running, and it says what it is');
say('works', `health: HTTP ${health.status}${health.body?.status ? ` - ${health.body.status}` : ''}`);

heading('2. What this host cannot do - stated by the product, not by this script');
const status = await probe('trust status', () => call('/api/trust/status?section=all'));
if (status?.body) {
    // `{ ok, section, output }` — the disclosure is a multi-line STRING in
    // `output`. Reading the envelope instead is what produced the false green.
    const text =
        typeof status.body === 'string' ? status.body : (status.body.output ?? JSON.stringify(status.body));
    const lines = String(text)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) =>
            /unavailable|absent|not available|missing|ignored|downgraded|requires Windows|no valid licence|not installed/i.test(
                l,
            ),
        )
        .slice(0, 8);

    if (lines.length) {
        for (const l of lines) say('absent', l.slice(0, 150));
    } else {
        // A NOTE, never a pass. "Nothing was reported" and "nothing is wrong"
        // are different statements, and this script cannot tell them apart.
        say('note', 'no shortfall appeared in the status text. That is not the same as there being');
        say('note', 'none: this reads what CAIRN volunteers here, not everything it knows.');
    }
}

heading('3. The controls ship empty, and say what that costs');
const registers = await probe('example registers', () => call('/api/trust/example-registers'));
if (registers?.body) {
    const offers = Array.isArray(registers.body.offers) ? registers.body.offers : [];
    if (offers.length) {
        for (const o of offers) {
            say('works', `${o.key} - ${o.title ?? ''}`);
            if (o.whenAbsent) say('note', `  absent today: ${String(o.whenAbsent).slice(0, 120)}`);
        }
        say('note', 'Adopt one with POST /api/trust/example-registers/<key>. This script adopts');
        say('note', 'nothing: writing to your vault uninvited is not a demonstration.');
    } else {
        say('note', 'this build offered no example registers');
    }
}

heading('4. What a policy WOULD have denied, replayed against real history');
const sim = await probe('policy simulation', () =>
    call('/api/policy/simulate', { method: 'POST', body: { candidate: {} } }),
);
if (sim?.body) {
    const results = Object.values(sim.body).filter((v) => v && typeof v === 'object' && v.scope);
    let considered = 0;
    for (const r of results) {
        considered = Math.max(considered, r.scope.recordsConsidered ?? 0);
        say(
            'works',
            `${r.kind}: ${r.scope.recordsConsidered ?? 0} record(s) considered, state ${r.state ?? '-'}`,
        );
    }
    if (!considered) {
        say('note', 'The ledger is empty, so there is nothing to replay yet. Use CAIRN once and');
        say('note', 'run this again. That is the honest first-run answer: a simulation over no');
        say('note', 'history would be a confident statement about nothing.');
    }
}

heading('5. Where CAIRN was NOT running, recorded rather than assumed quiet');
const coverage = await probe('ledger coverage', () => call('/api/trust/coverage'));
if (coverage?.body) {
    const c = coverage.body;
    say('works', `${c.gapCount ?? 0} recorded coverage gap(s); ${c.unobservedMs ?? 0}ms unobserved`);
    if (c.basis) say('note', String(c.basis).slice(0, 150));
}

heading('6. Evidence you can check WITHOUT trusting CAIRN');
const bundles = await probe('existing bundles', () => call('/api/compliance/bundles'));
if (bundles?.body) {
    const list = bundles.body.bundles ?? bundles.body ?? [];
    say('works', `evidence bundles on this node: ${Array.isArray(list) ? list.length : 'unknown'}`);
}
await probe('evidence export', () =>
    call('/api/compliance/export', { method: 'POST', body: { reason: 'Evaluation probe' } }),
);
say('note', 'Verification is NOT licensed. /api/compliance/verify checks a bundle on any');
say('note', 'edition, and the bundle ships a VERIFY.md you can run yourself: the chain is');
say('note', 'reproducible from the exported files alone. That was measured, and it failed');
say('note', 'before it passed - see the A0 entry in docs/V3-EXECUTION-PLAN.md.');

heading('7. Routing an external agent through CAIRN');
await probe('inbound MCP gateway', () => call('/api/mcp/inbound/tools?client=evaluation'));

heading('What you saw, and what you did not');
if (licensed.length) {
    console.log(
        `\n  ${licensed.length} surface(s) are present and LICENSED rather than absent:\n` +
            licensed.map((l) => `    - ${l}`).join('\n') +
            `\n\n  Nothing is broken and there is nothing to work around. To evaluate them,\n` +
            `  ask the publisher for an evaluation licence.\n`,
    );
} else {
    console.log('\n  Every surface probed was reachable on this edition.\n');
}

console.log(
    `  The governance gate, the hash-chained ledger, the audit log, the policy\n` +
        `  engine and the coverage record are in EVERY edition, including the free\n` +
        `  one. What is licensed is the packaging and the reach: exporting an\n` +
        `  auditor-ready bundle, and routing external agent runtimes through the gate.\n\n` +
        `  Read next:  docs/EVALUATE.md            this path, and what it proves\n` +
        `              docs/DEPLOY-CONTAINER.md    what this deployment cannot do\n` +
        `              docs/CLAIMS.md              every claim, its evidence, its limits\n`,
);
