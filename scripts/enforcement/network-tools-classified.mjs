#!/usr/bin/env node
/**
 * scripts/enforcement/network-tools-classified.mjs
 * -------------------------------------------------
 * Every tool that leaves the machine is classified as one that leaves the machine.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * `src/gateway/mcp/inboundEgress.js` governs what an inbound MCP client may send
 * out, and it decides which calls to govern by consulting `NETWORK_TOOLS` — a
 * hand-written list. Its own header names the failure that list invites:
 *
 *     "a guess that permitted a future `send_webhook` because it did not match
 *      would be the failure this module exists to prevent."
 *
 * The list being a declaration rather than a pattern match is right. What was
 * missing is anything checking the declaration against the code. Found by the
 * `docs/USABILITY-PLAN.md` T4 walk on 2026-09-06: `email_send` sends arbitrary
 * body text over SMTP and was not on the list, so the gateway returned
 * `checked: false` for it — the same client that was refused `web_extract` for
 * declaring no `domains` could put the same payload in an email and send it.
 * Three Atlassian tools were outside the list too.
 *
 * That is this codebase's recurring defect rather than a new one: the check was
 * good, and it was not running everywhere it should.
 *
 * ── HOW IT DECIDES ──────────────────────────────────────────────────────────
 *
 * A tool reaches the network if its handler performs an outbound call, or calls
 * anything in `tools/` that does, transitively. `web_extract` contains no `fetch`
 * — it delegates to `extractWebPage` in `tools/search.js` — so a scan that read
 * only the handler would have called it local, passed, and looked thorough.
 *
 * ── WHAT IT CANNOT SEE, STATED SO A PASS IS NOT READ AS MORE ────────────────
 *
 * 1. A tool implemented outside `tools/`. The closure is over that directory.
 * 2. An outbound call reached through a value rather than a name — `handlers[k]()`,
 *    a dynamic import, a string fed to `eval`. Resolvable names only.
 * 3. Whether a classified tool's destination extraction is *correct*. That is
 *    what `tests/gateway_inbound_egress.test.js` is for. This asks only whether
 *    the tool is governed at all.
 *
 * Exit 0 every network-reaching tool is classified · 1 one is not · 2 UNCHECKED.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UNCHECKED = 2;

/**
 * Primitives that put bytes on a network.
 *
 * Cloud SDK clients added 2026-09-21. `desktop_screenshot_analyze` sends the
 * operator's screen to a vision model through `new GoogleGenerativeAI`, which
 * matched nothing below -- so it was absent from NETWORK_TOOLS and this check
 * was green. A vendor SDK is a network primitive whose `fetch` lives inside
 * node_modules, where a scan of our own source cannot see it.
 */
const OUTBOUND =
    /\bfetch\s*\(|\bnodemailer\b|\baxios\b|\.sendMail\s*\(|new WebSocket|https?\.request\s*\(|\.goto\s*\(|puppeteer|new\s+(?:GoogleGenerativeAI|OpenAI|Anthropic)\s*\(/;

/** Comments are not code. A header explaining `fetch` must not classify a tool. */
function strip(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

/**
 * Functions defined anywhere in `tools/`, as name → body.
 *
 * Bodies run from one declaration to the next, which over-includes rather than
 * under-includes. For a control deciding whether something is governed at all,
 * over-inclusion costs a classification nobody needed; under-inclusion costs the
 * governance.
 */
export function functionBodies(sources) {
    const bodies = new Map();
    for (const src of sources) {
        const decl =
            /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g;
        const marks = [];
        let m;
        while ((m = decl.exec(src))) marks.push({ name: m[1] || m[2], at: m.index });
        for (let i = 0; i < marks.length; i++) {
            const body = src.slice(marks[i].at, i + 1 < marks.length ? marks[i + 1].at : src.length);
            bodies.set(marks[i].name, (bodies.get(marks[i].name) || '') + body);
        }
    }
    return bodies;
}

/**
 * Every function that reaches the network, directly or through another.
 *
 * A fixpoint rather than one hop: `a` calling `b` calling `fetch` is as much an
 * outbound call as `a` calling `fetch`, and a depth limit would be a number
 * chosen to make today's code pass.
 */
export function networkReaching(bodies) {
    const reaching = new Set();
    for (const [name, body] of bodies) if (OUTBOUND.test(strip(body))) reaching.add(name);
    let grew = true;
    while (grew) {
        grew = false;
        for (const [name, body] of bodies) {
            if (reaching.has(name)) continue;
            const clean = strip(body);
            for (const target of reaching) {
                if (target === name) continue;
                if (new RegExp(`\\b${target}\\s*\\(`).test(clean)) {
                    reaching.add(name);
                    grew = true;
                    break;
                }
            }
        }
    }
    return reaching;
}

/** Each `name === 'x'` handler in the executor, as tool → body. */
export function toolBlocks(src) {
    const re = /name === '([a-z_0-9]+)'/g;
    const marks = [];
    let m;
    while ((m = re.exec(src))) marks.push({ tool: m[1], at: m.index });
    const blocks = new Map();
    for (let i = 0; i < marks.length; i++) {
        const body = src.slice(marks[i].at, i + 1 < marks.length ? marks[i + 1].at : src.length);
        blocks.set(marks[i].tool, (blocks.get(marks[i].tool) || '') + body);
    }
    return blocks;
}

/** Tools whose handler reaches the network, by either route. */
export function networkTools(executorSrc, reaching) {
    const out = new Set();
    for (const [tool, body] of toolBlocks(executorSrc)) {
        const clean = strip(body);
        if (OUTBOUND.test(clean)) {
            out.add(tool);
            continue;
        }
        for (const fn of reaching) {
            if (new RegExp(`\\b${fn}\\s*\\(`).test(clean)) {
                out.add(tool);
                break;
            }
        }
    }
    return out;
}

async function main() {
    const toolsDir = path.join(ROOT, 'tools');
    let files;
    try {
        files = (await fs.readdir(toolsDir)).filter((f) => f.endsWith('.js'));
    } catch (e) {
        console.error(`\n  UNCHECKED  tools/ could not be read (${e.message}).\n`);
        process.exit(UNCHECKED);
    }
    const sources = await Promise.all(files.map((f) => fs.readFile(path.join(toolsDir, f), 'utf8')));
    const executorSrc = sources[files.indexOf('executor.js')];
    if (!executorSrc) {
        console.error('\n  UNCHECKED  tools/executor.js is missing, so no handler could be read.\n');
        process.exit(UNCHECKED);
    }

    const reaching = networkReaching(functionBodies(sources));
    const found = networkTools(executorSrc, reaching);
    if (found.size === 0) {
        // Zero is the answer a broken scanner gives, and this repo ships tools
        // that plainly reach the network. Treat it as not having looked.
        console.error('\n  UNCHECKED  no tool appeared to reach the network, which cannot be right.\n');
        process.exit(UNCHECKED);
    }

    const { NETWORK_TOOLS } = await import('../../src/gateway/mcp/inboundEgress.js');
    const unclassified = [...found].filter((t) => !NETWORK_TOOLS.has(t)).sort();

    console.log(
        `\n  Tools reaching the network: ${found.size}  ·  classified in NETWORK_TOOLS: ${NETWORK_TOOLS.size}\n`,
    );

    if (unclassified.length === 0) {
        console.log('  Every tool that leaves the machine is governed by the inbound egress gate.\n');
        return;
    }

    console.error('  NOT GOVERNED — these reach the network and the gateway will not assess them:\n');
    for (const t of unclassified) console.error(`    ${t}`);
    console.error(
        '\n  An inbound MCP client can call these whatever `domains` it declared, and their\n' +
            '  content never reaches the egress classifier. Add each to NETWORK_TOOLS in\n' +
            '  src/gateway/mcp/inboundEgress.js, naming where its destination lives — or [] if\n' +
            '  the caller does not choose the destination, which still checks the content.\n',
    );
    process.exitCode = 1;
}

if (process.argv[1] && path.basename(process.argv[1]) === 'network-tools-classified.mjs') {
    main().catch((e) => {
        console.error(`network-tools-classified failed: ${e.message}`);
        process.exit(UNCHECKED);
    });
}
