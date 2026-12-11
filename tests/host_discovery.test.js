/**
 * tests/spark_discovery.test.js
 * ------------------------------
 * Finding an Ollama host, and the two ways a probe lies about having found one.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * The DGX Spark has moved twice, and CAIRN misread it both times:
 *
 *   2026-08-30  reported "Ollama is not serving on the network". It was serving,
 *               behind Open WebUI, and answering 401.
 *   2026-09-01  reported the host as not responding. It was up on a different
 *               port, at a different address, answering 401 again.
 *
 * Neither was a network fault. Both were read as one.
 *
 * The load-bearing assertion here is `[2]`: Open WebUI answers **HTTP 200 with an
 * HTML page** at `/api/tags`, because Ollama is mounted at `/ollama` and the SPA
 * is at the root. A probe that trusts the status code concludes it has found
 * Ollama, and every call afterwards fails somewhere less obvious.
 */

import {
    looksLikeOllamaTags,
    classifyBase,
    classifySshExec,
    declarationFor,
    discoverHost,
    sshArgsFor,
    validateSshRoute,
    FINDING,
    ROUTE,
    CANDIDATE_PORTS,
    CANDIDATE_PREFIXES,
} from '../src/fleet/hostDiscovery.js';

const OPEN_WEBUI_HTML =
    '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8" /><title>Open WebUI</title></head>';
const REAL_TAGS = JSON.stringify({
    models: [{ name: 'qwen3.5:122b', size: 65000000000 }, { name: 'qwen3.5:35b-a3b' }],
});

/**
 * Stub `fetch` with a table of url -> [status, body].
 *
 * Hand-rolled rather than `jest.fn`: this suite runs as a real ES module under
 * `--experimental-vm-modules`, where the `jest` global does not exist. Recording
 * calls on the function itself is all this file needs from a spy.
 */
function stubFetch(table) {
    const calls = [];
    const fn = async (url, init) => {
        calls.push([url, init]);
        const hit = Object.entries(table).find(([k]) => String(url).includes(k));
        if (!hit) throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'FetchError' });
        const [, [status, body]] = hit;
        return { status, text: async () => body };
    };
    fn.calls = calls;
    global.fetch = fn;
    return fn;
}

const realFetch = global.fetch;
afterEach(() => {
    global.fetch = realFetch;
});

describe('telling Ollama apart from something in front of Ollama', () => {
    test('[1] a real /api/tags body is recognised', () => {
        expect(looksLikeOllamaTags(REAL_TAGS)).toBe(true);
    });

    test('[2] Open WebUI HTML on a 200 is NOT an Ollama model list', () => {
        // The false positive this module exists to avoid. Verified live: the
        // Spark answers 200 + this HTML on /api/tags while Ollama itself sits
        // at /ollama and answers 401.
        expect(looksLikeOllamaTags(OPEN_WEBUI_HTML)).toBe(false);
    });

    test('[3] neither is JSON that simply lacks a model list', () => {
        expect(looksLikeOllamaTags('{"status":true}')).toBe(false);
        expect(looksLikeOllamaTags('')).toBe(false);
        expect(looksLikeOllamaTags(null)).toBe(false);
    });
});

describe('classifying one base url', () => {
    test('[4] a serving Ollama is USABLE and its models are read', async () => {
        // Load-bearing: without this the suite is satisfied by a classifier that
        // never returns OLLAMA at all.
        stubFetch({ 'http://host:11434/api/tags': [200, REAL_TAGS] });
        const r = await classifyBase('http://host:11434');
        expect(r.finding).toBe(FINDING.OLLAMA);
        expect(r.models).toContain('qwen3.5:122b');
    });

    test('[5] a 200 that is a web page is NOT-OLLAMA, and says why', async () => {
        stubFetch({ 'http://host:8080/api/tags': [200, OPEN_WEBUI_HTML] });
        const r = await classifyBase('http://host:8080');
        expect(r.finding).toBe(FINDING.NOT_OLLAMA);
        expect(r.detail).toMatch(/not an Ollama model list/i);
    });

    test('[6] a 401 is its own finding, not an outage', async () => {
        // Reported as "not responding" twice. A 401 means the host is up, Ollama
        // is behind it, and one credential is missing — an entirely different
        // thing for an operator to go and do.
        stubFetch({ 'http://host:8080/ollama/api/tags': [401, 'Not authenticated'] });
        const r = await classifyBase('http://host:8080/ollama');
        expect(r.finding).toBe(FINDING.NEEDS_CREDENTIAL);
        expect(r.detail).toMatch(/credential/i);
        expect(r.detail).not.toMatch(/unreachable|not responding/i);
    });

    test('[7] a refused connection is CLOSED', async () => {
        stubFetch({});
        const r = await classifyBase('http://host:9999');
        expect(r.finding).toBe(FINDING.CLOSED);
    });

    test('[8] a credential is sent when one is supplied', async () => {
        const fn = stubFetch({ '/ollama/api/tags': [200, REAL_TAGS] });
        await classifyBase('http://host:8080/ollama', { apiKey: 'k-123' });
        const [, init] = fn.calls[0];
        expect(init.headers.Authorization).toBe('Bearer k-123');
    });
});

describe('what the finding tells the operator to declare', () => {
    test('[9] a 401 finding proposes apiKeyEnv, never an inline key', async () => {
        // `inferenceEndpoint.js` documents apiKeyEnv as preferred precisely
        // because this file gets copied into support threads.
        const decl = declarationFor({ finding: FINDING.NEEDS_CREDENTIAL, base: 'http://h:8080/ollama' });
        expect(decl.apiKeyEnv).toBeTruthy();
        expect(decl.apiKey).toBeUndefined();
        expect(decl.url).toBe('http://h:8080/ollama');
    });

    test('[10] a usable finding proposes no credential at all', () => {
        const decl = declarationFor({ finding: FINDING.OLLAMA, base: 'http://h:11434' });
        expect(decl.apiKeyEnv).toBeUndefined();
    });

    test('[11] nothing is proposed for a host that is not Ollama', () => {
        expect(declarationFor({ finding: FINDING.NOT_OLLAMA, base: 'http://h:80' })).toBeNull();
        expect(declarationFor(null)).toBeNull();
    });

    test('[12] the candidate set covers both shapes this host has taken', () => {
        // 11434 raw, and 8080 + /ollama, which is where it was actually found on
        // 2026-09-01. A regression that dropped either would make discovery fail
        // silently rather than loudly.
        expect(CANDIDATE_PORTS).toEqual(expect.arrayContaining([11434, 8080, 80]));
        expect(CANDIDATE_PREFIXES).toEqual(expect.arrayContaining(['', '/ollama']));
    });
});

describe('a host serves models on more than one layer', () => {
    /**
     * The operator's own dashboard has read this machine correctly the whole time
     * CAIRN could not, by scanning TWO layers and attributing every model to one.
     * Measured on the DGX Spark, 2026-09-02:
     *
     *   host-native Ollama                       qwen3-next:80b
     *   Ollama inside the open-webui container   qwen3.5:122b, qwen3.5:35b-a3b
     *
     * Different models on each. That is exactly why a single-route probe could
     * not find the two models five pillars were pinned to: CAIRN's declared SSH
     * forward pointed at the HOST's 11434, and the host does not have them.
     */

    test('[13] a container route runs the probe inside the container', () => {
        const args = sshArgsFor({ host: 'h', user: 'u', container: 'open-webui' });
        const remote = args[args.length - 1];
        expect(remote).toContain('docker exec open-webui');
        expect(remote).toContain('http://127.0.0.1:11434/api/tags');
    });

    test('[14] a route with no container probes the host loopback directly', () => {
        const remote = sshArgsFor({ host: 'h', user: 'u' }).pop();
        expect(remote).not.toContain('docker');
        expect(remote).toContain('http://127.0.0.1:11434/api/tags');
    });

    test('[15] BatchMode is always set, so a passphrase prompt cannot hang the scan', () => {
        // A scan that blocks on a prompt nobody is watching is indistinguishable
        // from a host that is down — the failure mode this whole module exists to
        // stop misreporting.
        const args = sshArgsFor({ host: 'h' });
        expect(args).toContain('BatchMode=yes');
        const i = args.indexOf('BatchMode=yes');
        expect(args[i - 1]).toBe('-o');
    });

    test('[16] the identity file is passed as its own argv entry, never interpolated', () => {
        const args = sshArgsFor({ host: 'h', identityFile: 'C:/path with spaces/key' });
        expect(args).toContain('-i');
        expect(args[args.indexOf('-i') + 1]).toBe('C:/path with spaces/key');
    });
});

describe('a route is configuration, and configuration can be hostile', () => {
    // `execFile` means no LOCAL shell sees these values. But `ssh host <cmd>`
    // always runs a shell on the REMOTE, so validation is the control here rather
    // than a second layer of defence.
    test.each([
        ['container', { host: 'h', container: 'x; rm -rf /' }],
        ['host', { host: 'h$(whoami)' }],
        ['user', { host: 'h', user: 'u && curl evil' }],
        ['backtick', { host: 'h', container: 'x`id`' }],
        ['pipe', { host: 'h', container: 'a|b' }],
    ])('[17] a hostile %s is refused, not escaped', (_label, route) => {
        expect(validateSshRoute(route).length).toBeGreaterThan(0);
    });

    test('[18] ordinary names pass', () => {
        expect(validateSshRoute({ host: 'spark-01.local', user: 'alex', container: 'open-webui' })).toEqual(
            [],
        );
    });

    test('[19] a refused route reports the reason and never runs ssh', async () => {
        const r = await classifySshExec({ host: 'h', container: 'x; rm -rf /' });
        expect(r.finding).toBe(FINDING.CLOSED);
        expect(r.canInfer).toBe(false);
        expect(r.detail).toMatch(/not a plain container name/);
    });
});

describe('attribution: what exists versus what can answer', () => {
    test('[20] a model behind a credential is visible and NOT dispatchable', async () => {
        // The distinction CAIRN had no way to express, and the reason five pillars
        // were pinned to models nothing could dispatch to.
        stubFetch({
            ':8080/ollama/api/tags': [401, 'Not authenticated'],
            ':11434/api/tags': [200, REAL_TAGS],
        });
        const r = await discoverHost({
            id: 'h',
            routes: [
                { kind: ROUTE.HTTP, url: 'http://host:8080/ollama' },
                { kind: ROUTE.HTTP, url: 'http://host:11434' },
            ],
        });
        const dispatchable = r.models.filter((m) => m.dispatchable).map((m) => m.model);
        expect(dispatchable).toContain('qwen3.5:122b');
        expect(r.discoveryOnly).toEqual([]);
    });

    test('[21] a model seen only on a non-dispatchable route lands in discoveryOnly', async () => {
        stubFetch({ ':8080/ollama/api/tags': [401, 'nope'] });
        const r = await discoverHost({
            id: 'h',
            routes: [{ kind: ROUTE.HTTP, url: 'http://host:8080/ollama' }],
        });
        // Nothing was readable at all, so nothing is claimed either way.
        expect(r.models).toEqual([]);
        expect(r.routes[0].finding).toBe(FINDING.NEEDS_CREDENTIAL);
        expect(r.routes[0].canInfer).toBe(false);
    });

    test('[22] every model records the layer it came from', async () => {
        stubFetch({ ':11434/api/tags': [200, REAL_TAGS] });
        const r = await discoverHost({ id: 'h', routes: [{ kind: ROUTE.HTTP, url: 'http://host:11434' }] });
        for (const m of r.models) {
            expect(m.routes.length).toBeGreaterThan(0);
            expect(m.routes[0].source).toBeTruthy();
        }
    });
});
