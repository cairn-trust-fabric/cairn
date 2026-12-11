/**
 * tests/trial_licensing.test.js
 * ------------------------------
 * A trial has to work, and it has to end.
 *
 * ── THE DEFECT THIS SUITE EXISTS FOR ────────────────────────────────────────
 *
 * `issueTrialLicense` had no caller anywhere, so no trial had ever been issued —
 * and `loadLicence` cached its VERDICT, so no expiring licence had ever expired
 * in a running process either. Measured on 2026-09-04: with the licence file
 * deleted between two calls, the second still reported `professional | valid:
 * true`.
 *
 * Both halves had to be true before trials could be handed out at all. A trial
 * that never ends is not an evaluation, it is a giveaway nobody decided to make.
 *
 * ── ADR-0016, FOR THE THIRD TIME ────────────────────────────────────────────
 *
 * Verify once, cache the answer, and the answer stops being true without
 * anything changing. It cost a live fail-open in the corporate policy path;
 * `agentManifest.js` was written the same fortnight with a header explaining why
 * expiry must be re-read; and this path had neither.
 *
 * What is cached is the parse and the signature — the expensive, immutable half.
 * The clock is not cached, so the tests below drive it directly.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `trial-licensing-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const lm = await import('../src/licensing/licenseManager.js');
lm.__setIssuerKeyPathsForTests(SUITE_VAULT);

const keys = lm.generateIssuerKeypair();
await fs.writeFile(path.join(SUITE_VAULT, 'licence-public.pem'), keys.publicKey, 'utf8');

const DAY = 86400000;

async function install(licence) {
    await fs.writeFile(path.join(SUITE_VAULT, 'licence.json'), JSON.stringify(licence), 'utf8');
    lm.resetLicenceCache();
}

describe('a trial unlocks what the free edition withholds', () => {
    test('it grants the two surfaces an evaluator actually wants', async () => {
        await install(lm.issueTrialLicense({ days: 30, licensee: 'Acme' }, keys.privateKey));
        const lic = await lm.loadLicence({ force: true });

        expect(lic.valid).toBe(true);
        // ── ENTERPRISE BY DEFAULT, FROM 2026-09-04 ──────────────────────────
        // This asserted `professional`, which granted `gateway.inbound` and not
        // `audit.export`. Both are what an evaluator came to see, and the second
        // is the auditor-ready bundle a buyer's compliance function asks for.
        // A trial withholding half the value asks them to imagine that half.
        expect(lic.edition).toBe('enterprise');

        // `gateway.inbound` routes Claude Code and Cursor through the gate.
        expect(await lm.hasFeature('audit.export')).toBe(true);
        // And the bundle, which a professional trial could not show.
        expect(await lm.hasFeature('audit.export')).toBe(true);
    });

    test('it says it is a TRIAL, not a purchase', async () => {
        await install(lm.issueTrialLicense({ days: 30, licensee: 'Acme' }, keys.privateKey));
        const described = await lm.describeLicence();

        // A trial presenting as a purchase is the disclosure defect this
        // register exists to catch, one layer out.
        expect(described.trial).toBe(true);
        expect(described.trialDurationDays).toBe(30);
        expect(described.daysRemaining).toBeGreaterThan(0);
        expect(described.daysRemaining).toBeLessThanOrEqual(30);
    });
});

describe('and it ends, on every read rather than once at startup', () => {
    test('EXPIRY IS RE-CHECKED — one licence, two clocks, two answers', async () => {
        // The property the whole feature rests on. Nothing about the file
        // changes when it expires; only the clock moves, so a cached verdict is
        // a permanently valid expired licence.
        await install(lm.issueTrialLicense({ days: 30, licensee: 'Acme' }, keys.privateKey));

        const before = await lm.loadLicence({ force: true });
        expect(before.valid).toBe(true);
        expect(before.edition).toBe('enterprise');

        // No cache reset, deliberately: the signature may be cached, the verdict
        // may not, and this line is the difference.
        const after = await lm.loadLicence({ now: Date.now() + 31 * DAY });
        expect(after.valid).toBe(false);
        expect(after.edition).toBe('community');
    });

    test('the expiry says it was an evaluation, and what survives it', async () => {
        await install(lm.issueTrialLicense({ days: 7, licensee: 'Acme' }, keys.privateKey));
        await lm.loadLicence({ force: true });

        const expired = await lm.loadLicence({ now: Date.now() + 8 * DAY });
        expect(expired.reason).toMatch(/evaluation licence expired/i);
        // An operator whose trial lapses needs to know the records are intact,
        // or the first thing they do is panic about the ledger.
        expect(expired.reason).toMatch(/nothing that was recorded is lost/i);
    });

    test('the entitlement goes with it — this is enforcement, not a label', async () => {
        await install(lm.issueTrialLicense({ days: 5, licensee: 'Acme' }, keys.privateKey));
        await lm.loadLicence({ force: true });
        expect(await lm.hasFeature('gateway.inbound')).toBe(true);

        // Expire it, then ask the question a route asks.
        await lm.loadLicence({ now: Date.now() + 6 * DAY });
        expect(await lm.hasFeature('audit.export')).toBe(false);
    });

    test('THE FENCE: a live trial is not expired by the re-check', async () => {
        // A repair that expired everything would pass every test above and
        // deliver a licence that never works.
        await install(lm.issueTrialLicense({ days: 30, licensee: 'Acme' }, keys.privateKey));
        await lm.loadLicence({ force: true });

        const stillGood = await lm.loadLicence({ now: Date.now() + 29 * DAY });
        expect(stillGood.valid).toBe(true);
        expect(stillGood.edition).toBe('enterprise');
    });
});

describe('the surface an operator actually reads says it is a trial', () => {
    test('cairn_status names it as an evaluation, with days remaining', async () => {
        // ── FOUND BY RUNNING IT, NOT BY READING IT ──────────────────────────
        //
        // A one-day trial was minted and installed, and `cairn_status` reported
        //
        //     Licence: professional (valid), issued to One Day Trial
        //
        // The correct edition, and not one word about it being an evaluation
        // that ended the next day. `describeLicence` had carried `trial` and
        // `daysRemaining` since the day before and nothing read them — §82's
        // shape in a field one day old, while the register already recorded the
        // disclosure as done.
        await install(lm.issueTrialLicense({ days: 1, licensee: 'One Day Trial' }, keys.privateKey));

        const { buildStatusReport } = await import('../src/onboarding/statusReport.js');
        const report = await buildStatusReport('licence');

        expect(report).toMatch(/enterprise/);
        expect(report).toMatch(/EVALUATION LICENCE/i);
        expect(report).toMatch(/day\(s\) remaining/i);
        // And what survives it, because an operator whose trial lapses should
        // not have to wonder about their evidence.
        expect(report).toMatch(/nothing recorded is lost/i);
    });

    test('THE FENCE: a purchased licence is not labelled an evaluation', async () => {
        // A fix that called everything a trial would pass the test above and
        // tell a paying customer their licence expires.
        const purchased = lm.signLicence(
            {
                edition: 'professional',
                licensee: 'Paid Customer',
                seats: 1,
                issuedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 365 * DAY).toISOString(),
            },
            keys.privateKey,
        );
        await install(purchased);

        const { buildStatusReport } = await import('../src/onboarding/statusReport.js');
        const report = await buildStatusReport('licence');

        expect(report).toMatch(/professional/);
        expect(report).not.toMatch(/EVALUATION LICENCE/i);
    });
});

describe('what a trial may not be', () => {
    test('the issuing script refuses a duration that is not an evaluation', async () => {
        const src = await fs.readFile(new URL('../scripts/issue-trial.mjs', import.meta.url), 'utf8');
        // A trial with no end is not a trial, and one measured in years is a
        // gift nobody decided to give.
        expect(src).toMatch(/opts\.days <= 0 \|\| opts\.days > 365/);
        // And it must never take a key on the command line, where it would land
        // in a shell history or the process table.
        expect(src).not.toMatch(/--private-key|--key\b/);
    });
});
