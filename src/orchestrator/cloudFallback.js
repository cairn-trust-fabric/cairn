/**
 * src/orchestrator/cloudFallback.js
 * ----------------------------------
 * Why a turn is being routed locally instead of by the cloud router — said once,
 * and used everywhere the turn has to explain itself.
 *
 * ── WHY THIS IS ITS OWN MODULE (2.10.10) ────────────────────────────────────
 *
 * The orchestrator already classified the cause precisely — no key, a rate
 * limit, a rejected key, a retired model name, or a genuine network failure —
 * and put that in the status line. Then, if the LOCAL model failed too, the
 * reply the user actually read said "I could not reach the cloud router"
 * regardless. The 2.10.9 clean-machine walk met it in Offline Mode, where no
 * key was ever given and there is no cloud router to reach: the reply implied
 * a network failure that had not happened, beneath a status line that had
 * already said the true reason (HANDOVER §148.4).
 *
 * Two texts describing one fact is how they drifted. So the classification
 * lives here, returns both the long reason (the status line, unchanged) and
 * the short cause (the opening of a failure reply), and both are derived from
 * the same branch.
 */

/**
 * @param {object} p
 * @param {boolean} p.hasKey       whether a cloud API key is configured
 * @param {string}  [p.message]    the error the cloud call raised
 * @param {string}  [p.cloudModel] the configured cloud model name
 * @returns {{ kind: string, reason: string, short: string }}
 */
export function classifyCloudFallback({ hasKey, message = '', cloudModel = '' }) {
    const msg = String(message || '');

    if (!hasKey) {
        return {
            kind: 'no_key',
            reason:
                'No cloud API key is configured, so planning is running on the local model only. ' +
                'Add a key under Settings → Cloud for stronger routing and planning; ' +
                'CAIRN works without one, but quality is noticeably lower.',
            short: 'No cloud API key is configured, so this request could only be routed by the local model',
        };
    }
    if (/429|quota|rate limit/i.test(msg)) {
        return {
            kind: 'rate_limited',
            reason:
                'The cloud provider returned a rate limit or quota error after 3 attempts, so this request is being handled locally. ' +
                'Retry shortly, or check your plan limits.',
            short: 'The cloud router returned a rate limit or quota error',
        };
    }
    if (/401|403|invalid.*key|API key/i.test(msg)) {
        return {
            kind: 'key_rejected',
            reason: 'The cloud provider rejected the configured API key. Check it under Settings → Cloud. Running locally meanwhile.',
            short: 'The cloud provider rejected the configured API key',
        };
    }
    if (/404|is not found for API version|not supported for generateContent/i.test(msg)) {
        // A retired or mistyped model name. This was previously swept into
        // "could not be reached", which is actively misleading: the provider
        // WAS reached and the key WAS accepted, so every diagnostic points
        // somewhere healthy while the one wrong string goes unmentioned.
        const named = msg.match(/models\/([\w.-]+)/i);
        return {
            kind: 'model_not_found',
            reason:
                `The cloud provider was reached and the API key is valid, but the configured model ` +
                `${named ? `'${named[1]}'` : `'${cloudModel}'`} does not exist or no longer supports this API. ` +
                `Model names are retired over time. Pick a current one under Settings → Cloud. Running locally meanwhile.`,
            short: 'The configured cloud model does not exist or no longer supports this API',
        };
    }
    return {
        kind: 'unreachable',
        reason: `The cloud provider could not be reached (${msg}). Running locally.`,
        short: 'I could not reach the cloud router',
    };
}
