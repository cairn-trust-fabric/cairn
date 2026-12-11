/**
 * src/economics/budget.js
 * -----------------------
 * Phase 1 of ADR-0010: Cloud Spend Budgets & Gateway Usage Limits.
 *
 * Enforces configurable daily and monthly dollar limits on cloud LLM egress.
 *
 * PRINCIPLES:
 * 1. Measure First, Enforce Honestly: Spend is calculated from measured ledger
 *    records (decision_ledger where decision = 'CLOUD_SPEND'), not estimates.
 * 2. Default-Deny on Breach: If spend exceeds the operator's ceiling, cloud calls
 *    are blocked or re-routed to local models according to policy.
 * 3. Local Execution Remains Free: Local Ollama calls are never budgeted or blocked.
 * 4. Transparent Disclosure: When a limit is hit, the exact limit, accumulated spend,
 *    and action taken are recorded in the COMPASS audit trail.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

const BUDGET_FILE = path.join(VAULT_DIR, 'budget.json');

const DEFAULT_BUDGET = {
    dailyLimitUSD: null,
    monthlyLimitUSD: null,
    softAlertThresholdPercent: 80,
    actionOnExceeded: 'fallback_to_local', // 'fallback_to_local' | 'block'
    currency: 'USD',
};

/**
 * Load the operator's budget configuration from vault/budget.json.
 */
export async function loadBudgetConfig() {
    try {
        const raw = await fs.readFile(BUDGET_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        return {
            ...DEFAULT_BUDGET,
            ...parsed,
        };
    } catch {
        return { ...DEFAULT_BUDGET };
    }
}

/**
 * Save budget configuration to vault/budget.json.
 */
export async function saveBudgetConfig(updates = {}) {
    const current = await loadBudgetConfig();
    const next = {
        ...current,
        ...updates,
        dailyLimitUSD:
            updates.dailyLimitUSD !== undefined &&
            updates.dailyLimitUSD !== null &&
            updates.dailyLimitUSD !== ''
                ? Math.max(0, Number(updates.dailyLimitUSD))
                : null,
        monthlyLimitUSD:
            updates.monthlyLimitUSD !== undefined &&
            updates.monthlyLimitUSD !== null &&
            updates.monthlyLimitUSD !== ''
                ? Math.max(0, Number(updates.monthlyLimitUSD))
                : null,
        softAlertThresholdPercent:
            updates.softAlertThresholdPercent !== undefined
                ? Math.min(100, Math.max(1, Number(updates.softAlertThresholdPercent) || 80))
                : current.softAlertThresholdPercent,
        actionOnExceeded: updates.actionOnExceeded === 'block' ? 'block' : 'fallback_to_local',
    };

    await fs.mkdir(path.dirname(BUDGET_FILE), { recursive: true });
    await fs.writeFile(BUDGET_FILE, JSON.stringify(next, null, 2), 'utf8');
    return next;
}

/**
 * Calculate accumulated spend from the decision ledger.
 *
 * @param {Object} options
 * @param {Date} [options.now]
 * @returns {Promise<{dailySpend: number, monthlySpend: number, unmeasuredDaily: number, unmeasuredMonthly: number, currency: string}>}
 */
export async function calculateSpend({ now = new Date() } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const startOfDay = new Date(
        Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate()),
    ).toISOString();
    const startOfMonth = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1)).toISOString();

    let rows = [];
    try {
        const { getDb, initDb } = await import('../memory/db.js');
        initDb();
        const db = getDb();
        const stmt = db.prepare(`
            SELECT timestamp, outcome, payload 
            FROM decision_ledger 
            WHERE decision = 'CLOUD_SPEND' 
              AND timestamp >= ?
        `);
        rows = stmt.all(startOfMonth) || [];
    } catch {
        // If db is not yet initialized or memory is unavailable, return zeroes
        return {
            dailySpend: 0,
            monthlySpend: 0,
            unmeasuredDaily: 0,
            unmeasuredMonthly: 0,
            currency: 'USD',
        };
    }

    let dailySpend = 0;
    let monthlySpend = 0;
    let unmeasuredDaily = 0;
    let unmeasuredMonthly = 0;

    for (const r of rows) {
        let p = null;
        try {
            p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
        } catch {
            continue;
        }

        const isToday = r.timestamp >= startOfDay;
        if (p && p.measured && typeof p.cost === 'number' && Number.isFinite(p.cost)) {
            monthlySpend += p.cost;
            if (isToday) dailySpend += p.cost;
        } else {
            monthlySpend += 0;
            unmeasuredMonthly++;
            if (isToday) unmeasuredDaily++;
        }
    }

    return {
        dailySpend: Number(dailySpend.toFixed(6)),
        monthlySpend: Number(monthlySpend.toFixed(6)),
        unmeasuredDaily,
        unmeasuredMonthly,
        currency: 'USD',
    };
}

/**
 * The daily cloud spend ceiling a signed corporate policy imposes, if any.
 *
 * ── WHY THIS RULE IS ENFORCED HERE AND NOT AT THE GOVERNANCE GATE ───────────
 * `maxDailyCloudSpendUsd` was declared in the signed policy schema on
 * 2026-08-14 and read by nothing until 2026-08-19 — it appeared in `src/` only
 * inside a comment, while `countCorporateRules` counted it into the hashed
 * ledger as an enforced rule. The obvious place to fix that would have been the
 * governance gate, where the other five rules live. It is the wrong place: a
 * cloud model call is not a tool invocation and never passes through
 * `authorizeAction`. The only boundary the spend actually crosses is this one,
 * immediately before provider dispatch.
 *
 * `CORPORATE_POLICY_SCHEMA` therefore records this file as the enforcement site,
 * and the structural guard in tests/corporate_policy_enforcement.test.js
 * demonstrates the rule biting here rather than at the gate.
 */
async function corporateDailyCeiling() {
    try {
        const { loadCorporatePolicy } = await import('../trust/policyManager.js');
        const policy = await loadCorporatePolicy();

        if (policy?.lockdown) {
            return {
                limit: null,
                lockdown: true,
                organization: policy.organization ?? null,
                reason:
                    `${policy.reason || 'Corporate policy lockdown active.'} Cloud egress is refused while the ` +
                    `signed corporate policy cannot be verified.`,
            };
        }

        if (!policy?.valid || !policy?.enforced) return { limit: null, lockdown: false, organization: null };

        const declared = policy.rules?.maxDailyCloudSpendUsd;
        const usable = typeof declared === 'number' && Number.isFinite(declared) && declared >= 0;
        return {
            limit: usable ? declared : null,
            lockdown: false,
            organization: policy.organization ?? null,
        };
    } catch (e) {
        // Reading the policy failed for a reason that is not the policy itself
        // being invalid. Do not invent a ceiling, and do not silently drop one:
        // the operator's own limits still apply and the fault is stated.
        console.error('[BUDGET] Could not read corporate spend ceiling:', e.message);
        return { limit: null, lockdown: false, organization: null };
    }
}

/** The binding ceiling of the two, and which one it came from. */
function lowerCeiling(operatorLimit, corporateLimit) {
    if (corporateLimit === null) return { value: operatorLimit, source: 'operator' };
    if (operatorLimit === null) return { value: corporateLimit, source: 'corporate' };
    return corporateLimit <= operatorLimit
        ? { value: corporateLimit, source: 'corporate' }
        : { value: operatorLimit, source: 'operator' };
}

/**
 * Pre-flight budget check before a cloud call is dispatched.
 *
 * @param {Object} params
 * @param {string} params.provider Provider name ('gemini', 'anthropic', 'openai', 'local')
 * @param {string} [params.model] Model name
 * @param {string} [params.pillar] Requesting pillar
 * @param {string} [params.purpose] Call purpose ('generation', 'routing', etc.)
 * @param {Date} [params.now]
 * @returns {Promise<{allowed: boolean, reason: string|null, action: string, limitType: string|null, currentSpend: number, limit: number|null, warning: string|null}>}
 */
export async function checkBudget({
    provider = 'gemini',
    model = null,
    pillar = 'unknown',
    purpose = 'generation',
    now = new Date(),
} = {}) {
    // Local Ollama fleet calls are free of token spend — never restricted by cloud
    // budgets, and deliberately not by a corporate spend ceiling or a corporate
    // lockdown either: a rule about cloud dollars must not become an outage on a
    // machine that is spending none.
    if (String(provider).toLowerCase() === 'local') {
        return {
            allowed: true,
            reason: null,
            action: 'none',
            limitType: null,
            limitSource: null,
            currentSpend: 0,
            limit: null,
            warning: null,
        };
    }

    const [config, spend, corporate] = await Promise.all([
        loadBudgetConfig(),
        calculateSpend({ now }),
        corporateDailyCeiling(),
    ]);

    // ── A TAMPERED CORPORATE POLICY STOPS CLOUD EGRESS TOO ───────────────────
    // The tool gate fails closed into lockdown on an invalid signed policy, but
    // cloud model calls never pass through the tool gate. Without this, taking a
    // corporate policy that caps daily spend and corrupting one byte of it would
    // remove the cap entirely — the cheapest possible way to defeat the rule
    // this function was extended to enforce.
    if (corporate.lockdown) {
        return {
            allowed: false,
            reason: corporate.reason,
            action: 'block',
            limitType: 'corporate_lockdown',
            limitSource: 'corporate',
            currentSpend: spend.dailySpend,
            limit: null,
            warning: null,
        };
    }

    // The binding daily ceiling is the lower of what the operator set and what
    // the organisation signed. An operator cannot raise their own limit above a
    // signed one, and a signed one applies when the operator has set no limit at
    // all — otherwise the corporate rule would be defeated by deleting a local
    // config file.
    const dailyLimit = lowerCeiling(config.dailyLimitUSD, corporate.limit);

    // Hard ceiling check: Daily Limit
    if (dailyLimit.value !== null && spend.dailySpend >= dailyLimit.value) {
        return {
            allowed: false,
            reason:
                dailyLimit.source === 'corporate'
                    ? `Daily cloud spend ceiling of $${dailyLimit.value.toFixed(2)}, set by ${corporate.organization || 'this organisation'}'s signed corporate policy, reached (spent: $${spend.dailySpend.toFixed(4)})`
                    : `Daily cloud spend limit of $${dailyLimit.value.toFixed(2)} reached (spent: $${spend.dailySpend.toFixed(4)})`,
            // A corporate ceiling is not satisfied by the operator's preference
            // for a soft landing: 'fallback_to_local' still spends nothing, but
            // the choice of what happens at a signed limit is not the operator's
            // to make, and 'block' is the answer that cannot be misconfigured.
            action: dailyLimit.source === 'corporate' ? 'block' : config.actionOnExceeded,
            limitType: 'daily',
            limitSource: dailyLimit.source,
            currentSpend: spend.dailySpend,
            limit: dailyLimit.value,
            warning: null,
        };
    }

    // Hard ceiling check: Monthly Limit
    if (config.monthlyLimitUSD !== null && spend.monthlySpend >= config.monthlyLimitUSD) {
        return {
            allowed: false,
            reason: `Monthly cloud spend limit of $${config.monthlyLimitUSD.toFixed(2)} reached (spent: $${spend.monthlySpend.toFixed(4)})`,
            action: config.actionOnExceeded,
            limitType: 'monthly',
            currentSpend: spend.monthlySpend,
            limit: config.monthlyLimitUSD,
            warning: null,
        };
    }

    // Soft alert threshold warnings (e.g. 80% of limit), against whichever
    // ceiling is actually binding — warning about a local limit while a lower
    // corporate one is the one about to stop the call would understate how close
    // the operator is to a hard refusal.
    let warning = null;
    if (dailyLimit.value !== null && dailyLimit.value > 0) {
        const dailyRatio = (spend.dailySpend / dailyLimit.value) * 100;
        if (dailyRatio >= config.softAlertThresholdPercent) {
            warning =
                `Daily cloud spend is at ${dailyRatio.toFixed(1)}% ($${spend.dailySpend.toFixed(2)} of ` +
                `$${dailyLimit.value.toFixed(2)}${dailyLimit.source === 'corporate' ? ', set by signed corporate policy' : ''})`;
        }
    }

    if (!warning && config.monthlyLimitUSD !== null && config.monthlyLimitUSD > 0) {
        const monthlyRatio = (spend.monthlySpend / config.monthlyLimitUSD) * 100;
        if (monthlyRatio >= config.softAlertThresholdPercent) {
            warning = `Monthly cloud spend is at ${monthlyRatio.toFixed(1)}% ($${spend.monthlySpend.toFixed(2)} of $${config.monthlyLimitUSD.toFixed(2)})`;
        }
    }

    return {
        allowed: true,
        reason: null,
        action: 'none',
        limitType: null,
        limitSource: dailyLimit.source,
        currentSpend: spend.dailySpend,
        limit: dailyLimit.value,
        warning,
        spend,
        config,
    };
}
