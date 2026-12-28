#!/usr/bin/env node
/**
 * scripts/check-site-claims.js
 * -----------------------------
 * Hold the public website to `docs/CLAIMS.md`.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * `cairnetp.com` is a claims surface. It states what CAIRN runs on, what it
 * complies with, and what each tier grants — every one of which this register
 * governs. Until 2026-08-24 `docs/RELEASE-CHECKLIST.md` said there were two
 * repositories, the website was the third, and **nothing had ever reconciled it.**
 *
 * An audit that day found 25 discrepancies across six pages. Ten contradicted a
 * `Never` or `Roadmap` row. Two were outright false against the source: the
 * download page said the binaries were signed, and the compliance page claimed
 * "zero exfiltration to cloud endpoints" — the exact claim
 * `src/trust/privacyPosture.js` was written to prevent, fixed inside the product
 * in HANDOVER §15 and never in the marketing copy.
 *
 * Every one of those was found by a person reading, once. This makes it a build
 * step.
 *
 * ── THE PIN, WHICH IS THE WHOLE DESIGN ──────────────────────────────────────
 * A banned-phrase list rots. Phrases become permitted when the thing ships: when
 * v3.0 V2 lands, "RBAC" stops being a false claim and this file would start
 * blocking true copy — at which point somebody deletes the rule in a hurry and
 * takes the honest ones with it.
 *
 * So **every rule is pinned to a register row AND the status that row holds.**
 * `assertPins()` runs first, and if a row is renamed, removed, or reclassified,
 * the run FAILS asking for the rule to be reviewed — rather than silently
 * enforcing a rule the register no longer supports. Reinstating a phrase is then
 * a deliberate act: change the row, then delete the rule.
 *
 * Each rule also carries `bad` and `good` examples, which
 * `tests/site_claims_rules.test.js` drives. A regex nobody has watched fail is a
 * regex that matches nothing.
 *
 *   npm run check:site                    # against a local CAIRNETP checkout
 *   node scripts/check-site-claims.js --dir ../CAIRNETP
 *   node scripts/check-site-claims.js --live
 *   node scripts/check-site-claims.js --releases   # the published release notes
 *
 * Exit 0 clean · 1 violations found · 2 UNCHECKED (could not look).
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLAIMS = path.join(ROOT, 'docs', 'CLAIMS.md');

/**
 * Paths whose prose is the PRODUCT's own interface rather than a marketing page.
 *
 * Only `public/` in THIS repository. The website has its own `public`-shaped
 * directories and they are marketing; this pattern is anchored so a `--dir` run
 * over the site cannot start reading its scripts as product copy.
 */
// Any depth, and `.js` as well as `.html`: the interface's copy is split across
// both, and a regex that matched only top-level .html is what left
// public/components/index.js unread. See sourcesFromAppUi.
const APP_UI = /(^|[\\/])public[\\/].*\.(html|js)$/i;

/**
 * ── THE CLAIMS SURFACES, DECLARED ───────────────────────────────────────────
 *
 * Every public place that makes a claim this register governs. Declared rather
 * than implied, because the recurring defect in this project is not a bad check
 * — it is a good check that nobody noticed was not running somewhere:
 *
 *   2026-08-24  the website had never been reconciled at all — 25 discrepancies
 *   2026-09-01  the distribution repository was outside every rule — 6 more
 *   2026-09-05  `check:dist` resolved to the SOURCE repo on a case-insensitive
 *               filesystem, so it had never read the distribution repo here
 *   2026-09-05  release notes had never been read — 4 releases, 10 statements
 *
 * Four instances of one shape. So the list is data, and
 * `tests/site_claims_rules.test.js` asserts that each entry has a way to be
 * read AND a step in `.github/workflows/claims.yml` that reads it. **Adding a
 * fifth surface without checking it fails the build**, which is the only version
 * of this that does not depend on somebody remembering.
 */
export const CLAIM_SURFACES = [
    {
        id: 'website-source',
        what: 'the cairnetp.com repository',
        invocation: 'check-site-claims.js --dir .site',
    },
    {
        id: 'website-live',
        what: 'the deployed pages, which can be stale when the source is right',
        invocation: 'check-site-claims.js --live',
    },
    {
        id: 'distribution-repo',
        what: 'the README, CHANGELOG and examples a stranger reads before downloading',
        invocation: 'check-site-claims.js --dir .dist',
    },
    {
        id: 'user-docs',
        what: 'the installation walkthrough, deployment guide and user manual a customer is handed',
        invocation: 'check-site-claims.js --dir docs/user',
        // Lives in THIS repository, so a change to it must also trigger the
        // workflow that reads it. The other surfaces are elsewhere and cannot.
        triggerPath: 'docs/user/**',
    },
    {
        id: 'product-ui',
        what:
            "the product's own interface — the sentences a buyer reads AFTER installing, which no marketing page " +
            "reaches. public/ .html AND .js at any depth: most of the chat interface's copy is in an external " +
            'script, which this surface did not read until 2026-09-19',
        invocation: 'check-site-claims.js --app-ui',
        // Lives in THIS repository, so a change to it must trigger the workflow
        // that reads it — the same reason docs/user carries one.
        triggerPath: 'public/**',
    },
    {
        id: 'release-notes',
        what: 'the published GitHub release bodies — the oldest surface, and the one a search result lands on',
        invocation: 'check-site-claims.js --releases',
    },
];

/** Where the published releases live. The distribution repository, not the source one. */
const RELEASE_REPO = 'cairn-trust-fabric/cairn';

/**
 * The deployed pages, for --live.
 *
 * ── THIS LIST WAS WRONG FOR A FORTNIGHT AND NOTHING SAID SO ─────────────────
 *
 * `register.html` shipped on 2026-09-06 — 1,320 lines, 147 rows, the page the
 * homepage sent evaluators to *first* — and was never added here. `--dir` mode
 * reads whatever is on disk, so it saw the page; **`--live`, which is the mode
 * CI runs, did not.** The largest new surface on the site went unchecked in the
 * only mode that gates anything, and the file's own header (four lines up)
 * already said the recurring defect in this project is "a good check that
 * nobody noticed was not running somewhere."
 *
 * The page was withdrawn on 2026-09-06 before that gap ever caught a false
 * claim, so this cost nothing — which is luck, not a guard.
 *
 * `assertLivePagesCover()` below is the guard: in `--dir` mode against a website
 * checkout, every `.html` file that is not exempt must appear here. A page added
 * to the site and not declared here is now a FAILURE rather than a silence.
 */
const LIVE_PAGES = [
    'https://cairnetp.com/',
    'https://cairnetp.com/index.html',
    'https://cairnetp.com/compliance.html',
    'https://cairnetp.com/licensing.html',
    'https://cairnetp.com/gallery.html',
    'https://cairnetp.com/book.html',
    'https://cairnetp.com/receipt.html',
    // W9: markdown for language models, and never checked until 2026-09-16.
    'https://cairnetp.com/llms.txt',
    'https://cairnetp.com/llms-full.txt',
];

/**
 * Pages that are genuinely not claims surfaces. Each needs a reason, because an
 * exemption list with no reasons becomes the place pages go to avoid the check.
 */
const LIVE_EXEMPT = [
    {
        match: /^google[0-9a-f]+\.html$/i,
        why: 'Google Search Console ownership token. One line, no prose, no claim.',
    },
];

const UNCHECKED = 2;

/**
 * Every `.html` page in a website checkout is either declared in LIVE_PAGES or
 * exempt with a reason. Runs in `--dir` mode only: it needs a filesystem to
 * enumerate, which is the whole point — `--live` can only fetch what it is
 * told about, so it can never discover a page nobody declared.
 *
 * Returns the failures rather than exiting, so a run reports the undeclared
 * pages alongside the statement violations rather than instead of them.
 */
export function undeclaredLivePages(names) {
    const declared = new Set(LIVE_PAGES.map((u) => u.replace(/^https?:\/\/[^/]+\//, '')).filter(Boolean));
    return names
        .filter((n) => n.toLowerCase().endsWith('.html'))
        .filter((n) => !n.includes('/')) // nested .html is a template or a fixture, not a route
        .filter((n) => !declared.has(n))
        .filter((n) => !LIVE_EXEMPT.some((e) => e.match.test(n)));
}

/**
 * ── RULES ───────────────────────────────────────────────────────────────────
 *
 * `row`    — the CLAIMS.md claim text this rule derives from, matched loosely.
 * `status` — what that row must still say. The pin.
 * `permit` — context that makes a match legitimate. A rule bans the CLAIM, not
 *            the word: "role-based access control is not built" is the opposite
 *            of claiming RBAC, and a check that cannot tell the difference
 *            punishes the honest disclosure it exists to encourage. Caught on
 *            this file's first run, against copy written the same day.
 * `bad`    — must match. `good` — must not. Both are driven by the test suite.
 *
 * Patterns are deliberately narrow. A rule that fires on legitimate copy gets
 * switched off, and a check nobody trusts is worse than no check — which is the
 * lesson `check-release-assets.js` learned from crying wolf over four historical
 * filename spellings.
 */
export const RULES = [
    {
        id: 'certification',
        permit: /\b(?:holds no|no such claim|never claimed|not\s+(?:certified|compliant)|is not)\b/i,
        row: 'CAIRN is SOC 2 / ISO 27001 certified, or EU AI Act compliant',
        status: 'Never',
        // The register names these three literally, under "Banned:".
        pattern:
            /\b(?:SOC\s*2|ISO\s*27001|ISO\/IEC\s*42001|EU\s*AI\s*Act|DORA|NIST)\b[^.<]{0,60}?\b(?:compliant|compliance proofs?|certified|accredited)\b|\bis\s+(?:SOC\s*2|ISO\s*27001)\s+certified\b/i,
        why: 'States compliance or certification as a property of CAIRN. Permitted: "produces the evidence your auditor asks for".',
        bad: [
            'CAIRN ETP is SOC 2 compliant and audited annually.',
            'EU AI Act compliance proofs are generated automatically.',
            'Fully ISO 27001 certified infrastructure.',
        ],
        good: [
            'CAIRN holds no certification, and none is in progress.',
            'Produces the evidence your auditor asks for under SOC 2 and the EU AI Act.',
            'The certification is the organisation’s, not CAIRN’s.',
            'Compliance mappings for EU AI Act, NIST AI RMF and ISO 42001.',
            'It is not SOC 2 certified, not ISO 27001 certified, and not EU AI Act compliant.',
        ],
    },
    {
        id: 'satisfies-regulation',
        // ── WIDENED 2026-09-16 (A4): THE OBJECT CAN BE THE INSTRUMENT ───────
        //
        // The rule wanted the verb to govern a generic noun — `requirements`,
        // `obligations`, `criteria`. `compliance.html` carried, in its JSON-LD
        // FAQ and therefore in what Google renders:
        //
        //     "How does CAIRN satisfy EU AI Act Article 9 (Risk Management)?"
        //
        // Satisfying a NAMED instrument is the stronger claim, not the weaker
        // one, and it read past a rule written for the weaker. Invisible until
        // `readableJsonLd` was added the same hour, which is the only reason it
        // is being fixed now rather than in another six weeks.
        //
        // `align with` is deliberately NOT caught. A mapping between a control
        // and a framework function is a real and modest thing to claim, it is
        // what this page is for, and a rule that cannot tell alignment from
        // compliance would take the honest framing down with the overclaim.
        permit: /\b(?:does not|doesn.t|cannot|can.t|no|never|not)\b[^.<]{0,40}\b(?:fulfil?s?|fulfills?|satisfy|satisfies|meets?)\b/i,
        row: 'CAIRN is SOC 2 / ISO 27001 certified, or EU AI Act compliant',
        status: 'Never',
        pattern:
            /\b(?:fulfil?s|fulfills|satisfy|satisfies|meets?)\b[^.<]{0,50}\b(?:mandates?|requirements?|criteria|guidelines|obligations)\b|\b(?:fulfil?s?|fulfills?|satisfy|satisfies|meets?)\b[^.<]{0,30}\b(?:EU\s*AI\s*Act|SOC\s*2|ISO\s*27001|ISO\/IEC\s*42001|ISO\s*42001|NIST\s*AI\s*RMF|DORA|GDPR|Article\s*\d+)\b|\b(?:enforces?|ensures?|delivers?|achieves?|guarantees?|provides?)\s+(?:\w+\s+){0,2}compliance\b/i,
        why: 'A regulation is satisfied by an organisation and established by an auditor, never by software asserting it about itself.',
        bad: [
            'CAIRN ETP fulfills the record-keeping mandates required for High-Risk AI Systems.',
            'Satisfies strict model risk management guidelines.',
            'Meets the Trust Services Criteria for Security and Availability.',
            // Verbatim from the compliance.html JSON-LD, live until 2026-09-16.
            'How does CAIRN satisfy EU AI Act Article 9 (Risk Management)?',
            'CAIRN meets DORA and ISO 42001.',
            // ── THE VERB THE PRODUCT CANNOT DO TO COMPLIANCE ────────────────
            //
            // Verbatim table header from compliance.html, live until
            // 2026-09-16, two hundred lines below that same page's honest
            // sentence: "compliance is a property of your organisation,
            // established by an auditor, not of a tool." A page can hold both
            // for as long as nothing reads it. CAIRN enforces POLICY; the
            // compliance is the customer's.
            'How CAIRN ETP Enforces Compliance',
            'Ensures continuous compliance across your estate.',
            'Delivers regulatory compliance out of the box.',
        ],
        good: [
            'Produces evidence relevant to the obligations placed on High-Risk AI Systems.',
            'Supports model risk management review.',
            // The page's own framing, which must survive the widening.
            'How does CAIRN align with NIST AI RMF 1.0 GOVERN and MEASURE functions?',
            'Compliance is a property of your organisation, established by an auditor, not of a tool.',
            'CAIRN does not satisfy the EU AI Act; your organisation does, and CAIRN produces evidence for it.',
            // Both live on compliance.html and both honest. The verb branch is
            // deliberately tight — three words — so that "provides" reaching
            // "compliance" through a whole clause is not treated as claiming it.
            'CAIRN provides infrastructure that supports an organisation implementing and maintaining an ISO/IEC 42001 AI management system.',
            'CAIRN produces the technical evidence an enterprise compliance review asks for.',
            'How CAIRN supports your compliance evidence.',
        ],
    },
    {
        id: 'code-signing',
        row: 'The binaries are code-signed',
        // Moved from Never to Roadmap on 2026-09-01 when the signing pipeline was
        // built. The BAN is unchanged and must stay: a pipeline that signs nothing
        // is not a signature, and Roadmap is the status that says so.
        status: 'Roadmap',
        pattern:
            /\bsigned\s+(?:binary|binaries|releases?|installers?|artifacts?|artefacts?)\b|\b(?:binaries|artifacts?|artefacts?|installers?)\s+(?:are|is)\s+signed\b/i,
        why: 'There is no code-signing certificate. The MANIFEST is signed; the binaries are not.',
        bad: [
            'CAIRN is distributed via signed binary releases.',
            'All release artifacts are signed with Ed25519.',
            'Our installers are signed and verified.',
        ],
        good: [
            'CAIRN is distributed as unsigned binaries with a signed checksum manifest.',
            'The checksum manifest (SHA256SUMS.txt) is signed with Ed25519.',
            'The binaries themselves are not code-signed.',
        ],
    },
    {
        id: 'tamper-proof',
        // ── A DENIAL OF THE WORD IS NOT THE CLAIM (2026-09-18) ──────────────
        // The product's own Trust panel reads "Tamper-evident, which is not the
        // same as tamper-proof" — the exact correction this rule exists to
        // enforce — and the rule flagged it on the first run of the product-UI
        // surface. A rule that punishes the disclosure gets switched off, taking
        // the honest ones with it. Fourth time this file has had to be taught the
        // difference between reporting a word and claiming it.
        permit: /\b(?:not|never|isn.t|rather than|as opposed to)\b[^.]{0,40}\btamper[-\s]?proof\b|\btamper[-\s]?evident\b[^.]{0,40}\btamper[-\s]?proof\b/i,
        row: 'Ledger is tamper-**proof**',
        status: 'Roadmap',
        pattern: /\b(?:immutable|tamper[-\s]?proof|unalterable|cannot be altered)\b/i,
        why: 'The chain makes tampering DETECTABLE, not impossible. The supported word is tamper-evident.',
        bad: [
            'Immutable SHA-256 decision records.',
            'Immutable audit ledgers.',
            'A tamper-proof record of every decision.',
        ],
        good: [
            'Tamper-evident SHA-256 decision records.',
            'Hash-chained audit trails with signed checkpoints.',
        ],
    },
    {
        id: 'chain-absolute',
        // ── "TAMPER-EVIDENT" SAID IN A SENTENCE THAT MEANS TAMPER-PROOF ─────
        //
        // Added 2026-09-16 (A2). `tamper-proof` catches the WORD. The homepage had
        // stopped using the word and kept the claim:
        //
        //     "There is no edit that leaves the chain intact, and you can prove
        //      that here rather than believe it."
        //
        // It is false, and receipt.html now executes the counterexample: alter
        // record 6, recompute every hash after it, and every chain check passes.
        // What detects that is something the rewriter cannot reach — an external
        // timestamp anchor, or a copy of the bundle held elsewhere. Register row
        // 51 already says the checkpoint signing key sits on the same host.
        //
        // The same sentence is written by the PRODUCT into every bundle's
        // integrity.json ("any alteration or deletion of an earlier record would
        // have been detected"). That is a JSON file and outside this gate; it is
        // recorded for the capability review rather than silently left.
        //
        // Sentence-scoped, because the honest version of this claim is the same
        // sentence with its condition attached, and a neighbouring sentence must
        // not be able to supply the condition for it.
        permitScope: 'sentence',
        permit: /\b(?:unless|except|provided|so long as|as long as)\b|\bwithout (?:also )?recomput|\brecompute[sd]? every\b|\brecomput(?:e|ing) (?:every|all|each)\b/i,
        row: 'Ledger is tamper-**proof**',
        status: 'Roadmap',
        pattern:
            /\bno (?:edit|change|alteration|modification)\b[^.]{0,30}\bleaves? the (?:chain|ledger|record)s? intact\b|\bany (?:alteration|change|edit|modification|tampering|deletion)\b[^.]{0,60}\b(?:would|will|is|are) (?:always )?(?:have been |be )?detected\b|\bcannot be (?:altered|changed|modified|edited|deleted|rewritten) without (?:detection|being detected)\b|\b(?:all|every) (?:tampering|alterations?|edits?) (?:is|are|will be) detected\b/i,
        why: 'A hash chain detects an edit that is not followed by recomputing every later hash. A full rewrite from the edit forward verifies. Only an external anchor or a copy held elsewhere detects that.',
        bad: [
            // Verbatim from index.html, live until 2026-09-16.
            'There is no edit that leaves the chain intact, and you can prove that here rather than believe it.',
            // Verbatim from the integrity.json interpretation CAIRN writes into every bundle.
            'Each record cryptographically commits to its predecessor, so any alteration or deletion of an earlier record would have been detected.',
            'Records cannot be altered without detection.',
            'Every alteration is detected.',
            'Any edit to an earlier record is detected. So long as a copy is held elsewhere, that is.',
        ],
        good: [
            'Alter a record and the chain says so. Repair its hash and it still says so.',
            'Any alteration of an earlier record is detected unless every hash after it is recomputed as well.',
            'Recompute every hash after it, though, and the chain is intact again.',
            // The honest single-sentence form. Its paired form — the condition
            // moved into the next sentence — is in `bad`, because the sentence
            // scope exists precisely so that a neighbour cannot supply it.
            'Any edit to an earlier record is detected so long as a copy of the bundle is held elsewhere.',
        ],
    },
    {
        id: 'sso',
        // Added 2026-09-01. CAIRN VERIFIES an OIDC token; it does not acquire one,
        // and no real identity provider has ever been contacted. "SSO supported"
        // would be read as both, so the site may describe what was built and may
        // not use the unqualified shorthand.
        // The denial forms were added with E4, when the rule was first run over
        // MARKDOWN and fired three times on `examples/README.md` and the changelog
        // saying plainly that SSO was NOT there. That is the §17 lesson repeating:
        // a check that punishes honest disclosure gets switched off.
        //
        // ── WIDENED TO THE INFINITIVE, 2026-09-05 ──────────────────────────
        //
        // The permit accepted `verifies` and not `verify`, and that was found the
        // way these things are: the published 2.9.0 changelog read *"CAIRN can now
        // **verifies** an OIDC sign-in token"*, and correcting the grammar failed
        // this rule. **The error had been what satisfied it.** A page saying
        // "CAIRN can verify an OIDC ID token" is equally honest and was blocked.
        //
        // Widened on the OIDC-anchored branch ONLY, where the object is a TOKEN.
        // The loose branch — SSO within 80 characters of a qualifier — is left
        // alone deliberately: "SSO: verify your users with Entra ID" is the
        // unqualified shorthand this rule exists to catch, and it stays caught.
        // Verifying a token is not doing SSO, and that distinction is the whole
        // rule.
        //
        // ── THE NEGATED QUALIFIER, 2026-09-06 (W3) ─────────────────────────
        //
        // Fifth occurrence of the shape habit 5 names: *an assertion of absence
        // must not match its own explanation.* `evidence/VERIFY.md` — the
        // procedure shipped inside every bundle, whose entire job is to say what
        // a bundle does and does not prove — reads:
        //
        //     "No record in any CAIRN bundle is authenticated in the SSO sense."
        //
        // The existing denial branches want the negation adjacent to the term
        // (`no SSO`) or a fixed phrase near it. This one negates the SUBJECT and
        // qualifies with "in the SSO sense" forty characters later, which is how
        // a careful technical writer actually writes a denial.
        //
        // Widened on that construction ONLY, and the negation is REQUIRED. A
        // bare "in the SSO sense" is not permitted, because "we authenticate in
        // the SSO sense" is a claim wearing a qualifier's clothes and it stays
        // caught — see the third `bad` example.
        //
        // This is the narrow half of W3. The wide half — 45 hits on a page whose
        // whole subject was retracted claims — went away when `register.html`
        // was withdrawn on 2026-09-06, which is a removal and not a fix. **If a
        // register page is ever published again, this rule set still cannot read
        // it**, and widening patterns one construction at a time will not get
        // there. That needs a per-surface mode, not more regex.
        permit: /\bSSO\b[^.]{0,80}\b(?:token verification|verifies|verification only|mock|not tested|is not built|not built|still to come|is not implemented)\b|\b(?:verifies|verify|verification of)\b[^.]{0,40}\b(?:OIDC|ID token|SSO token)\b|\bno\s+SSO\b|\b(?:not built|never contacted|still to come)\b[^.]{0,40}\bSSO\b|\b(?:no|not|never|nothing)\b[^.]{0,60}\bin the SSO sense\b/i,
        row: 'SSO — an OIDC token is verified before it is believed',
        status: 'Partial',
        pattern: /\bSSO\b|\bsingle[-\s]sign[-\s]on\b|\bEntra\b|\bOkta\b/i,
        why: 'The verifier is real and tested against mock issuers. Token acquisition is not built and no real provider has been contacted, so an unqualified "SSO" reads as more than exists.',
        bad: [
            'SSO supported.',
            'Single sign-on with Entra ID and Okta.',
            // The hole the widening could have opened, pinned shut: "verify" in
            // the loose position, with users rather than a token as its object.
            'SSO: verify your users with Entra ID and Okta.',
            // The hole the 2026-09-06 widening could have opened. A qualifier is
            // not a denial: without a negation this is a claim, and stays caught.
            'Users are authenticated in the SSO sense on every node.',
        ],
        good: [
            'SSO token verification, tested against mock issuers only.',
            'CAIRN verifies an OIDC ID token; acquiring one is the host application job.',
            // Both found in the published markdown by E4, both honest.
            'Real authentication means SSO, and that is still to come.',
            'No SSO. Identities are graded and the authenticated flag is false.',
            // The infinitive, in both places it reads naturally. Each of these
            // failed this rule until 2026-09-05.
            'Entra ID sign-in: CAIRN can verify the OIDC ID token it is handed.',
            'CAIRN can verify an SSO token it is handed; it never acquires one.',
            // Verbatim from evidence/VERIFY.md, which failed this rule until
            // 2026-09-06. A denial that negates its subject rather than the term.
            'No record in any CAIRN bundle is authenticated in the SSO sense.',
        ],
    },
    {
        id: 'rbac',
        // `removed|withdrawn|nothing implemented` added with E4: the changelog
        // entry recording that the RBAC claims were TAKEN DOWN was itself flagged.
        permit: /\b(?:not built|is not|isn.t|no|without|never)\b[^.]{0,40}\b(?:RBAC|role[-\s]based access control)\b|\b(?:RBAC|role[-\s]based access control)\b[^.]{0,40}\b(?:is not built|not built|is not implemented|arrives in|roadmap|removed|withdrawn|nothing implemented)\b/i,
        row: 'Multi-tenant / RBAC',
        status: 'Roadmap',
        pattern:
            /\bRBAC\b|\brole[-\s]based access control\b|\bgranular access (?:boundaries|control|controls)\b|\bper[-\s]user access (?:boundaries|control)\b/i,
        why: 'rbac.local was removed from every edition because nothing implemented it. Identity is the OS user; RBAC is v3.0 V2.',
        bad: [
            'Granular RBAC and egress whitelisting.',
            'Enforces role-based access control per tier.',
            // gallery.html SETTINGS card, live until 2026-09-17: RBAC dressed as a feature.
            'granular access boundaries with single-click verification',
        ],
        good: [
            'Operator-declared autonomy ceilings.',
            'Role-based access control is not built; identity today is the operating-system user.',
            // Found in the published changelog by E4 — a record of the claim being
            // taken down, which the rule was reading as the claim.
            'Two RBAC claims went with it: rbac local was removed from every edition.',
        ],
    },
    {
        id: 'multi-node',
        permit: /\b(?:not built|is not|single[-\s]node only|roadmap|arrives in)\b[^.]{0,40}\bmulti[-\s]?node\b|\bmulti[-\s]?node\b[^.]{0,40}\b(?:is not built|not built|roadmap)\b/i,
        row: 'Multi-tenant / RBAC',
        status: 'Roadmap',
        pattern: /\bmulti[-\s]?node\b|\bmulti[-\s]?tenant\b|\bcluster(?:ed|ing)\s+deployment\b/i,
        why: 'The ledger is single-writer by construction. A multi-node control plane is ROADMAP-V3 V4.',
        bad: [
            'Site / Multi-Node License',
            'Enterprise Trust Fabric (Site / Multi-Node)',
            'multi-tenant isolation',
        ],
        good: [
            'Per-Node Annual, Site Terms Available',
            'Enterprise Edition (Site Licence)',
            'Multi-node deployment is not built; it arrives in v3.0.',
        ],
    },
    {
        id: 'macos',
        permit: /\b(?:not (?:built|claimed|supported)|never been (?:built|executed)|no macOS)\b/i,
        row: 'Runs on macOS',
        status: 'Not claimed',
        pattern: /\bmac\s?OS\b|\bOS\s?X\b|\.dmg\b|\bApple\s+Silicon\b/i,
        why: 'npm run build:mac exists and has never been executed.',
        bad: ['"operatingSystem": "Cross-Platform, Windows, Linux, macOS"', 'Download for macOS (.dmg)'],
        good: [
            '"operatingSystem": "Windows, Linux"',
            'Windows Setup (.exe) · Linux (.AppImage / .deb)',
            'macOS is not built — the build script exists and has never been run.',
        ],
    },
    {
        id: 'whole-system-determinism',
        row: 'The whole system is deterministic',
        status: 'Roadmap',
        pattern:
            /\bdeterminism guarantee\b|\bdeterministic\s+(?:agent behaviou?rs?|model outputs?|LLM)\b|\bguarantees?\s+determinis/i,
        why: 'Not achievable over hosted LLMs. The GOVERNANCE decision is deterministic; model output is not.',
        bad: [
            'Enforcement Philosophy & Determinism Guarantee',
            'deterministic agent behaviors',
            'guarantees deterministic output',
        ],
        good: [
            'Deterministic governance and dual-runtime verification.',
            'The governance decision is deterministic; model output is not.',
        ],
    },
    {
        id: 'absolute-safety',
        row: 'Static scanning blocks dangerous code',
        status: 'Partial',
        pattern:
            /\b(?:guarantees?|ensures?|eliminates?)\s+(?:100%|zero|complete|total)\b|\bzero[-\s]hallucination\b|\bcan never reach\b|\beliminates? (?:prompt injection|all )/i,
        why: 'Scanning is advisory; sandbox verification needs Docker or Windows Sandbox present. Absolutes over a Partial row.',
        bad: [
            'Ephemeral sandboxes guarantee zero host pollution.',
            'Delivers zero-hallucination context hydration.',
            'Unverified code can never reach host storage.',
            'CAIRN eliminates prompt injection vectors.',
        ],
        good: [
            'Where Docker or Windows Sandbox is present, unverified code runs in an ephemeral sandbox.',
            'Grounding reduces unsupported output; it does not eliminate it.',
        ],
    },
    {
        id: 'source-repository',
        // ── WHERE THE SOURCE IS ─────────────────────────────────────────────
        //
        // Added 2026-09-16 (W9), when the source repository was private and
        // licensing.html called the distribution repository "source-available on
        // GitHub". The rule then banned the repository claim.
        //
        // Inverted 2026-12-11 (open core): the source is published under Apache
        // 2.0 in cairn-trust-fabric/cairn, as a curated export. What is now false
        // is the sentence the old rule required — "there is no public source
        // repository" — and it was on llms.txt and llms-full.txt, the files a
        // language model repeats to a buyer. So the rule now bans that.
        row: 'The source is published under Apache 2.0',
        status: 'Works',
        pattern:
            /\bno public (?:source )?repository\b|\bsource repository is private\b|\bimplementation is developed privately\b/i,
        why: 'The source is published under Apache 2.0 at github.com/cairn-trust-fabric/cairn (a curated export). Say where it is, not that it is missing.',
        bad: [
            // Verbatim from llms.txt, live until 2026-12-11.
            'The application code ships readable inside each installer; there is no public source repository.',
            // Verbatim from the distribution CONTRIBUTING.md, live until 2026-12-11.
            'The implementation is developed privately, so a pull request changing behaviour has nowhere here to land.',
        ],
        good: [
            'The source is published under Apache 2.0 at https://github.com/cairn-trust-fabric/cairn, as a curated export.',
            'Installers up to 2.10.18 carry the Business Source License 1.1.',
            'Proposes open-source models tailored to the exact system specifications.',
        ],
    },
    {
        id: 'absolute-performance',
        // ── A PERFORMANCE ABSOLUTE (2026-09-17, gallery audit) ──────────────
        // gallery.html's ACCELERATOR card claimed "zero latency penalty" and
        // "complete hardware data isolation". There is always latency, and
        // "complete" isolation is the same shape as the security absolutes this
        // file already bans. Performance is measured (docs/GATE-PERFORMANCE.md,
        // validation/) and stated with its method, never as a zero.
        permitScope: 'sentence',
        permit: /\b(?:not|never|no)\b[^.]{0,40}\bzero[-\s](?:latency|overhead)\b/i,
        row: 'The public website says only what this register supports',
        status: 'Works',
        pattern:
            /\bzero[-\s](?:latency|overhead)(?:\s+penalty)?\b|\bno (?:latency|performance) (?:penalty|overhead|cost)\b|\b(?:infinite|unlimited)\s+(?:scale|throughput|scalability)\b|\bcomplete (?:hardware )?(?:data )?isolation\b/i,
        why: 'Latency is measured and published with its method; it is never zero. "Complete isolation" is an absolute of the kind this register bans.',
        bad: [
            'high-throughput local inference with zero latency penalty and complete hardware data isolation',
            'unlimited throughput across your estate',
            'zero-overhead governance on every call',
        ],
        good: [
            'a decision that runs no code takes 0.2-2.2 ms; re-take it against the release you download',
            'the container has no network and a read-only filesystem',
        ],
    },
    {
        id: 'config-drift',
        // ── FLEET CONFIG MANAGEMENT THAT DOES NOT EXIST (2026-09-17) ────────
        // gallery.html's SETTINGS card: "signed configuration state hashes
        // ensuring zero configuration drift across deployed nodes". There is no
        // push distribution, no heartbeat, no central control plane -- the FAQ
        // and the D1 row say so in as many words. CAIRN writes; the organisation
        // moves what it writes. A claim of drift-free fleet state implies the
        // control plane that was deliberately not built.
        permitScope: 'sentence',
        permit: /\bno (?:push|central)\b|\bnot built\b|\byour organisation moves\b|\bno central control plane\b/i,
        row: 'A central console that collects, monitors or controls nodes',
        status: 'Never',
        pattern:
            /\b(?:zero|no)\s+configuration\s+drift\b|\bconfiguration\s+drift\s+across\b[^.]{0,30}\bnodes?\b|\bpush(?:es|ed)?\s+(?:signed\s+)?(?:polic\w+|config\w*)\s+to\b[^.]{0,20}\bnodes?\b|\bcentral(?:ly|ised|ized)?\s+(?:manage|control|reconfigure)s?\b[^.]{0,40}\bnodes?\b/i,
        why: 'There is no push distribution and no central control plane. CAIRN writes evidence; the organisation moves it. A signed policy is installed per node by the operator.',
        bad: [
            'signed configuration state hashes ensuring zero configuration drift across deployed nodes',
            'centrally manages and reconfigures every node from one console',
            'pushes signed policy to all nodes automatically',
        ],
        good: [
            'There is no push distribution and no central control plane: CAIRN writes, and your organisation moves it.',
            'A signed corporate policy is installed on each node by whatever channel you already use.',
        ],
    },
    {
        id: 'credential-egress',
        // ── A KEY IS SENT TO THE SERVICE IT AUTHENTICATES (2026-09-18) ─────
        // Setup step 2 said a Gemini API key is "stored only in the local vault
        // on this machine, never transmitted externally". It is transmitted to
        // Google on every cloud call; that is what an API key is FOR. The
        // sentence meant "CAIRN sends it nowhere of its own accord", which is
        // true and much narrower, and saying the broad thing to a security
        // reviewer is how a register loses its value in one meeting.
        //
        // Deliberately narrow: it fires only where a credential noun is the
        // subject. "Your data never leaves the machine" is a different claim
        // governed elsewhere.
        permit: /\bof its own accord\b|\bsends it to nobody but\b|\bonly to the (?:service|provider|API)\b|\bexcept to\b/i,
        row: "The product's own interface says only what this register supports",
        status: 'Works',
        pattern:
            /\b(?:api\s+)?(?:key|credential|token|secret)s?\b[^.!?]{0,80}?\b(?:never|not)\b[^.!?]{0,40}?\b(?:transmitted|sent|leaves|leave|uploaded|shared)\b/i,
        why: "A credential IS transmitted to the service it authenticates. State what CAIRN does not do with it — 'CAIRN sends it to nobody but the provider, when you use it' — rather than an absolute the product cannot keep.",
        bad: [
            'Your key is stored only in the local vault on this machine, never transmitted externally.',
            'The API key is never sent anywhere.',
            'Your credentials never leave your machine.',
        ],
        good: [
            'Your key is stored in the local vault and CAIRN sends it to nobody but Google, when you use it.',
            'The token is never transmitted except to the provider it authenticates.',
            'CAIRN transmits the key to nobody of its own accord.',
        ],
    },
    {
        id: 'offline-attribution',
        // ── WORK THE FALLBACK DID IS NOT WORK THE CLOUD DID (2026-09-18) ───
        // Setup step 4 read "Gemini analyses your hardware and goal to select
        // the optimal 3-model local fleet" on a run where the operator chose
        // Offline Mode and gave no key. A static table matched to the hardware
        // class did the work, and each card underneath said so honestly — so
        // the heading contradicted the cards it introduced.
        //
        // This is the assurance ladder's own principle applied to copy: when
        // CAIRN cannot do the strong thing it must say which weaker thing it
        // did, and a heading that credits an absent cloud model is the exact
        // silent upgrade the grade ladder exists to prevent.
        permit: /\boffline\b|\bstatic (?:table|fleet|fallback)\b|\bwithout a (?:key|Gemini key)\b|\bwhen a key is given\b/i,
        row: "The product's own interface says only what this register supports",
        status: 'Works',
        pattern: /\bGemini\b[^.!?]{0,60}?\b(?:analyses|analyzes|selects|chooses|picks|recommends)\b/i,
        why: 'Say who actually did the work on THIS run. With no key the fleet comes from a static hardware-class table, and a heading crediting Gemini contradicts the cards beneath it.',
        bad: [
            'Gemini analyses your hardware and goal to select the optimal fleet.',
            'Gemini recommends a model for each pillar.',
        ],
        good: [
            'Offline mode: the fleet below comes from a static table matched to your hardware class rather than a live analysis.',
            'When a key is given, Gemini analyses your hardware and goal; without a key a static fleet is used.',
        ],
    },
    {
        id: 'pillar-count',
        // ── SEVEN GOVERNED PILLARS, NOT TEN (2026-09-17) ───────────────────
        // The product enforces seven pillar contracts (src/contracts/pillarContracts.js);
        // the homepage, llms.txt and site-metrics all say seven. gallery.html
        // called ACCELERATOR, MODEL FLEET and SETTINGS "pillars" and led with
        // "ten pillars", which contradicts CAIRN's own canonical count. They are
        // operational surfaces, not contract-governed pillars.
        permit: /\bseven\b|\b7\b/i,
        row: 'The public website says only what this register supports',
        status: 'Works',
        pattern: /\b(?:eight|nine|ten|8|9|10)\s+(?:formal\s+|enterprise\s+|governed\s+|core\s+)*pillars\b/i,
        why: 'CAIRN has seven governed pillars (pillarContracts.js). ACCELERATOR, MODEL FLEET and SETTINGS are operational surfaces, not pillars.',
        bad: [
            'Ten pillars, each one a working part of the trust fabric.',
            '10 formal Enterprise Pillars.',
            'nine enterprise pillars',
        ],
        good: [
            'Seven governed pillars, then the surfaces that run the compute and configuration.',
            'The 7 Enterprise Pillars (PATH, CAIRN, COMPASS, ATLAS, FORGE, CRUCIBLE, BEACON).',
        ],
    },
    {
        id: 'ease-of-use',
        // ── A USABILITY CLAIM NOBODY HAS TESTED ─────────────────────────────
        //
        // Added 2026-09-16 (usability T7). No external user has used CAIRN; every
        // walk was its author's. Nothing on any surface says "easy to use" today —
        // this rule is preventive, and exists because that is exactly the copy a
        // pitch reaches for first and a register row alone does not stop.
        permitScope: 'sentence',
        permit: /\b(?:not|never|no one|nobody|nothing|has not been|untested|unmeasured)\b[^.]{0,60}\b(?:easy to use|intuitive|user[-\s]friendly|usability)\b/i,
        row: "What has been established about CAIRN's usability",
        status: 'Partial',
        pattern:
            /\beasy[-\s]to[-\s]use\b|\bintuitive\b|\buser[-\s]friendly\b|\bseamless(?:ly)?\b|\beffortless(?:ly)?\b|\bfrictionless\b|\bzero[-\s]config\b|\bzero[-\s]configuration (?:required|needed|setup|deployment|install)|\busability (?:score|rating)\b|\b\d{1,3}\s?% (?:of users|satisfaction|usability)\b/i,
        why: 'No external user has used CAIRN. Every usability walk was done by its author, and no usability measure exists.',
        bad: [
            'An intuitive console that gets your team productive in minutes.',
            'Seamless, zero-config deployment across your estate.',
            'Rated 94% satisfaction by early users.',
        ],
        good: [
            'No external user has used CAIRN yet, so nothing here claims it is easy to use.',
            'The installer finished in 13.4 seconds on a clean machine.',
            'Out of the box, CAIRN can ingest a document.',
        ],
    },
    {
        id: 'prompt-injection-defence',
        // ── A CONTROL THAT DOES NOT EXIST ───────────────────────────────────
        //
        // Added 2026-09-16 (A5). index.html's architecture card listed "prompt
        // injection filters" at the ingress layer. There are none. In CAIRN's
        // source the phrase "prompt injection" appears three times, in
        // src/memory/, and each time it means putting retrieved context INTO a
        // prompt. The register has no row for a prompt-injection defence, and
        // absolute-safety already bans "eliminates prompt injection" — this is
        // the quieter version of the same claim, stated as a feature.
        //
        // What does exist is narrower and real: tool arguments cannot inject
        // shell commands (execFile with argv arrays), and the gate decides on
        // the action rather than on the prompt that produced it.
        permitScope: 'sentence',
        permit: /\b(?:no|not|never|without|does not|doesn.t|isn.t)\b[^.]{0,50}\bprompt[-\s]injection\b|\bprompt[-\s]injection\b[^.]{0,50}\b(?:is not|isn.t|are not|not) (?:filtered|detected|prevented|addressed|built)\b/i,
        row: 'The public website says only what this register supports',
        status: 'Works',
        pattern:
            /\bprompt[-\s]injection (?:filters?|filtering|defen[cs]es?|protection|detection|interception|guards?|guardrails?|shields?)\b|\b(?:filters?|blocks?|detects?|prevents?|stops?|intercepts?|defends? against|protects? against)\s+(?:\w+\s+){0,2}prompt[-\s]injections?\b/i,
        why: 'CAIRN has no prompt-injection filter. It decides on the action an agent proposes, not on the prompt that produced it.',
        bad: [
            // Verbatim from index.html, live until 2026-09-16.
            'Schema validation, AST parsing, and prompt injection filters before code touches any system.',
            'Detects and blocks prompt injection attacks in real time.',
            // Distribution README and release 2.1.0, found by the other surfaces.
            'Performs AST parsing, and filters prompt injection vectors.',
            'Schema validation and prompt injection interception.',
        ],
        good: [
            'CAIRN does not filter prompt injection; it decides on the action an agent proposes, whatever prompt produced it.',
            'Retrieved context is formatted for prompt injection into the model.',
            'Tool arguments cannot inject shell commands.',
        ],
    },
    {
        id: 'container-hardware-isolation',
        // ── A CONTAINER SHARES THE HOST KERNEL ──────────────────────────────
        //
        // Added 2026-09-16 (A5). index.html's architecture card: "Dynamic
        // hardware-isolated dispatch to Linux Docker or Windows Sandbox Hyper-V
        // micro-VMs." Windows Sandbox is a Hyper-V virtual machine, and hardware
        // virtualisation is a fair description of it. A Docker container is a set
        // of namespaces and cgroups on the host kernel — src/utils/sandbox.js
        // gives it no network, a read-only filesystem, a memory cap and a process
        // limit, which is real isolation and is not hardware isolation. One
        // adjective across both runtimes gave the weaker one the stronger
        // one's property.
        permitScope: 'sentence',
        permit: /\bWindows Sandbox\b[^.]{0,40}\bhardware\b|\bnot hardware[-\s]isolat/i,
        row: 'Generated code is verified in an isolated sandbox',
        status: 'Partial',
        pattern:
            /\bhardware[-\s](?:isolat\w*|level (?:kernel )?isolation|virtuali[sz]\w*)\b[^.]{0,60}\b(?:Docker|containers?)\b|\b(?:Docker|containers?)\b[^.]{0,60}\bhardware[-\s](?:isolat\w*|level (?:kernel )?isolation|virtuali[sz]\w*)\b/i,
        why: 'Docker isolates with namespaces and cgroups on the host kernel. Only Windows Sandbox is hardware-virtualised.',
        bad: [
            // Verbatim from index.html, live until 2026-09-16.
            'Dynamic hardware-isolated dispatch to Linux Docker or Windows Sandbox Hyper-V micro-VMs.',
            'Docker containers provide hardware-level isolation.',
        ],
        good: [
            'A Docker container with no network and a read-only filesystem, or Windows Sandbox, a Hyper-V virtual machine.',
            'Windows Sandbox provides hardware virtualisation; a Docker container is not hardware-isolated.',
        ],
    },
    {
        id: 'bypass-absolute',
        // ── A CLAIM STRONGER THAN THE ROW THAT SUPPORTS IT ──────────────────
        //
        // Added 2026-09-16 (A4). Every other rule here catches a claim with NO
        // row behind it. This one catches a claim whose row exists, is **Works**,
        // and still does not reach that far.
        //
        // The pinned row is real and passing: the gate is enforced at the single
        // choke point in `ToolRegistry.executeTool()`, and
        // `tests/governance_gate.test.js` asserts a denied tool never reaches the
        // executor. The row's own text then says, in as many words, **"This row
        // is about coverage, not depth."**
        //
        // That test demonstrates the gate is ON the path. It cannot demonstrate
        // that no path exists AROUND it — nothing can, because that is a claim
        // about the absence of code rather than the behaviour of code.
        // `unbypassable` asserts the second from evidence for the first.
        //
        // Found on `index.html` on 2026-09-16, live, in the sentence "Every tool
        // invocation passes through an unbypassable choke point." The external
        // assessment of 2026-09-06 had named that exact word — *"replace
        // 'unbypassable' with precise, testable statements tied to a defined
        // threat model"* — and `absolute-safety` was sitting four rules above it
        // catching `guarantees zero` and `can never reach` and not this. **The
        // check that existed for absolute claims had never been taught the one
        // the report wrote down.**
        //
        // ── WHY NOT WIDEN `absolute-safety` ─────────────────────────────────
        //
        // That rule pins to `Static scanning blocks dangerous code` / Partial.
        // A bypass claim is about the gate's coverage, not about the scanner's
        // depth, and filing it there would pin it to a row that does not govern
        // it. The pin is the whole design of this file; loosening it to save a
        // rule definition trades the mechanism for the convenience.
        //
        // ── THE PERMIT, AND WHAT IT DELIBERATELY WILL NOT TAKE ──────────────
        //
        // Two legitimate uses. First, DENYING the claim — habit 5, five previous
        // occurrences, and a rule that punishes "CAIRN is not unbypassable"
        // punishes the disclosure it exists to encourage. The negation is
        // REQUIRED, per W3: a qualifier is not a denial.
        //
        // Second, a BOUNDED impossibility, which is what the report actually
        // asked for. The bound must name the boundary the register row names —
        // the process, the registry, the gate's own entry, or a stated threat
        // model. It will NOT take a bound that widens: "under any circumstances"
        // and "within your organisation" read as absolutes wearing a
        // qualifier's clothes, and both are pinned shut in `bad` below.
        //
        // And the permit is scoped to the SENTENCE, not to the ±120 character
        // window every other rule uses. The first run of this rule in anger
        // showed why: an honest bounded sentence placed next to an absolute one
        // permitted the absolute. See `sentenceAround`.
        permitScope: 'sentence',
        permit: /\b(?:not|never|no|nothing|isn.t|aren.t)\b[^.]{0,60}\bun-?bypassable\b|\bun-?bypassable\b[^.]{0,40}\b(?:is|would be)\s+(?:not|never)\b|\b(?:cannot|can.t|could not|couldn.t|impossible to|no way to)\b[^.]{0,40}\b(?:bypass(?:ed)?|circumvent(?:ed)?|evade[d]?|disable[d]?|overridden)\b[^.]{0,80}\b(?:once|after)\b[^.]{0,60}\b(?:enters?|entered|reaches?|reached|routed through|registered)\b|\b(?:cannot|can.t|could not|couldn.t|impossible to|no way to)\b[^.]{0,40}\b(?:bypass(?:ed)?|circumvent(?:ed)?|evade[d]?|disable[d]?|overridden)\b[^.]{0,80}\b(?:in-process\b|within the (?:CAIRN )?process\b|inside the (?:CAIRN )?process\b|in the (?:CAIRN )?process\b|within the (?:tool )?registry\b|inside the (?:tool )?registry\b|under the (?:stated |published )?threat model\b)|\b(?:cannot|can.t|could not|couldn.t)\b[^.]{0,40}\boverridden\b[^.]{0,30}\bby (?:approving|an approval|a user approval|clicking)\b/i,
        // The last alternative was added 2026-09-18, on the first run of the
        // product-UI surface. "A policy denial cannot be overridden by approving
        // it" NAMES the mechanism it excludes, which makes it a narrow claim about
        // one interaction rather than an absolute about absent code — and it is
        // enforced and tested: governanceGate.js:36 states it, and
        // tests/governance_gate.test.js "the denial is explicit that approval
        // cannot override it" drives it. Verified BEFORE permitting: a permit for
        // an untrue sentence is worse than the rule it silences.
        row: 'Every tool invocation is authorised before it runs',
        status: 'Works',
        pattern:
            // ── TENSE IS THE WHOLE DISTINCTION ──────────────────────────────
            //
            // A bare `never` was in this alternation for about twenty minutes.
            // Running `--releases` for the first time caught published release
            // note 2.4.0:
            //
            //     "The governance gate itself was never bypassed — what this
            //      removed was *you*."
            //
            // That is a past-tense report of what happened in one incident, and
            // it is the OPPOSITE of an absolute: it is a vendor saying plainly
            // which control held and which did not. A rule that fires on it is
            // a rule somebody switches off, which is the failure mode this
            // file's header names and `check-release-assets.js` already paid
            // for once.
            //
            // So the claim forms only — modal, or present-tense `is/are never`.
            // `was never`, `were never`, `has never been` and `had never` are
            // reports and stay out. This is why the surface list has five
            // entries: the mutation tests passed, the site passed, and the
            // published corpus was the only thing that knew.
            /\bun-?bypassable\b|\bbypass[-\s]proof\b|\b(?:cannot|can.t|could not|couldn.t|can never|will never|must never|shall never|(?:is|are)\s+never)\s+(?:be\s+)?(?:bypassed|circumvented|evaded|overridden|switched off|turned off)\b|\bimpossible\s+to\s+(?:bypass|circumvent|evade|override|turn off|switch off)\b|\bno\s+way\s+to\s+(?:bypass|circumvent|evade|get around|work around)\b|\bnothing\s+(?:can\s+)?(?:bypass(?:es)?|circumvents?|evades?)\b|\bno\s+(?:way|path|route)\s+(?:a)?round\s+(?:the\s+)?(?:gate|choke\s*point|governance)\b/i,
        why: 'The row is Works and says of itself "about coverage, not depth". Its test shows a denied tool never reaches the executor — that the gate is ON the path, not that no path exists AROUND it. An absolute is a claim about absent code, which no test demonstrates.',
        bad: [
            // Verbatim from index.html, live until 2026-09-16.
            'Every tool invocation passes through an unbypassable choke point.',
            'The governance gate cannot be bypassed.',
            'Policy enforcement is bypass-proof.',
            'It is impossible to circumvent the choke point.',
            'There is no way to bypass the gate.',
            'Audit logging can never be turned off.',
            // The present tense IS a claim, and must stay caught — the tense
            // narrowing above is not a licence to assert it in another mood.
            'The gate is never bypassed.',
            // Verbatim from index.html's architecture card, live until 2026-09-16.
            // The pattern knew "nothing can bypass" and not the indicative.
            'Seven cooperating subsystems execute across the 4 physical stones bounded by a default-deny gate nothing bypasses.',
            // The holes the permit could have opened, pinned shut. A qualifier
            // that WIDENS is not a bound, and neither of these names a boundary
            // any register row describes.
            'The gate cannot be bypassed under any circumstances.',
            'The choke point cannot be circumvented within your organisation.',
            // A qualifier is not a denial — the permit requires the negation.
            'CAIRN is unbypassable in the strictest sense.',
            // ── THE MUTATION THAT FOUND THE PERMIT HOLE, 2026-09-16 ─────────
            //
            // Both sentences verbatim, in the order they were injected into
            // index.html. The second is honest and must stay permitted on its
            // own — it is in `good` below. Beside the first it used to permit
            // it, because the permit was tested against a ±120 character window
            // rather than against the statement. This example is the regression
            // test for that, and it must fail as ONE document.
            'Policy enforcement is bypass-proof and there is no way to bypass the gate. A tool call cannot bypass the gate once it enters the registry.',
            // The same shape with the honest half first, so the fix cannot be a
            // rule about which side of the window the permit sits on.
            'A tool call cannot bypass the gate once it enters the registry. Policy enforcement is bypass-proof.',
        ],
        good: [
            // The bounded form the assessment asked for: the boundary is the one
            // the register row actually names.
            'A tool call cannot bypass the gate once it enters the registry.',
            'In-process, a call cannot be routed around the gate; a caller that never enters the registry is outside the threat model.',
            // The honest phrasing does not reach for the absolute at all, which
            // is the point — these need no permit and must not fire.
            'Every tool call that enters the registry is authorised before it runs.',
            'A denied tool never reaches the executor.',
            'One choke point, and the gate is on it.',
            // The disclosure. Habit 5, and the reason the permit exists.
            'No part of CAIRN is unbypassable, and nothing here claims to be.',
            // ── FROM THE PUBLISHED CORPUS, 2026-09-16 ───────────────────────
            //
            // Verbatim from release note 2.4.0, which this rule flagged on its
            // first `--releases` run. A report of what held during an incident
            // is the honest disclosure the register discipline exists to
            // encourage, and it needs no permit — the pattern must simply not
            // reach it. The three below are the tenses that make it a report.
            'The governance gate itself was never bypassed — what this removed was *you*.',
            'The choke point has never been bypassed in any release to date.',
            'Gate decisions were never bypassed during the incident window.',
        ],
    },
    {
        id: 'privacy-absolute',
        row: 'Local-first / privacy preserving',
        status: 'Partial',
        pattern:
            /\bzero exfiltration\b|\bnothing (?:ever )?leaves (?:the |your )?(?:machine|device|host)\b|\boperate strictly on local\b|\ball reasoning stays local\b/i,
        why: 'privacyPosture.js reports three states because collapsing them "has to be wrong about two". A configured cloud provider receives what you route to it.',
        bad: [
            'zero exfiltration to cloud endpoints',
            'All reasoning stays local. Cloud only sees task descriptions.',
            'CAIRN runtimes operate strictly on local sovereign infrastructure.',
        ],
        good: [
            'There is no usage telemetry and no remote kill-switch.',
            'If you configure a cloud model provider, that provider receives what you route to it.',
        ],
    },
    {
        id: 'siem-vendors',
        row: 'The public website says only what this register supports',
        status: 'Works',
        pattern: /\b(?:Splunk|Datadog|CrowdStrike|Microsoft Sentinel|QRadar|LogRhythm)\b/i,
        why: 'No vendor connector exists in the source. What exists is JSONL, chosen so it CAN be shipped to a SIEM.',
        bad: ['streamed directly to Splunk, Datadog, and Sentinel', 'CrowdStrike & SIEM'],
        good: [
            'structured JSONL suitable for ingestion by a SIEM or log pipeline',
            'CAIRN ships no vendor-specific connector.',
        ],
    },
    {
        id: 'unbuilt-integrations',
        // Naming another project's LOGO is not claiming its integration. Added
        // with E4, which turned this rule on markdown for the first time and hit
        // ADR-0011 in the website repository comparing CAIRN's mark to "the
        // Kubernetes helm wheel". A brand analogy is the opposite of a deployment
        // claim, and a rule that cannot tell them apart gets switched off.
        permit: /\bKubernetes\b[^.]{0,40}\b(?:helm wheel|logo|logotype|icons?|wordmark|brand)\b|\b(?:logo|logotype|icons?|wordmark|brand)\b[^.]{0,40}\bKubernetes\b/i,
        row: 'The public website says only what this register supports',
        status: 'Works',
        pattern: /\bPodman\b|\bGitHub Actions\b|\bKubernetes\b|\bHelm chart\b|\bTerraform provider\b/i,
        why: 'Podman appears once in the source, as container DETECTION. There is no GitHub Action, Helm chart or Terraform provider.',
        bad: ['Docker & Podman', 'GitHub Actions & CI'],
        good: [
            'Docker and Windows Sandbox',
            'A GitHub evidence connector, plus an inbound MCP gateway.',
            'A mark that works at 16px, much like the Kubernetes helm wheel or AWS architecture icons.',
        ],
    },
    {
        id: 'per-seat-price',
        row: 'A licence carries a seat limit',
        status: 'Partial',
        pattern:
            /[£$€]\s?\d[\d,.]*\s*(?:k\b)?[^.<]{0,30}(?:\/|\bper[-\s]?)seat\b|(?:\/|\bper[-\s]?)seat\b[^.<]{0,30}[£$€]\s?\d/i,
        // ── NARROWED, NOT DELETED (v3 B2, 2026-09-03) ───────────────────────
        //
        // Seats became enforced, the register row moved from `Not claimed` to
        // `Partial`, and the pin above fired — which is the pin doing its job.
        //
        // The rule is KEPT, and the reason is that the row now carries five
        // limits which a marketing page carries none of. A bare per-seat price
        // on cairnetp.com would be true of the mechanism and false about what it
        // does: it refuses only NEW principals, only after a grace window, never
        // the account running the node, never somebody already holding a seat,
        // and nobody at all when the roster cannot be read — and it is metering
        // rather than copy protection, which is still **Never**.
        //
        // So this stops saying "the number is decorative" and starts saying "the
        // site is the wrong surface to quote it on". Delete the rule on the day
        // those qualifications appear beside the price — deliberately and in the
        // open, which is the whole procedure §98 exists to enforce.
        why:
            'seats is enforced from v3 B2, and the register row carries five limits this page states none of. ' +
            'A price against a seat needs the grace window, the process-owner exemption and the metering limit ' +
            'beside it.',
        bad: ['£45–75/seat/month', '$79 per seat', 'from $250/seat/yr'],
        good: ['Per-Node Annual License', 'Seat limits are enforced; see the licensing terms.'],
    },
];

// ── plumbing ────────────────────────────────────────────────────────────────

function unchecked(why, ...detail) {
    console.error(`\n  UNCHECKED  ${why}\n`);
    for (const d of detail) console.error(`             ${d}`);
    console.error('');
    process.exit(UNCHECKED);
}

/** The register, as {claim, status}. */
export async function loadRegister(file = CLAIMS) {
    const text = await fs.readFile(file, 'utf8');
    const rows = [];
    for (const line of text.split('\n')) {
        const m = /^\|\s*(.+?)\s*\|\s*\*\*(Works|Partial|Roadmap|Never|Not claimed|Qualified)\*\*\s*\|/.exec(
            line,
        );
        if (m) rows.push({ claim: m[1], status: m[2] });
    }
    return rows;
}

/**
 * Every rule must still describe the register. Returns the problems.
 *
 * This runs BEFORE any scanning. A rule whose row has been reclassified is not a
 * rule to enforce quietly — when RBAC ships, this is what stops the check
 * blocking copy that has become true.
 */
export function assertPins(rules, register) {
    const problems = [];
    for (const r of rules) {
        const hit = register.find((row) => row.claim.replace(/\*/g, '') === r.row.replace(/\*/g, ''));
        if (!hit) {
            problems.push(
                `${r.id}: pinned to a register row that no longer exists — "${r.row}". ` +
                    `Review the rule and re-pin it, or delete it deliberately.`,
            );
        } else if (hit.status !== r.status) {
            problems.push(
                `${r.id}: pinned to "${r.row}" as ${r.status}, but the register now says ${hit.status}. ` +
                    `If the capability shipped, DELETE this rule — do not leave it blocking copy that has become true.`,
            );
        }
    }
    return problems;
}

/**
 * The prose inside a JSON-LD block, as sentences.
 *
 * ── THE SURFACE SEARCH ENGINES READ AND THIS FILE COULD NOT ─────────────────
 *
 * `readable()` strips every `<script>`, for the good reason that a rule must not
 * fire on a library or a minified bundle. `application/ld+json` is a `<script>`
 * and is not code: it is **marketing copy in a machine-readable envelope**, and
 * it is the copy Google renders into a rich result. Stripping it meant the four
 * pages carrying structured data had 9,050 characters of claims that no rule had
 * ever been applied to.
 *
 * Found 2026-09-16 while checking A4's compliance wording. Two real violations,
 * and the second is this file's own documented recurrence:
 *
 *   * `"How does CAIRN satisfy EU AI Act Article 9?"` — while the visible page
 *     four hundred lines below says *"compliance is a property of your
 *     organisation, established by an auditor, not of a tool."* The structured
 *     data contradicted the page it was embedded in, and the FAQ field is the
 *     half a search result actually displays.
 *
 *   * `"CAIRN records immutable SHA-256 Merkle hash-chained decision records"` —
 *     the register row is `Ledger is tamper-proof` / **Roadmap**, the site copy
 *     was corrected to *"tamper-evident, not tamper-proof"*, and this file's own
 *     header records the identical defect at a different layer: *"2.1.0 was
 *     still publishing 'Immutable' ... six weeks after the same copy was
 *     corrected on the website."* Correcting the visible sentence and leaving
 *     the machine-readable one is how that happens.
 *
 * Only string VALUES are taken, never keys, and never anything that parses as a
 * URL — so `@type` vocabulary and `@id` links cannot trip a rule. Each value
 * becomes its own sentence, which is what `permitScope: 'sentence'` needs: a
 * denial in one field must not permit a claim in the next.
 *
 * A block that will not parse falls back to a scan of its quoted strings rather
 * than being skipped. Malformed structured data is a defect in its own right and
 * the answer to it is not to stop reading the file.
 */
export function readableJsonLd(block) {
    const values = [];
    const take = (n) => {
        if (typeof n === 'string') {
            if (!/^(?:https?:|mailto:|\/|#|@)/i.test(n.trim())) values.push(n.trim());
        } else if (Array.isArray(n)) n.forEach(take);
        else if (n && typeof n === 'object') Object.values(n).forEach(take);
    };
    try {
        take(JSON.parse(block));
    } catch {
        for (const m of block.matchAll(/"((?:[^"\\]|\\.){4,})"/g)) {
            const s = m[1].replace(/\\"/g, '"').trim();
            if (!/^(?:https?:|mailto:|\/|#|@)/i.test(s)) values.push(s);
        }
    }
    // Each value its own sentence; a trailing stop so the last one is bounded.
    return values.map((v) => (/[.!?]$/.test(v) ? v : `${v}.`)).join(' ');
}

/**
 * Strip script/style so a rule cannot fire on a library or a CSS class name —
 * **except** `application/ld+json`, which is copy rather than code. See
 * `readableJsonLd`.
 */
/**
 * The prose a user reads INSIDE the application, including the strings its own
 * scripts render.
 *
 * ── THE SURFACE THE GATE COULD NOT SEE ──────────────────────────────────────
 *
 * Five surfaces are held to the register and every one of them is marketing. The
 * product's own interface was held to nothing, and `readable()` guarantees it: it
 * strips every `<script>`, and CAIRN's setup wizard is a single-file app whose
 * every sentence lives in a template literal inside one.
 *
 * Found by walking the Setup wizard on 2026-09-18, which produced four claims in
 * three screens that no rule had ever been applied to:
 *
 *   * *"Your key is stored only in the local vault on this machine, never
 *     transmitted externally."* Of a Gemini API key, which is transmitted to
 *     Google on every call — that is what an API key is for.
 *   * *"Gemini analyses your hardware and goal…"* on a run where no key was given
 *     and the static fallback did the work.
 *   * *"the optimal 3-model local fleet"*, above a list of seven.
 *   * `nullGB` where an accelerator figure should be.
 *
 * A buyer evaluating CAIRN reads these sentences at a moment no marketing page
 * reaches: after they have installed it. This is `readableJsonLd`'s lesson one
 * layer in — a `<script>` that is not code is copy, and stripping it is how copy
 * goes unread for the life of a feature.
 *
 * ── WHAT COUNTS AS PROSE, AND WHY THE TEST IS CONSERVATIVE ──────────────────
 *
 * Only string and template literals that read like a sentence a person sees:
 * several real words, and none of the shapes that mean code — a selector, a URL,
 * a path, a CSS declaration, a bare identifier. A rule that fired on
 * `'display:flex'` would be switched off within a week, which is the failure mode
 * `check-release-assets.js` already learned by crying wolf over four filenames.
 *
 * `${...}` interpolations become a space rather than being evaluated: the
 * expression is code, and joining the text either side of it would invent
 * sentences nobody wrote.
 *
 * **Stated hole:** a sentence assembled at runtime from fragments each too short
 * to pass the prose test is invisible here, exactly as a claim inside backticks is
 * invisible to `readableMarkdown`. Real, deliberate, and better said than hidden.
 */
export function readableAppUi(html) {
    const sentences = [readable(html)];

    for (const block of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = block[1];
        const body = block[2];
        if (/\bsrc=/i.test(attrs)) continue; // an external file is not this page's copy
        if (/application\/ld\+json/i.test(attrs)) continue; // readable() already took it

        const LITERAL = /`((?:[^`\\]|\\.)*)`|'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g;
        for (const lit of body.matchAll(LITERAL)) {
            const raw = lit[1] ?? lit[2] ?? lit[3] ?? '';
            const text = raw
                .replace(/\$\{[\s\S]*?\}/g, ' ') // interpolations are code
                .replace(/<[^>]+>/g, ' ') // a template may carry its own markup
                .replace(/\\n|\\t|\\r/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            if (isProse(text)) sentences.push(/[.!?]$/.test(text) ? text : `${text}.`);
        }
    }
    return sentences.join(' ');
}

/** Does this literal read as a sentence rather than as code? */
function isProse(t) {
    if (t.length < 25) return false; // a label is not a claim
    if (/^(?:https?:|mailto:|\/|\.\/|#)/i.test(t)) return false;
    if (/[{};]\s*$/.test(t)) return false; // trailing brace or semicolon: code
    if (/^[a-z-]+\s*:\s*[^\s]+;/i.test(t)) return false; // a css declaration
    if (/^[\w.$#-]+$/.test(t)) return false; // one identifier or selector
    const words = t.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w));
    if (words.length < 5) return false;
    // At least two adjacent runs of real letters, so SCREAMING_CONSTANTS, hex and
    // camelCaseIdentifierSoups do not read as prose.
    return /[a-z]{3,}\s+[a-z]{3,}/i.test(t);
}

function readable(html) {
    return html
        .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_all, attrs, body) =>
            /application\/ld\+json/i.test(attrs) ? ` ${readableJsonLd(body)} ` : ' ',
        )
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ');
}

/**
 * The same idea for Markdown — E4, added 2026-09-01.
 *
 * ── WHY MARKDOWN IS IN SCOPE AT ALL ─────────────────────────────────────────
 *
 * This file was written for `cairnetp.com` and read only `.html`. The
 * DISTRIBUTION repository — `cairn-trust-fabric/cairn` — is the page a stranger
 * actually lands on from a search or a release link, and its README, CHANGELOG,
 * SECURITY and CONTRIBUTING make exactly the same kind of claim. Nothing checked
 * them.
 *
 * Found the honest way, on 2026-09-01: writing the 2.9.0 public changelog, two of
 * my own lines failed their rule's `permit` when the patterns were run over the
 * text by hand — an unqualified *"verify a sign-in token from Microsoft Entra
 * ID"*, which reads as SSO working, and *"macOS"* one bullet above *"There is no
 * macOS build"*. Both were caught and fixed before the push **only because the
 * rules were run manually**. Nothing in the tree would have caught either.
 *
 * ── WHAT IS STRIPPED, AND WHY EACH ──────────────────────────────────────────
 *
 * Fenced and inline code. A phrase inside backticks is a filename, a command or a
 * configuration key — `build:mac`, `dist/*.dmg`, `rbac.local` — and none of those
 * is a claim about the product. The website equivalent is stripping `<script>`:
 * the rules govern prose, not identifiers. This is a real hole and a deliberate
 * one, so it is stated rather than hidden: a false claim written inside backticks
 * is invisible to this check.
 *
 * Link targets, keeping link text. A URL may contain any word at all, and
 * `https://.../macos-notes` is not a macOS claim.
 *
 * Nothing else. Headings, list markers, emphasis and tables all stay, because a
 * claim in a heading is still a claim — and headings are where the shortest,
 * most quotable version of a claim lives.
 */
function readableMarkdown(md) {
    return md
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/^ {4,}\S[^\n]*$/gm, ' ')
        .replace(/`[^`\n]*`/g, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/\]\([^)\s]+(?:\s+"[^"]*")?\)/g, '] ')
        .replace(/^\[[^\]]+\]:\s*\S+.*$/gm, ' ');
}

/**
 * Scan one document. Metadata is kept in scope deliberately — the macOS claim
 * and two of the four "immutable" claims lived in `<meta>` tags, which is where
 * a false claim survives longest because nobody proofreads one.
 */
/**
 * ── A PUBLISHED PAGE THAT CARRIES A CORRECTION ──────────────────────────────
 *
 * Some surfaces cannot be edited honestly. A GitHub release page is a dated
 * record of what was shipped, and silently rewriting its text to satisfy a rule
 * written afterwards would be the thing this project argues against — the
 * ledger's whole claim is that records are annotated, not amended.
 *
 * So a page may declare that specific claims on it have been corrected, and the
 * declaration is **visible to the reader and machine-readable in the same
 * string** — no second source of truth:
 *
 *     **Corrected claims:** `tamper-proof`, `siem-vendors`
 *
 * That permits exactly those rules on that page and nothing else. A NEW
 * overclaim under a different rule still fails, a page cannot silence everything
 * with a blanket marker, and the reader sees precisely which of its statements
 * the vendor has withdrawn. Introduced 2026-09-05 for four historical releases —
 * 2.1.0 was still publishing *"Immutable"* and three named SIEM vendors six
 * weeks after the same copy was corrected on the website.
 */
const CORRECTION_MARKER = /\*\*Corrected claims:\*\*\s*(.+)/i;

export function correctedRules(source) {
    const m = CORRECTION_MARKER.exec(source);
    if (!m) return new Set();
    // Rule ids only — anything else in the line is prose and is ignored rather
    // than silently treated as a rule nobody has.
    return new Set((m[1].match(/[a-z][a-z-]+/gi) || []).map((x) => x.toLowerCase()));
}

/**
 * The sentence a match sits in, for rules that set `permitScope: 'sentence'`.
 *
 * ── WHY THIS EXISTS, AND WHY IT IS OPT-IN ───────────────────────────────────
 *
 * Every permit is tested against a ±120 character window, on the stated reason
 * that "a denial often sits a clause away". For a rule whose permit describes
 * the SAME TERM it bans, that is right and costs nothing.
 *
 * `bypass-absolute` is the first rule whose permit describes a whole legitimate
 * STATEMENT — a bounded impossibility, which is the thing the 2026-09-06
 * assessment asked for in place of an absolute. Those statements share every
 * word with the claim they replace. So the window stopped asking "is this match
 * permissible?" and started asking "is anything permissible nearby?"
 *
 * Found by mutation, 2026-09-16, the first time the new rule was run in anger.
 * Two sentences dropped into `index.html`:
 *
 *     Policy enforcement is bypass-proof and there is no way to bypass the gate.
 *     A tool call cannot bypass the gate once it enters the registry.
 *
 * The second is honest and the rule should leave it alone. The first is the
 * exact overclaim the rule was written that morning to catch. **Both passed** —
 * the honest sentence sat inside the dishonest one's window and permitted it.
 * Separated by more than 120 characters, the same page failed three times.
 *
 * A permit that can be satisfied by a neighbouring sentence is a permit any
 * page can earn by adding one true sentence next to a false one, which is a
 * worse failure than the rule not existing: it reads as a passing gate.
 *
 * **Opt-in, deliberately.** Narrowing the window for every rule would change
 * what `sso`, `rbac`, `tamper-proof` and the rest accept, in a commit about
 * absolute claims. §W4 records the inverse — *"widening it is W3's job and doing
 * it in passing is how a guard gets loosened without anyone deciding to"* — and
 * tightening in passing is the same act. Whether the other permits should be
 * sentence-scoped is a real question and it is W3's, not A4's.
 *
 * Block-level closing tags terminate a sentence as well as `.!?`, because a
 * heading or a list item carries no full stop and would otherwise run into the
 * paragraph after it — which is the same adjacency, one tag along.
 */
export function sentenceAround(text, index, length) {
    const BOUND = /[.!?]|<\/(?:p|li|h[1-6]|div|td|th|blockquote|figcaption)>|<br\s*\/?>/gi;
    let start = 0;
    let m;
    while ((m = BOUND.exec(text)) !== null && m.index + m[0].length <= index) {
        start = m.index + m[0].length;
    }
    BOUND.lastIndex = index + length;
    const after = BOUND.exec(text);
    const end = after ? after.index + after[0].length : text.length;
    return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

export function scanDocument(name, html, rules = RULES) {
    // `public/` is the PRODUCT's interface, not a marketing page, and its prose
    // lives inside `<script>` where `readable()` cannot see it. Added 2026-09-18
    // as the sixth surface — see `readableAppUi`.
    const text =
        /\.mdx?$/i.test(name) || LLMS_TXT.test(name)
            ? readableMarkdown(html)
            : APP_UI.test(name)
              ? readableAppUi(html)
              : readable(html);
    const corrected = correctedRules(html);
    const hits = [];
    for (const r of rules) {
        // Named on this page as a claim its publisher has withdrawn. The text
        // stays; the claim does not stand.
        if (corrected.has(r.id)) continue;
        // `g` so every occurrence is reported, not just the first.
        const re = new RegExp(
            r.pattern.source,
            r.pattern.flags.includes('g') ? r.pattern.flags : r.pattern.flags + 'g',
        );
        let m;
        while ((m = re.exec(text)) !== null) {
            const at = text
                .slice(Math.max(0, m.index - 55), m.index + m[0].length + 55)
                .replace(/\s+/g, ' ')
                .trim();
            // A wider window than the report shows: a denial often sits a clause
            // away. `permitScope: 'sentence'` narrows it to the statement the
            // match is actually in — see `sentenceAround` for the mutation that
            // made that necessary.
            const around =
                r.permitScope === 'sentence'
                    ? sentenceAround(text, m.index, m[0].length)
                    : text
                          .slice(Math.max(0, m.index - 120), m.index + m[0].length + 120)
                          .replace(/\s+/g, ' ');
            if (!(r.permit && r.permit.test(around))) {
                hits.push({ page: name, rule: r.id, why: r.why, matched: m[0].trim(), context: at });
            }
            if (m[0].length === 0) re.lastIndex++;
        }
    }
    return hits;
}

/**
 * `llms.txt` and `llms-full.txt` — added 2026-09-16 (W9).
 *
 * The site publishes two files written for language models to read and repeat:
 * the proposed llms.txt convention, markdown in a `.txt` extension. The walker
 * matched `.html` and `.md`, so neither had ever been checked, and between
 * them they still carried a gate-cost figure withdrawn from the homepage the same
 * day, "native alignment" with the EU AI Act, and a GitHub repository described
 * as source-available that holds no source. A claim an assistant repeats to a
 * buyer is a claim this site made; the extension does not change that.
 *
 * Read as markdown, which is what they are.
 */
const LLMS_TXT = /(^|\/)llms(-full)?\.txt$/i;

/** Never claims surfaces: dependency trees, VCS internals, generated output. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.vercel', 'coverage']);

/**
 * Every readable page under `dir`, recursively.
 *
 * **Recursive as of E4**, and the reason is a file that was already being missed:
 * the distribution repository carries `examples/README.md`, which is the whole
 * account of what the protected-target and autonomy registers actually do, and it
 * is the document an evaluator reads *before* downloading anything. A
 * single-level scan would have checked the top-level README and not that one.
 */
async function walk(dir, base = dir, out = []) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            await walk(path.join(dir, entry.name), base, out);
        } else if (/\.(html|mdx?)$/i.test(entry.name) || LLMS_TXT.test(entry.name)) {
            out.push(path.relative(base, path.join(dir, entry.name)).replace(/\\/g, '/'));
        }
    }
    return out;
}

/**
 * Refuse to check the repository this script lives in.
 *
 * ── FOUND 2026-09-05, WHILE PUBLISHING 2.10.0 ───────────────────────────────
 *
 * `check:dist` is `--dir ../cairn`, meaning the distribution checkout beside the
 * source one. **Windows paths are case-insensitive, so `../cairn` resolved to
 * `../CAIRN` — this repository** — and the check had been reading the source
 * tree every time it ran here. It happened to FAIL, because this repo's own
 * honest disclosures about SIEM vendors trip a rule written for marketing copy.
 *
 * That is luck, not a guard. Had those sentences been worded differently it
 * would have printed *"PASSED — nothing on the site contradicts the register"*
 * having never opened the distribution repository at all: a vacuous pass on the
 * one surface a stranger reads before downloading anything.
 *
 * So a target that looks like the source repository is UNCHECKED — exit 2, the
 * project's convention for "nothing was established", never a pass.
 */
/**
 * The PUBLIC source repository (2026-12-11, open core).
 *
 * cairn-trust-fabric/cairn now carries the source as well as the published
 * pages, so it has every giveaway below. It is told apart by the marker
 * scripts/export-public-source.mjs writes, which DECLARES its claims surfaces:
 * the README, changelog and user documents a stranger reads. Not the register,
 * the ADRs or the tests, which quote banned sentences on purpose. Declared, not
 * inferred, for the reason the ADR invariant registry is.
 */
const EXPORT_MARKER = '.cairn-public-export.json';
async function publicExportSurfaces(dir) {
    try {
        const marker = JSON.parse(await fs.readFile(path.join(dir, EXPORT_MARKER), 'utf8'));
        if (!Array.isArray(marker.surfaces) || marker.surfaces.length === 0) return null;
        return marker.surfaces;
    } catch {
        return null;
    }
}

async function refuseIfSourceRepo(dir) {
    // The marker exempts ANOTHER checkout, never this one: run from inside the
    // public repository, `--dir .` is the register checked against itself.
    if (path.resolve(dir) !== path.resolve(ROOT) && (await publicExportSurfaces(dir))) return;
    const giveaways = ['docs/CLAIMS.md', 'src', 'scripts/check-site-claims.js'];
    const found = [];
    for (const g of giveaways) {
        try {
            await fs.access(path.join(dir, g));
            found.push(g);
        } catch {
            /* absent, which is what a distribution checkout looks like */
        }
    }
    if (found.length) {
        unchecked(
            `${path.resolve(dir)} looks like the SOURCE repository, not a published surface (found ${found.join(', ')}).`,
            'The source repository is where the register lives; checking it against itself establishes nothing.',
            'On a case-insensitive filesystem `--dir ../cairn` resolves to the source checkout — pass the',
            'distribution or website checkout explicitly.',
        );
    }
}

async function sourcesFromDir(dir) {
    await refuseIfSourceRepo(dir);

    let names;
    try {
        names = await walk(dir);
        const surfaces = await publicExportSurfaces(dir);
        if (surfaces) {
            names = names.filter((n) =>
                surfaces.some((sf) => (sf.endsWith('/') ? n.startsWith(sf) : n === sf)),
            );
        }
    } catch {
        unchecked(
            `Could not read ${dir}.`,
            'Pass --dir <path to a CAIRNETP or cairn-trust-fabric/cairn checkout>, ' +
                'or use --live to check the deployed site.',
        );
    }
    if (names.length === 0) {
        unchecked(`${dir} contains no .html or .md files.`, 'Nothing was examined.');
    }
    // Only a website checkout has routes to declare. A distribution repository
    // or docs/user is markdown and has no --live counterpart.
    let isWebsite = false;
    try {
        await fs.access(path.join(dir, 'vercel.json'));
        isWebsite = true;
    } catch {
        /* not the website */
    }
    undeclared = isWebsite ? undeclaredLivePages(names) : [];

    const out = [];
    for (const n of names) out.push([n, await fs.readFile(path.join(dir, n), 'utf8')]);
    return out;
}

/** Pages found on disk that `--live` would never fetch. Set by sourcesFromDir. */
let undeclared = [];

async function sourcesFromLive() {
    const out = [];
    for (const url of LIVE_PAGES) {
        try {
            const res = await fetch(url, { redirect: 'follow' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            out.push([url, await res.text()]);
        } catch (e) {
            unchecked(
                `Could not fetch ${url} — ${e.message}.`,
                'Not reporting a pass on pages that were not read.',
            );
        }
    }
    return out;
}

/**
 * The published release notes, read from the GitHub API.
 *
 * ── WHY THIS SOURCE EXISTS ──────────────────────────────────────────────────
 *
 * §100.4 recorded release notes as an unchecked claims surface for weeks, with
 * the reason: they live on neither repository's filesystem, so `--dir` cannot
 * see them. **That was a reason not to have this flag. It was never a reason not
 * to look** — written to a directory, the scanner reads them like any other
 * markdown, which is how the gap was finally measured on 2026-09-05: 18
 * releases, 4 failing, 10 statements the register does not support, including
 * 2.1.0 still publishing *"Immutable"* and three named SIEM vendors that had
 * been corrected on the website a fortnight earlier.
 *
 * It is the oldest published surface and the one a search result lands on, and
 * it was the only claims surface with no check at all.
 */
async function sourcesFromReleases(limit = 50) {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);

    const gh = async (args) => {
        try {
            const { stdout } = await run('gh', args, { maxBuffer: 32 * 1024 * 1024 });
            return stdout;
        } catch (e) {
            // COULD NOT LOOK IS NOT A PASS. No `gh`, no token, no network — all
            // of them mean nothing was established, which is exit 2 and not 0.
            unchecked(
                `Could not read the published releases (${e.message.split('\n')[0]}).`,
                'This needs the GitHub CLI authenticated against the release repository.',
                'Refusing to report a pass on notes that were not read.',
            );
        }
    };

    const tags = JSON.parse(
        await gh(['release', 'list', '--repo', RELEASE_REPO, '--limit', String(limit), '--json', 'tagName']),
    ).map((r) => r.tagName);

    if (tags.length === 0) {
        unchecked(`${RELEASE_REPO} has no published releases.`, 'Nothing was examined.');
    }

    const out = [];
    for (const tag of tags) {
        const body = JSON.parse(
            await gh(['release', 'view', tag, '--repo', RELEASE_REPO, '--json', 'body']),
        ).body;
        // A release with an empty body is not a pass either — it is a page a
        // reader reaches with nothing on it, and worth seeing in the list.
        out.push([`release ${tag}`, body ?? '']);
    }
    return out;
}

/**
 * The distribution's `validation/README.md` against the release it names.
 *
 * ── THE PAGE QUOTED THE WRONG .deb FOR TWO RELEASES (found 2026-12-14) ──────
 *
 * The page tells a reader to verify a download and then names the `.deb`
 * SHA-256 the published gate result was taken from. That line was last edited
 * for 2.10.17. 2.10.18 and 2.11.0 both updated "Applies to:", the commands and
 * the table, and left the hash, so a reader following the page to the letter
 * got a mismatch against a correct download. The release's own SHA256SUMS were
 * right throughout; nothing compared the page with them. This does.
 *
 * Pure, so the rules are testable without GitHub:
 *   - the page must say which release it applies to, and quote one `.deb` hash;
 *   - that release's SHA256SUMS must list a `.deb` with exactly that hash;
 *   - it may name a release NEWER than the latest published one (a draft being
 *     cut, which is when this page is edited) but never an OLDER one.
 *
 * Returns a list of problems; empty means it holds.
 */
export function validationPageProblems({ readme, latestTag, sums }) {
    const problems = [];
    const applies = /\*\*Applies to:\*\*\s*CAIRN Trust Fabric\s+(\d+\.\d+\.\d+)/.exec(readme ?? '');
    if (!applies) return ['validation/README.md has no "**Applies to:** CAIRN Trust Fabric X.Y.Z" line.'];
    const version = applies[1];

    const quoted = [
        ...(readme ?? '').matchAll(/\.deb`?[^`\n]*?\n?[^`\n]*?SHA-256\s*\n?\s*`([0-9a-f]{64})`/gi),
    ].map((m) => m[1]);
    if (quoted.length !== 1) {
        problems.push(
            `validation/README.md should quote exactly one .deb SHA-256 and quotes ${quoted.length}; ` +
                'the check cannot tell which one a reader is meant to use.',
        );
    }

    const cmp = (a, b) => {
        const [x, y] = [a, b].map((v) => v.split('.').map(Number));
        for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
        return 0;
    };
    if (latestTag && /^\d+\.\d+\.\d+$/.test(latestTag) && cmp(version, latestTag) < 0) {
        problems.push(
            `validation/README.md applies to ${version}, older than the latest release ${latestTag}.`,
        );
    }

    if (sums == null) {
        problems.push(`Release ${version} has no SHA256SUMS.txt to compare the quoted hash with.`);
    } else if (quoted.length === 1) {
        const deb = sums
            .split(/\r?\n/)
            .map((l) => /^([0-9a-f]{64})\s+\*?(\S+\.deb)$/i.exec(l.trim()))
            .find(Boolean);
        if (!deb) problems.push(`Release ${version}'s SHA256SUMS.txt lists no .deb.`);
        else if (deb[1].toLowerCase() !== quoted[0].toLowerCase()) {
            problems.push(
                `validation/README.md quotes .deb SHA-256 ${quoted[0].slice(0, 16)}…, but release ${version}'s ` +
                    `SHA256SUMS.txt has ${deb[1].slice(0, 16)}… for ${deb[2]}. A reader verifying a correct ` +
                    'download against this page gets a mismatch.',
            );
        }
    }
    return problems;
}

/** Fetches what `validationPageProblems` judges. Could-not-look is exit 2, never a pass. */
async function checkValidationPage() {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    // The latest PUBLISHED release. `gh release list` includes drafts for an
    // authenticated caller, and the page is edited while one is in progress.
    let latestTag = null;
    try {
        latestTag = JSON.parse(
            (await run('gh', ['release', 'view', '--repo', RELEASE_REPO, '--json', 'tagName'])).stdout,
        ).tagName;
    } catch (e) {
        unchecked(
            `Could not read the latest release of ${RELEASE_REPO} (${e.message.split('\n')[0]}).`,
            'Refusing to report a pass on a comparison that was not made.',
        );
    }
    let readme;
    try {
        ({ stdout: readme } = await run(
            'gh',
            [
                'api',
                `repos/${RELEASE_REPO}/contents/validation/README.md`,
                '-H',
                'Accept: application/vnd.github.raw',
            ],
            { maxBuffer: 8 * 1024 * 1024 },
        ));
    } catch (e) {
        unchecked(
            `Could not read validation/README.md from ${RELEASE_REPO} (${e.message.split('\n')[0]}).`,
            'Refusing to report a pass on a page that was not read.',
        );
    }
    const version = /\*\*Applies to:\*\*\s*CAIRN Trust Fabric\s+(\d+\.\d+\.\d+)/.exec(readme)?.[1];
    let sums = null;
    if (version) {
        try {
            // Works on a draft too, with the CLI's token: the page is edited while
            // the release it names is still a draft.
            ({ stdout: sums } = await run('gh', [
                'release',
                'download',
                version,
                '--repo',
                RELEASE_REPO,
                '--pattern',
                'SHA256SUMS.txt',
                '--output',
                '-',
            ]));
        } catch {
            sums = null;
        }
    }
    return validationPageProblems({ readme, latestTag, sums });
}

/**
 * `public/**.html` in THIS repository — the sixth surface.
 *
 * Its own loader rather than `--dir .`, for two reasons. The directory walker
 * refuses the source checkout on purpose ("checking it against itself
 * establishes nothing"), which is correct for the distribution and website
 * surfaces and wrong for this one: the product's interface lives here by design.
 * And a bare `--dir .` would drag in every other .html and .md in the tree,
 * which are governed by the other surfaces or by nothing.
 */
export async function sourcesFromAppUi() {
    const dir = path.join(ROOT, 'public');

    // ── THE SURFACE READ FIVE FILES AND THE UI LIVES IN NINE (2026-09-19) ────
    //
    // This was a non-recursive readdir filtered to `.html`, which is how the
    // sixth surface was written on 2026-09-18 — and it reproduced, one level
    // out, the exact defect it was created to fix.
    //
    // That day's lesson was "a `<script>` that is not code is copy", and the fix
    // read INLINE `<script>` blocks. `public/components/index.js` is 6,274 lines
    // of the chat interface's copy in an EXTERNAL script, and nothing read it at
    // all. Neither did `licensingApp.js`, `speech.js`, or anything nested.
    //
    // Found while adding a sentence to that file and asking which surface would
    // gate it. The answer was none. Turning the rules on found one live
    // overclaim in the connector panel — Azure AD credentials described as being
    // "for Enterprise SSO", the unqualified shorthand the `sso` rule exists to
    // catch, in the product's own interface.
    //
    // Walks now, and reads `.js` as well as `.html`.
    async function walk(d, acc = []) {
        const entries = await fs.readdir(d, { withFileTypes: true });
        for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) await walk(full, acc);
            else if (/\.(html|js)$/i.test(e.name)) acc.push(full);
        }
        return acc;
    }

    let files;
    try {
        files = await walk(dir);
    } catch (e) {
        unchecked(`public/ could not be read: ${e.message}`, 'Nothing was established.');
    }
    if (!files.length) {
        unchecked(
            'public/ contains no .html or .js files.',
            'The product UI surface would pass for having read nothing, which is the shape of §56.4.',
        );
    }

    const out = [];
    for (const full of files) {
        // The name carries the public/ segment because APP_UI matches on it, and
        // because a failure report naming "setup.html" alone would not say where.
        const rel = path.relative(ROOT, full).split(path.sep).join('/');
        const body = await fs.readFile(full, 'utf8');
        // A bare .js file has no `<script>` for `readableAppUi` to find, and
        // `readable()` would strip it to nothing — a surface that reads a file
        // and establishes nothing is §56.4 again. Wrapping presents it on
        // exactly the terms an inline script is already read on, rather than
        // giving external copy a second, looser reader of its own.
        out.push([rel, /\.js$/i.test(rel) ? `<script>${body}</script>` : body]);
    }
    return out;
}

async function main() {
    const argv = process.argv.slice(2);
    const live = argv.includes('--live');
    const releases = argv.includes('--releases');
    const appUi = argv.includes('--app-ui');
    const dirIdx = argv.indexOf('--dir');
    const dir = dirIdx >= 0 ? argv[dirIdx + 1] : process.env.CAIRN_SITE_DIR;

    if (!live && !releases && !dir && !appUi) {
        unchecked(
            'No site to check.',
            'Pass --dir <path to a CAIRNETP checkout>, --releases, --app-ui, set CAIRN_SITE_DIR, or pass --live.',
            'Refusing to report a pass without having read anything.',
        );
    }

    const register = await loadRegister();
    if (register.length === 0)
        unchecked('docs/CLAIMS.md parsed to zero rows.', 'Every rule would pass vacuously.');

    const pinProblems = assertPins(RULES, register);
    if (pinProblems.length) {
        console.error('\n  FAILED  the register has moved underneath these rules:\n');
        for (const p of pinProblems) console.error(`    - ${p}`);
        console.error('');
        process.exitCode = 1;
        return;
    }

    const sources = releases
        ? await sourcesFromReleases()
        : live
          ? await sourcesFromLive()
          : appUi
            ? await sourcesFromAppUi()
            : await sourcesFromDir(dir);

    console.log(`\n  Site claims check — ${sources.length} page(s), ${RULES.length} rule(s)`);
    console.log(`  register: ${register.length} rows, every rule pinned and current`);
    console.log('  --------------------------------------------------------------');

    const hits = [];
    for (const [name, html] of sources) {
        const found = scanDocument(name, html);
        console.log(
            `  ${found.length ? 'FAIL' : 'ok  '}  ${name}${found.length ? `  (${found.length})` : ''}`,
        );
        hits.push(...found);
    }

    // --releases also holds the distribution's validation page to the release it
    // names. Not a register rule: a checksum is a fact about bytes, so it is
    // compared with the release's own SHA256SUMS rather than with CLAIMS.md.
    let validationProblems = [];
    if (releases) {
        validationProblems = await checkValidationPage();
        console.log(
            `  ${validationProblems.length ? 'FAIL' : 'ok  '}  validation/README.md against its release's SHA256SUMS`,
        );
        if (validationProblems.length) {
            console.error(`\n  FAILED  the validation page does not match its release:\n`);
            for (const p of validationProblems) console.error(`    - ${p}`);
            console.error('');
            process.exitCode = 1;
        }
    }

    if (undeclared.length) {
        console.error(`\n  FAILED  ${undeclared.length} page(s) on disk that \`--live\` does not fetch:\n`);
        for (const p of undeclared) console.error(`      ${p}`);
        console.error(
            '\n    --live is the mode CI runs. A page missing from LIVE_PAGES is checked here,',
            '\n    against the source, and never against what is actually deployed. Add it to',
            '\n    LIVE_PAGES in this file, or to LIVE_EXEMPT with a reason.\n',
        );
        process.exitCode = 1;
    }

    if (hits.length === 0) {
        if (!undeclared.length && !validationProblems.length)
            console.log(`\n  PASSED  nothing on the site contradicts the register.\n`);
        return;
    }

    console.error(`\n  FAILED  ${hits.length} statement(s) the register does not support:\n`);
    const byRule = new Map();
    for (const h of hits) {
        if (!byRule.has(h.rule)) byRule.set(h.rule, []);
        byRule.get(h.rule).push(h);
    }
    for (const [rule, list] of byRule) {
        console.error(`    [${rule}]  ${list[0].why}`);
        for (const h of list) console.error(`      ${h.page}: …${h.context}…`);
        console.error('');
    }
    process.exitCode = 1;
}

const invokedDirectly =
    process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
    main().catch((e) => {
        console.error(`check-site-claims failed: ${e.message}`);
        process.exitCode = 1;
    });
}
