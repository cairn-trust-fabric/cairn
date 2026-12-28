/**
 * public/components/record.js
 * ----------------------------
 * The ledger as a list a person can read, search and take a record out of, and
 * the coding-agent sessions recorded by CAIRN Trace.
 *
 * Everything shown is put in with textContent. Records quote commands, file names
 * and web pages, so any of it may be markup somebody hoped would run here.
 */
(() => {
    const byId = (id) => document.getElementById(id);
    const list = byId('record-list');
    if (!list) return;

    const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    };
    const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
    const when = (iso) => {
        const d = new Date(iso);
        return Number.isNaN(d.getTime())
            ? String(iso)
            : d.toLocaleString('en-GB', {
                  day: 'numeric',
                  month: 'short',
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
              });
    };
    const chipClass = { ok: 'is-ok', bad: 'is-bad', warn: 'is-warn', plain: 'is-unknown' };
    const chip = (text, tone) => el('span', `trust-chip ${chipClass[tone] ?? 'is-unknown'}`, text);
    const read = async (url) => {
        const res = await fetch(url);
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || `status ${res.status}`);
        return data;
    };
    const row = (time, what, detail, chipNode) => {
        const details = el('details', 'record-row');
        const summary = el('summary');
        const middle = el('span', 'record-what', what);
        if (detail) middle.append(el('span', 'record-who', `  ${detail}`));
        summary.append(el('span', 'record-time', time), middle, chipNode);
        details.append(summary);
        return details;
    };
    /** Fill a row the first time it is opened, and let a failed read be tried again. */
    const onFirstOpen = (details, fill) => {
        let filled = false;
        details.addEventListener('toggle', async () => {
            if (!details.open || filled) return;
            filled = true;
            const body = el('div', 'record-body');
            details.append(body);
            try {
                await fill(body);
            } catch (e) {
                body.replaceChildren(el('p', '', `This could not be read: ${e.message}`));
                details.addEventListener('toggle', () => body.remove(), { once: true });
                filled = false;
            }
        });
    };

    // ── The ledger ──────────────────────────────────────────────────────────
    const state = { show: 'all', q: '', older: null, request: 0, shown: 0 };

    /** An outside agent is named first: that it was the agent, not the person, is the news. */
    const askedBy = (r) => {
        if (!r.client) return r.who;
        return r.who === `client:${r.client}`
            ? `${r.client} (not a known agent)`
            : `${r.client}, for ${r.who}`;
    };

    async function openRecord(r, body) {
        const { record, matchesItsHash } = await read(`/api/ledger/records/${encodeURIComponent(r.id)}`);
        if (r.why) body.append(el('p', '', r.why));
        const facts = [
            r.risk ? `Risk assessed as ${r.risk.toLowerCase()}` : null,
            r.capability ? `needed permission to ${r.capability}` : null,
            r.rulesPassed ? `passed ${plural(r.rulesPassed, 'policy rule')}` : null,
            r.client ? `asked for by ${r.client}` : null,
            r.build ? `written by CAIRN ${r.build}` : null,
        ].filter(Boolean);
        if (facts.length) body.append(el('p', 'record-who', `${facts.join(', ')}.`));
        for (const s of r.steps) {
            const step = el('div', 'record-actions');
            step.append(chip(s.result, s.tone), el('span', '', s.why));
            if (s.who && !s.who.startsWith('cairn:')) step.append(el('span', 'record-who', s.who));
            body.append(step);
        }
        if (!r.outcomeKnown) {
            body.append(
                el(
                    'p',
                    '',
                    'How this ended is not in the record. It may still be waiting for an answer or running, CAIRN may have stopped first, or an earlier version made it, which did not record endings.',
                ),
            );
        }
        body.append(
            el(
                'p',
                '',
                matchesItsHash === null
                    ? 'This record is from before records were chained, so it has no hash to check.'
                    : matchesItsHash
                      ? 'Its contents match its hash, recomputed just now.'
                      : 'ITS CONTENTS DO NOT MATCH ITS HASH. It was changed after it was written.',
            ),
        );
        body.append(el('p', 'record-hash', record.hash));
        const actions = el('div', 'record-actions');
        const copy = el('button', 'action-btn', 'Copy this record');
        const said = el('span', 'record-who');
        said.setAttribute('role', 'status');
        copy.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(JSON.stringify(record));
                said.textContent =
                    'Copied. Its hash is the SHA-256 of prevHash followed by the other fields, as JSON with sorted keys and no spaces.';
            } catch (e) {
                said.textContent = `It could not be copied: ${e.message}`;
            }
        });
        actions.append(copy, said);
        body.append(actions);
    }

    async function loadRecords({ more = false } = {}) {
        const mine = ++state.request;
        const query = new URLSearchParams({ show: state.show, q: state.q, limit: more ? 50 : 15 });
        if (more && state.older !== null) query.set('before', state.older);
        try {
            const page = await read(`/api/ledger/records?${query}`);
            // A slower answer to an earlier question must not replace this one.
            if (mine !== state.request) return;
            if (!more) {
                list.replaceChildren();
                state.shown = 0;
            }
            for (const r of page.records) {
                const details = row(when(r.time), r.what, askedBy(r), chip(r.result, r.tone));
                onFirstOpen(details, (body) => openRecord(r, body));
                list.append(details);
            }
            state.shown += page.records.length;
            state.older = page.older;
            byId('record-older').hidden = page.older === null;
            const filtered = state.show !== 'all' || state.q;
            byId('record-count').textContent = filtered
                ? `${page.matching.toLocaleString()} of ${plural(page.entries, 'entry', 'entries')}`
                : `${plural(page.entries, 'entry', 'entries')}, ${plural(page.total, 'chained record')}`;
            if (!state.shown) {
                list.append(
                    el(
                        'p',
                        'trust-empty',
                        !page.total
                            ? 'Nothing is recorded yet. Ask CAIRN to do something and it will appear here.'
                            : 'No record matches. That is an answer about the record, not proof that nothing happened.',
                    ),
                );
            }
        } catch (e) {
            if (mine !== state.request) return;
            list.replaceChildren(el('p', 'trust-empty', `The record could not be read: ${e.message}`));
            byId('record-count').textContent = '';
            byId('record-older').hidden = true;
        }
    }

    // ── Other coding agents ─────────────────────────────────────────────────
    function describeCheck(c) {
        if (!c.compared) return ['Not checked for missing calls', `Not checked for missing calls: ${c.why}.`];
        if (c.disagrees) {
            const parts = [];
            if (c.missed.length)
                parts.push(
                    `${plural(c.missed.length, 'call')} the agent made that this record does not have`,
                );
            if (c.onlyInRecord.length) {
                parts.push(
                    `${plural(c.onlyInRecord.length, 'call')} here that the agent’s transcript does not have`,
                );
            }
            if (c.differentTool.length)
                parts.push(`${plural(c.differentTool.length, 'call')} recorded under a different tool`);
            return [
                'Something is missing',
                `The record and the agent’s own transcript disagree: ${parts.join(', and ')}.`,
            ];
        }
        return [
            'Nothing missed',
            `Every call in the agent’s own transcript since recording began is in this record (${c.matched}).${
                c.before ? ` ${plural(c.before, 'call')} came before it began.` : ''
            }${c.notYet ? ` ${plural(c.notYet, 'call')} newer than the transcript, which is written a little behind.` : ''}`,
        ];
    }

    async function openSession(id, body) {
        const s = await read(`/api/agent-traces/${encodeURIComponent(id)}`);
        const [title, sentence] = describeCheck(s.check);
        const line = el('div', 'record-actions');
        line.append(
            chip(title, s.check.disagrees ? 'bad' : s.check.compared ? 'ok' : 'warn'),
            el('span', '', sentence),
        );
        body.append(line);
        const calls = el('div', 'record-list');
        const add = (time, tool, summary, text, tone) => {
            const item = row(time ? when(time) : '', tool, (summary || '').slice(0, 90), chip(text, tone));
            const inner = el('div', 'record-body');
            inner.append(el('p', 'record-hash', summary || 'No detail was recorded.'));
            item.append(inner);
            calls.append(item);
        };
        for (const m of s.check.missed) add(m.time, m.tool, m.summary, 'Not recorded', 'bad');
        for (const c of s.calls) {
            const [text, tone] =
                c.outcome === 'finished'
                    ? ['Finished', 'ok']
                    : c.outcome === 'failed'
                      ? ['Failed', 'bad']
                      : ['No outcome', 'warn'];
            add(c.time, c.tool, c.summary, text, tone);
        }
        body.append(calls);
        if (s.totalCalls > s.calls.length) {
            body.append(
                el('p', 'record-who', `The latest ${s.calls.length} of ${plural(s.totalCalls, 'call')}.`),
            );
        }
    }

    async function loadAgents() {
        const box = byId('agents-list');
        const badge = byId('agents-chip');
        const setBadge = (text, tone) => {
            badge.textContent = text;
            badge.className = `trust-chip ${chipClass[tone]}`;
        };
        try {
            const t = await read('/api/agent-traces');
            box.replaceChildren();
            if (t.state === 'empty') {
                setBadge('None recorded', 'plain');
                const body = el('div', 'record-body');
                body.append(
                    el(
                        'p',
                        '',
                        'To record Claude Code, run this in a terminal in the project folder, then start a new session:',
                    ),
                    el('p', 'record-hash', t.install),
                );
                box.append(body);
                return;
            }
            setBadge(
                t.state === 'unchanged' ? 'Record unchanged' : 'Record changed',
                t.state === 'unchanged' ? 'ok' : 'bad',
            );
            for (const p of t.problems) box.append(el('p', 'record-body', p));
            for (const s of t.sessions) {
                const label = [plural(s.calls, 'call'), s.failed ? `${s.failed} failed` : null]
                    .filter(Boolean)
                    .join(', ');
                const details = row(
                    when(s.first),
                    s.cwd || 'Unknown folder',
                    s.host,
                    chip(label, s.failed ? 'warn' : 'plain'),
                );
                onFirstOpen(details, (body) => openSession(s.id, body));
                box.append(details);
            }
            if (t.totalSessions > t.sessions.length) {
                box.append(
                    el(
                        'p',
                        'record-who',
                        `The latest ${t.sessions.length} of ${plural(t.totalSessions, 'session')}.`,
                    ),
                );
            }
        } catch (e) {
            setBadge('Could not be read', 'bad');
            box.replaceChildren(el('p', 'trust-empty', e.message));
        }
    }

    document.querySelectorAll('.record-filter').forEach((button) =>
        button.addEventListener('click', () => {
            document
                .querySelectorAll('.record-filter')
                .forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
            state.show = button.dataset.show;
            loadRecords();
        }),
    );
    let typing;
    byId('record-search').addEventListener('input', (e) => {
        clearTimeout(typing);
        typing = setTimeout(() => {
            state.q = e.target.value.trim();
            loadRecords();
        }, 250);
    });
    byId('record-older').addEventListener('click', () => loadRecords({ more: true }));
    document.querySelector('.nav-btn[data-target="trust-view"]')?.addEventListener('click', () => {
        loadRecords();
        loadAgents();
    });
})();
