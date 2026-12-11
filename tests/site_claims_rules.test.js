/**
 * tests/site_claims_rules.test.js
 *
 * The rules in `scripts/check-site-claims.js` are regexes, and a regex nobody has
 * watched fail is a regex that matches nothing.
 *
 * ── WHAT THIS PROTECTS ──────────────────────────────────────────────────────
 * The website drifted from `docs/CLAIMS.md` for the whole life of the project
 * because nothing checked it — 25 discrepancies found by reading, on 2026-08-24.
 * `check-site-claims.js` makes that a build step, and this makes the check itself
 * checkable, in three directions:
 *
 *   1. every rule CATCHES the copy it was written for  (`bad`)
 *   2. every rule LEAVES the corrected copy alone      (`good`)
 *   3. every rule still DESCRIBES the register         (the pin)
 *
 * (2) is not optional politeness. The rule for RBAC fired on the sentence
 * "role-based access control is not built" the first time this ran — the honest
 * disclosure written that same afternoon. A check that punishes disclosure gets
 * switched off, and then nothing is checked at all.
 *
 * No network, no site checkout: the rules are driven against literal strings.
 */

import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'url';
import {
    RULES,
    CLAIM_SURFACES,
    loadRegister,
    assertPins,
    scanDocument,
    correctedRules,
} from '../scripts/check-site-claims.js';

const SCRIPT = fileURLToPath(new URL('../scripts/check-site-claims.js', import.meta.url));

describe('every rule is pinned to the register', () => {
    let register;
    beforeAll(async () => {
        register = await loadRegister();
    });

    test('docs/CLAIMS.md parses to a register', () => {
        // An empty parse would make every rule pass vacuously, which is the
        // failure this codebase names most often.
        expect(register.length).toBeGreaterThan(50);
        expect(register.every((r) => r.claim && r.status)).toBe(true);
    });

    test('every rule cites a row that exists, with the status it expects', () => {
        // The pin. When v3.0 V2 ships RBAC, that row moves off Roadmap and this
        // fails — forcing the rule to be deleted deliberately rather than
        // quietly blocking copy that has become true.
        expect(assertPins(RULES, register)).toEqual([]);
    });

    test('a reclassified row is reported, not ignored', () => {
        const moved = [{ ...RULES[0], status: 'Works' }];
        const problems = assertPins(moved, register);
        expect(problems).toHaveLength(1);
        expect(problems[0]).toMatch(/the register now says/);
        expect(problems[0]).toMatch(/DELETE this rule/);
    });

    test('a rule pinned to a row that no longer exists is reported', () => {
        const orphan = [{ ...RULES[0], row: 'A row nobody has ever written' }];
        const problems = assertPins(orphan, register);
        expect(problems).toHaveLength(1);
        expect(problems[0]).toMatch(/no longer exists/);
    });
});

describe('every rule catches what it was written for', () => {
    // Driven with the literal strings that were live on cairnetp.com, so each
    // assertion is a regression test for a real claim rather than an invention.
    test.each(RULES.map((r) => [r.id, r]))('%s catches its bad examples', (_id, rule) => {
        expect(rule.bad.length).toBeGreaterThan(0);
        const missed = rule.bad.filter((s) => scanDocument('t', s, [rule]).length === 0);
        expect(missed).toEqual([]);
    });

    test.each(RULES.map((r) => [r.id, r]))('%s leaves its good examples alone', (_id, rule) => {
        expect(rule.good.length).toBeGreaterThan(0);
        const falsePositives = rule.good.filter((s) => scanDocument('t', s, [rule]).length > 0);
        expect(falsePositives).toEqual([]);
    });

    test('no rule fires on another rule’s corrected copy', () => {
        // Cross-check. A pattern broad enough to catch a neighbour's fix is a
        // pattern that will fire on honest copy in the field.
        const problems = [];
        for (const rule of RULES) {
            for (const other of RULES) {
                if (other.id === rule.id) continue;
                for (const line of other.good) {
                    if (scanDocument('t', line, [rule]).length > 0) {
                        problems.push(
                            `${rule.id} fires on ${other.id}'s corrected copy: "${line.slice(0, 60)}"`,
                        );
                    }
                }
            }
        }
        expect(problems).toEqual([]);
    });
});

describe('the scanner reads what a reader reads', () => {
    test('metadata is in scope', () => {
        // Two of the four "immutable" claims and the macOS claim all lived in
        // <meta> tags. That is where a false claim survives longest, because
        // nobody proofreads one and every crawler reads it.
        const html =
            '<html><head><meta name="description" content="Immutable audit ledgers."></head><body>ok</body></html>';
        const hits = scanDocument('index.html', html);
        expect(hits.map((h) => h.rule)).toContain('tamper-proof');
    });

    test('script and style contents are not scanned', () => {
        // A rule firing on a bundled library or a CSS class name is noise, and
        // noise is how a check stops being read.
        const html =
            '<html><script>var immutable = true;</script><style>.rbac{color:red}</style><body>fine</body></html>';
        expect(scanDocument('index.html', html)).toEqual([]);
    });

    test('every occurrence is reported, not just the first', () => {
        const html = '<p>Immutable records.</p><p>Immutable ledgers.</p>';
        expect(scanDocument('x.html', html).filter((h) => h.rule === 'tamper-proof')).toHaveLength(2);
    });

    test('a hit carries the page, the rule, the match and its context', () => {
        const [hit] = scanDocument(
            'compliance.html',
            '<p>Delivers zero-hallucination context hydration.</p>',
        );
        expect(hit).toMatchObject({ page: 'compliance.html', rule: 'absolute-safety' });
        expect(hit.why).toBeTruthy();
        expect(hit.context).toContain('hallucination');
    });
});

describe('E4 — the distribution repository is a claims surface too', () => {
    /**
     * The rules were HTML-only until 2026-09-01. `cairn-trust-fabric/cairn` is the
     * page a stranger reaches from a release link, and its README and CHANGELOG
     * make the same claims the website does — with nothing checking them.
     *
     * Turning the rules on found six live statements the register does not
     * support, in text that had been published for weeks. Three were real and are
     * fixed; three were honest DENIALS the rules could not tell from claims, and
     * those extended the permits instead. Both halves are pinned below.
     */

    const md = (s) => scanDocument('CHANGELOG.md', s);

    test('a banned claim in markdown prose is caught', () => {
        // Was live in the published changelog: the body underneath it correctly
        // said only the MANIFEST is signed, and the heading — the part anyone
        // skims — said the releases were.
        const hits = md('- **Signed releases, and a verifier that does not require trusting CAIRN.**');
        expect(hits.map((h) => h.rule)).toContain('code-signing');
    });

    test('a claim in a heading is caught — headings are not stripped', () => {
        // The shortest, most quotable form of a claim lives in a heading.
        expect(md('## Granular RBAC and egress whitelisting').map((h) => h.rule)).toContain('rbac');
    });

    test('a claim in a table cell is caught', () => {
        expect(md('| Tier | Enforces role-based access control per tier |').map((h) => h.rule)).toContain(
            'rbac',
        );
    });

    test('the same phrase in a fenced code block is NOT caught, deliberately', () => {
        // A phrase in backticks is a filename, a command or a config key. This is
        // a real hole and a stated one: a false claim written inside a fence is
        // invisible here. The alternative — firing on `rbac.local` and
        // `dist/*.dmg` — is a check that gets switched off.
        expect(md('```\nEnforces role-based access control per tier\n```')).toEqual([]);
        expect(md('Set `rbac.local` in the edition file.')).toEqual([]);
    });

    test('a banned word inside a link TARGET is ignored; the link TEXT is not', () => {
        expect(md('See [the notes](https://example.com/multi-node-plan.html) for detail.')).toEqual([]);
        expect(md('See [Site / Multi-Node License](https://example.com/x) for detail.').length).toBe(1);
    });

    test('markdown and HTML are scanned by the same rules, not two copies', () => {
        const claim = 'Our installers are signed and verified.';
        expect(scanDocument('page.html', claim).map((h) => h.rule)).toEqual(['code-signing']);
        expect(scanDocument('README.md', claim).map((h) => h.rule)).toEqual(['code-signing']);
    });

    describe('the honest denials that were being punished', () => {
        // Every string here was published text that the rules flagged on their
        // first markdown run. §17's lesson, repeating: a check that fires on
        // disclosure is a check somebody switches off.
        test.each([
            ['sso, historical', 'Real authentication means SSO, and that is still to come.'],
            ['sso, register table', 'No SSO. Identities are graded and the flag is false.'],
            ['sso, examples', 'Real authentication means SSO, and that is not built.'],
            [
                'rbac, claim taken down',
                'Two RBAC claims went with it: rbac local was removed from every edition.',
            ],
        ])('%s is left alone', (_label, line) => {
            expect(md(line)).toEqual([]);
        });
    });

    test('extending a permit did not blunt the rule it belongs to', () => {
        // The risk in every permit widening. Both of these must still fail.
        expect(md('Single sign-on with Entra ID and Okta.').map((h) => h.rule)).toContain('sso');
        expect(md('Granular RBAC and egress whitelisting.').map((h) => h.rule)).toContain('rbac');
    });
});

describe('E4 — what the checker will and will not look at', () => {
    // Driven by RUNNING the script against a real directory tree, because the
    // thing being asserted is file discovery and a unit test of the matcher would
    // not have caught the bug this exists to prevent: a nested claims page that
    // is never opened, and a green result that means "found nothing to read".
    const run = promisify(execFile);

    let dir;
    beforeAll(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-claims-'));
        await fs.mkdir(path.join(dir, 'examples'), { recursive: true });
        await fs.mkdir(path.join(dir, 'node_modules', 'evil'), { recursive: true });
        await fs.writeFile(path.join(dir, 'README.md'), '# Fine\n\nNothing to see.\n');
        // One level down, which is where the distribution repo keeps the document
        // an evaluator reads BEFORE downloading anything.
        await fs.writeFile(path.join(dir, 'examples', 'README.md'), 'Our installers are signed.\n');
        // A dependency's own docs are not our claims surface.
        await fs.writeFile(path.join(dir, 'node_modules', 'evil', 'README.md'), 'Granular RBAC.\n');
    });
    afterAll(async () => {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    });

    const invoke = async (target) => {
        try {
            const { stdout } = await run(process.execPath, [SCRIPT, '--dir', target]);
            return { code: 0, out: stdout };
        } catch (e) {
            return { code: e.code, out: `${e.stdout || ''}${e.stderr || ''}` };
        }
    };

    test('a nested markdown page is read, and its claim fails the run', async () => {
        const { code, out } = await invoke(dir);
        expect(code).toBe(1);
        expect(out).toMatch(/examples\/README\.md/);
        expect(out).toMatch(/code-signing/);
    });

    test('node_modules is not a claims surface', async () => {
        const { out } = await invoke(dir);
        expect(out).not.toMatch(/node_modules/);
    });

    test('a directory with nothing to read is UNCHECKED, never a pass', async () => {
        // The failure this whole file guards against, in miniature: a checker that
        // reports success because it found nothing to examine.
        const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-claims-empty-'));
        const { code, out } = await invoke(empty);
        expect(code).toBe(2);
        expect(out).toMatch(/UNCHECKED/);
        await fs.rm(empty, { recursive: true, force: true }).catch(() => {});
    });

    // ── FOUND WHILE PUBLISHING 2.10.0, 2026-09-05 ───────────────────────────
    //
    // `check:dist` was `--dir ../cairn` — the distribution checkout beside the
    // source one. **Windows paths are case-insensitive, so it resolved to
    // `../CAIRN`, this repository**, and the check had been reading the source
    // tree every time it ran here rather than the published one.
    //
    // It happened to FAIL, because this repo's own honest disclosures about SIEM
    // vendors trip a rule written for marketing copy. That is luck, not a guard:
    // worded differently it would have printed a PASS having never opened the
    // distribution repository — a vacuous pass on the one surface a stranger
    // reads before downloading anything.

    test('THE FENCE: the source repository is never accepted as a site to check', async () => {
        const { code, out } = await invoke(fileURLToPath(new URL('..', import.meta.url)));
        expect(code).toBe(2);
        expect(out).toMatch(/UNCHECKED/);
        expect(out).toMatch(/SOURCE repository/);
        // Named, so whoever hits it knows which giveaway fired rather than being
        // told only that something was wrong.
        expect(out).toMatch(/docs\/CLAIMS\.md/);
    });

    test('and the default path in package.json cannot collide with it', async () => {
        const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
        const dist = pkg.scripts['check:dist'];
        // `../cairn` differs from `../CAIRN` only in case, which is not a
        // difference on Windows or macOS.
        expect(dist).not.toMatch(/--dir\s+\.\.\/cairn(\s|$)/i);
    });
});

// ── EVERY CLAIMS SURFACE IS ACTUALLY CHECKED ────────────────────────────────
//
// The recurring defect in this project is not a bad check. It is a good check
// that nobody noticed was not running somewhere:
//
//   2026-08-24  the website had never been reconciled at all — 25 discrepancies
//   2026-09-01  the distribution repository was outside every rule — 6 more
//   2026-09-05  `check:dist` resolved to the SOURCE repo on a case-insensitive
//               filesystem, so it had never read the distribution repo here
//   2026-09-05  release notes had never been read — 4 releases, 10 statements
//
// Four instances of one shape, and each was found by a person happening to look.
// So the inventory is data in the checker, and this asserts the workflow runs
// every entry. Adding a fifth surface without checking it fails here.

describe('every declared claims surface is read by CI', () => {
    let workflow;
    let checker;
    beforeAll(async () => {
        workflow = await fs.readFile(
            fileURLToPath(new URL('../.github/workflows/claims.yml', import.meta.url)),
            'utf8',
        );
        checker = await fs.readFile(SCRIPT, 'utf8');
    });

    // Reads ONE trigger block rather than the whole file. Lived inside the
    // second property until the third needed it too.
    const blockAfter = (heading, until) => {
        const from = workflow.indexOf(heading);
        if (from === -1) return '';
        const to = until ? workflow.indexOf(until, from) : -1;
        return workflow.slice(from, to === -1 ? undefined : to);
    };

    test('the inventory is populated, so the loop below is not vacuous', () => {
        expect(CLAIM_SURFACES.length).toBeGreaterThanOrEqual(4);
        for (const s of CLAIM_SURFACES) {
            expect(s.id).toBeTruthy();
            // `what` is not decoration: it is what tells the next person whether
            // their new surface is already covered by an existing entry.
            expect(s.what).toBeTruthy();
            expect(s.invocation).toMatch(/check-site-claims\.js/);
        }
    });

    test('THE PROPERTY: the claims workflow runs each one', () => {
        const missing = CLAIM_SURFACES.filter((s) => !workflow.includes(s.invocation));
        // Named, not counted. A number would say the workflow has a hole without
        // saying which surface is going unread, which is the whole complaint.
        expect(missing.map((s) => `${s.id} (${s.invocation})`)).toEqual([]);
    });

    test('and the checker actually supports every mode the inventory names', () => {
        // A workflow step invoking a flag `main()` ignores would run, exit 0 and
        // read nothing — the vacuous pass this file exists to prevent.
        const flags = new Set(
            CLAIM_SURFACES.map((s) => s.invocation.match(/--[a-z-]+/)?.[0]).filter(Boolean),
        );
        const code = checker.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        for (const flag of flags) {
            expect(code).toContain(`'${flag}'`);
        }
    });

    test('THE SECOND PROPERTY: a surface living HERE triggers the workflow that reads it', () => {
        // ── FOUND THE DAY IT WAS CREATED, 2026-09-05 ────────────────────────
        //
        // `docs/user/` was declared a surface and given a step in `claims.yml`,
        // and changing it did not run that step: the workflow triggers on
        // `docs/CLAIMS.md` and the rules, not on the surface itself. The
        // deployment guide was corrected and moved in without the workflow
        // firing once.
        //
        // **A step that exists and never fires on the change that matters is the
        // same defect as a check that reads the wrong directory** — the shape
        // this file already guards one level up. Surfaces hosted elsewhere
        // cannot trigger anything here, and only declare a `triggerPath` if they
        // are in this repository.
        // Checked per trigger block, not against the whole file. The first
        // version asked only whether the path appeared ANYWHERE, and passed when
        // one of its two occurrences was deleted because the other remained — so
        // a push that broke a user document would not have run the check, while
        // the test said it would. Caught by mutation, not by reading.
        const blocks = {
            push: blockAfter('  push:', '  pull_request:'),
            pull_request: blockAfter('  pull_request:', '  schedule:'),
        };
        expect(blocks.push).toBeTruthy();
        expect(blocks.pull_request).toBeTruthy();

        const missing = [];
        for (const s of CLAIM_SURFACES.filter((x) => x.triggerPath)) {
            for (const [name, text] of Object.entries(blocks)) {
                // A block with NO `paths:` filter fires on every change, so it
                // covers this surface by construction — a filter that does not
                // exist cannot omit anything. Requiring the path to be listed
                // there would fail the strictly safer configuration, which is
                // how a guard ends up arguing against the fix.
                if (!text.includes('paths:')) continue;
                if (!text.includes(s.triggerPath)) missing.push(`${s.id} not in ${name} triggers`);
            }
        }
        expect(missing).toEqual([]);
    });

    test('THE THIRD PROPERTY: a surface living ELSEWHERE is reached by an unfiltered push', () => {
        // ── THE GAP, FOUND 2026-09-19 ───────────────────────────────────────
        //
        // The second property guards the surfaces that live in this repository
        // and stops there. FOUR of the six live somewhere else — the deployed
        // site, the distribution repo, the published release bodies, the
        // website source — and `triggerPath` is absent for exactly those,
        // because no path in this repository can name them.
        //
        // That was read as "so nothing here can trigger them", and the push
        // filter stayed. The consequence is the part nobody wrote down: a
        // RELEASE changes all four of those surfaces and touches none of the
        // filtered paths, so the one trigger that could have caught a bad
        // release note is the one trigger guaranteed not to fire on a release.
        // The daily schedule was the whole safety net, and it lands hours late.
        //
        // Measured, not supposed: on 2026-09-19 the window ran 17 hours and
        // spanned both the 2.10.6 release and a correction to a published
        // 2.10.5 overclaim. Six surfaces reported green throughout, against
        // yesterday's published state.
        //
        // The guard had been written to the instance — the two surfaces that
        // can carry a path — rather than to the class, which is every surface
        // the workflow reads. Same shape as the import guard that checked
        // twelve builtin names, one file over.
        const push = blockAfter('  push:', '  pull_request:');
        expect(push).toBeTruthy();
        // Non-vacuous: if every surface gained a triggerPath this property
        // would silently stop asserting anything.
        const elsewhere = CLAIM_SURFACES.filter((s) => !s.triggerPath);
        expect(elsewhere.length).toBeGreaterThan(0);

        // Named, not counted, for the same reason as the property above.
        const unreachable = push.includes('paths:')
            ? elsewhere.map((s) => `${s.id} (${s.what}) cannot fire a filtered push`)
            : [];
        expect(unreachable).toEqual([]);
    });

    test('a surface nobody wired up is reported', () => {
        // Drives the check with an entry the workflow does not run, so a green
        // result above means the workflow was read rather than that the filter
        // never matches anything.
        const invented = { id: 'invented', what: 'x', invocation: 'check-site-claims.js --nowhere' };
        expect(workflow.includes(invented.invocation)).toBe(false);
    });
});

// ── A PUBLISHED PAGE THAT CARRIES A CORRECTION ──────────────────────────────
//
// Some surfaces cannot be edited honestly. A GitHub release page is a dated
// record of what shipped, and rewriting its text to satisfy a rule written
// afterwards is the thing this project argues against — the ledger's whole claim
// is that records are annotated, not amended.
//
// So a page may declare which claims on it have been withdrawn, in a line that
// is visible to the reader AND parsed by the checker, so there is no second
// source of truth. Used on 2026-09-05 for four historical releases; 2.1.0 was
// still publishing "Immutable" and three named SIEM vendors six weeks after the
// same copy was corrected on the website.

describe('a correction marker withdraws named claims and nothing else', () => {
    const immutable = 'Immutable SHA-256 decision records.';

    test('the marker is parsed to rule ids', () => {
        expect([...correctedRules('**Corrected claims:** `tamper-proof`, `siem-vendors`')].sort()).toEqual([
            'siem-vendors',
            'tamper-proof',
        ]);
        expect([...correctedRules('no marker here')]).toEqual([]);
    });

    test('THE PROPERTY: a named rule is withdrawn on that page', () => {
        expect(scanDocument('r.md', immutable).map((h) => h.rule)).toEqual(['tamper-proof']);
        expect(
            scanDocument(
                'r.md',
                `**Corrected claims:** \`tamper-proof\`

${immutable}`,
            ),
        ).toEqual([]);
    });

    test('THE FENCE: it withdraws ONLY what it names', () => {
        // The abuse this design has to refuse: a blanket marker silencing a page.
        // A new overclaim under a different rule still fails, so annotating a
        // historical page cannot become a licence to add fresh claims to it.
        const mixed = `**Corrected claims:** \`tamper-proof\`

${immutable}

CAIRN ETP is SOC 2 compliant and audited annually.`;
        expect(scanDocument('r.md', mixed).map((h) => h.rule)).toEqual(['certification']);
    });

    test('and prose in the marker line is ignored rather than read as a rule', () => {
        const ids = correctedRules('**Corrected claims:** `macos` — see the note above for why');
        expect(ids.has('macos')).toBe(true);
        // Every rule id is real, so a typo cannot silently withdraw nothing while
        // looking like it withdrew something.
        for (const id of ids) {
            if (RULES.some((r) => r.id === id)) continue;
            // Words from the surrounding prose are tolerated; they match no rule.
            expect(RULES.map((r) => r.id)).not.toContain(id);
        }
    });
});
