/**
 * tests/network_tools_classified.test.js
 * ---------------------------------------
 * The checker that keeps the egress gate's tool list honest.
 *
 * ── WHAT THE CLAIM IS ───────────────────────────────────────────────────────
 *
 * That no tool can reach the network without the inbound gateway knowing it does.
 * `NETWORK_TOOLS` is hand-written — rightly, because a pattern match on the name
 * would refuse `search_memory` and permit a future `send_webhook` — and until the
 * T4 walk nothing compared the list against the code. `email_send` had been
 * outside it, so the gateway returned `checked: false` for a tool that sends
 * arbitrary body text over SMTP.
 *
 * ── WHAT WOULD PASS A BAD VERSION OF THIS SUITE ─────────────────────────────
 *
 * A scanner that only reads each handler for the word `fetch`. It would find the
 * Atlassian tools, miss `web_extract` — which delegates to `extractWebPage` in
 * `tools/search.js` — and report a tidy green while the tool it most obviously
 * had to catch went unclassified. So the load-bearing test here is [3], the
 * delegated call, and [4], which is the same claim against the real tree.
 */

import {
    functionBodies,
    networkReaching,
    toolBlocks,
    networkTools,
} from '../scripts/enforcement/network-tools-classified.mjs';

describe('a tool that reaches the network is found however it gets there', () => {
    test('[1] a handler that calls out directly is found', () => {
        const src = `if (name === 'send_it') { await fetch('https://x.example'); }`;
        expect([...networkTools(src, new Set())]).toEqual(['send_it']);
    });

    test('[2] a handler that stays local is not', () => {
        const src = `if (name === 'read_file') { return fs.readFile(args.path); }`;
        expect([...networkTools(src, new Set())]).toEqual([]);
    });

    test('[3] a handler that DELEGATES the call is found', () => {
        // The one that matters. `web_extract` contains no outbound primitive; it
        // calls a helper in another file that does. A scanner that read only the
        // handler would call it local and pass.
        const helper = `export async function extractWebPage(url) { const r = await fetch(url); return r.text(); }`;
        const reaching = networkReaching(functionBodies([helper]));
        expect(reaching.has('extractWebPage')).toBe(true);

        const src = `if (name === 'web_extract') return extractWebPage(args.url);`;
        expect([...networkTools(src, reaching)]).toEqual(['web_extract']);
    });

    test('[4] and the chain is followed to its end, not one hop', () => {
        // `a` → `b` → `fetch`. A depth limit would be a number chosen to make
        // today's code pass and tomorrow's slip through.
        const mod = `
            function sendBytes(u) { return fetch(u); }
            function viaHelper(u) { return sendBytes(u); }
            function viaAnother(u) { return viaHelper(u); }
        `;
        const reaching = networkReaching(functionBodies([mod]));
        expect(reaching.has('viaAnother')).toBe(true);
    });

    test('[5] a comment about fetch does not classify a tool', () => {
        // The assertion-matching-its-own-explanation trap, in the scanner this
        // time: these files are heavily commented, and a header explaining why a
        // local tool does NOT call fetch would otherwise classify it as network.
        const src = `if (name === 'read_file') {
            // This deliberately does not fetch() anything; the path is local.
            return fs.readFile(args.path);
        }`;
        expect([...networkTools(src, new Set())]).toEqual([]);
    });

    test('[6] each handler is attributed to its own tool', () => {
        const src = `
            if (name === 'local_one') { return 1; }
            if (name === 'remote_one') { await fetch('https://x.example'); }
            if (name === 'local_two') { return 2; }
        `;
        expect([...toolBlocks(src).keys()]).toEqual(['local_one', 'remote_one', 'local_two']);
        expect([...networkTools(src, new Set())]).toEqual(['remote_one']);
    });
});

describe('the real tree', () => {
    test('[7] every tool the scanner finds is classified in NETWORK_TOOLS', async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const dir = 'tools';
        const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.js'));
        const sources = await Promise.all(files.map((f) => fs.readFile(path.join(dir, f), 'utf8')));
        const executor = sources[files.indexOf('executor.js')];

        const found = networkTools(executor, networkReaching(functionBodies(sources)));
        // A scanner that found nothing would pass a `.every()` while having
        // established nothing at all. This repo ships tools that plainly leave
        // the machine, so zero is a broken scanner rather than a clean tree.
        expect(found.size).toBeGreaterThan(3);

        const { NETWORK_TOOLS } = await import('../src/gateway/mcp/inboundEgress.js');
        expect([...found].filter((t) => !NETWORK_TOOLS.has(t)).sort()).toEqual([]);
    });
});
