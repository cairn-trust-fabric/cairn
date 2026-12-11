#!/usr/bin/env node
/**
 * scripts/discover-hosts.mjs
 * --------------------------
 * Find every Ollama a declared host is serving, by whichever route reaches it.
 *
 *   npm run discover:hosts
 *   node scripts/discover-hosts.mjs spark-01.local
 *
 * Exit 0 something dispatchable was found · 1 found but not usable yet ·
 * 2 UNCHECKED — nothing resolved or nothing declared, so nothing was established.
 *
 * ── WHY THE ROUTES COME FROM THE REGISTRY ───────────────────────────────────
 *
 * Every detail this needs is already in `vault/inferenceEndpoints.json`: the URL,
 * and — in a `tunnel` block — the SSH host, user and identity file. That is where
 * this machine's Spark credentials were recorded weeks ago, for a forward that
 * was pointed at the wrong layer. Reading them back rather than asking again means
 * discovery works on a host the operator has already described, and invents
 * nothing about one they have not.
 *
 * ── WHAT IT WILL NOT DO ─────────────────────────────────────────────────────
 *
 * Write configuration. A discovery tool that edits the file it reads is one
 * nobody can safely run twice, and `boundary` in particular is an operator
 * declaration about where data may travel (ADR-0022) that a probe is not
 * entitled to make.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    discoverHost,
    resolveHost,
    ROUTE,
    FINDING,
    declarationFor,
    CANDIDATE_PORTS,
    CANDIDATE_PREFIXES,
} from '../src/fleet/hostDiscovery.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const BOLD = (s) => `\x1b[1m${s}\x1b[0m`;
const DIM = (s) => `\x1b[2m${s}\x1b[0m`;
const GREEN = (s) => `\x1b[32m${s}\x1b[0m`;
const AMBER = (s) => `\x1b[33m${s}\x1b[0m`;

/**
 * Turn declared endpoints into route lists.
 *
 * An SSH block yields TWO routes deliberately — the remote host's own loopback,
 * and the same probe inside a container. On the machine this was written against
 * those two hold **different models**, and only the container has the two that
 * five pillars were pinned to. Probing one and reporting "the host" would repeat
 * the original error in a new place.
 */
function routesFromRegistry(reg) {
    const hosts = [];
    for (const e of reg.endpoints || []) {
        // `tunnelDisabled` is the same shape as `tunnel`, kept when a forward is
        // retired so its credentials are not lost with it.
        const ssh = e.tunnel || e.tunnelDisabled || null;
        const routes = [];

        try {
            const u = new URL(e.url);
            if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
                routes.push({ kind: ROUTE.HTTP, url: e.url, apiKey: e.apiKey || null });
            }
        } catch {
            /* the registry loader reports a malformed url; this is not its place */
        }

        if (ssh?.host) {
            const base = { host: ssh.host, user: ssh.user, identityFile: ssh.identityFile };
            routes.push({ kind: ROUTE.SSH_EXEC, ...base });
            for (const c of e.containers || ['open-webui']) {
                routes.push({ kind: ROUTE.SSH_EXEC, ...base, container: c });
            }
        }

        if (routes.length) hosts.push({ id: e.id, label: e.label || e.id, routes });
    }
    return hosts;
}

/** A bare hostname named on the command line: probe HTTP broadly, no credentials. */
function routesForBareHost(hostname) {
    const routes = [];
    for (const port of CANDIDATE_PORTS) {
        for (const prefix of CANDIDATE_PREFIXES) {
            routes.push({ kind: ROUTE.HTTP, url: `http://${hostname}:${port}${prefix}` });
        }
    }
    return { id: hostname, label: hostname, routes };
}

function render(r, addresses) {
    const where = addresses ? DIM('  ' + addresses.filter((a) => !a.includes(':')).join(', ')) : '';
    console.log(`\n  ${BOLD(r.label || r.id)}${where}`);

    for (const route of r.routes) {
        if (route.finding === FINDING.CLOSED) continue;
        const state =
            route.finding === FINDING.OLLAMA
                ? route.canInfer
                    ? GREEN('DISPATCHABLE')
                    : AMBER('DISCOVERY ONLY')
                : route.finding === FINDING.NEEDS_CREDENTIAL
                  ? AMBER('NEEDS A CREDENTIAL')
                  : DIM('not ollama');
        console.log(`    ${state}  ${route.base}`);
        if (route.detail) console.log(`      ${DIM(route.detail)}`);
    }

    if (r.models.length) {
        console.log(`\n    ${DIM('models, by the layer that holds them:')}`);
        for (const m of r.models) {
            const mark = m.dispatchable ? GREEN('  usable') : AMBER('  see-only');
            console.log(
                `    ${mark}  ${m.model.padEnd(22)} ${DIM(m.routes.map((x) => x.source).join(', '))}`,
            );
        }
    }

    // The credential is the single next action wherever an HTTP route answered 401
    // and something else could already see models behind it.
    const locked = r.routes.find((x) => x.finding === FINDING.NEEDS_CREDENTIAL);
    if (locked && r.discoveryOnly.length) {
        const decl = declarationFor(locked, { id: r.id || 'remote-host', label: r.label || 'Remote host' });
        console.log(
            `\n    ${AMBER('These models can be SEEN but not DISPATCHED to.')}\n` +
                `    ${DIM('CAIRN dispatches over HTTP, and the HTTP route wants a credential.')}\n` +
                `    ${DIM('Declare it, then set the variable in vault/.env:')}`,
        );
        console.log(
            JSON.stringify(decl, null, 2)
                .split('\n')
                .map((l) => `      ${l}`)
                .join('\n'),
        );
    }
}

async function main() {
    const named = process.argv.slice(2).filter((a) => !a.startsWith('-'));
    let hosts;

    if (named.length) {
        hosts = named.map(routesForBareHost);
    } else {
        try {
            const reg = JSON.parse(
                await readFile(path.join(ROOT, 'vault', 'inferenceEndpoints.json'), 'utf8'),
            );
            hosts = routesFromRegistry(reg);
        } catch {
            hosts = [];
        }
    }

    if (hosts.length === 0) {
        console.error(
            '\n  UNCHECKED  No remote host is declared, and none was named.\n\n' +
                '             Name one: node scripts/discover-hosts.mjs <hostname>\n' +
                '             Nothing was probed, so nothing was established.\n',
        );
        process.exitCode = 2;
        return;
    }

    console.log(`\n  Probing ${hosts.length} declared host(s) on every route they describe`);
    console.log('  ' + '-'.repeat(64));

    const results = await Promise.all(hosts.map((h) => discoverHost(h)));

    // Resolved separately and only for display: the address is the thing that
    // moved twice, and an operator reading this output wants to see where the
    // name actually landed this time.
    const addressed = await Promise.all(
        hosts.map((h) => {
            const named = h.routes.find((x) => x.host) || null;
            const fromUrl = h.routes.find((x) => x.url);
            let name = named?.host || null;
            if (!name && fromUrl) {
                try {
                    name = new URL(fromUrl.url).hostname;
                } catch {
                    name = null;
                }
            }
            return name ? resolveHost(name) : Promise.resolve(null);
        }),
    );

    let dispatchable = 0;
    let seenOnly = 0;
    for (const [i, r] of results.entries()) {
        render(r, addressed[i]);
        dispatchable += r.models.filter((m) => m.dispatchable).length;
        seenOnly += r.discoveryOnly.length;
    }

    console.log('');
    if (dispatchable > 0) {
        console.log(`  ${GREEN('FOUND')}  ${dispatchable} model(s) CAIRN can dispatch to.\n`);
        return;
    }
    if (seenOnly > 0) {
        console.log(
            `  ${AMBER('FOUND, BUT NOT USABLE YET')}  ${seenOnly} model(s) are visible and not dispatchable.\n` +
                `  The host is up and the models are real. This is a configuration step, not an outage.\n`,
        );
        process.exitCode = 1;
        return;
    }
    console.log('  Nothing serving Ollama was found on any declared route.\n');
    process.exitCode = 1;
}

main().catch((e) => {
    console.error(`discover-hosts failed: ${e.message}`);
    process.exitCode = 1;
});
