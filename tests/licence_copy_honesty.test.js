/**
 * tests/licence_copy_honesty.test.js
 *
 * What the product tells a Community user a licence buys must be what a licence
 * buys.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * `src/onboarding/firstRunGuide.js` shows every unlicensed operator a paragraph
 * naming what a licence adds. On 2026-08-22 it read:
 *
 *     "...enterprise connectors, unlimited MCP servers, metrics export and
 *      fleet management."
 *
 * **One of those four was true.** HANDOVER §46 (R2) had removed
 * `connectors.enterprise` because nothing implemented it, and removed
 * `fleet.management` and `observability.metrics` because both were real and
 * **free** — no gate existed for either. R2 corrected the entitlement map and
 * left the sales copy describing the map as it used to be.
 *
 * So the first thing a new user was told about paying was three-quarters wrong,
 * on the one surface where the product asks for money.
 *
 * ── WHY A TEST AND NOT A CAREFUL EDIT ───────────────────────────────────────
 * The same reason `tests/entitlements_enforced.test.js` exists. `docs/LICENSING.md`
 * had the right analysis written down, in the right place, and it was remembered
 * rather than enforced — so it was wrong for the whole life of the licensing
 * layer. Correcting this paragraph by hand puts it in exactly that position: right
 * today, and unprotected against the next change to the tier map.
 *
 * This derives the check from `FEATURES` instead. Change a tier and the copy has
 * to keep up, because the build stops until it does.
 */

import fs from 'fs/promises';

const GUIDE = new URL('../src/onboarding/firstRunGuide.js', import.meta.url);
const LICENSING_APP = new URL('../public/licensingApp.js', import.meta.url);
const LICENSING_HTML = new URL('../public/licensing.html', import.meta.url);

const { FEATURES, EDITION, SELLABLE_EDITIONS, RETIRED_EDITIONS, SEATS_ENFORCED } =
    await import('../src/licensing/licenseManager.js');

const SRC_DIR = new URL('../src/', import.meta.url);
const DOCS_DIR = new URL('../docs/', import.meta.url);
const LICENSING_CSS = new URL('../public/licensing.css', import.meta.url);

/** Entitlements R2 removed. None may be advertised anywhere, ever again. */
const REMOVED_ENTITLEMENTS = [
    'connectors.enterprise',
    'rbac.local',
    'airgap.activation',
    'compliance.reporting',
    'fleet.management',
    'observability.metrics',
];

/** Source with `//` comment lines dropped -- they discuss the defect by name. */
function codeOnly(src) {
    return src
        .split('\n')
        .filter((l) => !l.trim().startsWith('//'))
        .join('\n');
}

/** Everything a paid edition holds that Community does not. */
function paidOnlyEntitlements() {
    const community = new Set(FEATURES[EDITION.COMMUNITY]);
    const paid = new Set();
    for (const ed of [
        EDITION.PROFESSIONAL,
        EDITION.TEAM,
        EDITION.ENTERPRISE,
        EDITION.PARTNER,
        EDITION.SOVEREIGN,
    ]) {
        for (const f of FEATURES[ed] || []) if (!community.has(f)) paid.add(f);
    }
    return paid;
}

/** The licence paragraph shown to an unlicensed operator. */
async function licenceParagraph() {
    const src = await fs.readFile(GUIDE, 'utf8');
    const m = src.match(/You are running the Community edition[\s\S]*?`,/);
    expect(m).not.toBeNull();
    return m[0];
}

/**
 * The part of it that says what a licence ADDS. Since open core (2026-12-11) the
 * paragraph first says what is free, and naming the gateway there is correct;
 * the rule that every capability named must be paid applies from here on.
 */
async function licenceCopy() {
    const para = await licenceParagraph();
    const at = para.indexOf('What a licence adds');
    expect(at).toBeGreaterThan(-1);
    return para.slice(at);
}

/** The part that says what Community already includes. */
async function freeCopy() {
    const para = await licenceParagraph();
    return para.slice(0, para.indexOf('What a licence adds'));
}

/**
 * Capabilities the copy may name, mapped to the entitlement that makes each one
 * true. A phrase whose entitlement is not paid-only is a phrase the product
 * cannot charge for.
 */
const PHRASE_REQUIRES = {
    'github connector': 'connectors.github',
    'mcp servers': 'mcp.unlimited',
    'skills authoring': 'skills.authoring',
    'inbound gateway': 'gateway.inbound',
    'audit export': 'audit.export',
    'evidence export': 'audit.export',
    'policy distribution': 'policy.distribution',
};

/**
 * Phrases that were true once and are not now. Each names something R2 removed
 * from the sold tiers; any of them reappearing means the copy has drifted back.
 */
const RETIRED_CLAIMS = [
    { phrase: 'metrics export', why: 'observability.metrics is real and FREE — no gate exists' },
    { phrase: 'fleet management', why: 'fleet.management is real and FREE — no gate exists' },
    { phrase: 'enterprise connectors', why: 'connectors.enterprise was removed; nothing implemented it' },
    { phrase: 'rbac', why: 'rbac.local was removed; nothing implements it' },
    { phrase: 'air-gap', why: 'airgap.activation is true of every edition by design' },
    {
        phrase: 'compliance reporting',
        why: 'compliance.reporting was removed; audit.export is the real gate',
    },
];

describe('the licence pitch describes the licence', () => {
    test('every capability it calls free is in Community', async () => {
        // The mirror of the rule below. Telling a Community operator the gateway
        // is included is only honest while FEATURES[community] says so.
        const copy = (await freeCopy()).toLowerCase();
        const community = new Set(FEATURES[EDITION.COMMUNITY]);
        const named = Object.entries(PHRASE_REQUIRES).filter(([phrase]) => copy.includes(phrase));
        expect(named.length).toBeGreaterThan(0);
        const notFree = named.filter(([, entitlement]) => !community.has(entitlement));
        expect(notFree.map(([p, e]) => `"${p}" needs ${e}, which Community does not grant`)).toEqual([]);
    });

    test.each(RETIRED_CLAIMS)('it does not claim $phrase ($why)', async ({ phrase }) => {
        const copy = (await licenceCopy()).toLowerCase();
        expect(copy).not.toContain(phrase);
    });

    test('every capability it names is backed by a paid-only entitlement', async () => {
        // The positive half. Without it, the copy could be made to pass by saying
        // nothing at all, and a licence page that names no benefit is its own
        // kind of wrong.
        const copy = (await licenceCopy()).toLowerCase();
        const paid = paidOnlyEntitlements();

        const named = Object.entries(PHRASE_REQUIRES).filter(([phrase]) => copy.includes(phrase));
        expect(named.length).toBeGreaterThan(0);

        const unbacked = named.filter(([, entitlement]) => !paid.has(entitlement));
        expect(unbacked.map(([p, e]) => `"${p}" needs ${e}, which is not paid-only`)).toEqual([]);
    });

    test('it still says the safety behaviour is never gated', async () => {
        // ADR-0006 and the roadmap's §0 both rest on this: safety, grading,
        // disclosure and the ledger are free permanently. If that sentence ever
        // goes, the product has changed what it is, and that should not happen
        // quietly inside an onboarding string.
        const copy = (await licenceParagraph()).toLowerCase();
        expect(copy).toMatch(/never gated|not gated/);
        expect(copy).toMatch(/governance/);
        expect(copy).toMatch(/ledger/);
    });
});

describe('Sovereign is retired: honoured, and not offered', () => {
    // R2 removed six entitlements that gated nothing, and Sovereign's only two
    // differentiators were among them -- leaving it identical to Enterprise. The
    // decision on 2026-08-23 was to stop selling it rather than invent a
    // difference, because inventing one to satisfy a price list is how this
    // started (HANDOVER §46.2).
    //
    // Retiring is two obligations, and they pull in opposite directions.

    test('it is not offered to anyone new', () => {
        expect(SELLABLE_EDITIONS).not.toContain(EDITION.SOVEREIGN);
        expect(Object.keys(RETIRED_EDITIONS)).toContain(EDITION.SOVEREIGN);
    });

    test('an existing Sovereign licence keeps everything it paid for', () => {
        // The obligation that matters most. `loadLicence` falls back to COMMUNITY
        // for an edition it does not recognise, so DELETING the tier would have
        // silently downgraded a paying customer from 15 entitlements to 8.
        expect(FEATURES[EDITION.SOVEREIGN]).toBeDefined();
        expect(FEATURES[EDITION.SOVEREIGN].size).toBe(FEATURES[EDITION.ENTERPRISE].size);
        expect(FEATURES[EDITION.SOVEREIGN].has('audit.export')).toBe(true);
        expect(FEATURES[EDITION.SOVEREIGN].size).toBeGreaterThan(FEATURES[EDITION.COMMUNITY].size);
    });

    test('it is the same object as Enterprise, so the two cannot drift', () => {
        // By reference, not by copy. A copy would be two lists to keep in step,
        // which is the defect that produced this whole situation.
        expect(FEATURES[EDITION.SOVEREIGN]).toBe(FEATURES[EDITION.ENTERPRISE]);
    });

    test('every edition is either sellable or explicitly retired', () => {
        // A tier in neither list is one nobody has decided about, which is how a
        // tier gets sold after the decision to stop selling it.
        const accounted = [...SELLABLE_EDITIONS, ...Object.keys(RETIRED_EDITIONS)];
        const orphans = Object.values(EDITION).filter((e) => !accounted.includes(e));
        expect(orphans).toEqual([]);
    });
});

describe('the page where money changes hands describes the real product', () => {
    // `public/licensingApp.js` carries an offline copy of the edition matrix, and
    // on 2026-08-23 it still advertised ALL SIX entitlements R2 had removed --
    // twelve mentions across the tier lists and the descriptions -- while omitting
    // `gateway.inbound`, which is real and paid. R2 corrected the map and left
    // every surface that describes it.

    test.each(REMOVED_ENTITLEMENTS)('the purchase UI does not advertise %s', async (entitlement) => {
        const src = codeOnly(await fs.readFile(LICENSING_APP, 'utf8'));
        expect(src).not.toContain(`'${entitlement}'`);
    });

    test('no tier in the UI advertises an entitlement the real map does not grant', async () => {
        // Derived from FEATURES rather than restated, so the copy cannot drift
        // again without the build stopping.
        const src = await fs.readFile(LICENSING_APP, 'utf8');
        const problems = [];

        for (const id of Object.values(EDITION)) {
            const block = src.match(new RegExp(`id: '${id}',[\\s\\S]*?\\n        \\}`));
            if (!block) continue;

            const advertised = [...block[0].matchAll(/'([a-z]+\.[a-z*]+|\*)'/g)].map((m) => m[1]);
            const real = FEATURES[id];
            for (const f of advertised) {
                if (f !== '*' && !real.has('*') && !real.has(f)) {
                    problems.push(`${id} advertises ${f}, which it does not grant`);
                }
            }
        }
        expect(problems).toEqual([]);
    });

    test('Sovereign is not selectable in the licence minting form', async () => {
        const html = await fs.readFile(LICENSING_HTML, 'utf8');
        expect(html).not.toMatch(/<option value="sovereign"/);
        // And the tiers that ARE sellable remain selectable.
        for (const id of SELLABLE_EDITIONS) {
            expect(html).toMatch(new RegExp(`<option value="${id}"`));
        }
    });
});

describe('seats is not sold until seats is real', () => {
    // ── WHY THIS EXISTS ─────────────────────────────────────────────────────
    // `seats` is accepted by the mint, defaulted, signed into the payload, echoed
    // by /api/licensing/inspect and rendered three times in the purchase UI.
    // Nothing reads it to decide anything: a licence for 50 grants exactly what a
    // licence for 1 grants, because nothing counts installs.
    //
    // That was already written down — in docs/LICENSING.md and twice in
    // docs/HANDOVER.md — and docs/chapter1_overview.md went on quoting
    // "$79/seat/mo" and "$250-$450/seat/yr" regardless, while docs/LICENSING.md's
    // OWN price table carried two per-seat rows forty lines below its own warning.
    //
    // That is the connectors.enterprise shape exactly: docs/LICENSING.md said
    // "must not be sold" for the entire life of the licensing layer while it
    // shipped in three paid tiers. A rule that is written down, correct, and
    // merely remembered is a rule that will be forgotten.
    //
    // So it is a value the build reads, checked in BOTH directions.

    /** A currency amount: the thing that turns a shape into a quote. */
    const HAS_PRICE = /[£$€]\s?\d|\b\d+\s*k\b/i;
    /** A per-seat token. */
    const PER_SEAT = /\/\s*seat|per[\s-]?seat/i;

    /**
     * Prose ABOUT the rule is not a breach of it. Blockquotes carry the warnings
     * and `//`, `*` and `<!--` carry the comments. A sentence saying "do not quote
     * a per-seat price" has no number in it and would pass anyway — this is belt
     * and braces, so the warnings can be rewritten freely.
     */
    function sellableLines(text) {
        return text
            .split('\n')
            .map((l, i) => ({ line: l, n: i + 1 }))
            .filter(({ line }) => {
                const t = line.trim();
                return (
                    !t.startsWith('>') && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('<!--')
                );
            });
    }

    test('SEATS_ENFORCED is declared, so the rule is a value and not a memory', () => {
        expect(typeof SEATS_ENFORCED).toBe('boolean');
    });

    test('a price against a seat is governed in whichever direction the flag points', async () => {
        // ── INVERTED, NOT SWITCHED OFF (v3 B2 T6) ───────────────────────────
        //
        // This used to `return` when the flag went true, which would have made
        // the flag's own flip disable the check that governs it — the defect
        // this file warns about twelve lines from here, committed by this file.
        // Both directions are asserted now:
        //
        //   false -> no document may quote a price against a seat at all;
        //   true  -> a document that does must also state the two things that
        //            make the number honest, on the same page: that a seat is
        //            RELEASED after an idle period, and that this is metering
        //            rather than copy protection.
        //
        // While no document quotes such a price the second branch is vacuous,
        // and that is said here rather than left to be discovered: it becomes
        // load-bearing on the day somebody restores a price list, which is
        // exactly the day it needs to be.
        const offenders = [];
        const names = (await fs.readdir(DOCS_DIR)).filter((n) => n.endsWith('.md'));

        for (const name of names) {
            const text = await fs.readFile(new URL(name, DOCS_DIR), 'utf8');
            const quotes = sellableLines(text).filter(
                ({ line }) => HAS_PRICE.test(line) && PER_SEAT.test(line),
            );
            if (!quotes.length) continue;

            if (!SEATS_ENFORCED) {
                for (const { line, n } of quotes) {
                    offenders.push(`docs/${name}:${n}  ${line.trim().slice(0, 90)}`);
                }
                continue;
            }

            const lower = text.toLowerCase();
            const saysReleased = /idle/.test(lower) && /releas/.test(lower);
            const saysNotProtection = /not copy protection|metering, not|does not stop a determined/.test(
                lower,
            );
            if (!saysReleased || !saysNotProtection) {
                offenders.push(
                    `docs/${name}  quotes a price against a seat without stating ` +
                        `${saysReleased ? '' : 'the idle release '}${saysNotProtection ? '' : 'the metering limit'}`,
                );
            }
        }

        expect(offenders).toEqual([]);
    });

    test('the mint says what the number DOES, where the number is typed', async () => {
        const html = await fs.readFile(LICENSING_HTML, 'utf8');

        // The input exists in both worlds — the fix was always disclosure, not
        // deletion. A licence recording an agreed seat count is legitimate.
        expect(html).toMatch(/id="seats-input"/);

        // And the disclosure has to be reachable FROM the input in both worlds
        // too. Text elsewhere on the page is text where nobody typing the number
        // is looking, which is how this became true in three documents and false
        // on the screen.
        const hintId = SEATS_ENFORCED ? 'seats-enforced' : 'seats-not-enforced';
        expect(html).toMatch(new RegExp(`aria-describedby="${hintId}"`));

        // Built from a source string rather than a template literal: `[\s\S]`
        // inside a backtick is `[sS]`, which matches nothing here and would have
        // made this assertion vacuous in the direction that matters.
        const hint = html.match(new RegExp('id="' + hintId + '"[^]*?</p>'));
        expect(hint).not.toBeNull();
        const text = hint[0].toLowerCase();

        if (!SEATS_ENFORCED) {
            expect(text).toContain('not enforced');
            return;
        }

        // The true direction, and the second assertion is the one that matters.
        // Saying only "enforced" beside a seat field is how a metering feature
        // gets sold as copy protection, which CLAIMS.md carries as Never — so the
        // disclosure must carry its own limit, not just its capability.
        expect(text).toContain('enforced');
        expect(text).toMatch(/not copy protection|metering, not/);
        expect(text).toMatch(/idle/);
    });

    test('the disclosure is styled, so it is not an invisible true statement', async () => {
        // Both directions: a disclosure that seats ARE enforced, and what that does
        // not mean, is exactly as easy to render as invisible boilerplate.
        // A paragraph carrying a class the stylesheet does not define renders as
        // unstyled body text and reads as boilerplate. §31's lesson applied to a
        // warning: 78 green suites did not notice that the slash menu rendered
        // 172px above the viewport.
        const css = await fs.readFile(LICENSING_CSS, 'utf8');
        expect(css).toMatch(/\.form-hint-warning\s*\{/);
    });

    test('SEATS_ENFORCED cannot be flipped to true without something enforcing it', async () => {
        // The other direction, and the one that matters commercially: this flag
        // unlocks the price list, so it must not be satisfiable by editing one
        // boolean. Something has to actually branch on the number.
        const ENFORCING =
            /seats\s*(?:<|>|<=|>=|===|!==)|(?:<|>|<=|>=)\s*\w*[Ss]eats\b|seatsExceeded|seatsAvailable|countInstalls/;

        const enforcing = [];
        async function walk(dir) {
            for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
                const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
                if (entry.isDirectory()) {
                    await walk(child);
                    continue;
                }
                if (!entry.name.endsWith('.js')) continue;
                if (ENFORCING.test(codeOnly(await fs.readFile(child, 'utf8')))) {
                    enforcing.push(child.pathname.split('/src/')[1]);
                }
            }
        }
        await walk(SRC_DIR);

        if (SEATS_ENFORCED) {
            expect(enforcing).not.toEqual([]);
        } else {
            // While it is false, nothing may quietly START enforcing it either.
            // An undeclared limit is worse than a declared absent one, because a
            // customer meets it without having been told it exists.
            expect(enforcing).toEqual([]);
        }
    });
});
