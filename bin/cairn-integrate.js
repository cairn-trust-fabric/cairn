#!/usr/bin/env node
/**
 * bin/cairn-integrate.js
 * -----------------------
 * Point Claude Code, Claude Desktop or Cursor at CAIRN, so their tool calls are
 * governed rather than merely logged.
 *
 * ── THIS EDITS SOMEBODY ELSE'S CONFIGURATION FILE ───────────────────────────
 *
 * That is the whole reason for the shape of this command. It is treated as the
 * outward-facing action it is:
 *
 *   - **`--print` is the default.** It emits the JSON block and writes nothing.
 *     Nobody has to trust this program to benefit from it, and an operator who
 *     would rather paste four lines themselves is not made to run a writer.
 *   - **`--write` backs up first**, to a path it names, and MERGES. An unrelated
 *     `mcpServers` entry belonging to another tool is never clobbered — somebody
 *     else's integration is not this program's to remove.
 *   - **Idempotent.** Running it twice leaves one CAIRN entry, not two.
 *   - **`--dry-run`** shows the exact resulting file without writing it.
 *
 * ── IT DECLARES THE CLIENT AT THE SAME TIME ─────────────────────────────────
 *
 * The capabilities an inbound client holds live in `vault/mcpInboundClients.json`,
 * where the OPERATOR can see and edit them — never in anything the client sends
 * about itself. Writing the declaration here, beside the host config, is what
 * stops the two drifting: a host pointed at CAIRN with no declaration can call
 * nothing, and an operator who did not know a declaration existed would read
 * that as CAIRN being broken.
 *
 * The default grant is `read` alone. A first connection that could execute would
 * be a default nobody chose, which is the same objection as a shipped register.
 *
 * Run:  node bin/cairn-integrate.js --host claude-code
 *       node bin/cairn-integrate.js --host cursor --capabilities read,write --write
 *
 * See docs/NEXT-BUILD-PLAN.md C5.
 */

import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The bridge path an EXTERNAL process can actually spawn.
 *
 * In a packaged build this file lives inside `app.asar`, and the path to it
 * therefore contains `app.asar`. Electron's own `fs` sees through that archive;
 * a plain `node` spawned by Claude Code does not. Writing the in-archive path
 * into a host's configuration produces an integration that looks correct and
 * fails at the first tool call with a file-not-found.
 *
 * `bin/**` is listed in `asarUnpack`, so a real file exists beside the archive
 * at `app.asar.unpacked`. This rewrites the path to point at it. In development
 * there is no `app.asar` in the path and the replace does nothing.
 */
const BRIDGE = path
    .join(ROOT, 'bin', 'cairn-mcp.js')
    .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

const HOSTS = {
    'claude-desktop': {
        label: 'Claude Desktop',
        configPath: () =>
            process.platform === 'win32'
                ? path.join(process.env.APPDATA || '', 'Claude', 'claude_desktop_config.json')
                : process.platform === 'darwin'
                  ? path.join(
                        os.homedir(),
                        'Library',
                        'Application Support',
                        'Claude',
                        'claude_desktop_config.json',
                    )
                  : path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json'),
        key: 'mcpServers',
    },
    'claude-code': {
        label: 'Claude Code',
        configPath: () => path.join(os.homedir(), '.claude.json'),
        key: 'mcpServers',
    },
    cursor: {
        label: 'Cursor',
        configPath: () => path.join(os.homedir(), '.cursor', 'mcp.json'),
        key: 'mcpServers',
    },
};

const SERVER_KEY = 'cairn';

function parseArgs(argv) {
    const out = { host: null, capabilities: ['read'], write: false, dryRun: false, url: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--host') out.host = argv[++i];
        else if (a === '--capabilities')
            out.capabilities = String(argv[++i] || '')
                .split(',')
                .filter(Boolean);
        else if (a === '--url') out.url = argv[++i];
        else if (a === '--write') out.write = true;
        else if (a === '--dry-run') out.dryRun = true;
        else if (a === '--print') out.write = false;
    }
    return out;
}

/**
 * The block a host needs, and the only thing `--print` emits.
 *
 * The token is generated once per run and written into BOTH the host config and
 * the register, so the two cannot disagree and the operator never copies it.
 * `--print` emits no token, because a token in a block that was never declared
 * would be a secret that authenticates nothing — the block is printed for a
 * person to paste, and the declaration step is where the pair is created.
 */
function serverBlock({ clientName, clientToken, url }) {
    return {
        command: process.execPath,
        args: [BRIDGE],
        env: {
            CAIRN_CLIENT_NAME: clientName,
            // ADR-0019 §7.2, written here so the operator never has to copy it.
            ...(clientToken ? { CAIRN_CLIENT_TOKEN: clientToken } : {}),
            ...(url ? { CAIRN_URL: url } : {}),
        },
    };
}

async function readJsonIfPresent(p) {
    try {
        return JSON.parse(await fs.readFile(p, 'utf8'));
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        // A host config that will not parse is NOT overwritten with a fresh one.
        // It is somebody's working configuration for other tools, and replacing
        // it because this program could not read it would destroy every other
        // integration in it.
        throw new Error(
            `${p} exists but could not be parsed (${e.message}). It was not modified. ` +
                `Fix or move it, or use --print and paste the block in by hand.`,
        );
    }
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));

    if (!opts.host || !HOSTS[opts.host]) {
        console.error(
            `Usage: cairn-integrate --host <${Object.keys(HOSTS).join('|')}> [--capabilities read,write,execute]\n` +
                `                       [--url http://127.0.0.1:3000] [--write | --dry-run]\n\n` +
                `Prints the configuration block by default and writes nothing.`,
        );
        process.exit(2);
    }

    const host = HOSTS[opts.host];
    const clientName = opts.host;
    // ADR-0019 §7.2. One value, used for the host config and the register in the
    // same run: generating it in two places is how they come to differ.
    const clientToken = opts.write || opts.dryRun ? crypto.randomBytes(32).toString('hex') : null;
    const block = serverBlock({ clientName, clientToken, url: opts.url });
    const configPath = host.configPath();

    if (!opts.write && !opts.dryRun) {
        console.log(
            `# Add this to ${host.label}'s config at:\n#   ${configPath}\n#\n` +
                `# Then declare what it may do, or it can call nothing:\n` +
                `#   node bin/cairn-integrate.js --host ${opts.host} --capabilities ${opts.capabilities.join(',')} --write\n`,
        );
        console.log(JSON.stringify({ [host.key]: { [SERVER_KEY]: block } }, null, 2));
        process.exit(0);
    }

    const existing = (await readJsonIfPresent(configPath)) ?? {};
    const merged = {
        ...existing,
        [host.key]: { ...(existing[host.key] ?? {}), [SERVER_KEY]: block },
    };

    const untouched = Object.keys(existing[host.key] ?? {}).filter((k) => k !== SERVER_KEY);

    if (opts.dryRun) {
        console.log(`# Would write ${configPath}`);
        if (untouched.length)
            console.log(`# Preserving ${untouched.length} other server(s): ${untouched.join(', ')}`);
        console.log(JSON.stringify(merged, null, 2));
        process.exit(0);
    }

    // Back up before writing, and name the path. An operator who does not know
    // where the backup went does not have one.
    if (existing && Object.keys(existing).length) {
        const backup = `${configPath}.cairn-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await fs.copyFile(configPath, backup);
        console.log(`Backed up existing config to:\n  ${backup}`);
    }

    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, JSON.stringify(merged, null, 2), 'utf8');
    console.log(`Wrote ${configPath}`);
    if (untouched.length)
        console.log(`Preserved ${untouched.length} other server(s): ${untouched.join(', ')}`);

    // The declaration, without which the host connects and can call nothing.
    const { declareInboundClient, INBOUND_CLIENTS_PATH } =
        await import('../src/gateway/mcp/inboundClients.js');
    const entry = await declareInboundClient({
        name: clientName,
        token: clientToken,
        capabilities: opts.capabilities,
        note: `Declared by cairn-integrate for ${host.label}.`,
    });

    console.log(
        `\nDeclared '${entry.name}' with ${entry.capabilities.length ? entry.capabilities.join(', ') : 'no capabilities'} ` +
            `in:\n  ${INBOUND_CLIENTS_PATH()}\n\n` +
            `That file is yours to edit. Capabilities are enforced IN ADDITION to your own — routing a ` +
            `tool through CAIRN can never let it do more than you can, only less.` +
            (entry.capabilities.includes('execute')
                ? `\n\nNote: you granted 'execute', and from v3 B5 that means exec:sandbox — NOT the host. ` +
                  `An agent arriving through the MCP gateway may not run commands on this machine ` +
                  `(ADR-0018 §3), so its execute_command calls are routed into a sandbox and every other ` +
                  `host-reaching tool is refused by name.\n\n` +
                  `THIS MAKES DOCKER OR WINDOWS SANDBOX A REQUIREMENT rather than a recommendation: with ` +
                  `neither available the call is refused, not run on the host. Run check_prerequisites — it ` +
                  `reads this file now and grades them accordingly.\n\n` +
                  `Every call still passes the governance gate, the consequence register and the autonomy ` +
                  `ladder, and is recorded — but consider whether this client needs execute at all.`
                : ''),
    );

    console.log(`\nRestart ${host.label} for it to pick up the change.`);
}

main().catch((e) => {
    console.error(`cairn-integrate: ${e.message}`);
    process.exit(1);
});
