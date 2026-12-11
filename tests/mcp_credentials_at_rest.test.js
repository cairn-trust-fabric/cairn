/**
 * tests/mcp_credentials_at_rest.test.js
 *
 * An MCP server's credentials are encrypted at rest, shown to nobody, and handed
 * only to that server's process (2.10.18, docs/PLAN-2026-10-09.md R2.1).
 *
 * ── WHAT WAS TRUE UP TO 2.10.17 ─────────────────────────────────────────────
 * `vault/mcp_servers.json` held each server's tokens as plain JSON;
 * `GET /api/settings/mcp` returned them verbatim; `POST` saved the server's env
 * merged with CAIRN's ENTIRE process environment; and every server was spawned
 * with that whole environment. Infostealers now collect MCP config files by
 * name. The settings screen meanwhile carried a "vault-encrypted" badge.
 *
 * Against a real vault on disk and the real secret store (DPAPI on Windows),
 * because the claim is about what lands in a FILE.
 */

import fs from 'fs/promises';
import path from 'path';
import os from 'os';

const TOKEN = 'ghp_atRestCanary9f8e7d6c5b4a39281706';
const OTHER = 'sk-processEnvCanary-0a1b2c3d4e5f6a7b8c9d';

let vault;
let mcp;
let store;

beforeAll(async () => {
    vault = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-mcp-creds-'));
    process.env.CAIRN_VAULT_DIR = vault;
    mcp = await import('../src/gateway/mcp/mcpConfig.js');
    store = await import('../src/security/secretStore.js');
}, 30000);

afterAll(async () => {
    if (vault) await fs.rm(vault, { recursive: true, force: true }).catch(() => {});
});

/** Source with comment lines dropped: the comments quote the defect by name. */
function codeOnly(src) {
    return src
        .split(/\r?\n/)
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join('\n');
}

async function fileText() {
    return fs.readFile(path.join(vault, 'mcp_servers.json'), 'utf8');
}

async function writeFile(config) {
    await fs.writeFile(path.join(vault, 'mcp_servers.json'), JSON.stringify(config, null, 2), 'utf8');
}

describe('saving a server puts its token in the encrypted store, not the file', () => {
    test('the file holds a reference and not the value', async () => {
        await mcp.saveMcpServer('github', {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_PERSONAL_ACCESS_TOKEN: TOKEN },
        });
        const text = await fileText();
        expect(text).not.toContain(TOKEN);
        expect(JSON.parse(text).mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN).toEqual({
            secretRef: 'mcp:github:GITHUB_PERSONAL_ACCESS_TOKEN',
        });
        expect(await store.getSecret('mcp:github:GITHUB_PERSONAL_ACCESS_TOKEN')).toBe(TOKEN);
    }, 30000);

    test("nothing from CAIRN's own environment is written with it", async () => {
        // The 2.10.17 route saved { ...process.env, ...env }.
        process.env.CAIRN_TEST_PROCESS_SECRET = OTHER;
        await mcp.saveMcpServer('second', { command: 'npx', args: ['x'], env: { ONE: 'value-one-long' } });
        const text = await fileText();
        expect(text).not.toContain(OTHER);
        expect(Object.keys(JSON.parse(text).mcpServers.second.env)).toEqual(['ONE']);
        delete process.env.CAIRN_TEST_PROCESS_SECRET;
    }, 30000);
});

describe('what the settings API may show', () => {
    test('names and set / not set, never a value or a reference', async () => {
        const shown = await mcp.describeMcpServers();
        const text = JSON.stringify(shown);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain('secretRef');
        expect(shown.github.env).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: 'set' });
        expect(shown.github.command).toBe('npx');
    }, 30000);

    test('a placeholder is reported as not set', async () => {
        const config = JSON.parse(await fileText());
        config.mcpServers.placeholder = { command: 'npx', args: [], env: { API_TOKEN: 'YOUR_TOKEN_HERE' } };
        await writeFile(config);
        expect((await mcp.describeMcpServers()).placeholder.env).toEqual({ API_TOKEN: 'not set' });
    }, 30000);

    test('the routes go through this module, and none of them merges process.env', async () => {
        const src = codeOnly(await fs.readFile(path.resolve('src/api/server.js'), 'utf8'));
        const region = src.slice(
            src.indexOf("app.get('/api/settings/mcp'"),
            src.indexOf("app.get('/api/daemons'"),
        );
        expect(region.length).toBeGreaterThan(500);
        expect(region.length).toBeLessThan(10000);
        expect(region).toContain('describeMcpServers()');
        expect(region).toContain('saveMcpServer(');
        expect(region).toContain('setMcpServerSecret(');
        expect(region).not.toMatch(/\.\.\.process\.env/);
        expect(region).not.toMatch(/fs\.writeFile\(/);
    });
});

describe('the server process receives its own token, and nothing else of CAIRN', () => {
    test('a reference is resolved into that child environment', async () => {
        const { config } = await mcp.loadMcpConfig();
        const { env, missing } = await mcp.resolveServerEnv('github', config.mcpServers.github.env, {
            PATH: '/usr/bin',
            GEMINI_API_KEY: OTHER,
        });
        expect(missing).toEqual([]);
        expect(env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe(TOKEN);
        expect(env.PATH).toBe('/usr/bin');
        expect(Object.values(env)).not.toContain(OTHER);
    }, 30000);

    test('the MCP client spawns with the resolved environment, not process.env', async () => {
        const src = codeOnly(await fs.readFile(path.resolve('src/gateway/mcp/mcpServerClient.js'), 'utf8'));
        expect(src).toContain('resolveServerEnv(serverName, serverConfig.env)');
        expect(src).toContain('env: serverEnv');
        expect(src).not.toMatch(/\.\.\.process\.env/);
    });

    test('a secret that cannot be read is left out and named, not sent empty', async () => {
        const { env, missing } = await mcp.resolveServerEnv(
            'ghost',
            { GONE: { secretRef: 'mcp:ghost:GONE' } },
            { PATH: '/usr/bin' },
        );
        expect(missing).toEqual(['GONE']);
        expect('GONE' in env).toBe(false);
    }, 30000);
});

describe('a plaintext file is migrated on first read', () => {
    test('the token moves into the store, a copied machine variable is dropped, and it is reported', async () => {
        await writeFile({
            mcpServers: {
                legacy: {
                    command: 'npx',
                    args: [],
                    // The shape 2.10.17 wrote: the operator's token beside a copy of PATH.
                    env: { LEGACY_TOKEN: TOKEN, PATH: process.env.PATH },
                },
            },
        });
        const { migration } = await mcp.loadMcpConfig();
        expect(migration.written).toBe(true);
        expect(migration.moved).toEqual(['legacy:LEGACY_TOKEN']);
        expect(migration.dropped).toEqual(['legacy:PATH']);

        const text = await fileText();
        expect(text).not.toContain(TOKEN);
        expect(JSON.parse(text).mcpServers.legacy.env).toEqual({
            LEGACY_TOKEN: { secretRef: 'mcp:legacy:LEGACY_TOKEN' },
        });
        expect(await store.getSecret('mcp:legacy:LEGACY_TOKEN')).toBe(TOKEN);
    }, 30000);

    test('a second read finds nothing to migrate, so it is reported once', async () => {
        expect((await mcp.loadMcpConfig()).migration).toBeNull();
    }, 30000);
});

describe('deleting a server deletes its secrets', () => {
    test('the store no longer holds the token', async () => {
        expect(await mcp.deleteMcpServer('legacy')).toBe(true);
        expect(await store.getSecret('mcp:legacy:LEGACY_TOKEN')).toBeNull();
        expect(JSON.parse(await fileText()).mcpServers.legacy).toBeUndefined();
    }, 30000);
});

// LAST, because it breaks the store for the rest of the file.
describe('a failed migration leaves the file exactly as it was', () => {
    test('the store cannot be written, so the plaintext file is not rewritten', async () => {
        const plaintext = {
            mcpServers: { stuck: { command: 'npx', args: [], env: { STUCK_TOKEN: TOKEN } } },
        };
        await writeFile(plaintext);
        const before = await fileText();

        // Make the encrypted store unwritable: a directory where its file goes.
        const storePath = path.join(vault, 'secrets.enc.json');
        await fs.rm(storePath, { force: true });
        await fs.mkdir(storePath);
        try {
            const { migration } = await mcp.loadMcpConfig();
            expect(migration.written).toBe(false);
            expect(migration.failed.map((f) => f.variable)).toEqual(['stuck:STUCK_TOKEN']);
            expect(await fileText()).toBe(before);
        } finally {
            await fs.rm(storePath, { recursive: true, force: true });
        }
    }, 30000);
});
