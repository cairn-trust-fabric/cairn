/**
 * src/memory/sessionBriefing.js
 * ------------------------------
 * Builds the opening message from what actually happened last session.
 *
 * WHY THIS IS NOT A GREETING TEMPLATE
 * "Welcome back, Alex! How can I help today?" is theatre. It implies continuity
 * while demonstrating none, and users detect that within about two sessions —
 * after which every subsequent claim about memory is discounted too.
 *
 * So this queries real state and says only what it can support:
 *   - contracts that did NOT reach completion  (the most useful thing to raise)
 *   - recent episodes from the memory fabric
 *   - knowledge added since last time
 *   - governance denials worth knowing about
 *
 * THE RULE THAT MATTERS
 * If there is nothing genuine to report, it returns null and the caller falls
 * back to a plain greeting. Manufacturing a callback ("Great to continue our
 * work on...") when no work exists is exactly the fabrication this codebase
 * spent a remediation cycle removing — the same defect as the connector that
 * invented evidence, wearing a friendlier face.
 *
 * Unfinished work is surfaced FIRST and deliberately. An agent that remembers
 * what it left incomplete is demonstrating memory; one that recaps successes is
 * performing it.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';

const CONTRACTS_DIR = () => path.join(VAULT_DIR, 'contracts');
const LAST_SEEN = () => path.join(VAULT_DIR, 'last_session.json');

/** Contracts that ended in FAILED, or were abandoned mid-flight. */
async function findUnfinishedContracts(sinceIso) {
    const out = [];
    let files = [];
    try {
        files = await fs.readdir(CONTRACTS_DIR());
    } catch {
        return out;
    }

    for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try {
            const c = JSON.parse(await fs.readFile(path.join(CONTRACTS_DIR(), f), 'utf8'));
            if (c.state === 'ACCEPTED') continue;

            // Anything not terminal was interrupted — the process stopped while
            // the contract was still in flight, which is precisely what a user
            // would want mentioned and would otherwise never discover.
            const interrupted = !['ACCEPTED', 'FAILED'].includes(c.state);
            const failed = c.state === 'FAILED';
            if (!interrupted && !failed) continue;
            if (sinceIso && c.updatedAt && c.updatedAt < sinceIso) continue;

            out.push({
                id: c.id,
                goal: c.goal,
                state: c.state,
                interrupted,
                unmet: (c.results || []).filter((r) => !r.met).map((r) => r.id),
                reason: c.failureReason,
                at: c.updatedAt,
            });
        } catch {
            /* skip unreadable contract */
        }
    }
    return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

async function readLastSeen() {
    try {
        const d = JSON.parse(await fs.readFile(LAST_SEEN(), 'utf8'));
        return d.lastSeenAt || null;
    } catch {
        return null;
    }
}

export async function markSessionSeen() {
    try {
        await fs.mkdir(VAULT_DIR, { recursive: true });
        await fs.writeFile(
            LAST_SEEN(),
            JSON.stringify({ lastSeenAt: new Date().toISOString() }, null, 2),
            'utf8',
        );
    } catch {
        /* non-fatal */
    }
}

/**
 * Gather the facts. Returns raw material, not prose, so the caller can decide
 * whether to render it directly or hand it to a model to phrase.
 */
export async function gatherSessionContext({ limit = 3 } = {}) {
    const lastSeenAt = await readLastSeen();
    const ctx = {
        firstRun: !lastSeenAt,
        lastSeenAt,
        unfinished: [],
        recentEpisodes: [],
        newKnowledge: 0,
        deniedActions: 0,
        hasAnything: false,
    };

    ctx.unfinished = (await findUnfinishedContracts(lastSeenAt)).slice(0, limit);

    try {
        const { getRecent } = await import('./episodic.js');
        const eps = await getRecent(limit);
        ctx.recentEpisodes = (eps || []).map((e) => ({ summary: e.summary, date: e.date }));
    } catch {
        /* memory may be empty */
    }

    try {
        const { getDb } = await import('./db.js');
        if (lastSeenAt) {
            ctx.newKnowledge = getDb()
                .prepare('SELECT COUNT(*) n FROM knowledge_notes WHERE updated > ?')
                .get(lastSeenAt).n;
            ctx.deniedActions = getDb()
                .prepare("SELECT COUNT(*) n FROM decision_ledger WHERE outcome='REJECTED' AND timestamp > ?")
                .get(lastSeenAt).n;
        }
    } catch {
        /* tables may not exist yet */
    }

    ctx.hasAnything =
        ctx.unfinished.length > 0 ||
        ctx.recentEpisodes.length > 0 ||
        ctx.newKnowledge > 0 ||
        ctx.deniedActions > 0;
    return ctx;
}

/**
 * Render the opening message.
 *
 * @returns {Promise<string|null>} null when there is genuinely nothing to say —
 * the caller must then greet plainly rather than invent continuity.
 */
export async function buildSessionBriefing({ ownerName = null } = {}) {
    const ctx = await gatherSessionContext();

    // First run, or a genuinely empty history. Say nothing rather than pretend.
    if (ctx.firstRun || !ctx.hasAnything) return null;

    const who = ownerName ? `${ownerName}, ` : '';
    const lines = [];

    if (ctx.unfinished.length) {
        const u = ctx.unfinished[0];
        const verb = u.interrupted ? 'was still in progress' : 'did not complete';
        lines.push(`${who}last session "${u.goal}" ${verb}.`);

        if (u.unmet.length) {
            lines.push(`It failed on: ${u.unmet.join(', ')}.`);
        } else if (u.reason) {
            lines.push(u.reason);
        }
        if (u.interrupted) {
            lines.push(`It is checkpointed at ${u.state}, so it can be resumed rather than restarted.`);
        }

        if (ctx.unfinished.length > 1) {
            lines.push(
                `${ctx.unfinished.length - 1} other unfinished item${ctx.unfinished.length > 2 ? 's' : ''} too.`,
            );
        }
    } else if (ctx.recentEpisodes.length) {
        lines.push(`${who}last time we worked on: ${ctx.recentEpisodes[0].summary}`);
    }

    const notes = [];
    if (ctx.newKnowledge > 0)
        notes.push(`${ctx.newKnowledge} new knowledge note${ctx.newKnowledge === 1 ? '' : 's'}`);
    if (ctx.deniedActions > 0)
        notes.push(`${ctx.deniedActions} action${ctx.deniedActions === 1 ? '' : 's'} blocked by policy`);
    if (notes.length) lines.push(`Since then: ${notes.join('; ')}.`);

    lines.push(
        ctx.unfinished.length
            ? 'Want to pick that up, or start something else?'
            : 'What would you like to do?',
    );

    return lines.join(' ');
}
