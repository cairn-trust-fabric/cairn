/**
 * src/utils/languageRegistry.js
 * ------------------------------
 * The one place that knows what languages CRUCIBLE can run.
 *
 * Implements ADR-0013. Built-ins live here, operator-registered runtimes are
 * merged in from `vault/sandbox_languages.json`, and every consumer — the
 * sandbox, the detector, the capability probe, the settings panel — reads this
 * module rather than keeping its own list. Three hardcoded lists is how
 * `detectLanguage` came to know fewer languages than the executor, which turned
 * a Python request into `untitled.ps1` and then defended the mistake through
 * every downstream stage.
 *
 * ─── WHAT THIS MODULE IS DEFENDING ──────────────────────────────────────────
 *
 * A language definition is not configuration. It says what binary runs inside a
 * container on this machine, so it grants an execution primitive. The manifest is
 * therefore treated as code:
 *
 *   - SHA-256 pinned. `sandbox_languages.lock` records the hash the operator
 *     approved. If the manifest changes without the lock changing, every
 *     registered language is refused — not the changed one, all of them, because
 *     a tampered manifest tells you nothing trustworthy about its other entries.
 *   - Fail-closed. Missing lock, malformed JSON, unreadable file: nothing
 *     registers. The built-ins keep working, so CAIRN degrades rather than dying.
 *   - Built-ins cannot be shadowed. An entry named `python`, or claiming `.py`,
 *     or claiming the `py` fence, is REFUSED. Otherwise the registry is a way to
 *     repoint an existing language at an arbitrary image without adding anything
 *     that looks new — a better target than registering a language nobody expects.
 *
 * ─── WHY `run` IS ARGV ──────────────────────────────────────────────────────
 *
 * `docker run` is invoked with `execFile` and an argv array, so there is no host
 * shell for any of these values to be reinterpreted by. A `{{file}}` template in
 * a command STRING would put one back. Chaining, where a language needs it, is an
 * explicit `sh -c` element that runs inside the container:
 *
 *     ["sh", "-c", "rustc \"$0\" -o /tmp/out && /tmp/out", "{{file}}"]
 */

import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import { VAULT_DIR } from '../../config/index.js';

const MANIFEST_PATH = () => path.join(VAULT_DIR, 'sandbox_languages.json');
const LOCK_PATH = () => path.join(VAULT_DIR, 'sandbox_languages.lock');

/** Stable identifiers. Logged, asserted in tests, shown to the operator. */
export const REGISTRY_REFUSAL = {
    SHADOWS_BUILTIN: 'SHADOWS_BUILTIN',
    INVALID_ENTRY: 'INVALID_ENTRY',
    MANIFEST_INVALID: 'MANIFEST_INVALID',
    NOT_REGISTERED: 'MANIFEST_NOT_REGISTERED',
    HASH_MISMATCH: 'MANIFEST_INTEGRITY_VIOLATION',
    COLLISION: 'COLLIDES_WITH_ANOTHER_ENTRY',
};

/**
 * A conservative OCI reference: registry/namespace/name, optional :tag, optional
 * @sha256 digest. Nothing else.
 *
 * `execFile` already means an image name cannot reach a shell, so this is not
 * what stops injection — it stops a malformed or hostile value from becoming
 * confusing `docker` ARGUMENTS instead. A value starting with `-` would be read
 * as a flag, which is how argv-based calls get subverted when they do.
 */
const IMAGE_REF =
    /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

export function isValidImageRef(image) {
    return typeof image === 'string' && image.length > 0 && image.length <= 255 && IMAGE_REF.test(image);
}

/**
 * The languages CAIRN ships with. Not registrable, not overridable.
 *
 * `run` returns an argv ARRAY. The previous form was a shell string —
 * `` (f) => `python "${f}"` `` — which looked identical and was not: it made
 * quoting load-bearing, and the whole command line was then joined and handed to
 * a host shell.
 */
export const BUILTIN_LANGUAGES = {
    python: {
        displayName: 'Python 3.12',
        image: 'python:3.12-alpine',
        ext: '.py',
        memoryMb: 128,
        fences: ['python', 'py', 'python3'],
        run: (f) => ['python', f],
    },
    javascript: {
        displayName: 'JavaScript (Node 20)',
        image: 'node:20-alpine',
        ext: '.js',
        memoryMb: 128,
        fences: ['javascript', 'js', 'node', 'mjs', 'typescript', 'ts'],
        run: (f) => ['node', f],
    },
    // PowerShell 7 (pwsh) DOES run cross-platform in an official Microsoft Linux
    // image (~440MB). An earlier version of sandbox.js claimed "PowerShell has no
    // practical cross-platform Docker story" — true of Windows PowerShell 5.1,
    // wrong for pwsh. See WINDOWS_ONLY_SURFACE in sandbox.js for the caveat that
    // sends Windows-only scripts to a real VM instead.
    powershell: {
        displayName: 'PowerShell 7',
        image: 'mcr.microsoft.com/powershell:latest',
        ext: '.ps1',
        memoryMb: 512, // pwsh needs .NET runtime headroom; 128m OOMs it
        fences: ['powershell', 'ps1', 'pwsh', 'ps'],
        run: (f) => ['pwsh', '-NoProfile', '-File', f],
    },
};

export function isBuiltin(name) {
    return Object.prototype.hasOwnProperty.call(BUILTIN_LANGUAGES, String(name || '').toLowerCase());
}

const LANG_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const EXT_RE = /^\.[a-z0-9]{1,10}$/;
const FENCE_RE = /^[a-z0-9_+-]{1,20}$/;
export const FILE_PLACEHOLDER = '{{file}}';

/**
 * Is this entry safe and complete enough to register?
 *
 * Returns `{ok, errors}` — a LIST, not the first failure, because an operator
 * filling in a form should be told everything that is wrong in one pass rather
 * than discovering it one field at a time.
 *
 * Rule 5 of ADR-0013 lives here: an entry that cannot be DETECTED is refused.
 * Registering a runtime the detector cannot name reproduces §4 Round 4 — the
 * executor knows a language the detector does not, so requests get mistranslated
 * in silence and the wrong extension then reinforces the error.
 */
export function validateLanguageEntry(name, def, { existing = {} } = {}) {
    const errors = [];
    const key = String(name || '')
        .trim()
        .toLowerCase();

    if (!LANG_NAME.test(key)) {
        errors.push(
            `name must be lowercase letters, digits, dash or underscore, starting with a letter (got "${name}")`,
        );
    }
    if (isBuiltin(key)) {
        errors.push(
            `"${key}" is a built-in language and cannot be redefined. Overriding a built-in would let a manifest repoint an existing language at a different container image without adding anything that looks new.`,
        );
    }

    const d = def && typeof def === 'object' ? def : {};

    if (typeof d.displayName !== 'string' || !d.displayName.trim() || d.displayName.length > 64) {
        errors.push('displayName must be a non-empty string of at most 64 characters');
    }
    if (!isValidImageRef(d.image)) {
        errors.push(
            `image "${d.image}" is not a valid container reference (letters, digits, dots, dashes, slashes, optional :tag or @sha256 digest)`,
        );
    }
    if (typeof d.ext !== 'string' || !EXT_RE.test(d.ext)) {
        errors.push('ext must look like ".go" — a dot followed by 1-10 lowercase alphanumerics');
    }
    if (d.memoryMb !== undefined && (!Number.isFinite(Number(d.memoryMb)) || Number(d.memoryMb) <= 0)) {
        errors.push('memoryMb must be a positive number (it is clamped to 64-2048 regardless)');
    }

    // ── run: argv, and it must actually reference the file ──────────────────
    if (!Array.isArray(d.run) || d.run.length === 0) {
        errors.push(
            'run must be a non-empty ARGV ARRAY, e.g. ["go","run","{{file}}"]. A command string is refused because it would need a shell.',
        );
    } else if (!d.run.every((a) => typeof a === 'string')) {
        errors.push('every element of run must be a string');
    } else {
        if (d.run[0].startsWith('-')) {
            errors.push(`run[0] ("${d.run[0]}") may not start with "-" — it is the program, not a flag`);
        }
        const placeholders = d.run.filter((a) => a.includes(FILE_PLACEHOLDER)).length;
        if (placeholders === 0) {
            errors.push(
                `run must reference the script with ${FILE_PLACEHOLDER} somewhere, or the container would run without it`,
            );
        }
    }

    // ── detection: refuse what cannot be recognised ─────────────────────────
    if (!Array.isArray(d.fences) || d.fences.length === 0) {
        errors.push('fences must list at least one code-fence tag, e.g. ["go"]');
    } else if (!d.fences.every((f) => typeof f === 'string' && FENCE_RE.test(f))) {
        errors.push('every fence tag must be lowercase alphanumeric (dash, underscore and plus allowed)');
    }

    if (!Array.isArray(d.markers) || d.markers.length < 2) {
        errors.push(
            'markers must contain at least 2 content patterns. A language the detector cannot recognise from its code gets mistranslated silently — see ADR-0013 rule 5.',
        );
    } else {
        d.markers.forEach((m, i) => {
            if (!m || typeof m.pattern !== 'string' || typeof m.why !== 'string' || !m.why.trim()) {
                errors.push(`markers[${i}] must be {pattern: string, why: string}`);
                return;
            }
            if (m.pattern.length > 200) {
                errors.push(`markers[${i}].pattern is too long (max 200 characters)`);
                return;
            }
            try {
                // Compiled at validation time so a broken pattern is a registration
                // error rather than a crash on the first script that arrives.
                new RegExp(m.pattern);
            } catch (e) {
                errors.push(`markers[${i}].pattern is not a valid regular expression: ${e.message}`);
            }
        });
    }

    // ── collisions, against built-ins and against each other ────────────────
    const takenExt = new Map();
    const takenFence = new Map();
    for (const [n, b] of Object.entries(BUILTIN_LANGUAGES)) {
        takenExt.set(b.ext, n);
        for (const f of b.fences) takenFence.set(f, n);
    }
    for (const [n, e] of Object.entries(existing)) {
        if (n === key) continue;
        if (e?.ext) takenExt.set(e.ext, n);
        for (const f of e?.fences || []) takenFence.set(f, n);
    }
    if (d.ext && takenExt.has(d.ext)) {
        errors.push(
            `extension ${d.ext} already belongs to "${takenExt.get(d.ext)}". A filename is evidence the detector trusts above content, so two languages sharing one extension would make detection unresolvable.`,
        );
    }
    for (const f of Array.isArray(d.fences) ? d.fences : []) {
        if (takenFence.has(f)) {
            errors.push(`fence tag "${f}" already belongs to "${takenFence.get(f)}"`);
        }
    }

    return { ok: errors.length === 0, errors };
}

/** Turn a validated manifest entry into the shape sandbox.js consumes. */
function toRuntime(key, d) {
    return {
        name: key,
        displayName: d.displayName,
        image: d.image,
        ext: d.ext,
        memoryMb: Number(d.memoryMb) || 128,
        fences: [...d.fences],
        markers: d.markers.map((m) => ({ re: new RegExp(m.pattern, 'm'), why: m.why })),
        // Substitution happens on ARGV ELEMENTS, so the file path can never be
        // parsed as syntax no matter what it contains.
        run: (f) => d.run.map((a) => a.split(FILE_PLACEHOLDER).join(f)),
        source: 'registered',
    };
}

function builtinRuntime(key) {
    const b = BUILTIN_LANGUAGES[key];
    return { name: key, ...b, markers: [], source: 'builtin' };
}

let cache = null;

/**
 * Load built-ins plus whatever the manifest legitimately adds.
 *
 * Never throws. A broken or unregistered manifest yields built-ins only, plus a
 * populated `refusals` array — because the operator needs to be told that the
 * languages they registered are not active, and silence would look identical to
 * "there were none".
 */
export async function loadRegistry({ force = false } = {}) {
    if (cache && !force) return cache;

    const languages = {};
    for (const key of Object.keys(BUILTIN_LANGUAGES)) languages[key] = builtinRuntime(key);

    const result = {
        languages,
        refusals: [],
        integrity: { state: 'no-manifest', manifestHash: null, lockHash: null, registeredBy: null },
    };

    let raw;
    try {
        raw = await fs.readFile(MANIFEST_PATH(), 'utf8');
    } catch (e) {
        if (e.code !== 'ENOENT') {
            result.integrity = {
                state: 'unreadable',
                manifestHash: null,
                lockHash: null,
                registeredBy: null,
            };
            result.refusals.push({
                language: null,
                reason: REGISTRY_REFUSAL.MANIFEST_INVALID,
                detail: `sandbox_languages.json could not be read: ${e.message}. No registered languages are active.`,
            });
        }
        cache = result;
        return result;
    }

    const manifestHash = createHash('sha256').update(raw).digest('hex');
    result.integrity.manifestHash = manifestHash;

    // ── integrity: the manifest must be the one that was approved ───────────
    let lock = null;
    try {
        lock = JSON.parse(await fs.readFile(LOCK_PATH(), 'utf8'));
    } catch {
        /* absent or unreadable — handled as not-registered below */
    }
    result.integrity.lockHash = lock?.sha256 || null;
    result.integrity.registeredBy = lock?.registeredBy || null;

    if (!lock?.sha256) {
        result.integrity.state = 'unregistered';
        result.refusals.push({
            language: null,
            reason: REGISTRY_REFUSAL.NOT_REGISTERED,
            detail:
                'sandbox_languages.json exists but has never been registered, so none of its languages are active. ' +
                'A file that decides what executes has to be approved, not merely present. Register it from Settings.',
        });
        cache = result;
        return result;
    }
    if (lock.sha256 !== manifestHash) {
        result.integrity.state = 'tampered';
        // ALL of them, not just a changed entry. A manifest that was edited
        // outside the approval path tells you nothing trustworthy about the
        // entries that happen to look unchanged.
        result.refusals.push({
            language: null,
            reason: REGISTRY_REFUSAL.HASH_MISMATCH,
            detail:
                'sandbox_languages.json has changed since it was approved, so every registered language is disabled. ' +
                'Review the file and re-register it from Settings if the change was intended.',
        });
        cache = result;
        return result;
    }
    result.integrity.state = 'registered';

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        result.integrity.state = 'invalid';
        result.refusals.push({
            language: null,
            reason: REGISTRY_REFUSAL.MANIFEST_INVALID,
            detail: `sandbox_languages.json is not valid JSON (${e.message}). No registered languages are active.`,
        });
        cache = result;
        return result;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        result.integrity.state = 'invalid';
        result.refusals.push({
            language: null,
            reason: REGISTRY_REFUSAL.MANIFEST_INVALID,
            detail: 'sandbox_languages.json must be a JSON object mapping language names to definitions.',
        });
        cache = result;
        return result;
    }

    // Validated one at a time and against the ones already accepted, so a later
    // entry cannot claim an extension an earlier one took.
    const accepted = {};
    for (const [rawKey, def] of Object.entries(parsed)) {
        const key = String(rawKey).trim().toLowerCase();
        const { ok, errors } = validateLanguageEntry(key, def, { existing: accepted });
        if (!ok) {
            result.refusals.push({
                language: key,
                reason: isBuiltin(key) ? REGISTRY_REFUSAL.SHADOWS_BUILTIN : REGISTRY_REFUSAL.INVALID_ENTRY,
                detail: errors.join('; '),
            });
            continue;
        }
        accepted[key] = def;
        languages[key] = toRuntime(key, def);
    }

    cache = result;
    return result;
}

/** Drop the cached view. Called after a successful register/remove. */
export function invalidateRegistry() {
    cache = null;
}

export async function getLanguage(name) {
    const { languages } = await loadRegistry();
    return languages[String(name || '').toLowerCase()] || null;
}

export async function allLanguages() {
    const { languages } = await loadRegistry();
    return languages;
}

/** Raw manifest contents, for editing. Empty object when there is none. */
export async function readManifest() {
    try {
        return JSON.parse(await fs.readFile(MANIFEST_PATH(), 'utf8'));
    } catch {
        return {};
    }
}

/**
 * Write the manifest AND the lock together, in that order.
 *
 * The lock is written second and from the bytes that were actually written, not
 * from the object that was serialised — so a partial or altered write produces a
 * mismatch and fails closed on the next load, rather than a lock that certifies
 * something other than what is on disk.
 */
async function writeManifestAndLock(manifest, registeredBy) {
    const serialised = JSON.stringify(manifest, null, 2);
    await fs.mkdir(path.dirname(MANIFEST_PATH()), { recursive: true });
    await fs.writeFile(MANIFEST_PATH(), serialised, 'utf8');

    const onDisk = await fs.readFile(MANIFEST_PATH(), 'utf8');
    const hash = createHash('sha256').update(onDisk).digest('hex');
    await fs.writeFile(
        LOCK_PATH(),
        JSON.stringify({ sha256: hash, registeredBy, registeredAt: new Date().toISOString() }, null, 2),
        'utf8',
    );
    invalidateRegistry();
    return hash;
}

/**
 * Register or update one language. Operator action only — see ADR-0013 rule 2.
 *
 * There is deliberately no tool that reaches this. Granting an execution
 * primitive is not a tool call, and an approval prompt reading "write a JSON
 * config" would not be asking the operator the question they are actually being
 * asked.
 */
export async function registerLanguage(name, def, { registeredBy = 'operator' } = {}) {
    const key = String(name || '')
        .trim()
        .toLowerCase();
    const manifest = await readManifest();
    const existing = { ...manifest };
    delete existing[key];

    const { ok, errors } = validateLanguageEntry(key, def, { existing });
    if (!ok) return { registered: false, errors };

    manifest[key] = {
        displayName: def.displayName,
        image: def.image,
        ext: def.ext,
        memoryMb: Number(def.memoryMb) || 128,
        fences: def.fences,
        markers: def.markers,
        run: def.run,
    };
    const hash = await writeManifestAndLock(manifest, registeredBy);
    return { registered: true, errors: [], manifestHash: hash };
}

export async function removeLanguage(name, { registeredBy = 'operator' } = {}) {
    const key = String(name || '')
        .trim()
        .toLowerCase();
    if (isBuiltin(key)) {
        return { removed: false, errors: [`"${key}" is built in and cannot be removed.`] };
    }
    const manifest = await readManifest();
    if (!(key in manifest)) return { removed: false, errors: [`"${key}" is not registered.`] };
    delete manifest[key];
    await writeManifestAndLock(manifest, registeredBy);
    return { removed: true, errors: [] };
}
