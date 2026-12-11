/**
 * src/onboarding/weeklyDigest.js
 * -------------------------------
 * A weekly housekeeping and SOTA reminder, delivered in chat.
 *
 * WHY IN CHAT, AND WHY WEEKLY
 * The fleet assessor already runs on a 7-day timer, but it only ever emitted a
 * transient status line while it worked. Nothing surveyed the install and told the
 * operator what had accumulated, so the state of the system was knowable only by
 * someone who went looking. Most people never do, and the things worth noticing
 * here — a ledger that stopped verifying, a licence about to expire, a model that
 * keeps failing verification — are all ones you want to hear about before they
 * matter rather than after.
 *
 * WHAT KEEPS THIS FROM BECOMING NOISE
 * It reports only what it can measure, and it says nothing when there is nothing
 * worth saying. A digest that arrives every week regardless, padded to look
 * substantial, teaches the operator to ignore it — and then it is worse than no
 * digest at all, because the one week it matters it gets skimmed with the rest.
 *
 * So `buildWeeklyDigest` returns null when the only honest summary is "nothing has
 * changed". Silence is a legitimate result.
 */

import fs from 'fs/promises';
import path from 'path';
import { VAULT_DIR } from '../../config/index.js';
import { normaliseResponse } from '../utils/responseStyle.js';
// See firstRunGuide.js: phrases the operator is told to say come from the table
// that answers them, never written inline.
import { invitation } from '../orchestrator/scriptedCommands.js';

const STATE_PATH = () => path.join(VAULT_DIR, 'weekly_digest_state.json');
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

async function loadState() {
    try {
        return JSON.parse(await fs.readFile(STATE_PATH(), 'utf8'));
    } catch {
        return { lastDeliveredAt: null };
    }
}

async function saveState(s) {
    await fs.mkdir(VAULT_DIR, { recursive: true });
    await fs.writeFile(STATE_PATH(), JSON.stringify(s, null, 2), 'utf8');
}

/** True when a week has passed since the last digest was actually delivered. */
export async function isDigestDue() {
    const s = await loadState();
    if (!s.lastDeliveredAt) return true;
    return Date.now() - new Date(s.lastDeliveredAt).getTime() >= SEVEN_DAYS_MS;
}

export async function markDigestDelivered() {
    await saveState({ lastDeliveredAt: new Date().toISOString() });
}

/**
 * Survey the install. Every finding carries the evidence it came from, so the
 * operator can check any line rather than taking the summary on trust.
 */
export async function gatherHousekeeping() {
    const findings = [];
    const facts = {};

    // ── Ledger integrity ────────────────────────────────────────────────────
    // The single most important thing to surface. A hash chain that stops
    // verifying is not a cosmetic problem, and it is completely invisible unless
    // something checks.
    try {
        const { verifyChain } = await import('../trust/ledgerStore.js');
        const result = await verifyChain();
        facts.ledger = result;
        if (result && result.valid === false) {
            findings.push({
                severity: 'high',
                title: 'Decision ledger integrity check failed',
                detail: `The hash chain does not verify${result.brokenAt ? ` from record ${result.brokenAt} onwards` : ''}. This means the ledger can no longer be relied on as tamper-evident. It does not necessarily mean tampering occurred; disk corruption produces the same result.`,
                action: 'Export an evidence bundle now to preserve what is still verifiable.',
            });
        }
    } catch (e) {
        facts.ledgerError = e.message;
    }

    // ── Licence expiry ──────────────────────────────────────────────────────
    try {
        const { describeLicence } = await import('../licensing/licenseManager.js');
        const lic = await describeLicence();
        facts.licence = lic;
        if (lic.expiresAt) {
            const daysLeft = Math.floor((new Date(lic.expiresAt).getTime() - Date.now()) / 86_400_000);
            if (daysLeft <= 30) {
                findings.push({
                    severity: daysLeft <= 7 ? 'high' : 'medium',
                    title:
                        daysLeft < 0
                            ? 'Licence has expired'
                            : `Licence expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
                    detail:
                        daysLeft < 0
                            ? `The ${lic.edition} licence expired on ${lic.expiresAt.slice(0, 10)}. CAIRN has fallen back to Community entitlements. Governance and audit are unaffected.`
                            : `The ${lic.edition} licence expires on ${lic.expiresAt.slice(0, 10)}.`,
                    action: 'Renew before expiry to avoid losing enterprise connectors and metrics export.',
                });
            }
        }
    } catch (e) {
        facts.licenceError = e.message;
    }

    // ── SOTA fleet assessment ───────────────────────────────────────────────
    try {
        const raw = JSON.parse(await fs.readFile(path.join(VAULT_DIR, 'fleet_assessor_state.json'), 'utf8'));
        const age = Date.now() - (raw.lastAssessedTimestamp || 0);
        facts.sotaAgeDays = Math.floor(age / 86_400_000);
        if (age >= SEVEN_DAYS_MS) {
            findings.push({
                severity: 'low',
                title: 'SOTA fleet assessment is due',
                detail: `The last assessment was ${facts.sotaAgeDays} days ago. Open-weight models change quickly enough that a fleet chosen a month ago is often no longer the best fit.`,
                action: `Say "${invitation('assessment')}" and I will compare the current fleet against what is available now.`,
            });
        }
    } catch {
        findings.push({
            severity: 'low',
            title: 'SOTA fleet assessment has never run',
            detail: 'Your fleet was matched to this hardware at setup but has never been compared against current releases.',
            action: `Say "${invitation('assessment')}" to establish a baseline.`,
        });
    }

    // ── What CAIRN has learned ──────────────────────────────────────────────
    // Reported because the learning tiers are otherwise silent, and an operator
    // who cannot see a system learning has no reason to believe that it does.
    try {
        const { listInducedSkills } = await import('../learning/skillInduction.js');
        const skills = await listInducedSkills();
        facts.skills = skills.length;
        const recent = skills.filter(
            (s) => Date.now() - new Date(s.inducedAt).getTime() < SEVEN_DAYS_MS,
        ).length;
        const reused = skills.reduce((n, s) => n + (s.timesReused || 0), 0);
        if (recent > 0 || reused > 0) {
            findings.push({
                severity: 'info',
                title: 'Verified skills',
                detail: `${skills.length} proven skill${skills.length === 1 ? '' : 's'} in the library${recent ? `, ${recent} added this week` : ''}${reused ? `, reused ${reused} time${reused === 1 ? '' : 's'} in total` : ''}. Only work that passed its own acceptance criteria is admitted.`,
                action: null,
            });
        } else if (skills.length === 0) {
            // ── AN EMPTY LIBRARY MUST SAY SO ────────────────────────────────
            // Tier 1 has never promoted anything on the author's machine, and the
            // digest simply omitted the block — so the absence of a skills line
            // was indistinguishable from a week with no new skills, and both were
            // indistinguishable from the tier working.
            //
            // That is how both learning tiers spent months marked "Works" in
            // CLAIMS.md having never run. Silence about a subsystem reads as
            // health, and it is the one reading that should never be free.
            //
            // The bar is not a defect and the wording must not imply it is:
            // MIN_INDUCTION_GRADE is `deterministic` precisely so that code which
            // ran without throwing, but was never checked against intent, does not
            // enter the library and lend future reuse an authority it has not
            // earned.
            findings.push({
                severity: 'info',
                title: 'No skills promoted yet',
                detail:
                    'Nothing has entered the reuse library. A skill is admitted only when its work reached the ' +
                    'deterministic assurance grade, which requires sandboxed execution plus a behavioural check ' +
                    'against the acceptance criteria. Until then CAIRN learns which model to route to, and does ' +
                    'not yet reuse previous work.',
                action: 'Nothing to do. This is the admission bar working, not a fault.',
            });
        }
    } catch (e) {
        facts.skillsError = e.message;
    }

    // ── What CAIRN keeps getting wrong ──────────────────────────────────────
    // The counterpart to the skills block, and the more useful of the two. A
    // recurring defect is invisible turn by turn and obvious in aggregate: the
    // audit log held 27 identical Strix blocks and the same behaviour failure
    // twice in one trace, and nobody could have known without counting.
    //
    // Counts only, from the ledger's own numbers. No model writes this line — a
    // synthesised summary of failures is exactly the run_daemon_script defect
    // pointed at the record of defects.
    try {
        const { listRecordedDefects, KIND } = await import('../learning/defectLedger.js');
        const defects = await listRecordedDefects();
        facts.defects = defects.length;

        // Repeats first: something seen three times is a standing problem, while
        // three separate one-offs are just a week.
        const repeats = defects.filter((d) => (d.timesSeen || 1) > 1);
        if (repeats.length) {
            const worst = repeats.slice(0, 3);
            findings.push({
                severity: 'medium',
                title: `${repeats.length} failure${repeats.length === 1 ? '' : 's'} recurring across attempts`,
                detail: `${worst.map((d) => `"${d.goal}" has failed ${d.timesSeen} times (${d.kind}): ${d.summary}`).join('; ')}. Recurring failures are surfaced because they are invisible one turn at a time.`,
                action: 'Read vault/defects for the measured evidence behind each one.',
            });
        }

        // Environment faults are separated deliberately. They are not CAIRN
        // failing at a task, and grouping them with competence failures would tell
        // the operator their models are worse than they are.
        const envFaults = defects.filter((d) => d.kind === KIND.ENVIRONMENT);
        if (envFaults.length) {
            findings.push({
                severity: 'low',
                title: `${envFaults.length} failure${envFaults.length === 1 ? '' : 's'} caused by this machine, not by CAIRN`,
                detail: `${envFaults
                    .slice(0, 3)
                    .map((d) => d.summary)
                    .join(
                        '; ',
                    )}. These are recorded separately and are never used to discourage an approach — the work may have been sound.`,
                action: 'Fixing the environment may unlock work that has already been attempted correctly.',
            });
        }
    } catch (e) {
        facts.defectsError = e.message;
    }

    // ── What the week cost (ADR-0010 Phase 0) ───────────────────────────────
    // Spend with no visible return is exactly the kind of finding this digest
    // exists for. Reported per pillar and per model so the number is actionable —
    // "you spent this" invites nothing; "routing spent this on every turn"
    // suggests a prompt to shrink or a cheaper model to try.
    try {
        const {
            spendSince,
            loadPriceSheet: loadSheet,
            priceSheetAgeDays,
        } = await import('../economics/meter.js');
        const loadPriceSheet = loadSheet;
        const spend = await spendSince(Date.now() - SEVEN_DAYS_MS);

        if (spend.found && (spend.measuredCalls > 0 || spend.unpricedCalls > 0)) {
            facts.spend = spend;

            const topPillars = Object.entries(spend.byPillar)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([p, c]) => `${p} ${c.toFixed(4)}`)
                .join(', ');
            const topModels = Object.entries(spend.byModel)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([m, c]) => `${m} ${c.toFixed(4)}`)
                .join(', ');

            // The unpriced count is stated alongside the total, never omitted. A
            // total presented on its own reads as complete when it is not, and an
            // understated cost is the kind of number that gets acted on.
            const caveat = spend.unpricedCalls
                ? ` ${spend.unpricedCalls} further call${spend.unpricedCalls === 1 ? ' could not be priced and is' : 's could not be priced and are'} NOT included in this total.`
                : '';

            // How much of the figure rests on rates a language model retrieved
            // rather than rates the operator confirmed. Reporting a total without
            // this would present retrieved and confirmed inputs as equivalent —
            // and the operator can only check a rate they know is unchecked.
            const provenance = spend.discoveredRateCalls
                ? ` ${spend.discoveredRateCalls} of these were priced using rates CAIRN retrieved from the web rather than rates you set; verify them in vault/pricing.json before relying on this figure.`
                : '';

            if (spend.measuredCalls === 0) {
                // Leading with "0.0000 USD" when nothing could be priced reads as a
                // measured zero — the exact confusion `measured: false` exists to
                // prevent, reappearing in the sentence that reports it. When there is
                // no priced traffic, the headline is the gap, not the total.
                //
                // What to ASK OF THE OPERATOR depends on whether CAIRN has already
                // tried to find the rate itself. Telling them to go and edit a JSON
                // file when automatic discovery is about to do it would be asking for
                // work the product is already doing — and telling them nothing when
                // discovery has genuinely failed would leave the gap permanent.
                let discoveryFailed = [];
                try {
                    const sheet = await loadPriceSheet({ force: true });
                    discoveryFailed = Object.entries(sheet.discoveryFailures || {});
                } catch (e) {
                    /* no sheet, treat as not yet attempted */
                }

                findings.push({
                    severity: 'low',
                    title: `${spend.unpricedCalls} cloud call${spend.unpricedCalls === 1 ? '' : 's'} could not be priced`,
                    detail: discoveryFailed.length
                        ? `No spend figure can be given for this week. CAIRN looked up rates for ${discoveryFailed
                              .map(([k]) => k)
                              .join(
                                  ', ',
                              )} and could not find an official published price (${discoveryFailed[0][1].reason}). Their cost is unknown rather than zero.`
                        : `No spend figure can be given for this week. The models used are not yet on the price sheet, so their cost is unknown rather than zero. CAIRN looks rates up automatically on the next cloud call, so this usually resolves itself.`,
                    action: discoveryFailed.length
                        ? 'Add the rates by hand in vault/pricing.json, since automatic lookup could not find them.'
                        : null,
                });
            } else {
                findings.push({
                    severity: 'info',
                    title: `Cloud spend this week: ${spend.total.toFixed(4)} ${spend.currency}`,
                    detail:
                        `Across ${spend.measuredCalls} priced call${spend.measuredCalls === 1 ? '' : 's'}.` +
                        (topPillars ? ` By pillar: ${topPillars}.` : '') +
                        (topModels ? ` By model: ${topModels}.` : '') +
                        caveat +
                        provenance,
                    action: null,
                });
            }
        }

        // A price sheet nobody has updated in months still produces confident
        // figures. Saying how old it is costs one line and stops those figures
        // being trusted further than they deserve.
        const sheet = await loadPriceSheet();
        const age = priceSheetAgeDays(sheet);
        if (age !== null && age > 60) {
            findings.push({
                severity: 'low',
                title: `Model price sheet is ${age} days old`,
                detail: `Costs shown are computed from rates dated ${sheet.asOf}. Providers change prices, so every figure above may be wrong by an unknown margin until this is refreshed.`,
                action: 'Update vault/pricing.json with current rates and set asOf to today.',
            });
        }
    } catch (e) {
        facts.spendError = e.message;
    }

    // ── What this machine can actually verify ───────────────────────────────
    // Reported because a verification limit is invisible until it produces a
    // confusing result. Finding out that Python could never be parsed here at the
    // moment a Python task returns 'unverified' is finding out too late, and it
    // invites the operator to blame the work rather than the toolchain.
    try {
        const { describeVerificationCapability } = await import('../forge/verifier.js');
        const cap = await describeVerificationCapability();
        facts.verification = cap;
        const missing = Object.entries(cap).filter(([, v]) => !v.usable);
        if (missing.length) {
            findings.push({
                severity: 'medium',
                title: `Syntax verification unavailable for ${missing.map(([l]) => l).join(', ')}`,
                detail:
                    missing.map(([l, v]) => `${l}: ${v.reason}`).join(' ') +
                    ' Code in these languages is still generated and still delivered, and CAIRN will say so rather than claiming it was checked. Sandboxed execution is unaffected, because the container carries its own interpreter.',
                action: `Installing the missing toolchain raises the assurance grade CAIRN can reach for ${missing.map(([l]) => l).join(' and ')}. Nothing breaks without it.`,
            });
        }
    } catch (e) {
        facts.verificationError = e.message;
    }

    // ── Model routing evidence ──────────────────────────────────────────────
    try {
        const { getRoutingReport } = await import('../fleet/index.js');
        const report = getRoutingReport();
        const caps = Object.keys(report || {});
        facts.routedCapabilities = caps.length;
        for (const cap of caps) {
            const poor = (report[cap] || []).filter((m) => m.trusted && parseInt(m.verifiedSuccess) < 50);
            if (poor.length) {
                findings.push({
                    severity: 'medium',
                    title: `A model is underperforming on ${cap}`,
                    // `measures` rather than a hardcoded "passing verification":
                    // these rows now come from two different kinds of evidence, and
                    // describing an agent-step process score as passing verification
                    // would tell the operator their model writes wrong answers when
                    // what was measured is that it mangles its own JSON.
                    detail: `${poor.map((m) => `${m.model}: ${m.verifiedSuccess} ${m.measures || 'success'}, over ${m.observations} runs`).join('; ')}. Routing has already started avoiding it where a better-measured option exists.`,
                    action: 'Consider replacing it at the next fleet assessment.',
                });
            }
        }
    } catch (e) {
        facts.routingError = e.message;
    }

    return { findings, facts };
}

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2, info: 3 };

/**
 * Render the digest, or return null if there is genuinely nothing to report.
 *
 * `force` bypasses the "nothing to say" suppression so an operator who explicitly
 * asks for a status report always gets one — an explicit request deserves an answer
 * even when the answer is "everything is fine".
 */
export async function buildWeeklyDigest({ ownerName = null, force = false } = {}) {
    const { findings } = await gatherHousekeeping();

    const actionable = findings.filter((f) => f.severity !== 'info');
    if (!force && actionable.length === 0) return null;

    findings.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));

    const lines = [];
    lines.push(
        ownerName
            ? `${ownerName}, here is the weekly housekeeping summary.`
            : 'Here is the weekly housekeeping summary.',
    );
    lines.push('');

    if (findings.length === 0) {
        lines.push(
            'Nothing needs attention. The ledger verifies, the licence is current, and the fleet assessment is up to date.',
        );
        return normaliseResponse(lines.join('\n'));
    }

    // No leading whitespace on any line.
    //
    // Detail and action lines used to be indented by two spaces, which in a chat
    // bubble renders as a ragged left edge rather than as structure — the reader
    // gets the cost of the indentation with none of the benefit, since a chat
    // transcript has no columns to align to. The severity tag and a blank line
    // between findings carry the grouping on their own.
    for (const f of findings) {
        const tag =
            f.severity === 'high'
                ? 'Needs attention'
                : f.severity === 'medium'
                  ? 'Worth checking'
                  : f.severity === 'low'
                    ? 'Routine'
                    : 'For information';
        lines.push(`${tag} — ${f.title}`);
        lines.push(f.detail);
        if (f.action) lines.push(`Next: ${f.action}`);
        lines.push('');
    }

    lines.push('Reply to any of these and I will handle it from here.');
    return normaliseResponse(lines.join('\n'));
}
