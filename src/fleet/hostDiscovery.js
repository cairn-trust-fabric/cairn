/**
 * src/fleet/hostDiscovery.js
 * ---------------------------
 * Find the Ollama instances a host is serving, by whichever route reaches them.
 *
 * ── A HOST CAN SERVE MODELS ON MORE THAN ONE LAYER, AND THIS ONE DOES ──────
 *
 * The insight is the operator's, from a dashboard of theirs that has been reading
 * the same machine correctly the whole time CAIRN could not. It scans TWO layers
 * and attributes every model to the one it came from. Measured on the DGX Spark,
 * 2026-09-02:
 *
 *   host-native Ollama                    qwen3-next:80b
 *   Ollama inside the open-webui container  qwen3.5:122b, qwen3.5:35b-a3b
 *
 * **Different models on each.** That is not a curiosity; it is the whole reason
 * CAIRN could not find the two models five of its pillars were pinned to. Its
 * declared endpoint was an SSH forward to the HOST's 11434, and the host does not
 * have them. Even with that tunnel up, `qwen3.5:122b` would never have appeared.
 *
 * A single-route probe cannot express this. So a host is described by a LIST of
 * routes, each probed independently, and every model records which route found it.
 *
 * ── WHAT GENERALISES, AND WHAT DOES NOT ────────────────────────────
 *
 * The MULTI-LAYER SCAN generalises, and is adopted here. Any host may stack an
 * inference server behind a proxy, a container, or both.
 *
 * The specific transport does NOT generalise and is not assumed. SSH with a key,
 * `docker`, and a container called `open-webui` are facts about one machine. They
 * are therefore DECLARED per route rather than probed for or hardcoded — a route
 * naming no container runs on the host, and a host with no SSH route is simply
 * probed over HTTP.
 *
 * ── DISCOVERY IS NOT DISPATCH ──────────────────────────────────
 *
 * Every route can SEE models. Only an `http` route can currently CARRY inference,
 * because the fleet dispatches with `fetch` to `/api/chat` and streams the reply.
 * Each result therefore reports `canInfer`, and an ssh-exec route says plainly
 * that it is discovery-only rather than being quietly counted as usable capacity.
 *
 * Making exec a dispatch path is a real decision, not an extension: ADR-0019
 * warns that a second authorisation path becomes the one everybody takes, and a
 * shell command assembled from configuration is exactly that shape. It is left
 * for an ADR rather than added here.
 *
 * ── THE TWO WAYS AN HTTP PROBE LIES ─────────────────────────────
 *
 * Open WebUI serves its own single-page app at `/` and mounts Ollama at
 * `/ollama`, so `GET /api/tags` returns **HTTP 200 and a page of HTML**. A probe
 * that trusts the status code concludes it has found Ollama and every later call
 * fails somewhere less obvious. Classification requires the SHAPE of the body.
 *
 * And a 401 means the host is up, Ollama is behind it, and one credential is
 * missing. Reported as its own outcome, because calling that "unreachable" is
 * what sent the operator to inspect a working network twice.
 *
 * Nothing here writes configuration or handles a credential beyond passing one
 * that was already declared.
 */

import dns from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Ports seen serving either raw Ollama or a proxy in front of it. */
export const CANDIDATE_PORTS = [11434, 8080, 80, 3000, 8000, 11435];

/**
 * Base paths to try under each port.
 *
 * `''` is raw Ollama. `/ollama` is Open WebUI's proxy mount, which is where this
 * particular host has kept it on every occasion it has been found.
 */
export const CANDIDATE_PREFIXES = ['', '/ollama'];

export const FINDING = {
    /** Ollama answered with a real model list. Usable now. */
    OLLAMA: 'ollama',
    /** Ollama is there and wants a credential. Usable once one is declared. */
    NEEDS_CREDENTIAL: 'needs-credential',
    /** Something HTTP answered, but it is not Ollama. */
    NOT_OLLAMA: 'not-ollama',
    /** Nothing answered. */
    CLOSED: 'closed',
};

/**
 * Does this body look like Ollama's `/api/tags`, rather than a page that merely
 * returned 200?
 *
 * Exported because it is the whole difference between "found it" and the false
 * positive described in the header, and a rule that important should be readable
 * and testable on its own.
 */
export function looksLikeOllamaTags(bodyText) {
    if (typeof bodyText !== 'string' || !bodyText.trim().startsWith('{')) return false;
    try {
        const j = JSON.parse(bodyText);
        return Array.isArray(j.models);
    } catch {
        return false;
    }
}

/** One HTTP probe, with its own timeout. Never throws. */
async function probe(url, { timeoutMs = 2500, headers = {} } = {}) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: ac.signal, headers, redirect: 'manual' });
        const text = await res.text().catch(() => '');
        return { ok: true, status: res.status, body: text.slice(0, 4000) };
    } catch (e) {
        return { ok: false, status: 0, body: '', error: e.name === 'AbortError' ? 'timed out' : e.message };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Classify one base URL.
 *
 * @param {string} base   e.g. `http://spark-01.local:8080/ollama`
 */
export async function classifyBase(base, { apiKey = null, timeoutMs = 2500 } = {}) {
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const r = await probe(`${base.replace(/\/+$/, '')}/api/tags`, { timeoutMs, headers });

    if (!r.ok) return { base, finding: FINDING.CLOSED, detail: r.error || 'no answer' };

    if (r.status === 401 || r.status === 403) {
        return {
            base,
            finding: FINDING.NEEDS_CREDENTIAL,
            status: r.status,
            detail:
                `HTTP ${r.status}. The host is there and Ollama is behind it — the only missing thing is a ` +
                `credential. This is a better answer than a timeout.`,
        };
    }

    if (r.status >= 200 && r.status < 300 && looksLikeOllamaTags(r.body)) {
        let models = [];
        try {
            models = (JSON.parse(r.body).models || []).map((m) => m.name).filter(Boolean);
        } catch {
            /* looksLikeOllamaTags already parsed it; a second failure is not worth a throw */
        }
        return {
            base,
            finding: FINDING.OLLAMA,
            status: r.status,
            models,
            detail: `${models.length} model(s)`,
        };
    }

    return {
        base,
        finding: FINDING.NOT_OLLAMA,
        status: r.status,
        detail:
            r.status >= 200 && r.status < 300
                ? `HTTP ${r.status}, but the body is not an Ollama model list — this is a web page, not an API.`
                : `HTTP ${r.status}.`,
    };
}

/** Resolve a hostname to addresses, or return null. Never throws. */
export async function resolveHost(hostname) {
    try {
        const addrs = await dns.lookup(hostname, { all: true });
        return addrs.map((a) => a.address);
    } catch {
        return null;
    }
}

export const ROUTE = {
    /** Plain HTTP to a URL. The only route that can currently carry inference. */
    HTTP: 'http',
    /** A command run over SSH, optionally inside a named container. Discovery only. */
    SSH_EXEC: 'ssh-exec',
};

/**
 * Shell-safe identifiers.
 *
 * ── WHY THIS IS VALIDATED AND NOT MERELY QUOTED ─────────────────────────────
 *
 * A route is read from `vault/inferenceEndpoints.json`, and its host, user and
 * container name are assembled into an argument list handed to `ssh`. Every
 * argument goes through `execFile` — an argv array, never a shell string — so
 * nothing here is interpreted by a LOCAL shell.
 *
 * That protects this side only. The remote side still runs a shell, because
 * `ssh host <cmd>` always does, so a container name containing `; rm -rf` would
 * execute there. Validation is therefore not belt-and-braces: it is the control.
 * Anything that is not a plain name is refused with a reason rather than escaped
 * and hoped for.
 */
const SAFE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

export function validateSshRoute(route) {
    const problems = [];
    if (!SAFE_NAME.test(String(route?.host || ''))) {
        problems.push(`host "${route?.host}" is not a plain hostname`);
    }
    if (route?.user !== undefined && !SAFE_NAME.test(String(route.user))) {
        problems.push(`user "${route.user}" is not a plain user name`);
    }
    if (route?.container !== undefined && !SAFE_NAME.test(String(route.container))) {
        problems.push(`container "${route.container}" is not a plain container name`);
    }
    return problems;
}

/**
 * The argv for one ssh-exec probe. Pure, so the command a route produces can be
 * read in a test rather than only in a process list.
 *
 * `BatchMode=yes` is load-bearing: without it a host wanting a passphrase blocks
 * on a prompt nobody is watching, and a scan that hangs is indistinguishable from
 * a host that is down.
 */
export function sshArgsFor(route, { path = '/api/tags', port = 11434, timeoutSec = 8 } = {}) {
    const target = route.user ? `${route.user}@${route.host}` : route.host;
    const inner = `curl -s -m ${timeoutSec} http://127.0.0.1:${port}${path}`;
    const remote = route.container ? `docker exec ${route.container} ${inner}` : inner;
    const args = [
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        `ConnectTimeout=${timeoutSec}`,
    ];
    if (route.identityFile) args.push('-i', route.identityFile);
    if (route.port) args.push('-p', String(route.port));
    args.push(target, remote);
    return args;
}

/**
 * Probe one ssh-exec route.
 *
 * This is the operator's own method, generalised: reach the inference server on
 * the REMOTE host's loopback, where it is actually listening, instead of
 * requiring it to be published to a network it was never bound to.
 *
 * On the machine this was built against, the container's Ollama binds
 * container-localhost only — confirmed by `curl` to the bridge address returning
 * rc=7 with `OLLAMA_HOST` unset — so this is the ONLY route that reaches those
 * models without an Open WebUI credential.
 */
export async function classifySshExec(route, { timeoutSec = 8, port = 11434 } = {}) {
    const label = `ssh://${route.user ? route.user + '@' : ''}${route.host}${
        route.container ? ` (${route.container})` : ''
    }`;
    const invalid = validateSshRoute(route);
    if (invalid.length) {
        return {
            base: label,
            kind: ROUTE.SSH_EXEC,
            finding: FINDING.CLOSED,
            canInfer: false,
            detail: invalid.join('; '),
        };
    }

    try {
        const { stdout } = await run('ssh', sshArgsFor(route, { port, timeoutSec }), {
            timeout: (timeoutSec + 4) * 1000,
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
        });
        if (!looksLikeOllamaTags(stdout)) {
            return {
                base: label,
                kind: ROUTE.SSH_EXEC,
                finding: FINDING.NOT_OLLAMA,
                canInfer: false,
                detail: route.container
                    ? `SSH succeeded but "${route.container}" returned no Ollama model list. Is that the right container?`
                    : 'SSH succeeded but nothing answered on the remote loopback.',
            };
        }
        const models = (JSON.parse(stdout).models || []).map((m) => m.name).filter(Boolean);
        return {
            base: label,
            kind: ROUTE.SSH_EXEC,
            finding: FINDING.OLLAMA,
            // Discovery only — see the header. Counting this as usable capacity
            // would let the fleet assign a pillar to a model it cannot dispatch to,
            // which is the exact defect that started this work.
            canInfer: false,
            models,
            source: route.container ? `container:${route.container}` : 'host',
            detail: `${models.length} model(s) — discovery only, because the fleet dispatches over HTTP.`,
        };
    } catch (e) {
        const err = String(e.stderr || e.message || '');
        return {
            base: label,
            kind: ROUTE.SSH_EXEC,
            finding: FINDING.CLOSED,
            canInfer: false,
            detail: /Permission denied|publickey/i.test(err)
                ? 'SSH refused the key. The host is there; the credential is not accepted.'
                : err.trim().slice(0, 200) || 'ssh failed',
        };
    }
}

/**
 * Probe every route a host declares, and attribute each model to the route that
 * found it.
 *
 * The attribution is the point. A model seen only on a route that cannot carry
 * inference is listed in `discoveryOnly`, so the fleet can tell "this exists" from
 * "this can answer" — two facts CAIRN had no way to separate, which is how five
 * pillars came to be pinned to models nothing could dispatch to.
 *
 * @param {{id?:string, label?:string, routes:object[]}} decl
 */
export async function discoverHost(decl, { apiKey = null, timeoutMs = 2500 } = {}) {
    const routes = Array.isArray(decl?.routes) ? decl.routes : [];
    const results = await Promise.all(
        routes.map((r) =>
            r.kind === ROUTE.SSH_EXEC
                ? classifySshExec(r, { timeoutSec: Math.ceil(timeoutMs / 1000) + 5 })
                : classifyBase(r.url, { apiKey: r.apiKey || apiKey, timeoutMs }).then((x) => ({
                      ...x,
                      kind: ROUTE.HTTP,
                      canInfer: x.finding === FINDING.OLLAMA,
                      source: 'http',
                  })),
        ),
    );

    const byModel = new Map();
    for (const r of results) {
        for (const m of r.models || []) {
            if (!byModel.has(m)) byModel.set(m, { model: m, routes: [], dispatchable: false });
            const e = byModel.get(m);
            e.routes.push({ via: r.base, source: r.source, canInfer: Boolean(r.canInfer) });
            if (r.canInfer) e.dispatchable = true;
        }
    }

    const models = [...byModel.values()];
    return {
        id: decl?.id || null,
        label: decl?.label || null,
        routes: results,
        models,
        discoveryOnly: models.filter((m) => !m.dispatchable).map((m) => m.model),
    };
}

/**
 * The endpoint declaration a finding implies.
 *
 * Returns the object an operator would paste into `vault/inferenceEndpoints.json`
 * — including, where a credential is required, the `apiKeyEnv` form rather than an
 * inline key, because that is the shape `inferenceEndpoint.js` documents as
 * preferred and it keeps the secret out of a file that gets copied into support
 * threads.
 *
 * `boundary` is deliberately NOT guessed. ADR-0022 makes the boundary an operator
 * declaration about where data may travel, and a probe cannot establish that.
 */
export function declarationFor(
    finding,
    { id = 'dgx-spark', label = 'DGX Spark', envName = 'SPARK_API_KEY' } = {},
) {
    if (finding?.finding !== FINDING.OLLAMA && finding?.finding !== FINDING.NEEDS_CREDENTIAL) return null;
    const decl = {
        id,
        url: finding.base,
        boundary: 'lan',
        label,
    };
    if (finding.finding === FINDING.NEEDS_CREDENTIAL) decl.apiKeyEnv = envName;
    return decl;
}
