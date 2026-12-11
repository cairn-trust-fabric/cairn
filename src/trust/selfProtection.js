/**
 * src/trust/selfProtection.js
 * ----------------------------
 * The agent may not read or change the files that decide what CAIRN permits.
 *
 * ── THE FINDING (2.10.11, HANDOVER §150) ────────────────────────────────────
 *
 * Reading NVIDIA's Open Agent Safety Platform against the code: its second
 * principle is that enforcement must sit "out of band — the controls do not
 * live inside, or within reach of the agent". CAIRN's did not.
 *
 *   - tools/fileops.js allowed writes anywhere under the user's home folder,
 *     which on an installed copy contains the vault
 *     (%APPDATA%\cairn-trust-fabric\vault). Tested: resolveSafePath ALLOWED
 *     vault\egress_policy.json.
 *   - egressGate.loadPolicy() let that file REPLACE the default policy, and a
 *     secret was refused only because the default listed it under `deny`.
 *
 * So a model-driven write the operator approved could widen what leaves the
 * machine, credentials included. The gate already knew the vault was "a
 * directory the gate does not specially protect" (governanceGate.js, ADR-0021
 * §4) and made principal.json able only to remove privileges for that reason.
 * The egress policy never got the same treatment, and the vault itself was
 * reachable by every file tool and every shell command.
 *
 * ── ONE RULE, TWO PLACES THAT MUST AGREE ────────────────────────────────────
 *
 * The file tools refuse a protected path when it is RESOLVED; the governance
 * gate refuses an invocation whose arguments or payload NAME one — which is the
 * route the file tools cannot see, a shell command writing the file. Both read
 * this module. Two copies of one security check is how the weaker one ends up
 * on the path that matters, and this codebase has paid for that lesson before.
 *
 * ── WHAT IS PROTECTED ───────────────────────────────────────────────────────
 *
 * The whole vault, EXCEPT the folders that are the agent's workspace by design:
 * saved scripts (which the script tools read and run), uploads, scratch and the
 * Knowledge folder. Everything else there is CAIRN's own state: policy,
 * identity, approvals, keys, licence, audit, ledger and memory.
 *
 * A path is recognised however it is written — absolute, with either slash, in
 * any case, or through a variable such as `$env:APPDATA\cairn-trust-fabric\vault`
 * — by matching the vault's last two path segments rather than its full path.
 * A small set of file names distinctive to CAIRN is also refused when named on
 * its own. Generic names (`node.json`, `audit.jsonl`) are protected only as
 * paths inside the vault, never by name alone, because a user's own project may
 * well contain a file called that.
 *
 * ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
 *
 * It is string recognition, not an operating-system boundary. A payload that
 * assembles the path from fragments at run time will not be recognised here.
 * That is why egressGate also refuses secrets and vault contents IN CODE,
 * whatever any policy file says: the file can no longer be used to let a
 * secret out, however it came to be written. Out-of-band enforcement in the
 * NVIDIA sense — a separate principal the agent cannot reach — is not built.
 */

import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

/** Vault folders that are the agent's workspace by design. Case-insensitive. */
export const AGENT_WORKSPACE_DIRS = Object.freeze([
    'scripts',
    'uploads',
    'uploads_temp',
    'scratch',
    'Knowledge',
]);

/**
 * Names distinctive enough to CAIRN to refuse wherever they appear. Every one is
 * a file that decides what CAIRN permits, who it trusts, or what it has already
 * approved.
 */
export const CONTROL_FILE_NAMES = Object.freeze([
    'egress_policy.json',
    'corporate_policy.json',
    'protectedTargets.json',
    'mcpInboundClients.json',
    'inferenceEndpoints.json',
    'secrets.enc.json',
    'approved_commands.json',
    'approved_plans.json',
    'mcp_servers.json',
]);

// ── EVERYTHING THAT CAN BE DONE ONCE IS DONE ONCE (2.10.12) ────────────────
//
// This runs on every gate decision. 2.10.11 built nine RegExps and re-resolved
// the vault path on each call; the published gate figure rose by 0.02–0.03 ms
// and was stated as slower. The patterns are now compiled at load, the vault's
// tail is cached per location, and the slash-normalising pass is skipped when
// the text does not even contain the vault folder's own name. Recognition is
// unchanged: tests/self_protection.test.js holds the same positive and negative
// cases it held before.

// ── AND WHAT 2.10.12 STILL DID ON EVERY CALL (2.10.13) ─────────────────────
//
// Measured per scenario inside real gate calls, the check still cost ~4 µs, and
// half of it was reading CAIRN_VAULT_DIR from the environment — a system call on
// Windows, ~2 µs with the caches as a gate decision leaves them. Lower-casing
// the whole text was another 0.7 µs. Deleting both put read, write,
// already-CRITICAL and denied level with 2.10.10 in interleaved runs; deleting
// the whole block did no better. So:
//
//   - The vault's location is resolved ONCE per process, at first use. It is
//     fixed for the process: src/desktop/main.js and config/index.js set it
//     before anything imports this module, and nothing changes it afterwards —
//     tests/self_protection.test.js fails if anything in src/ starts to. A test
//     that moves the vault mid-file calls __resetVaultLocationForTests().
//     isProtectedVaultPath and findProtectedReference share the one value, so
//     the file tools and the gate still protect the same place.
//   - The text is lower-cased only when it contains the vault folder's name,
//     tested case-insensitively by a pattern compiled once per location.

let resolvedVaultDir = null;

function currentVaultDir() {
    if (resolvedVaultDir === null) resolvedVaultDir = path.resolve(process.env.CAIRN_VAULT_DIR || VAULT_DIR);
    return resolvedVaultDir;
}

/** Re-read CAIRN_VAULT_DIR on the next call. For a test that moves the vault. */
export function __resetVaultLocationForTests() {
    resolvedVaultDir = null;
}

const tailCache = new Map();

/**
 * The vault's last two segments and its own folder name, lower-cased, and a
 * case-insensitive pattern for that name.
 */
function vaultTail(vaultDir) {
    let t = tailCache.get(vaultDir);
    if (!t) {
        const parts = path.resolve(vaultDir).split(path.sep).filter(Boolean);
        const last = (parts[parts.length - 1] || '').toLowerCase();
        t = {
            tail: parts.slice(-2).join('/').toLowerCase(),
            last,
            lastRe: last ? new RegExp(escapeRegExp(last), 'i') : null,
        };
        tailCache.set(vaultDir, t);
    }
    return t;
}

const SEGMENT_BEFORE = /[/\s"'`=:(]/;
const SEGMENT_AFTER = /[/\s"'`;|&<>)]/;
const FIRST_SEGMENT = /^[^/\s"'`;|&<>)]*/;

const WORKSPACE_LOWER = AGENT_WORKSPACE_DIRS.map((d) => d.toLowerCase());

/**
 * Is this RESOLVED path inside the vault and outside the agent's workspace?
 * Used by the file tools after they resolve what they were given.
 */
export function isProtectedVaultPath(resolved, vaultDir = currentVaultDir()) {
    const norm = (p) => path.resolve(p).split(path.sep).join('/').toLowerCase();
    const target = norm(resolved);
    const vault = norm(vaultDir);
    if (target !== vault && !target.startsWith(`${vault}/`)) return false;
    if (target === vault) return true;
    const first = target.slice(vault.length + 1).split('/')[0];
    return !WORKSPACE_LOWER.includes(first);
}

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every control name in one pattern, compiled once. A whole name, not a fragment. */
const CONTROL_NAME_RE = new RegExp(
    `(?:^|[^A-Za-z0-9_.-])(${CONTROL_FILE_NAMES.map(escapeRegExp).join('|')})(?=$|[^A-Za-z0-9_.-])`,
    'i',
);
const CANONICAL_NAME = new Map(CONTROL_FILE_NAMES.map((n) => [n.toLowerCase(), n]));

/**
 * Does this TEXT — a tool's arguments and payload — name a protected vault path
 * or a CAIRN control file? Returns `{ hit, what }`, where `what` says which, so
 * a refusal can tell the operator exactly what was recognised.
 */
export function findProtectedReference(text, vaultDir = currentVaultDir()) {
    const raw = String(text ?? '');

    // The vault's last two segments, e.g. "cairn-trust-fabric/vault". Matching
    // the tail rather than the full path is what catches `$env:APPDATA\...`,
    // `%APPDATA%\...` and `~\AppData\...` as well as the absolute form. If the
    // text does not contain the vault folder's own name at all, no spelling of
    // the vault can be in it, and the normalising pass is skipped.
    const { tail, lastRe } = vaultTail(vaultDir);
    if (lastRe && lastRe.test(raw)) {
        // JSON-escaped backslashes (`\\`) and single backslashes both become `/`.
        const hay = raw.toLowerCase().replace(/\\+/g, '/');
        let at = hay.indexOf(tail);
        while (at !== -1) {
            const before = at === 0 ? '' : hay[at - 1];
            const afterIdx = at + tail.length;
            const after = hay[afterIdx] ?? '';
            // A whole path segment, not a substring of a longer name.
            if (
                (before === '' || SEGMENT_BEFORE.test(before)) &&
                (after === '' || SEGMENT_AFTER.test(after))
            ) {
                const rest = hay.slice(afterIdx).replace(/^\//, '');
                const first = (rest.match(FIRST_SEGMENT) || [''])[0];
                if (!WORKSPACE_LOWER.includes(first)) {
                    return { hit: true, what: first ? `vault/${first}` : 'the vault itself' };
                }
            }
            at = hay.indexOf(tail, at + 1);
        }
    }

    const m = CONTROL_NAME_RE.exec(raw);
    if (m) return { hit: true, what: CANONICAL_NAME.get(m[1].toLowerCase()) || m[1] };
    return { hit: false, what: null };
}
