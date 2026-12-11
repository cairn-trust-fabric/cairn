/**
 * tests/endpoint_credential.test.js
 * ----------------------------------
 * An inference endpoint can require a credential, and the credential does not leak.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * The DGX Spark runs Ollama behind Open WebUI. On 2026-08-30 every path on it —
 * `/ollama/api/tags`, `/api/version`, `/health` — answered HTTP 401. CAIRN reported
 * the host as "not responding" across two sittings while it was answering perfectly
 * well: `loadInferenceEndpoints` accepted `id`, `url`, `boundary` and `label` and
 * nothing else, and every fetch in the fleet went out with no headers at all. There
 * was no way to say "this host wants a key".
 *
 * ── AND WHY HALF OF IT IS ABOUT LEAKING ─────────────────────────────────────
 * Endpoints are stringified all over this codebase: log lines, the fleet API
 * response, decision records, the settings panel. A plain `apiKey` property would
 * ride along with every one of them, and the first place an operator would find
 * their Spark key is their own audit log. The value is therefore non-enumerable,
 * and these tests assert that through the four operations that would otherwise
 * carry it out of the process.
 */

import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

const KEY = 'sk-spark-do-not-leak-abc123';
let dir;

/** A vault with one authenticating endpoint declared. */
function writeRegistry(entry) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-endpoint-'));
    fs.writeFileSync(
        path.join(dir, 'inferenceEndpoints.json'),
        JSON.stringify({ endpoints: [entry], default: 'local', pillars: {} }),
        'utf8',
    );
    process.env.CAIRN_VAULT_DIR = dir;
}

const SPARK = {
    id: 'dgx-spark',
    // Open WebUI serves Ollama under a PATH, not on 11434.
    url: 'http://192.168.68.115/ollama',
    boundary: 'lan',
    label: 'DGX Spark (lab)',
};

let mod;
async function load(entry, env = {}) {
    writeRegistry(entry);
    Object.assign(process.env, env);
    jest.resetModules();
    mod = await import('../src/fleet/inferenceEndpoint.js');
    mod.clearInferenceEndpointCache();
    return mod.loadInferenceEndpoints({ force: true });
}

afterEach(() => {
    delete process.env.SPARK_API_KEY;
    delete process.env.CAIRN_VAULT_DIR;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Declaring a credential', () => {
    test('apiKeyEnv resolves from the environment', async () => {
        const reg = await load({ ...SPARK, apiKeyEnv: 'SPARK_API_KEY' }, { SPARK_API_KEY: KEY });
        const ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
        expect(ep.requiresAuth).toBe(true);
        expect(ep.apiKeySource).toBe('env:SPARK_API_KEY');
        expect(mod.authHeadersFor(ep)).toEqual({ Authorization: `Bearer ${KEY}` });
    });

    test('an inline apiKey works, because refusing it drives worse workarounds', async () => {
        const reg = await load({ ...SPARK, apiKey: KEY });
        const ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
        expect(ep.apiKeySource).toBe('inline');
        expect(mod.authHeadersFor(ep)).toEqual({ Authorization: `Bearer ${KEY}` });
    });

    test('an endpoint with no credential sends no headers, exactly as before', async () => {
        const reg = await load(SPARK);
        const ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
        expect(ep.requiresAuth).toBe(false);
        expect(mod.authHeadersFor(ep)).toEqual({});
    });

    test('apiKeyEnv naming an UNSET variable is rejected loudly, not ignored', async () => {
        // Someone intended authentication and the deployment did not supply it. A
        // silent absence turns into a 401 that looks like a network fault, which is
        // this project's standing complaint about launch failures being reported as
        // fleet failures.
        const reg = await load({ ...SPARK, apiKeyEnv: 'SPARK_API_KEY' }, {});
        const ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
        expect(ep.requiresAuth).toBe(false);
        expect(reg.rejected.join(' ')).toMatch(/SPARK_API_KEY/);
        expect(reg.rejected.join(' ')).toMatch(/empty or unset/i);
    });
});

describe('The credential does not leak', () => {
    let ep;
    beforeEach(async () => {
        const reg = await load({ ...SPARK, apiKeyEnv: 'SPARK_API_KEY' }, { SPARK_API_KEY: KEY });
        ep = reg.endpoints.find((e) => e.id === 'dgx-spark');
    });

    test('JSON.stringify of the endpoint does not contain it', () => {
        // The one that matters most: this is how endpoints reach log lines, the
        // /api/fleet response and decision records.
        expect(JSON.stringify(ep)).not.toContain(KEY);
    });

    test('JSON.stringify of the WHOLE registry does not contain it', () => {
        const reg = mod.loadInferenceEndpoints();
        expect(JSON.stringify(reg)).not.toContain(KEY);
    });

    test('Object.keys and spread do not carry it', () => {
        expect(Object.keys(ep)).not.toContain('apiKey');
        expect(JSON.stringify({ ...ep })).not.toContain(KEY);
    });

    test('but the code that needs it can still read it', () => {
        // Non-enumerable is not the same as absent. authHeadersFor is the one
        // caller, and it must still work.
        expect(ep.apiKey).toBe(KEY);
        expect(mod.authHeadersFor(ep).Authorization).toContain(KEY);
    });

    test('what IS published is where the key came from, which is what fixes a 401', () => {
        expect(JSON.stringify(ep)).toContain('env:SPARK_API_KEY');
    });
});

describe('authHeadersFor accepts a bare url, because the fetch sites have one', () => {
    test('a url belonging to a declared endpoint gets that endpoint’s header', async () => {
        await load({ ...SPARK, apiKeyEnv: 'SPARK_API_KEY' }, { SPARK_API_KEY: KEY });
        expect(mod.authHeadersFor('http://192.168.68.115/ollama')).toEqual({
            Authorization: `Bearer ${KEY}`,
        });
    });

    test('an unknown url gets nothing rather than someone else’s credential', async () => {
        await load({ ...SPARK, apiKeyEnv: 'SPARK_API_KEY' }, { SPARK_API_KEY: KEY });
        const headers = mod.authHeadersFor('http://198.51.100.7:11434');
        expect(headers.Authorization).toBeUndefined();
    });

    test('null and undefined are safe', async () => {
        await load(SPARK);
        expect(mod.authHeadersFor(null)).toEqual({});
        expect(mod.authHeadersFor(undefined)).toEqual({});
    });
});

describe('A URL with a path keeps its path', () => {
    test('verifyCandidate does not append :11434 to http://host/ollama', async () => {
        // Open WebUI serves Ollama under a path. Appending the default port would
        // produce http://host:11434/ollama — an address that exists nowhere, failing
        // in a way that looks exactly like the host being down.
        await load(SPARK);
        const seen = [];
        global.fetch = async (u) => {
            seen.push(String(u));
            return { ok: false, status: 401 };
        };
        const out = await mod.verifyCandidate('http://192.168.68.115/ollama');
        expect(seen[0]).toBe('http://192.168.68.115/ollama/api/tags');
        expect(out.requiresAuth).toBe(true);
        // A 401 is a different answer from "not an Ollama API", and saying so is
        // what stops the next operator hunting a network fault that is not there.
        expect(out.error).toMatch(/requires a credential/i);
    });

    test('a bare host still gains the default Ollama port', async () => {
        await load(SPARK);
        const seen = [];
        global.fetch = async (u) => {
            seen.push(String(u));
            return { ok: true, json: async () => ({ models: [] }) };
        };
        await mod.verifyCandidate('192.168.68.200');
        expect(seen[0]).toContain(':11434');
    });
});
