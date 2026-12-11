/**
 * src/onboarding/starterPrompts.js
 * ---------------------------------
 * What CAIRN offers a new operator to type, chosen from what this install can
 * actually do rather than from a list written before it was installed.
 *
 * ── WHAT WAS THERE BEFORE ───────────────────────────────────────────────────
 * Three hardcoded strings. They were well chosen — answer about itself, read the
 * local machine, write something runnable — and they were the same three on a
 * machine with a GitHub connector configured, on a machine running one 1B model
 * with no cloud key, and on a machine that had been in daily use for a month.
 * Once all three were used the strip was empty and stayed empty.
 *
 * ── THE RULE THIS MODULE IS BUILT AROUND, AND IT IS §6 ──────────────────────
 * A phrase CAIRN tells the operator to say must resolve deterministically, or it
 * must be an ordinary request that any competent fleet can attempt. The starter
 * chip is the strongest form of telling them to say it — it is one click — and
 * the last time that rule was bent, "What can you do?" was offered with no
 * handler and the product answered "I am CAIRN Trust Fabric, and I am a large
 * language model".
 *
 * So the catalogue below is STATIC TEXT for anything declared `scripted`, and
 * `assertScriptedCatalogue()` checks every one of those against the live command
 * table at import. Dynamic candidates — the ones that interpolate a connector
 * name or a script filename — carry `build()` instead of `text`, and a candidate
 * carrying `build()` may not declare `scripted: true`. That is enforced by the
 * same assertion rather than left as a convention, because the convention is
 * exactly what failed last time: the defect was noticed when the chips were
 * added and shipped anyway.
 *
 * ── AND NOTHING HERE WITHHOLDS AN INVITATION ────────────────────────────────
 * §23 refused the recommendation that the "set everything up" offer be hidden on
 * weak fleets, on §17's rule: guidance belongs in what the interface says, not in
 * which controls it withholds. That refusal stands and this module does not
 * reopen it. The greeting's invitations are untouched. All this chooses is which
 * few of a larger set of ordinary suggestions appear as chips first — an ordering
 * of offers, not a removal of any.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { matchScriptedCommand } from '../orchestrator/scriptedCommands.js';

/** How many chips the strip shows at once. Three fitted the input width; this is why the catalogue is ranked. */
export const MAX_STARTERS = 3;

/**
 * A connector status that means "this has been reached".
 *
 * ── A RECORDED VERDICT IS NOT A LIVE ONE ────────────────────────────────────
 * `vault/connectors.json` carries the result of the last health check and a
 * `lastChecked` that can be months old. That is the best evidence available
 * without running a check to draw a chip, and it is not proof the connector works
 * right now — which is why every connector-derived phrase below is a REQUEST
 * ("search my workspace for...") and never a claim ("your workspace is
 * connected"). If it has since broken, the tool reports its own failure, which is
 * the honest place for that to surface.
 */
const CONNECTED_STATUSES = new Set(['CONNECTED', 'OK', 'HEALTHY', 'ACTIVE']);

/**
 * The candidate catalogue, in priority order within each group.
 *
 * `text` is a fixed string. `build(ctx)` returns one, and may return null to
 * withdraw the candidate after inspecting the context — which is how a connector
 * candidate declines when the connector has no usable name.
 */
const CATALOGUE = [
    // ── ALWAYS FIRST, AND IT IS THE ONE WITH A HANDLER ──────────────────────
    // The first thing a stranger asks, answered by the scripted table rather
    // than by a model describing itself. See §25.
    {
        id: 'capabilities',
        group: 'self',
        text: 'What can you do?',
        scripted: true,
        eligible: () => true,
    },

    // ── WHAT THIS INSTALL IS CONNECTED TO ───────────────────────────────────
    {
        id: 'connector-workspace',
        group: 'connector',
        build: (ctx) => {
            const c = ctx.connectors.find((x) => x.type === 'LOCAL_WORKSPACE' && x.connected);
            return c ? 'Look through my connected workspace and tell me what the project is' : null;
        },
        eligible: (ctx) => ctx.connectors.some((c) => c.type === 'LOCAL_WORKSPACE' && c.connected),
    },
    {
        id: 'connector-github',
        group: 'connector',
        build: (ctx) =>
            ctx.connectors.some((c) => c.type === 'GITHUB' && c.connected)
                ? 'Show me the open pull requests on my connected GitHub repositories'
                : null,
        eligible: (ctx) => ctx.connectors.some((c) => c.type === 'GITHUB' && c.connected),
    },
    {
        id: 'connector-jira',
        group: 'connector',
        build: (ctx) =>
            ctx.connectors.some((c) => c.type === 'JIRA' && c.connected)
                ? 'Summarise the Jira issues assigned to me'
                : null,
        eligible: (ctx) => ctx.connectors.some((c) => c.type === 'JIRA' && c.connected),
    },

    // ── WHAT THIS INSTALL HAS ALREADY BUILT ─────────────────────────────────
    // A returning operator's strip was empty. This is the group that fills it,
    // and it names a real file rather than inviting a category.
    {
        id: 'script-explain',
        group: 'session',
        build: (ctx) =>
            ctx.scripts[0] ? `Explain what ${ctx.scripts[0]} does and when I would run it` : null,
        eligible: (ctx) => ctx.scripts.length > 0,
    },
    {
        id: 'session-unfinished',
        group: 'session',
        // Deliberately not "finish the X you started": that asserts CAIRN knows
        // what finishing means for a contract it did not complete. Asking what
        // was left is a question this can answer from its own records.
        build: (ctx) => (ctx.unfinished > 0 ? 'What did we leave unfinished last time?' : null),
        eligible: (ctx) => ctx.unfinished > 0,
    },

    // ── THE MACHINE ITSELF ──────────────────────────────────────────────────
    {
        id: 'downloads',
        group: 'machine',
        text: 'Summarise what changed in my Downloads folder today',
        eligible: () => true,
    },
    {
        id: 'backup-script',
        group: 'machine',
        text: 'Write me a script that backs up my documents folder',
        // ── SIZED TO THE FLEET, WHICH IS NOT THE SAME AS HIDDEN ─────────────
        // Writing a working PowerShell script is the hardest thing in this
        // catalogue, and on a one-billion-parameter offline fleet it is the
        // suggestion most likely to produce something that does not run. It
        // drops down the ranking there; it is not removed, and the operator can
        // still ask for it in the same words. See the header on §23.
        eligible: () => true,
        deprioritiseWhen: (ctx) => ctx.fleetClass === 'minimal',
    },

    // ── THE DETERMINISTIC ONES, WHICH ARE WHAT A WEAK FLEET IS BEST AT ──────
    // These reach the scripted table and never a model, so they are exactly as
    // good on a 1B offline install as on a frontier fleet. That is why they rank
    // up rather than down when the fleet is small.
    {
        id: 'privacy',
        group: 'deterministic',
        text: '/privacy',
        scripted: true,
        eligible: () => true,
        prioritiseWhen: (ctx) => ctx.fleetClass === 'minimal',
    },
    {
        id: 'status',
        group: 'deterministic',
        text: '/status',
        scripted: true,
        eligible: () => true,
        prioritiseWhen: (ctx) => ctx.fleetClass === 'minimal',
    },
];

/**
 * At most this many of the visible chips may be phrases answered without a
 * model.
 *
 * ── WHY THERE IS A CAP AT ALL ───────────────────────────────────────────────
 * Without it, a minimal offline fleet produced a strip reading "What can you
 * do?", "/privacy", "/status" — three chips, none of which does anything to the
 * machine. That is a worse introduction than the fixed list it replaced: a
 * stranger's first screen would demonstrate only that the product can describe
 * itself, on exactly the install where they most need to see it do something.
 *
 * The cap counts every SCRIPTED chip, not just the slash commands, because "What
 * can you do?" is answered the same way and reads the same way to the person
 * looking at it. The ranking is allowed to prefer deterministic answers on a
 * weak fleet; it is not allowed to prefer them into a strip that never leaves
 * the status screen.
 */
const MAX_SCRIPTED = 2;

/**
 * Every `scripted` phrase in the catalogue must resolve, and no generated phrase
 * may claim to be scripted.
 *
 * Called at import from firstRunGuide.js, so a phrase that stops matching its
 * handler is a startup failure rather than a fabrication a user discovers by
 * trusting a chip. `invitation()` protects "handler exists, so the phrase is
 * printable"; this protects "the phrase is offered, so a handler exists".
 */
export function assertScriptedCatalogue(catalogue = CATALOGUE) {
    for (const c of catalogue) {
        if (!c.scripted) continue;

        // The structural half. A phrase assembled at request time cannot have
        // been checked against the command table at import time, so it may not
        // wear the label that says it was.
        if (typeof c.build === 'function' || typeof c.text !== 'string') {
            throw new Error(
                `[starterPrompts] "${c.id}" is declared scripted but its text is generated. ` +
                    `A scripted phrase must be a fixed string, because that is what makes it checkable here rather than in front of a user.`,
            );
        }

        // The handler's OWN id is compared, not merely its existence. A phrase
        // that resolves to some other command is still answered without a model,
        // and is still the wrong answer — `/privacy` quietly matching `/status`
        // would satisfy a weaker check and put the wrong panel in front of
        // someone who clicked a chip about what leaves their machine.
        const hit = matchScriptedCommand(c.text);
        if (!hit || hit.id !== c.id) {
            throw new Error(
                `[starterPrompts] Starter "${c.text}" is declared scripted but resolves to ` +
                    `${hit ? `"${hit.id}"` : 'no handler'} rather than "${c.id}". ` +
                    `A phrase CAIRN offers must not reach a model — see §6 and §25.`,
            );
        }
    }
    return true;
}

/** Connectors, reduced to the two facts a suggestion depends on. */
async function readConnectors() {
    try {
        const raw = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'connectors.json'), 'utf8'));
        if (!Array.isArray(raw)) return [];
        return raw.map((c) => ({
            type: String(c?.type || '').toUpperCase(),
            name: c?.name || null,
            connected: CONNECTED_STATUSES.has(String(c?.status || '').toUpperCase()),
        }));
    } catch {
        // No file, unreadable file, or malformed JSON. Nothing is suggested from
        // connectors, which is the same outcome as having none — and is correct,
        // because a suggestion built on a file we could not read would be a
        // suggestion built on nothing.
        return [];
    }
}

/** Extensions the vault actually saves. Anything else in there is not a script. */
const SCRIPT_EXTENSIONS = new Set(['.ps1', '.py', '.js', '.sh', '.bat', '.cmd']);

/**
 * Saved scripts, genuinely newest first.
 *
 * ── THE FIRST VERSION SORTED ALPHABETICALLY UNDER A COMMENT SAYING "NEWEST" ──
 * Found by running it. The chip read "Explain what Node.js does and when I would
 * run it" — `Node.js` is a real saved script in this vault, badly named by a past
 * `save_script`, and it won because it sorts first. The suggestion reads as a
 * question about the Node.js runtime, which is not what it would have answered.
 *
 * Two things wrong, and the second is the one worth recording: the ordering was
 * not what the comment beside it claimed. That is §25's `.input-area` defect in
 * a different file — a comment asserting the property the code depends on while
 * the property is absent — committed in the session that quoted it.
 *
 * Newest is the right order because the most recently written script is the one
 * the operator was last working on, which is the whole point of a follow-up.
 */
async function readScripts() {
    try {
        const dir = path.join(VAULT_DIR, 'scripts');
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const files = entries.filter(
            (e) =>
                e.isFile() &&
                e.name !== 'meta.json' &&
                SCRIPT_EXTENSIONS.has(path.extname(e.name).toLowerCase()),
        );

        const stamped = await Promise.all(
            files.map(async (e) => {
                try {
                    const st = await fs.stat(path.join(dir, e.name));
                    return { name: e.name, at: st.mtimeMs };
                } catch {
                    // Unreadable stat: keep the file, order it last. Dropping it
                    // would hide a script the operator has, over a fact that only
                    // affects the ordering.
                    return { name: e.name, at: 0 };
                }
            }),
        );

        return stamped.sort((a, b) => b.at - a.at).map((s) => s.name);
    } catch {
        return [];
    }
}

/**
 * What this fleet can be expected to do well.
 *
 * Three classes, and the boundary that matters is the first one. `minimal` means
 * no cloud key and nothing larger than about three billion parameters — the
 * configuration where an open-ended "write me a script" is least likely to
 * produce something that runs, and where the deterministic commands are exactly
 * as good as they are anywhere else.
 *
 * Derived from the fleet config rather than asserted: an install with no fleet
 * config is `unknown`, and `unknown` changes no ranking. Guessing `minimal` from
 * an unread file would be the assumption this codebase keeps paying for.
 */
export function classifyFleet({ cloudKeyPresent = false, models = [] } = {}) {
    if (cloudKeyPresent) return 'cloud-assisted';
    if (!models.length) return 'unknown';

    const params = models
        .map((m) => {
            const hit = /(\d+(?:\.\d+)?)b\b/i.exec(String(m || ''));
            return hit ? Number(hit[1]) : null;
        })
        .filter((n) => n !== null && Number.isFinite(n));

    if (!params.length) return 'unknown';
    return Math.max(...params) <= 3 ? 'minimal' : 'local-capable';
}

/**
 * Everything the ranking reads, gathered once.
 *
 * Every field degrades to "nothing to say" rather than to a default that would
 * change a decision. An unreadable connectors file yields no connector
 * suggestions; it never yields a suggestion for a connector that might be there.
 */
export async function gatherStarterContext() {
    const ctx = {
        connectors: [],
        scripts: [],
        unfinished: 0,
        cloudKeyPresent: false,
        fleetClass: 'unknown',
    };

    ctx.connectors = await readConnectors();
    ctx.scripts = await readScripts();

    try {
        const cfg = await import('../../config/index.js');
        ctx.cloudKeyPresent = Boolean(cfg.CLOUD_API_KEY);
    } catch {}

    let models = [];
    try {
        const fleet = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'fleet_config.json'), 'utf8'));
        models = Object.values(fleet || {})
            .map((v) => v?.model)
            .filter(Boolean);
    } catch {}
    ctx.fleetClass = classifyFleet({ cloudKeyPresent: ctx.cloudKeyPresent, models });

    try {
        const { gatherSessionContext } = await import('../memory/sessionBriefing.js');
        const session = await gatherSessionContext({ limit: 3 });
        ctx.unfinished = session?.unfinished?.length || 0;
    } catch {
        /* memory may be empty or the tables may not exist yet */
    }

    return ctx;
}

/**
 * Rank and materialise the catalogue against one context.
 *
 * Pure, and takes the context as an argument, so the ranking can be tested
 * against a machine that does not exist rather than against whichever machine
 * happens to be running the suite.
 */
export function selectStarters(ctx, { used = {}, limit = MAX_STARTERS } = {}) {
    // Group order is the ordinary case: what this is, then what it is connected
    // to, then what it has already done here, then the machine. The
    // deterministic commands sit last by default and are lifted by
    // `prioritiseWhen` on a fleet that cannot do better — they are a floor, not
    // a headline.
    const GROUP_ORDER = { self: 0, connector: 1, session: 2, machine: 3, deterministic: 5 };

    const candidates = [];
    for (const [index, c] of CATALOGUE.entries()) {
        if (used[c.id]) continue;
        if (!c.eligible(ctx)) continue;

        const text = typeof c.build === 'function' ? c.build(ctx) : c.text;
        // A `build` that returns null has withdrawn itself after looking at the
        // context. That is not an error and it is not a blank chip.
        if (!text) continue;

        let rank = GROUP_ORDER[c.group] ?? 9;
        if (c.prioritiseWhen?.(ctx)) rank -= 3;
        if (c.deprioritiseWhen?.(ctx)) rank += 4;

        candidates.push({
            id: c.id,
            text,
            scripted: Boolean(c.scripted),
            // Carried so the panel, the tests and a future reader can see WHY a
            // chip was offered. A suggestion with no traceable basis is the thing
            // this module was written to replace.
            basis: c.group,
            rank,
            index,
        });
    }

    // Ties break on catalogue position, not on the id. The catalogue is written
    // in priority order within each group and that ordering is the author's
    // intent; sorting alphabetically would silently reorder the strip whenever
    // an entry was renamed.
    candidates.sort((a, b) => a.rank - b.rank || a.index - b.index);

    const picked = [];
    let scripted = 0;
    for (const c of candidates) {
        if (picked.length >= limit) break;
        if (c.scripted) {
            if (scripted >= MAX_SCRIPTED) continue;
            scripted++;
        }
        picked.push(c);
    }
    return picked.map(({ rank, index, ...rest }) => rest);
}

/** The catalogue, for tests and for the assertion. Not for mutation. */
export function catalogueIds() {
    return CATALOGUE.map((c) => c.id);
}
