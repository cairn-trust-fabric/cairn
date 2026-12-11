/**
 * src/fleet/inferenceEndpoint.js
 * -------------------------------
 * WHERE does inference run?
 *
 * ADR-0022. Until 2026-08-24 the answer was a module-level constant —
 * `OLLAMA_URL` in `config/index.js`, read once at import and used at 27 direct
 * `fetch` sites — and CAIRN assumed the answer was "here" everywhere else.
 *
 * ── THE DEFECT THIS EXISTS TO CLOSE ─────────────────────────────────────────
 *
 * Pointing `OLLAMA_URL` at another machine already worked. What did not follow it
 * was the disclosure: `privacyPosture.js` derives its posture from whether a
 * CLOUD provider is configured and never consulted `OLLAMA_URL` at all. So with a
 * LAN accelerator configured, CAIRN still reported
 *
 *     "Every pillar — including conversation, governance, memory and code
 *      generation — runs on local models."
 *
 * while every token crossed the network. That is HANDOVER §56.13's *"zero
 * exfiltration to cloud endpoints"* defect in a new location, in the module
 * written to prevent exactly that class of over-claim. A capability moved and a
 * true sentence stopped being true.
 *
 * ── THE BOUNDARY VOCABULARY IS BORROWED, NOT INVENTED ───────────────────────
 *
 * `egressGate.js` already defines `BOUNDARY = { LOCAL, LAN, CLOUD }`, already
 * gives `lan` the same allow/deny sets as `local`, and already defaults an
 * undeclared endpoint to CLOUD because an unlabelled one silently inheriting
 * local-class policy would be an undetectable leak. ADR-0010 §2 and §8 settled
 * that LAN endpoints are treated as local.
 *
 * So this needs no new trust argument. It wires inference to one already made.
 *
 * ── A DECLARED BOUNDARY OUTRANKS AN INFERRED ONE ────────────────────────────
 *
 * An operator declaring `"boundary": "lan"` has made a statement about their
 * network. Inferring `lan` from an RFC1918 address is a guess that happens to be
 * usually right — 10.x is a private range whether or not the operator controls
 * the machine at the other end. Both are recorded, and which one applied travels
 * with the endpoint, because a guess and a declaration must not read alike.
 */

import fs from 'fs';
import path from 'path';
import { VAULT_DIR, OLLAMA_URL } from '../../config/index.js';
import { BOUNDARY } from '../trust/egressGate.js';
import { PILLARS, PINNED_LOCAL } from './pillarBacking.js';
import { parseTunnelSpec, ensureTunnel } from './sshTunnel.js';

const REGISTRY_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'inferenceEndpoints.json');

export const ENDPOINT_SOURCE = Object.freeze({
    /** Declared in vault/inferenceEndpoints.json by the operator. */
    DECLARED: 'declared',
    /** Synthesised from OLLAMA_URL, with the boundary inferred from the address. */
    ENVIRONMENT: 'environment',
    /** The built-in loopback default. Nobody configured anything. */
    BUILTIN: 'builtin',
});

/** The endpoint every installation has, and the only one CAIRN may assume. */
export const LOCAL_ENDPOINT_ID = 'local';

/**
 * Classify a URL when nobody declared a boundary.
 *
 * ── THIS IS A FALLBACK, NOT THE MECHANISM ───────────────────────────────────
 *
 * The operator DECLARING a boundary is the primary path and always wins. This
 * only runs for the `OLLAMA_URL`-with-no-registry case. It still has to be right,
 * for a reason found by testing rather than by reasoning: the first version sent
 * every container and orchestrator address to CLOUD, and because a cloud endpoint
 * over plain http is refused, **`http://ollama:11434` in a docker-compose
 * deployment would not have worked at all.** A classifier that is merely
 * conservative can still be wrong in a way that blocks a legitimate deployment.
 *
 * ── WHAT COUNTS AS A NETWORK THE OPERATOR CONTROLS ──────────────────────────
 *
 * A private address, a container or service name, or a namespace reserved by an
 * RFC for private use. Each form below is named rather than pattern-guessed, so
 * adding one is a decision:
 *
 *   no dots at all          a container name, a Compose service, a LAN hostname.
 *                           It cannot be a public DNS name — there is no TLD.
 *   *.local                 mDNS, RFC 6762. Also every Kubernetes cluster-internal
 *                           name, which ends `.svc.cluster.local`.
 *   *.internal, *.lan       convention and cloud-provider internal zones; neither
 *                           is a delegated ICANN TLD.
 *   *.home.arpa             RFC 8375, reserved for home networks.
 *   RFC1918 v4              10/8, 172.16/12, 192.168/16.
 *   169.254/16, fe80::/10   link-local.
 *   fc00::/7                IPv6 unique local, RFC 4193.
 *
 * ── AND ONE THAT DELIBERATELY IS NOT ────────────────────────────────────────
 *
 * **100.64.0.0/10 stays CLOUD.** It is carrier-grade NAT space, and overlay
 * networks such as Tailscale repurpose it — so an address in that range may be a
 * private mesh the operator controls, or may be their ISP. The two are
 * indistinguishable from the address alone, and guessing "private" would be the
 * one direction that silently widens what is permitted. An operator running an
 * overlay declares it, which takes ten seconds and is a statement rather than a
 * guess.
 */
export function inferBoundary(url) {
    let host;
    try {
        host = new URL(url).hostname;
    } catch {
        return BOUNDARY.CLOUD;
    }
    // `new URL()` keeps IPv6 literals in brackets. Strip them before matching.
    const h = host.replace(/^\[|\]$/g, '').toLowerCase();

    if (h === 'localhost' || h === '::1' || /^127\./.test(h)) return BOUNDARY.LOCAL;

    // IPv4 private and link-local.
    if (/^10\./.test(h)) return BOUNDARY.LAN;
    if (/^192\.168\./.test(h)) return BOUNDARY.LAN;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return BOUNDARY.LAN;
    if (/^169\.254\./.test(h)) return BOUNDARY.LAN;

    // IPv6 unique-local (fc00::/7 — fc or fd) and link-local (fe80::/10).
    if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return BOUNDARY.LAN;
    if (/^fe[89ab][0-9a-f]:/.test(h)) return BOUNDARY.LAN;

    // Anything that still looks like a bare IPv4 literal is public.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return BOUNDARY.CLOUD;

    // A name with no dot cannot be public: a container, a Compose service, a
    // Docker network alias, or a plain LAN hostname.
    if (!h.includes('.')) return BOUNDARY.LAN;

    // Namespaces reserved for private use.
    if (/\.(local|internal|lan|intranet)$/.test(h)) return BOUNDARY.LAN;
    if (/\.home\.arpa$/.test(h)) return BOUNDARY.LAN;

    return BOUNDARY.CLOUD;
}

/**
 * Is this endpoint safe to carry conversation over as declared?
 *
 * Ollama's API has no authentication and this is plain HTTP. On a network the
 * operator controls that matches the threat model ADR-0010 already accepts. Over
 * the open internet it does not, and an endpoint declared `cloud` on plain
 * `http://` would carry conversation in clear text to a host anyone on the path
 * can read. Refused rather than warned about.
 */
function transportProblem(url, boundary) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return `"${url}" is not a usable URL.`;
    }
    if (!/^https?:$/.test(parsed.protocol)) {
        return `"${url}" is not http or https.`;
    }
    if (boundary === BOUNDARY.CLOUD && parsed.protocol === 'http:') {
        return (
            `"${url}" is declared as a cloud endpoint over plain http. Ollama has no authentication, ` +
            `so conversation would cross the open internet in clear text. Use https, or declare it ` +
            `"lan" only if it is genuinely on a network you control.`
        );
    }
    return null;
}

/**
 * An operator-declared hardware fact about a declared endpoint. ADR-0022 §8's
 * refusal to invent a remote host's memory is about GUESSING — it says nothing
 * about an operator stating what they already know they own. "Declared over
 * inferred" is the rule this file already applies to `boundary`; this is the
 * same rule applied to capacity.
 *
 * Optional and separate from the endpoint's required fields: a malformed
 * hardware block should not take the whole endpoint down with it, so this
 * rejects only the block and leaves the endpoint declared without one —
 * `hostFromEndpoint()` then reports that pillar's fit as unknown rather than
 * assumed, the same honest default as an unprobed local machine.
 */
function validateHardware(raw, where) {
    if (raw === undefined) return { hardware: undefined, rejected: [] };
    const rejected = [];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { hardware: undefined, rejected: [`${where}.hardware: not an object.`] };
    }
    const isPositiveFinite = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;
    if (raw.vramGB !== undefined && !isPositiveFinite(raw.vramGB)) {
        rejected.push(`${where}.hardware.vramGB: must be a positive number of gigabytes.`);
    }
    if (raw.systemMemoryGB !== undefined && !isPositiveFinite(raw.systemMemoryGB)) {
        rejected.push(`${where}.hardware.systemMemoryGB: must be a positive number of gigabytes.`);
    }
    if (raw.isUnifiedMemory !== undefined && typeof raw.isUnifiedMemory !== 'boolean') {
        rejected.push(`${where}.hardware.isUnifiedMemory: must be true or false.`);
    }
    if (
        raw.platformTags !== undefined &&
        (!Array.isArray(raw.platformTags) || !raw.platformTags.every((t) => typeof t === 'string'))
    ) {
        rejected.push(`${where}.hardware.platformTags: must be an array of strings.`);
    }
    if (raw.vramGB === undefined && raw.systemMemoryGB === undefined) {
        rejected.push(
            `${where}.hardware: needs at least vramGB or systemMemoryGB — an empty block declares nothing.`,
        );
    }
    if (rejected.length) return { hardware: undefined, rejected };

    return {
        hardware: {
            vramGB: raw.vramGB ?? null,
            systemMemoryGB: raw.systemMemoryGB ?? raw.vramGB,
            isUnifiedMemory: raw.isUnifiedMemory === true,
            platformTags: Array.isArray(raw.platformTags) ? raw.platformTags : [],
        },
        rejected: [],
    };
}

function builtinLocal() {
    return {
        id: LOCAL_ENDPOINT_ID,
        url: 'http://127.0.0.1:11434',
        boundary: BOUNDARY.LOCAL,
        label: 'This machine',
        source: ENDPOINT_SOURCE.BUILTIN,
        boundaryDeclared: false,
    };
}

/** The endpoint OLLAMA_URL describes, when there is no registry. */
/**
 * The endpoint `OLLAMA_URL` describes, when there is no registry.
 *
 * ── IT IS OFFERED, AND IT IS NOT MADE THE DEFAULT ───────────────────────────
 *
 * A remote `OLLAMA_URL` used to become the default endpoint on its own, because
 * with no registry there was nothing else for the default to be. That is the
 * out-of-the-box remote default the operator asked to be impossible: an
 * environment variable is a connection detail, and where conversation runs is a
 * decision. The endpoint is listed so it can be selected in one click; local
 * stays the default until somebody does.
 */
function fromEnvironment() {
    const url = OLLAMA_URL;
    const boundary = inferBoundary(url);
    if (boundary === BOUNDARY.LOCAL) return { ...builtinLocal(), url };
    return {
        id: 'ollama-url',
        url,
        boundary,
        label: `OLLAMA_URL (${new URL(url).hostname})`,
        source: ENDPOINT_SOURCE.ENVIRONMENT,
        // The load-bearing distinction. Nobody declared this; it was guessed from
        // the address, and the posture says so rather than presenting it as a
        // decision the operator made.
        boundaryDeclared: false,
    };
}

let _cache = null;

/** Test seam and reload hook — the registry is a file an operator edits live. */
export function clearInferenceEndpointCache() {
    _cache = null;
}

/**
 * Every endpoint CAIRN may use, and which one is default.
 *
 * A malformed registry falls back to LOCAL and says why. It never falls back to
 * the last-used remote: an operator whose registry stopped parsing must not keep
 * silently sending inference off the machine.
 */
/**
 * Where does this endpoint's credential come from, and what is it?
 *
 * ── WHY AN ENDPOINT NEEDS ONE AT ALL ────────────────────────────────────────
 * The DGX Spark runs Ollama behind Open WebUI. On 2026-08-30 every path on it —
 * `/ollama/api/tags`, `/api/version`, `/health` — answered HTTP 401. The host was
 * healthy and reachable the whole time CAIRN was reporting it as "not responding";
 * the only thing missing was a credential, and the registry had nowhere to put one.
 * `loadInferenceEndpoints` accepted `id`, `url`, `boundary` and `label`, and every
 * fetch in the fleet went out with no headers at all.
 *
 * ── TWO WAYS TO DECLARE IT, AND THE ORDER IS THE POINT ──────────────────────
 *   apiKeyEnv   the NAME of an environment variable holding the key. Preferred,
 *               and listed first because it keeps the secret out of a file that
 *               is read, copied, backed up and pasted into support threads.
 *               vault/.env is already loaded at boot, so this is the natural home.
 *   apiKey      the key itself, inline. Accepted, because refusing it would push
 *               operators towards worse workarounds, and warned about once.
 *
 * A declared `apiKeyEnv` naming an EMPTY variable is a rejection, not a silent
 * absence: it means someone intended authentication and the deployment did not
 * supply it, and the resulting 401 would otherwise look like a network fault.
 * That is this project's standing rule about launch failures being reported as
 * fleet failures.
 */
function resolveCredential(e, where, rejected) {
    const envName = typeof e.apiKeyEnv === 'string' ? e.apiKeyEnv.trim() : '';
    if (envName) {
        const value = String(process.env[envName] || '').trim();
        if (!value) {
            rejected.push(
                `${where}: apiKeyEnv names "${envName}", which is empty or unset. ` +
                    `The endpoint will be treated as unauthenticated and will fail with 401 if it requires a key. ` +
                    `Set ${envName} in vault/.env.`,
            );
            return { key: null, source: null };
        }
        return { key: value, source: `env:${envName}` };
    }

    const inline = typeof e.apiKey === 'string' ? e.apiKey.trim() : '';
    if (inline) return { key: inline, source: 'inline' };

    return { key: null, source: null };
}

/**
 * The headers an inference request to this host must carry.
 *
 * Takes an endpoint OR a bare url, because the fleet's fetch call sites have one or
 * the other and threading endpoint objects through all eleven of them would be a
 * bigger change than the feature. `endpointForUrl` already answers the url case.
 *
 * Returns a plain object so a call site can spread it into an existing `headers`
 * without caring whether there is a credential — the no-auth case is `{}`, which
 * is exactly what those call sites sent before.
 */
export function authHeadersFor(endpointOrUrl) {
    const ep = typeof endpointOrUrl === 'string' ? endpointForUrl(endpointOrUrl) : endpointOrUrl || null;
    const key = ep?.apiKey;
    if (!key) return {};
    return { Authorization: `Bearer ${key}` };
}

export function loadInferenceEndpoints({ force = false } = {}) {
    if (_cache && !force) return _cache;

    let raw;
    try {
        raw = fs.readFileSync(REGISTRY_PATH(), 'utf8');
    } catch {
        const env = fromEnvironment();
        // Local is always present and is always the default here. `env` may be a
        // remote host, and nobody has chosen it — see `fromEnvironment()`.
        const offered = env.id === LOCAL_ENDPOINT_ID ? [env] : [builtinLocal(), env];
        _cache = {
            state: 'UNDECLARED',
            endpoints: offered,
            defaultId: LOCAL_ENDPOINT_ID,
            pillars: {},
            rejected: [],
            reason:
                env.source === ENDPOINT_SOURCE.BUILTIN
                    ? 'No inference endpoint registry is declared, so inference runs on this machine.'
                    : `No inference endpoint registry is declared. OLLAMA_URL points at ${env.url}, whose ` +
                      `boundary was INFERRED as ${env.boundary} from the address rather than declared.`,
        };
        return _cache;
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        const local = builtinLocal();
        _cache = {
            state: 'INVALID',
            endpoints: [local],
            defaultId: local.id,
            pillars: {},
            rejected: [],
            reason: `The inference endpoint registry is not valid JSON (${e.message}), so inference falls back to this machine.`,
        };
        return _cache;
    }

    const endpoints = [];
    const rejected = [];
    for (const [i, e] of (Array.isArray(parsed?.endpoints) ? parsed.endpoints : []).entries()) {
        const where = e?.id ? `"${e.id}"` : `endpoint ${i + 1}`;
        if (!e || typeof e !== 'object') {
            rejected.push(`${where}: not an object.`);
            continue;
        }
        if (!e.id || typeof e.id !== 'string') {
            rejected.push(`${where}: missing a string id.`);
            continue;
        }
        if (!e.url || typeof e.url !== 'string') {
            rejected.push(`${where}: missing a string url.`);
            continue;
        }
        const declared = typeof e.boundary === 'string' ? e.boundary.toLowerCase() : null;
        if (declared && !Object.values(BOUNDARY).includes(declared)) {
            rejected.push(
                `${where}: boundary "${e.boundary}" is not one of ${Object.values(BOUNDARY).join(', ')}.`,
            );
            continue;
        }
        // Undeclared boundary defaults to CLOUD — `boundaryOf()`'s rule, applied
        // here so the two cannot disagree about what an unlabelled endpoint means.
        const boundary = declared || BOUNDARY.CLOUD;
        const problem = transportProblem(e.url, boundary);
        if (problem) {
            rejected.push(`${where}: ${problem}`);
            continue;
        }
        if (endpoints.some((x) => x.id === e.id)) {
            rejected.push(`${where}: duplicate id.`);
            continue;
        }
        const { hardware, rejected: hardwareRejected } = validateHardware(e.hardware, where);
        if (hardwareRejected.length) rejected.push(...hardwareRejected);

        const credential = resolveCredential(e, where, rejected);

        // ── A TUNNELLED ENDPOINT IS NEVER LOCAL ─────────────────────────────
        // A forward makes a remote machine answer on 127.0.0.1, and inferBoundary()
        // reads loopback as LOCAL. An operator who forwards their Spark to
        // http://127.0.0.1:11435 and declares it "local" — the natural reading of
        // that URL — would have CAIRN report that every pillar ran on their own
        // machine while the tokens crossed the network. That is §56.13's
        // "zero exfiltration" over-claim arriving through a door nobody had
        // thought about.
        //
        // CAIRN owns the forward, so CAIRN KNOWS the traffic leaves. The boundary is
        // corrected here rather than trusted from the declaration, because the
        // operator is not the one who can get this right — the URL lies to them too.
        const tunnelParsed = parseTunnelSpec(e.tunnel, where);
        if (tunnelParsed.error) {
            rejected.push(tunnelParsed.error);
            continue;
        }
        const tunnel = tunnelParsed.spec || null;
        let effectiveBoundary = boundary;
        let boundaryCorrected = null;
        if ((tunnel || e.bridge?.host) && effectiveBoundary === BOUNDARY.LOCAL) {
            effectiveBoundary = BOUNDARY.LAN;
            boundaryCorrected =
                `declared "local", but this endpoint reaches ${(tunnel || e.bridge).user}@${(tunnel || e.bridge).host} over SSH — ` +
                `inference runs on that machine, not this one, so the boundary is recorded as "lan".`;
        }

        const endpoint = {
            id: e.id,
            url: e.url,
            boundary: effectiveBoundary,
            boundaryCorrected,
            tunnel,
            // An SSH BRIDGE, carried through verbatim. Distinct from `tunnel`:
            // a tunnel forwards to a port the remote host can reach, and the
            // models that prompted this sit on a loopback inside a container that
            // the remote host cannot reach either. See sshBridge.js.
            //
            // Carried rather than parsed here because the boundary rule above is
            // the same for both and validation belongs with the thing that opens
            // it — `startSshBridge` refuses an unsafe spec at the point of use.
            bridge: e.bridge && typeof e.bridge === 'object' ? e.bridge : null,
            label: typeof e.label === 'string' && e.label ? e.label : e.id,
            source: ENDPOINT_SOURCE.DECLARED,
            boundaryDeclared: Boolean(declared),
            hardware,
            // WHERE the credential came from is enumerable and safe to print — it is
            // the part an operator needs in order to fix a 401. The VALUE is not.
            requiresAuth: Boolean(credential.key),
            apiKeySource: credential.source,
        };

        // ── THE SECRET IS NON-ENUMERABLE, DELIBERATELY ──────────────────────
        // Endpoints are stringified all over this codebase — into log lines, the
        // /api/fleet response, decision records, the settings panel. A plain
        // property would ride along with every one of them, and the first place an
        // operator would discover their Spark key is their own audit log.
        // `defineProperty` with enumerable:false makes JSON.stringify skip it,
        // Object.keys omit it, and spread drop it, while `ep.apiKey` still works
        // for the one function that needs it.
        if (credential.key) {
            Object.defineProperty(endpoint, 'apiKey', {
                value: credential.key,
                enumerable: false,
                writable: false,
                configurable: false,
            });
        }

        endpoints.push(endpoint);
    }

    // A registry that declared nothing usable is not a registry. Falling back to
    // local is the only safe reading, and the reason travels with it.
    if (!endpoints.length) {
        const local = builtinLocal();
        _cache = {
            state: 'INVALID',
            endpoints: [local],
            defaultId: local.id,
            pillars: {},
            rejected,
            reason:
                'The inference endpoint registry declares no usable endpoint' +
                (rejected.length ? ` (${rejected.length} rejected)` : '') +
                ', so inference falls back to this machine.',
        };
        return _cache;
    }

    // Always offer local, even when the registry forgot to. An operator must never
    // be unable to fall back to their own machine.
    if (!endpoints.some((e) => e.id === LOCAL_ENDPOINT_ID)) endpoints.unshift(builtinLocal());

    // ── A REMOTE DEFAULT IS ONLY EVER A CHOICE SOMEBODY MADE ────────────────
    //
    // The default decides where an unpinned pillar runs, so it decides where
    // conversation goes. Discovery finding a host, `OLLAMA_URL` naming one, or a
    // registry arriving without a `default` field must therefore all land on
    // THIS MACHINE — inheriting a remote default from any of them would move an
    // operator's inference off their computer without them choosing to, which is
    // the decision ADR-0022 exists to keep with the person.
    //
    // Asked for explicitly on 2026-08-25: *"the spark should not be default out
    // the box — only default when user selects."*
    //
    // The one thing this is NOT is a refusal: a `default` the operator wrote is
    // honoured whatever it names. Absent, unreadable, or naming an endpoint that
    // no longer exists all mean the same thing — nobody has chosen — and the
    // answer to that is loopback.
    const wanted = typeof parsed?.default === 'string' ? parsed.default : LOCAL_ENDPOINT_ID;
    const defaultId = endpoints.some((e) => e.id === wanted) ? wanted : LOCAL_ENDPOINT_ID;

    // ── PER-PILLAR ASSIGNMENT (ADR-0022 §3) ─────────────────────────────────
    //
    // The fleet already assigns a MODEL per pillar; this is the same shape for a
    // HOST. An assignment naming an endpoint that does not exist is rejected
    // rather than silently falling through to the default, because an operator
    // who pinned FORGE to an accelerator and got the default would have no way to
    // tell from the outcome.
    const pillars = {};
    for (const [role, id] of Object.entries(parsed?.pillars || {})) {
        const key = String(role).toLowerCase();
        if (!PILLARS.includes(key)) {
            rejected.push(`pillars."${role}": not a pillar. One of ${PILLARS.join(', ')}.`);
            continue;
        }
        // ADR-0010 §1, applied to hosts as it already is to cloud backings. The
        // gate must fail closed with no network and has a sub-30ms budget; a
        // permission check that depends on a remote host can be outaged into
        // permissiveness. Refused here so it cannot be configured at all, rather
        // than refused later where the operator would think it had taken effect.
        if (PINNED_LOCAL[key] && id !== LOCAL_ENDPOINT_ID) {
            rejected.push(`pillars."${role}": ${PINNED_LOCAL[key]} It stays on this machine.`);
            continue;
        }
        if (!endpoints.some((e) => e.id === id)) {
            rejected.push(`pillars."${role}": no endpoint named "${id}" is declared.`);
            continue;
        }
        pillars[key] = id;
    }

    _cache = {
        state: 'DECLARED',
        endpoints,
        defaultId,
        pillars,
        rejected,
        reason:
            `${endpoints.length} inference endpoint(s) declared; default is "${defaultId}"` +
            (rejected.length
                ? `. ${rejected.length} entr(y/ies) could not be read and were not offered.`
                : '.'),
    };
    return _cache;
}

/** One endpoint by id, or the default. Never throws — inference must not stop. */
/**
 * Point a declared endpoint at the local port its SSH bridge is listening on.
 *
 * ── WHY THE URL IS REWRITTEN RATHER THAN DECLARED ───────────────────────────
 *
 * A bridged endpoint has no stable URL to write down: the local port is chosen
 * when the bridge opens, and pinning one in the config would collide with
 * whatever else holds it. So the operator declares the BRIDGE — host, key,
 * container — and this fills in the address once it exists.
 *
 * Everything downstream keeps treating it as an ordinary HTTP endpoint, which is
 * the entire point of the bridge: `baseForModel`, `refreshModels`, the egress
 * classification and the dispatch path are all unchanged and none of them knows
 * a pipe is involved.
 *
 * The declared `boundary` is NOT touched. A bridge makes a remote host reachable;
 * it does not make it local, and rewriting the boundary here would quietly
 * downgrade the egress decision for every model on it.
 */
export function bindEndpointToBridge(id, url) {
    const reg = loadInferenceEndpoints();
    const e = reg.endpoints.find((x) => x.id === id);
    if (!e) return false;
    e.url = url;
    e.bridged = true;
    return true;
}

export function getEndpoint(id = null) {
    const reg = loadInferenceEndpoints();
    const wanted = id || reg.defaultId;
    return (
        reg.endpoints.find((e) => e.id === wanted) ||
        reg.endpoints.find((e) => e.id === reg.defaultId) ||
        builtinLocal()
    );
}

/**
 * An endpoint's declared hardware, in the shape `assessVariant()` and
 * `modelEnvelopeForHost()` already read — see `src/hardware/host.js`, whose
 * `hostFromProfile()` defines that contract for THIS machine. This is the
 * same contract for a declared remote endpoint, from a fact the operator
 * stated rather than one a probe measured.
 *
 * Ollama's own API cannot answer "how much memory does this host have" —
 * verified directly against a live endpoint, not assumed — so an endpoint
 * with no declared hardware returns every capacity field null rather than a
 * guessed or borrowed number: `assessVariant()` already reads that as
 * UNKNOWN fit, the same honest answer §16 established for an unprobed local
 * machine, never a silent assumption.
 */
export function hostFromEndpoint(endpoint) {
    const hw = endpoint?.hardware;
    if (!hw) {
        return {
            platformTags: [],
            headroomGB: null,
            vramGB: null,
            systemMemoryGB: null,
            isUnifiedMemory: null,
            ramGB: null,
            cpuBrand: null,
            tier: null,
            hostMeasured: false,
            hostSource: 'undeclared',
            hostNote: `No hardware is declared for "${endpoint?.label || endpoint?.id}". Declare vramGB or systemMemoryGB on its entry in the endpoint registry, or every build's fit shows as unknown rather than assumed.`,
        };
    }
    const vramGB = hw.vramGB ?? null;
    const systemMemoryGB = hw.systemMemoryGB ?? vramGB;
    // Mirrors hostFromProfile()'s effectiveMemoryGB: the larger of the two
    // pools unless they are the same pool (unified memory), so a dense build
    // that only fits by spilling is not judged against the smaller figure.
    const headroomGB = hw.isUnifiedMemory
        ? systemMemoryGB
        : Math.max(Number(vramGB) || 0, Number(systemMemoryGB) || 0) || null;
    return {
        platformTags: hw.platformTags || [],
        headroomGB,
        vramGB,
        systemMemoryGB,
        isUnifiedMemory: hw.isUnifiedMemory === true,
        ramGB: null,
        cpuBrand: null,
        tier: null,
        hostMeasured: true,
        hostSource: 'declared',
        hostNote: null,
    };
}

/** Is any inference configured to leave this machine? */
export function describeInferencePlacement() {
    const reg = loadInferenceEndpoints();
    const active = getEndpoint();
    const remote = reg.endpoints.filter((e) => e.boundary !== BOUNDARY.LOCAL);
    return {
        active,
        offMachine: active.boundary !== BOUNDARY.LOCAL,
        boundary: active.boundary,
        boundaryDeclared: active.boundaryDeclared,
        remoteAvailable: remote.map((e) => ({ id: e.id, url: e.url, boundary: e.boundary })),
        registryState: reg.state,
        reason: reg.reason,
    };
}

/**
 * The base URL every Ollama call should use.
 *
 * A FUNCTION, not a constant, and that is the whole point of ADR-0022 §2: a
 * module-level constant is read once at import, so switching endpoints meant
 * editing the environment and restarting. Resolved per call, the switch is a
 * runtime decision.
 *
 * Never throws and always returns something usable — inference failing to
 * resolve must not be able to stop a node working, so a broken registry lands on
 * loopback and the posture says why.
 */
export function inferenceBase(pillarOrId = null) {
    try {
        return getEndpoint(pillarOrId).url;
    } catch {
        return 'http://127.0.0.1:11434';
    }
}

// ── IS IT THERE, AND WHAT DOES IT HOLD? (ADR-0022 §6) ───────────────────────
//
// Two questions that must be asked together. An endpoint being reachable says
// nothing about whether it holds the model a pillar was assigned, and a fleet
// that assumed one host's model list is how a pillar gets pinned to a model its
// endpoint has never heard of.

const PROBE_TTL_MS = 15_000;
const _probes = new Map();

/** Drop cached probes. Test seam, and used when the operator forces a re-check. */
export function clearEndpointProbes() {
    _probes.clear();
}

/**
 * Record that an endpoint just failed to answer a REAL request.
 *
 * ── WHY A PROBE RESULT CAN BE WRONG, AND FOR HOW LONG ───────────────────────
 * `probeEndpoint` caches for PROBE_TTL_MS. That cache is what makes failover
 * affordable on the generation path, and it is also a window in which CAIRN
 * believes a host is up because it was up fifteen seconds ago.
 *
 * A host that disappears MID-SESSION lands in exactly that window. 2.8.1 fixed
 * the boot case — one unreachable host no longer blanks the fleet — and the
 * mid-session case was never established (§71.3, item 7). It degrades badly: the
 * cached probe says "reachable", `resolveForPillar` picks the dead host without
 * falling back, and the generate call throws a raw connect error at the operator.
 *
 * A failed generate is BETTER EVIDENCE than a probe, because it is the actual
 * question rather than a proxy for it. So it is written into the same cache the
 * probe writes to, and the next resolution routes around the host without waiting
 * for the TTL to lapse.
 *
 * Deliberately NOT a permanent mark. It expires with the same TTL as any probe,
 * so a host that comes back is picked up again on its own — an operator who
 * restarts their accelerator should not have to restart CAIRN too.
 */
export function noteEndpointUnreachable(id, reason = 'a request to this host failed') {
    const ep = getEndpoint(id);
    if (!ep) return;
    _probes.set(ep.id, {
        at: Date.now(),
        result: {
            id: ep.id,
            reachable: false,
            models: [],
            latencyMs: 0,
            error: reason,
            url: ep.url,
            boundary: ep.boundary,
            // So a reader of the cache can tell a probe that failed from a real
            // request that failed. They are different strengths of evidence and
            // the disclosure should be able to say which it had.
            observedFrom: 'request',
        },
    });
}

/**
 * Ask one endpoint whether it is there and what it holds.
 *
 * Never throws. An unreachable endpoint is a FACT to be reported, not an error
 * to be propagated — the caller's next move is to fall back, and it needs the
 * reason to disclose why.
 */
export async function probeEndpoint(id = null, { timeoutMs = 4000, force = false } = {}) {
    const ep = getEndpoint(id);
    const cached = _probes.get(ep.id);
    if (!force && cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.result;

    const started = Date.now();

    // The forward has to exist before the probe can mean anything. Idempotent and
    // cheap when it is already open; when it is not, its failure IS the probe's
    // answer, and reporting the ssh error beats reporting a connection refused that
    // the operator cannot trace back to a tunnel they never saw start.
    if (ep.tunnel) {
        const t = await ensureTunnel(ep.id, ep.tunnel);
        if (!t.ok) {
            const failed = {
                id: ep.id,
                reachable: false,
                models: [],
                latencyMs: Date.now() - started,
                error: `SSH forward to ${ep.tunnel.user}@${ep.tunnel.host} is not open: ${t.reason}`,
                url: ep.url,
                boundary: ep.boundary,
            };
            _probes.set(ep.id, { at: Date.now(), result: failed });
            return failed;
        }
    }

    let result;
    try {
        // Authenticated when the endpoint declares a credential. A probe that
        // cannot authenticate reports the host as unreachable, which is how the
        // Spark spent two sittings looking dead while answering 401.
        const res = await fetch(`${ep.url}/api/tags`, {
            headers: authHeadersFor(ep),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
            result = {
                id: ep.id,
                reachable: false,
                models: [],
                latencyMs: Date.now() - started,
                error: `HTTP ${res.status} from ${ep.url}/api/tags`,
            };
        } else {
            const body = await res.json();
            result = {
                id: ep.id,
                reachable: true,
                // Names only. The full tag payload carries digests and sizes that
                // nothing here reads, and a probe should not become an inventory
                // export.
                models: (body?.models || []).map((m) => m?.name).filter(Boolean),
                latencyMs: Date.now() - started,
                error: null,
            };
        }
    } catch (e) {
        result = {
            id: ep.id,
            reachable: false,
            models: [],
            latencyMs: Date.now() - started,
            error: e.name === 'TimeoutError' ? `No response within ${timeoutMs}ms` : e.message,
        };
    }
    result.url = ep.url;
    result.boundary = ep.boundary;
    _probes.set(ep.id, { at: Date.now(), result });
    return result;
}

/** Probe every declared endpoint. Used by the settings panel and the API. */
export async function probeAllEndpoints(opts = {}) {
    const reg = loadInferenceEndpoints();
    return Promise.all(reg.endpoints.map((e) => probeEndpoint(e.id, opts)));
}

/**
 * Which endpoint should this pillar use, right now?
 *
 * ── FAILOVER IS DISCLOSED, NEVER ABSORBED ───────────────────────────────────
 *
 * The chain is: the pillar's assigned endpoint, then this machine, then whatever
 * cloud backing the operator configured for that pillar. Each step down is a
 * FACT ABOUT THE ANSWER that follows, because a 36B model and a 2B model
 * answering the same question are not interchangeable and an operator who
 * believes the first got the second has been misled by silence.
 *
 * `fellBack` and `reason` are therefore always populated, and the caller is
 * expected to put them in the decision record rather than to check them and move
 * on. Silent failover would be HANDOVER §1's pattern with model quality as its
 * subject.
 *
 * A model the endpoint does not hold counts as a failure of that endpoint. It is
 * reachable and useless, which from the pillar's point of view is the same thing.
 *
 * ── THE CANDIDATE LIST, AND WHY IT IS NOT TWO ENTRIES ───────────────────────
 *
 * It was `[assigned, local]`, which cannot express the ordinary arrangement: a
 * model that lives ONLY on the accelerator, with no pillar pinned to it. The
 * assignment falls through to the default, the default is this machine, this
 * machine does not hold the model — and the resolution ended with `endpoint:
 * null` while the host holding it sat two feet away, declared and reachable.
 *
 * `baseForModel()` knew where the model was and this did not, because the model
 * index arrived with §8 and this function was written for §5. Two answers to
 * "where does this model run", of which only one was consulted at generation
 * time. So the order is stated once, here, and `baseForModel` is its
 * probe-free form:
 *
 *   1. the pillar's assignment, or the operator's DEFAULT when it has none
 *   2. every host the index records as holding the model, local first
 *   3. this machine, always last and always present
 */
export async function resolveForPillar(pillar, { model = null, probe = true } = {}) {
    const reg = loadInferenceEndpoints();
    const key = String(pillar || '').toLowerCase();
    const assignedId = reg.pillars?.[key] || reg.defaultId;
    const assigned = getEndpoint(assignedId);

    const local = getEndpoint(LOCAL_ENDPOINT_ID);
    const chain = [];

    if (!probe) {
        return { endpoint: assigned, fellBack: false, chain: [assigned.id], reason: null };
    }

    const candidates = [];
    const consider = (ep) => {
        if (ep && !candidates.some((c) => c.id === ep.id)) candidates.push(ep);
    };
    consider(assigned);
    // Only ids the registry actually declares: `getEndpoint()` answers an unknown
    // id with the default, which would silently re-add a candidate already tried.
    for (const id of model ? endpointsForModel(model) : []) {
        if (reg.endpoints.some((e) => e.id === id)) consider(getEndpoint(id));
    }
    consider(local);

    // ── WHEN NOT TO PROBE AT ALL ────────────────────────────────────────────
    //
    // A probe costs a round trip, and this now runs on the generation path —
    // including the trust gate, which is pinned local and has a sub-30ms budget.
    // Two cases have nowhere to fall back TO, so the probe could only confirm a
    // fact the generate call is about to establish anyway:
    //
    //   one candidate         the chain is one entry long.
    //   this machine, first,  the chain both starts and ends here.
    //   and it holds it
    //
    // Neither is a shortcut around the disclosure: in both, `fellBack` is false
    // because nothing was fallen back from.
    const localHoldsIt = !model || endpointsForModel(model).includes(local.id);
    if (candidates.length === 1 || (candidates[0].id === local.id && localHoldsIt)) {
        return { endpoint: candidates[0], fellBack: false, chain: [candidates[0].id], reason: null };
    }

    // Why each candidate ahead of the chosen one was passed over. Collected as
    // the loop goes, because the sentence at the end has to name the cause.
    const passedOver = [];

    /**
     * ── "DID NOT ANSWER" WAS SAID ABOUT A HOST THAT ANSWERED ────────────────
     *
     * This produced one sentence for two different facts, and the live boot log
     * showed the wrong one within minutes of the fix that made this code reachable:
     *
     *     This machine (http://127.0.0.1:11434) did not answer, so unassigned ran
     *     on DGX Spark (lab) instead. The model that answered is not the one that
     *     was assigned.
     *
     * This machine answered in 19ms. It simply does not hold a 122B model, which
     * is the ordinary and intended arrangement — the operator bought an
     * accelerator so that it would not have to. Every clause was alarming and
     * none was true, on a node that was working exactly as designed.
     *
     * A disclosure that cries wolf is not a safe error: it is the §1 pattern
     * pointing the other way, and it trains an operator to ignore the sentence
     * that will one day be real. So the cause travels with the candidate, and a
     * host that lacks the model says so.
     */
    const settle = (candidate, extra = '') => {
        const fellBack = candidate.id !== assigned.id;
        if (!fellBack) return { endpoint: candidate, fellBack: false, chain, reason: null };

        const why = passedOver.length
            ? passedOver.map((p) => `${p.label} ${p.why}`).join('; ')
            : `${assigned.label} was not used`;

        // ── DEGRADATION AND ROUTING ARE DIFFERENT FACTS ─────────────────────
        //
        // A host that was tried and did not answer is a DEGRADATION: the
        // operator asked for one model and got another, and that sentence is the
        // one worth interrupting them for.
        //
        // A host that answered and does not hold the model is ROUTING. It is the
        // ordinary arrangement — an operator who bought an accelerator for a 122B
        // did so precisely so their desktop would not have to hold it — and
        // dressing it in the same warning is how a real warning stops being read.
        const degraded = passedOver.some((p) => p.unreachable);
        return {
            endpoint: candidate,
            fellBack,
            chain,
            reason:
                `${key || 'This turn'} ran on ${candidate.label} (${candidate.url}) rather than ` +
                `${assigned.label}: ${why}.` +
                (degraded ? ' The model that answered is not the one that was assigned.' : '') +
                extra,
        };
    };

    // ── THREE GRADES OF ANSWER TO "CAN THIS HOST RUN IT" ────────────────────
    //
    // The single pass this replaced treated an empty inventory as permission:
    // `if (model && p.models.length && !p.models.includes(model)) continue` skips
    // the check entirely when the list is empty, so a host that answered
    // `/api/tags` with nothing in it satisfied a request for a specific model.
    // The first candidate is usually this machine, so a desktop with an empty or
    // unreadable Ollama would take a turn whose model lives on the accelerator —
    // and 404 on it.
    //
    // But simply tightening it to "the list must contain the model" fails the
    // other way, and worse: an inventory that is stale, or a probe that answered
    // 200 with a body this code could not read, would take the ONLY host that can
    // serve the turn out of the running and end the resolution with nothing. A
    // stricter check that turns a working install into an outage is not stricter,
    // it is broken. So the grades are kept apart and taken in order:
    //
    //   CONFIRMED  the probe listed the model. Nothing beats this.
    //   RECORDED   the model index — an observation from enumeration — records
    //              this host as a holder, but the live probe did not confirm it.
    //   REACHABLE  nothing knows where the model is. Try the declared order and
    //              let Ollama give its own answer, which names the real problem.
    //
    // Only the first short-circuits; the other two need the whole list, and the
    // loop stops at the first CONFIRMED host so the ordinary case still costs one
    // probe.
    const reachable = [];
    for (const candidate of candidates) {
        const p = await probeEndpoint(candidate.id);
        chain.push(candidate.id);
        if (!p.reachable) {
            passedOver.push({
                label: candidate.label,
                why: `did not answer (${p.error})`,
                unreachable: true,
            });
            continue;
        }
        reachable.push(candidate);
        if (!model || p.models.includes(model)) return settle(candidate);
        // Reachable and useless. Recorded distinctly from unreachable because the
        // remedy is different: pull the model there, or assign another one.
        passedOver.push({ label: candidate.label, why: `answered but does not have ${model}` });
    }

    if (model) {
        const holders = endpointsForModel(model);
        const recorded = reachable.find((c) => holders.includes(c.id));
        if (recorded) {
            return settle(
                recorded,
                ` ${recorded.label} was not able to confirm it holds ${model}; it is where the fleet last saw it.`,
            );
        }
        if (reachable.length) {
            // Named rather than silent. "No declared host says it has this model"
            // is the operator's actual problem, and it is invisible from a 404.
            const chosen = reachable[0];
            const r =
                `No declared endpoint reported holding ${model}, so ${key || 'this pillar'} was sent to ` +
                `${chosen.label} (${chosen.url}) anyway — the inventory may be stale. If it is not there, ` +
                `Ollama will say so.`;
            return { endpoint: chosen, fellBack: chosen.id !== assigned.id, chain, reason: r };
        }
    }

    // Nothing in the local chain answered. The caller's own cloud backing, if the
    // operator configured one for this pillar, is the next step — and it is the
    // caller's to take, because this module knows nothing about cloud credentials.
    return {
        endpoint: null,
        fellBack: true,
        chain,
        reason:
            `Neither ${assigned.label} nor this machine answered for ${key || 'this pillar'}` +
            (model ? ` with ${model}` : '') +
            '. If a cloud backing is configured for this pillar it is the only remaining option, and ' +
            'using it sends this turn to a third party.',
    };
}

// ── FINDING AN ACCELERATOR (ADR-0022 §7) ────────────────────────────────────
//
// An operator should not have to know an IP address to use the hardware they
// already own. Discovery sweeps the local subnets for something answering
// Ollama's API, and returns candidates for the operator to ACCEPT — it never
// adds an endpoint by itself.
//
// ── WHY IT NEVER ADDS ONE ───────────────────────────────────────────────────
//
// Finding a host that speaks Ollama says nothing about whether the operator
// controls it, or whether they intend inference to go there. On a corporate
// network it might be somebody else's workstation. Auto-adopting would mean CAIRN
// deciding where conversation goes, which is precisely the decision ADR-0022
// gives to the operator by making the boundary a declaration.
//
// ── AND WHY IT IS OPERATOR-INITIATED ────────────────────────────────────────
//
// This sends a connection attempt to every address in a /24. That is normal
// traffic on your own network and would look like scanning on somebody else's,
// so it runs when a person presses a button and never on a timer or at startup.

import osMod from 'os';

/** The /24s this machine is actually on, derived rather than assumed. */
export function localSubnets() {
    const out = [];
    for (const addrs of Object.values(osMod.networkInterfaces() || {})) {
        for (const a of addrs || []) {
            if (a.internal) continue;
            if (a.family !== 'IPv4' && a.family !== 4) continue;
            const parts = String(a.address).split('.');
            if (parts.length !== 4) continue;
            const base = `${parts[0]}.${parts[1]}.${parts[2]}`;
            // Only sweep ranges that are private. Sweeping a public range this
            // machine happens to sit on would be scanning the internet.
            if (inferBoundary(`http://${a.address}`) !== BOUNDARY.LAN) continue;
            if (!out.includes(base)) out.push(base);
        }
    }
    return out;
}

/**
 * Look for hosts answering Ollama on the local subnets.
 *
 * Returns candidates, never endpoints. Each carries what was found so the
 * operator can tell an accelerator from a colleague's laptop before accepting it.
 */
export async function discoverEndpoints({ port = 11434, timeoutMs = 700, subnets = null } = {}) {
    const bases = subnets || localSubnets();
    const known = new Set(loadInferenceEndpoints().endpoints.map((e) => e.url.replace(/\/+$/, '')));
    const targets = [];
    for (const base of bases) {
        for (let i = 1; i <= 254; i++) targets.push(`http://${base}.${i}:${port}`);
    }

    const found = [];
    // Bounded concurrency: 254 addresses per subnet, and opening all of them at
    // once is what makes a sweep look like an attack rather than a lookup.
    const CONCURRENCY = 32;
    let cursor = 0;
    async function worker() {
        while (cursor < targets.length) {
            const url = targets[cursor++];
            try {
                const res = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
                if (!res.ok) continue;
                const body = await res.json();
                if (!Array.isArray(body?.models)) continue;
                found.push({
                    url,
                    models: body.models.map((m) => m?.name).filter(Boolean),
                    boundary: inferBoundary(url),
                    alreadyDeclared: known.has(url),
                    // A suggestion, not a decision — the operator names it.
                    suggestedId: `ollama-${url.replace(/^https?:\/\//, '').replace(/[.:]/g, '-')}`,
                });
            } catch {
                /* nothing there, or not Ollama. Silence is the expected case. */
            }
        }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return { scanned: targets.length, subnets: bases, found };
}

/**
 * Check one address an operator typed, before it is added.
 *
 * Separate from `probeEndpoint`, which works on already-declared endpoints. This
 * answers "is there anything there, and is it Ollama" for a candidate, so a typo
 * is caught at the point of entry rather than becoming a permanently unreachable
 * endpoint in the registry.
 */
export async function verifyCandidate(url, { timeoutMs = 4000, apiKey = null } = {}) {
    let normalised = String(url || '').trim();
    if (!/^https?:\/\//i.test(normalised)) normalised = `http://${normalised}`;
    // ── A PATH MEANS THE OPERATOR MEANT A PATH ──────────────────────────────
    // Ollama's default port is only the right guess for a BARE host. The Spark
    // serves Ollama through Open WebUI at `http://host/ollama`, and appending
    // :11434 to that would produce `http://host:11434/ollama` — an address that
    // exists nowhere, failing in a way that looks like the host being down.
    try {
        const u = new URL(normalised);
        const hasPath = u.pathname && u.pathname !== '/';
        if (!u.port && !/:\d+$/.test(u.host) && !hasPath) {
            u.port = '11434';
            normalised = u.toString().replace(/\/+$/, '');
        }
    } catch {
        return { ok: false, url: normalised, error: `"${url}" is not a usable address.` };
    }

    const boundary = inferBoundary(normalised);
    try {
        const res = await fetch(`${normalised}/api/tags`, {
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
            // ── 401 IS A DIFFERENT ANSWER FROM "NOT OLLAMA" ─────────────────
            // The host is there, it is speaking HTTP, and it wants a credential.
            // Reporting that as "not an Ollama API" is what let the Spark look
            // dead for two sittings while it was answering perfectly well.
            if (res.status === 401 || res.status === 403) {
                return {
                    ok: false,
                    url: normalised,
                    boundary,
                    requiresAuth: true,
                    error: apiKey
                        ? `Answered HTTP ${res.status} — the host is there and the key was not accepted.`
                        : `Answered HTTP ${res.status} — the host is there and requires a credential. ` +
                          `Supply an API key, or set apiKeyEnv on the endpoint.`,
                };
            }
            return {
                ok: false,
                url: normalised,
                boundary,
                error: `Answered HTTP ${res.status}, not an Ollama API.`,
            };
        }
        const body = await res.json();
        if (!Array.isArray(body?.models)) {
            return {
                ok: false,
                url: normalised,
                boundary,
                error: 'Answered, but not with an Ollama model list.',
            };
        }
        return {
            ok: true,
            url: normalised,
            boundary,
            models: body.models.map((m) => m?.name).filter(Boolean),
            // Stated at the point of entry, because this is the moment the
            // operator decides — not after it is already in the registry.
            note:
                boundary === BOUNDARY.CLOUD
                    ? 'This address is not on a private network. Declared as `cloud` it must use https, and ' +
                      'the egress gate will withhold file and vault content from it.'
                    : 'This address is on a network you control, so the egress gate treats it as it treats ' +
                      'this machine: conversation, file content and memory may go there, secrets may not.',
        };
    } catch (e) {
        return {
            ok: false,
            url: normalised,
            boundary,
            error: e.name === 'TimeoutError' ? `Nothing answered within ${timeoutMs}ms.` : e.message,
        };
    }
}

// ── WHICH HOST HOLDS THIS MODEL (ADR-0022 §8) ───────────────────────────────
//
// The fleet assigns a MODEL to a pillar. Once models can live on more than one
// host, that assignment is only usable if CAIRN can work out where the model
// actually is — otherwise an operator picking `qwen3.5:122b` for FORGE has to
// remember to also pin FORGE to the host holding it, and picking the wrong
// combination fails at generation time with a 404 from Ollama.
//
// So the fleet publishes an index as it enumerates, and inference reads it. The
// index is a CACHE OF AN OBSERVATION, not configuration: it says where a model
// was last seen, and a model that has since been deleted resolves to a host that
// will refuse it. That is the same failure as any stale registry and is handled
// the same way — by the failover in `resolveForPillar`, which re-probes.

let _modelIndex = new Map();

/**
 * Record where each model was found. Called by fleet discovery.
 *
 * @param {Map<string, string[]>|object} index model name -> endpoint ids
 */
export function setModelIndex(index) {
    _modelIndex = index instanceof Map ? new Map(index) : new Map(Object.entries(index || {}));
}

/** Which endpoints hold this model, most-preferred first. */
export function endpointsForModel(model) {
    return _modelIndex.get(model) || [];
}

/** The whole index, for the API and the panel. */
export function modelIndexSnapshot() {
    return Object.fromEntries(_modelIndex);
}

/**
 * The base URL to run this model against, without probing anything.
 *
 * The probe-free form of `resolveForPillar`'s order, for the housekeeping calls
 * — unload, warm, capability probe — where a round trip to establish liveness
 * before a round trip that establishes it anyway is not worth paying.
 *
 * ── THE OPERATOR'S DEFAULT IS AN INSTRUCTION, AND IT WAS NOT READ ───────────
 *
 * This consulted the pillar assignment and then the model index, and **never
 * `reg.defaultId` at all.** Because `refreshModels()` deliberately enumerates
 * this machine first, `holders[0]` is `local` for every model that exists in
 * both places — so an operator who declared an accelerator and pressed "Make
 * default" got their own desktop, on every turn, with nothing anywhere saying
 * why. Reported from a live install on 2026-08-24: *"the model ran locally even
 * though I'd set the spark to be used."*
 *
 * The old preference order was defensible on its own terms — the same weights on
 * this machine answer faster than the same weights across a network — but it was
 * being applied as a rule ABOUT hardware to a question the operator had already
 * answered. A default is a declaration, in exactly the sense §2 of this file
 * gives that word, and a guess must not outrank one.
 *
 *   1. the pillar's assignment, if that host holds the model
 *   2. the operator's DEFAULT, if that host holds the model
 *   3. the first host recorded as holding it — local first, so with the default
 *      left at `local` (the shipped value) nothing changes for anybody
 *   4. the pillar's endpoint, else the default
 *
 * Step 4 is a fallback for an UNKNOWN model rather than for a missing one: the
 * index is an observation and may simply be stale, and refusing to try the host
 * the operator chose would turn a stale cache into an outage.
 */
export function baseForModel(model, pillar = null) {
    const holders = endpointsForModel(model);
    const reg = loadInferenceEndpoints();
    const assignedId = (pillar && reg.pillars?.[String(pillar).toLowerCase()]) || null;

    if (assignedId && holders.includes(assignedId)) return getEndpoint(assignedId).url;
    if (reg.defaultId && holders.includes(reg.defaultId)) return getEndpoint(reg.defaultId).url;
    if (holders.length) return getEndpoint(holders[0]).url;
    return getEndpoint(assignedId).url;
}

/**
 * The declared endpoint a base URL belongs to, or null.
 *
 * The egress check needs the endpoint's ID and BOUNDARY, and `baseForModel`
 * returns a URL. Looking it back up keeps one resolution path rather than making
 * every caller carry a pair.
 */
export function endpointForUrl(url) {
    const clean = String(url || '').replace(/\/+$/, '');
    return loadInferenceEndpoints().endpoints.find((e) => e.url.replace(/\/+$/, '') === clean) || null;
}
