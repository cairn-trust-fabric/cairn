/**
 * tests/status_sections_answer.test.js
 * -------------------------------------
 * Every section an operator can ask for must answer.
 *
 * ── WHAT WAS WRONG, AND HOW LONG FOR ────────────────────────────────────────
 *
 * `cairn_status --section version` threw. `statusReport.js` imported
 * `'../src/version.js'` from inside `src/onboarding/`, which resolves to
 * `src/src/version.js` — a path that has never existed. The line beneath it, in
 * a different section, had `'../version.js'` and was right the whole time.
 *
 * **Introduced in 2.4.0 on 2026-08-21 and shipped in every release since**, in
 * the one section whose entire job is to say which build you are running. Found
 * on the 2.10.0 release live pass, by asking a packaged build the question —
 * §72.5 for the sixth time, and this one had a green suite over it for a
 * fortnight because nothing ever called the branch.
 *
 * ── WHY THIS TEST IS A LOOP AND NOT A CASE ──────────────────────────────────
 *
 * A test for `version` alone would have been the fix wearing a test's clothes.
 * The defect class is "a section on the allow-list that nobody drives", so the
 * assertion is over the allow-list itself, read from the route rather than
 * restated here. A section added later is covered the day it is added.
 *
 * It asserts each section RETURNS SOMETHING rather than checking wording: the
 * failure being prevented is a throw, and a test that pinned the prose of ten
 * sections would break on every honest rewording and be deleted.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `status-sections-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { buildStatusReport } = await import('../src/onboarding/statusReport.js');

/**
 * The allow-list, read from the route.
 *
 * Restating it here would make this a second copy of one decision — the defect
 * this codebase has hit in the fleet table, the formatter globs and the four
 * answers to "what version is this". `src/api/server.js` cannot be imported
 * without starting a server, so it is read as text.
 */
async function trustSections() {
    const src = await fs.readFile('src/api/server.js', 'utf8');
    const block = src.match(/const TRUST_SECTIONS = new Set\(\[([\s\S]*?)\]\)/)?.[1];
    if (!block) throw new Error('TRUST_SECTIONS could not be read from src/api/server.js');
    return [...block.matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
}

describe('every allow-listed status section answers', () => {
    let sections;
    beforeAll(async () => {
        sections = await trustSections();
    });

    test('the allow-list was actually found', async () => {
        // An empty parse would make the loop below pass over nothing, which is
        // the vacuous green this codebase names most often.
        expect(sections.length).toBeGreaterThan(8);
        expect(sections).toContain('version');
        expect(sections).toContain('all');
    });

    test('THE PROPERTY: none of them throws, and none of them is empty', async () => {
        const broken = [];
        for (const section of await trustSections()) {
            try {
                const out = await buildStatusReport(section);
                if (!String(out || '').trim()) broken.push(`${section}: returned nothing`);
            } catch (e) {
                // Named, not counted. "One section is broken" does not tell an
                // operator which question they must stop asking.
                broken.push(`${section}: ${e.message}`);
            }
        }
        expect(broken).toEqual([]);
    });

    test('the two section lists agree, so a valid section is never called invalid', async () => {
        // ── FOUND WHILE ADDING ONE, 2026-09-05 ─────────────────────────────
        //
        // `statusReport.js` restated the section names as a literal in its
        // "there is no such section" sentence. Adding `prerequisites` to the
        // route's allow-list therefore produced a section the web would accept
        // and the module would deny -- and the copy on the path a CONFUSED user
        // reads was the stale one.
        //
        // The module now exports one list and formats that sentence from it.
        // The route keeps its own allow-list on purpose: that one gates HTTP and
        // is explicit so a new section must be considered before the web can
        // reach it. This asserts they do not disagree.
        const { SECTIONS } = await import('../src/onboarding/statusReport.js');
        const missing = (await trustSections()).filter((s) => !SECTIONS.includes(s));
        expect(missing).toEqual([]);
    });

    test('a section with nothing to report says so, rather than denying it exists', async () => {
        // The Empty Register Paradox on the surface whose job is to tell "nothing
        // to report" from "no such thing". A section that finds nothing and
        // prints nothing falls through to the not-a-section sentence, which tells
        // an operator their question was wrong when the answer was "nothing is
        // wrong".
        const out = await buildStatusReport('prerequisites');
        expect(out).toBeTruthy();
        expect(out).not.toMatch(/There is no "prerequisites" section/);
    });

    test('the version section names the build, which is its whole job', async () => {
        const out = await buildStatusReport('version');
        const { VERSION } = await import('../src/version.js');
        expect(out).toContain(VERSION);
    });
});
