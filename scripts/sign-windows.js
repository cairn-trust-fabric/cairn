/**
 * scripts/sign-windows.js
 * ------------------------
 * The Windows signing hook, built BEFORE there is a certificate to use it.
 *
 * `electron-builder.json` names this file as `win.sign`, so electron-builder calls
 * it for every signable file it packages. With no certificate configured it does
 * nothing and says so once — which is exactly today's behaviour, unchanged. The
 * day a certificate exists, signing is turned on by setting environment variables
 * and nothing in this repository is edited.
 *
 * ── WHY THIS EXISTS BEFORE THE CERTIFICATE DOES ─────────────────────────────
 *
 * `docs/V3-EXECUTION-PLAN.md` A1 is BLOCKED on the operator buying a certificate,
 * and says the pipeline should be built first so that the day it arrives is a
 * configuration change and not a project. This is that pipeline.
 *
 * **Nothing here has ever signed a file.** There is no certificate on this machine
 * and none in CI. What IS tested is the decision — `resolveSigningMode()` is pure,
 * exported, and driven in both directions by `tests/release_signature.test.js`.
 * The invocation of `signtool` itself is untested and `docs/CLAIMS.md` says so.
 *
 * ── THE RULE THAT MATTERS: HALF-CONFIGURED MUST ABORT ───────────────────────
 *
 * The obvious way to write this hook is "sign if you can, skip if you can't". That
 * is the wrong shape, and it is this project's characteristic defect wearing a
 * release process: an operator who sets two of the three Azure variables, or spells
 * one wrong, would get a BUILD THAT SUCCEEDS and installers that are silently
 * unsigned — while believing the opposite, because they configured signing and no
 * error was raised.
 *
 * So there are two states and no third. Either nothing is configured, which is a
 * declared and reported no-op, or signing is configured — and then a configuration
 * that cannot be carried out **throws and fails the build**. `signtool` failing on
 * a single file fails the build for the same reason.
 *
 * ── WHY signtool AND NOT A LIBRARY ──────────────────────────────────────────
 *
 * Since June 2023 the CA/Browser Forum has required every code-signing private key,
 * OV and EV alike, to live on FIPS 140-2 Level 2 hardware. There is no key file to
 * hand a library. The key is reached through a token's CSP, an HSM, or Microsoft's
 * Trusted Signing service, and `signtool` is what speaks to all three.
 *
 * Consequently this file never sees, reads, or writes key material — it names a
 * certificate that Windows already holds and lets Windows use it.
 */

import { execFileSync } from 'child_process';

/** Public timestamping authority. Fixed unless the operator overrides it. */
const DEFAULT_TIMESTAMP_URL = 'http://timestamp.digicert.com';

/** Trusted Signing issues 72-hour certificates, so its timestamps come from Microsoft. */
const AZURE_TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com';

/**
 * Every variable that means "the operator intends to sign".
 *
 * Presence of ANY of these switches the hook from no-op to required. That is what
 * makes a typo loud: `CAIRN_SIGN_CERT_SUBJEC` sets nothing and signing stays off,
 * but the operator who set `CAIRN_SIGN_TIMESTAMP_URL` beside it gets a refusal
 * naming what is missing rather than an unsigned build.
 */
const INTENT_VARS = [
    'CAIRN_SIGN_CERT_SHA1',
    'CAIRN_SIGN_CERT_SUBJECT',
    'CAIRN_SIGN_TIMESTAMP_URL',
    'AZURE_CODE_SIGNING_ENDPOINT',
    'AZURE_CODE_SIGNING_ACCOUNT',
    'AZURE_CODE_SIGNING_PROFILE',
];

const has = (env, k) => typeof env[k] === 'string' && env[k].trim() !== '';

/**
 * Decide what signing this environment asks for.
 *
 * Pure, and the only place the decision is made. Returns one of:
 *
 *   { mode: 'off' }        nothing configured; the hook is a no-op
 *   { mode: 'signtool' }   a certificate Windows already holds, by hash or subject
 *   { mode: 'azure' }      Microsoft Trusted Signing
 *   { mode: 'error' }      signing was asked for and cannot be carried out
 *
 * @param {Record<string,string|undefined>} env
 */
export function resolveSigningMode(env = process.env) {
    const intended = INTENT_VARS.filter((k) => has(env, k));
    if (intended.length === 0) return { mode: 'off', intended: [], problems: [] };

    const azureVars = [
        'AZURE_CODE_SIGNING_ENDPOINT',
        'AZURE_CODE_SIGNING_ACCOUNT',
        'AZURE_CODE_SIGNING_PROFILE',
    ];
    const azureSet = azureVars.filter((k) => has(env, k));
    const signtoolSet = ['CAIRN_SIGN_CERT_SHA1', 'CAIRN_SIGN_CERT_SUBJECT'].filter((k) => has(env, k));

    // Both mechanisms configured at once. Picking one would mean signing with a
    // certificate the operator did not mean to use, which is worse than refusing.
    if (azureSet.length > 0 && signtoolSet.length > 0) {
        return {
            mode: 'error',
            intended,
            problems: [
                `Both Trusted Signing (${azureSet.join(', ')}) and a local certificate ` +
                    `(${signtoolSet.join(', ')}) are configured. Set one mechanism, not two — ` +
                    `guessing which you meant would sign with a certificate you did not choose.`,
            ],
        };
    }

    if (azureSet.length > 0) {
        const missing = azureVars.filter((k) => !has(env, k));
        if (missing.length) {
            return {
                mode: 'error',
                intended,
                problems: [
                    `Trusted Signing is partly configured: ${missing.join(', ')} ${
                        missing.length === 1 ? 'is' : 'are'
                    } not set. A partly configured signer would produce an UNSIGNED build that ` +
                        `reported success, so the build stops here instead.`,
                ],
            };
        }
        return {
            mode: 'azure',
            intended,
            problems: [],
            endpoint: env.AZURE_CODE_SIGNING_ENDPOINT.trim(),
            account: env.AZURE_CODE_SIGNING_ACCOUNT.trim(),
            profile: env.AZURE_CODE_SIGNING_PROFILE.trim(),
            timestampUrl: (env.CAIRN_SIGN_TIMESTAMP_URL || AZURE_TIMESTAMP_URL).trim(),
        };
    }

    if (signtoolSet.length === 0) {
        return {
            mode: 'error',
            intended,
            problems: [
                `${intended.join(', ')} ${intended.length === 1 ? 'is' : 'are'} set, which asks for ` +
                    `signing, but no certificate is named. Set CAIRN_SIGN_CERT_SHA1 (preferred — a ` +
                    `thumbprint identifies one certificate) or CAIRN_SIGN_CERT_SUBJECT.`,
            ],
        };
    }

    // Both a thumbprint and a subject. Not an error — the thumbprint wins, because
    // a subject string can match more than one certificate in a store and a
    // thumbprint cannot — but the operator is told which one was used.
    return {
        mode: 'signtool',
        intended,
        problems: [],
        sha1: has(env, 'CAIRN_SIGN_CERT_SHA1') ? env.CAIRN_SIGN_CERT_SHA1.trim() : null,
        subject: has(env, 'CAIRN_SIGN_CERT_SUBJECT') ? env.CAIRN_SIGN_CERT_SUBJECT.trim() : null,
        timestampUrl: (env.CAIRN_SIGN_TIMESTAMP_URL || DEFAULT_TIMESTAMP_URL).trim(),
    };
}

/**
 * The `signtool sign` arguments for a resolved mode. Pure, so the flags that
 * decide whether a signature outlives its certificate are readable in a test
 * rather than only in a build log.
 *
 * `/fd sha256` and `/td sha256` are the file and timestamp digests. `/tr` is a
 * TIMESTAMPING authority and is not optional: an untimestamped signature stops
 * verifying the day the certificate expires, so every copy already installed
 * would begin failing verification at once.
 */
export function signToolArgs(resolved, filePath) {
    if (resolved.mode === 'signtool') {
        const identify = resolved.sha1 ? ['/sha1', resolved.sha1] : ['/n', resolved.subject];
        return [
            'sign',
            ...identify,
            '/fd',
            'sha256',
            '/tr',
            resolved.timestampUrl,
            '/td',
            'sha256',
            filePath,
        ];
    }
    if (resolved.mode === 'azure') {
        // Trusted Signing signs through a dlib rather than a local key. The
        // metadata file names the account and profile; Azure credentials reach it
        // through the environment, and are never read here.
        return [
            'sign',
            '/v',
            '/debug',
            '/fd',
            'sha256',
            '/tr',
            resolved.timestampUrl,
            '/td',
            'sha256',
            '/dlib',
            'Azure.CodeSigning.Dlib.dll',
            '/dmdf',
            resolved.metadataPath ?? 'azure-signing-metadata.json',
            filePath,
        ];
    }
    throw new Error(`signToolArgs called for mode "${resolved.mode}", which does not sign.`);
}

let announced = false;

/**
 * electron-builder's custom Windows sign hook.
 *
 * @param {{path: string}} configuration the file electron-builder wants signed
 */
export default async function signWindows(configuration) {
    const resolved = resolveSigningMode(process.env);

    if (resolved.mode === 'error') {
        // Fails the whole build. See the header: the alternative is an unsigned
        // installer produced by an operator who configured signing.
        throw new Error(
            `Windows signing is configured but cannot run:\n  - ${resolved.problems.join('\n  - ')}`,
        );
    }

    if (resolved.mode === 'off') {
        if (!announced) {
            announced = true;
            console.log(
                '  [sign] No code-signing certificate is configured, so binaries are UNSIGNED.\n' +
                    '  [sign] This is the declared state — docs/CLAIMS.md, "The binaries are code-signed".\n' +
                    '  [sign] Windows will warn on first run. Set CAIRN_SIGN_CERT_SHA1 or the\n' +
                    '  [sign] AZURE_CODE_SIGNING_* variables to turn signing on.',
            );
        }
        return;
    }

    const args = signToolArgs(resolved, configuration.path);
    try {
        execFileSync('signtool', args, { stdio: 'inherit' });
    } catch (e) {
        // Never swallowed. A file that failed to sign inside a build that succeeded
        // is the exact artefact this hook exists to make impossible.
        throw new Error(`signtool failed for ${configuration.path}: ${e.message}`);
    }
}
