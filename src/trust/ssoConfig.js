/**
 * src/trust/ssoConfig.js
 * ----------------------
 * Reads `vault/sso.json`, the operator's SSO declaration.
 *
 * ── ABSENT MEANS OFF, AND UNREADABLE MEANS OFF LOUDLY ───────────────────────
 *
 * A node with no `vault/sso.json` has SSO disabled, and that is the ordinary
 * case rather than a fault. A node with a file that cannot be parsed also has SSO
 * disabled — but it says so with the parse error, because a malformed config
 * silently behaving like an absent one is how an operator comes to believe SSO is
 * enforcing something it is not. Same rule the corporate policy follows.
 *
 * ── THE KEYS ARE SUPPLIED, NOT FETCHED ──────────────────────────────────────
 *
 * `jwks` is read from the file. CAIRN does not fetch the issuer's JWKS endpoint,
 * and the reason is the one stated across this feature: CAIRN verifies a token it
 * is handed, and does not participate in the login. A background fetcher would be
 * a network dependency in the authorisation path, and an outage in it would either
 * fail every login or — far worse — tempt someone to cache past expiry.
 *
 * `jwksUri` is recorded so the operator and the host application agree on which
 * endpoint is authoritative, and so a decision record can name it. Nothing here
 * calls it.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { VAULT_DIR } from '../../config/index.js';
import { SSO_PROVIDERS, issuerLooksLike } from './ssoProviders.js';

const SSO_PATH = () => path.join(process.env.CAIRN_VAULT_DIR || VAULT_DIR, 'sso.json');

let _cache = null;

/** Forget the parsed config. Used by the settings surface and by tests. */
export function clearSsoConfigCache() {
    _cache = null;
}

function disabled(reason, extra = {}) {
    return {
        enabled: false,
        reason,
        provider: null,
        issuer: null,
        audience: null,
        jwks: [],
        roleMap: {},
        ...extra,
    };
}

/**
 * @returns {Promise<{enabled: boolean, reason: string|null, provider: string|null,
 *   issuer: string|null, audience: string|null, jwks: object[], roleMap: object,
 *   warnings: string[]}>}
 */
export async function loadSsoConfig({ force = false } = {}) {
    if (_cache && !force) return _cache;

    let raw;
    try {
        raw = await fs.readFile(SSO_PATH(), 'utf8');
    } catch {
        _cache = disabled('No vault/sso.json, so SSO is off. This is the ordinary case, not a fault.');
        return _cache;
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        // Loud, and still disabled. An operator who wrote a config expects it to
        // do something, and silence here is how they come to believe it does.
        _cache = disabled(
            `vault/sso.json exists but is not valid JSON (${e.message}). SSO is OFF until it parses — ` +
                `a config that cannot be read is not a config that is being enforced.`,
        );
        return _cache;
    }

    if (parsed.enabled !== true) {
        _cache = disabled('vault/sso.json sets "enabled" to false.');
        return _cache;
    }

    const warnings = [];
    const missing = ['provider', 'issuer', 'audience'].filter((k) => !parsed[k]);
    if (missing.length) {
        _cache = disabled(
            `vault/sso.json is enabled but missing ${missing.join(', ')}. Every one of those is a check ` +
                `a token has to pass, so SSO stays OFF rather than running with a check removed.`,
        );
        return _cache;
    }

    if (!SSO_PROVIDERS[parsed.provider]) {
        _cache = disabled(
            `Unknown provider "${parsed.provider}". Known: ${Object.keys(SSO_PROVIDERS).join(', ')}.`,
        );
        return _cache;
    }

    // A shape mismatch is a warning and not a refusal: it is a cheap catch for an
    // Entra client id pointed at a Cognito issuer, and it runs on a string. The
    // signature is what establishes the issuer, so treating this as a control
    // would overstate it.
    if (!issuerLooksLike(parsed.provider, parsed.issuer)) {
        warnings.push(
            `The issuer "${parsed.issuer}" does not look like a ${SSO_PROVIDERS[parsed.provider].label} ` +
                `issuer. This is a shape check, not a security control — the signature decides — but it is ` +
                `usually a misconfiguration.`,
        );
    }

    const jwks = Array.isArray(parsed.jwks) ? parsed.jwks : [];
    if (jwks.length === 0) {
        warnings.push(
            `No \`jwks\` keys are configured, so every login will be refused with KEY_NOT_FOUND. CAIRN ` +
                `does not fetch ${parsed.jwksUri || 'the issuer JWKS endpoint'} itself: the host ` +
                `application supplies the keys.`,
        );
    }

    _cache = {
        enabled: true,
        reason: null,
        provider: parsed.provider,
        issuer: parsed.issuer,
        audience: parsed.audience,
        jwksUri: parsed.jwksUri ?? null,
        jwks,
        roleMap: parsed.roleMap && typeof parsed.roleMap === 'object' ? parsed.roleMap : {},
        warnings,
    };
    return _cache;
}
