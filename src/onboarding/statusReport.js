/**
 * src/onboarding/statusReport.js
 * -------------------------------
 * The `cairn_status` report, as a function two callers share.
 *
 * ── WHY THIS WAS EXTRACTED ──────────────────────────────────────────────────
 *
 * It lived inside the `cairn_status` branch of `tools/executor.js`, so the only
 * way to obtain it was to EXECUTE A TOOL. The Trust & Audit panel therefore read
 * its own status by calling `toolRegistry.executeTool('cairn_status', ...)` —
 * through the governance gate, which authorises the call and writes a decision
 * to the hash-chained ledger.
 *
 * That is how a read-only panel came to write to the record it was reporting on.
 * Measured in the operator's vaults on 2026-08-21:
 *
 *     installed vault   7 of 40 ledger records — 17.5%
 *     dev vault        20 of 758 records
 *
 * **17.5% of the audit trail was the operator opening the audit tab.** The
 * figures the panel displayed included the act of displaying them, and the
 * "Ledger records" count visibly incremented while being looked at — two reads
 * one apart showed 39 and 40 on a single screen.
 *
 * That is not a cosmetic inconsistency. The ledger is the artefact CAIRN sells,
 * and an auditor counting decisions was counting their own keystrokes.
 *
 * ── THE SEAM THAT IS KEPT, AND THE ONE THAT IS NOT ──────────────────────────
 *
 * The gate governs what the AGENT does. `cairn_status` invoked by the model is
 * an agent action and still goes through `ToolRegistry.executeTool` unchanged —
 * authorised, contract-checked, spanned and recorded. Nothing about that path
 * moved.
 *
 * A person opening a tab is not an agent action, and routing it through the gate
 * bought nothing: `cairn_status` is read-only and auto-approved, so no prompt was
 * ever raised and no denial was ever possible. It contributed a ledger row and
 * an inflated count.
 *
 * `/api/trust/activity` in the same file already reads the database directly for
 * exactly this reason. This makes the status endpoint consistent with it.
 *
 * **This module has no side effects.** It reads configuration, the fleet, the
 * meter and the vault, and returns a string. If a section is ever added here
 * that writes anything, it belongs behind the gate and not in this file.
 */

// Added 2026-09-18. This file used `fs.readFile` and `path.join` while importing
// NEITHER, and the call sits inside a `try { } catch { }` whose comment reads
// "absent config means no pillar overrides" — so the ReferenceError was swallowed
// on every run, on every machine, and `fleetConfig` was ALWAYS `{}`.
//
// That is not cosmetic. `derivePrivacyPosture` reads `fleetConfig` to decide which
// pillars are pinned to a cloud model, so this report path could not see one: it
// under-reported cloud egress in the Trust & Audit panel, which is the surface
// CAIRN sells. The comment a few lines below frets about OVER-reporting
// frightening an operator; the code has been under-reporting instead.
//
// Found by `tests/module_imports_resolve.test.js`, written for the same defect in
// `src/api/server.js` that broke the first-run wizard in 2.10.2.
import fs from 'fs/promises';
import path from 'path';

/**
 * Build one section of the status report.
 *
 * @param {string} [requestedSection] one of: all, licence, pillars, housekeeping,
 *   privacy, spend, verification, routing, skills, version, capabilities
 * @returns {Promise<string>} the report, or a sentence naming the sections that exist
 */
/**
 * The sections this module answers.
 *
 * ── ONE LIST, BECAUSE THERE WERE TWO ────────────────────────────────────────
 *
 * The "there is no such section" sentence used to restate the section names as a
 * literal, so adding `prerequisites` here left the product telling an operator
 * that the section they had just been offered did not exist. Two copies of one
 * decision, and the copy on the path a confused user reads was the stale one —
 * the defect this codebase has hit in the fleet table, the formatter globs and
 * the four answers to "what version is this".
 *
 * `src/api/server.js` keeps its own `TRUST_SECTIONS` deliberately: that one is
 * an ALLOW-LIST for an HTTP route, and it is explicit so a new section has to be
 * considered before the web can reach it. It is a different decision, not a copy
 * of this one — and `tests/status_sections_answer.test.js` drives every entry of
 * it through this function, so the two cannot drift apart unnoticed.
 */
export const SECTIONS = [
    'all',
    'licence',
    'pillars',
    'housekeeping',
    'collection',
    'prerequisites',
    'privacy',
    'spend',
    'verification',
    'routing',
    'skills',
    'version',
    'capabilities',
];

export async function buildStatusReport(requestedSection = 'all') {
    const section = String(requestedSection || 'all').toLowerCase();
    const { gatherConfigState, outstandingSteps } = await import('../onboarding/firstRunGuide.js');
    const { gatherHousekeeping } = await import('../onboarding/weeklyDigest.js');
    const config = await gatherConfigState();
    const out = [];

    if (section === 'all' || section === 'licence') {
        // ── A TRIAL MUST NOT READ AS A PURCHASE ─────────────────────────
        //
        // Found by installing a one-day trial and running this: it reported
        // `Licence: professional (valid), issued to One Day Trial` — the correct
        // edition, and not one word about it being an evaluation that ends
        // tomorrow. `describeLicence` had carried `trial` and `daysRemaining`
        // since the day before, and nothing read them.
        //
        // §82's shape in a field one day old, and the register had already
        // recorded the disclosure as done. Running the thing found what reading
        // it did not.
        const trialNote = config.licenceTrial
            ? ` EVALUATION LICENCE — ${config.licenceDaysRemaining ?? '?'} day(s) remaining, after which this` +
              ` node returns to Community. Nothing recorded is lost.`
            : '';

        out.push(
            `Licence: ${config.edition}${config.licenceValid ? ' (valid)' : ' (no valid licence installed)'}` +
                `${config.licensee ? `, issued to ${config.licensee}` : ''}` +
                `${config.licenceReason ? `. ${config.licenceReason}` : ''}` +
                trialNote,
        );
    }
    if (section === 'all' || section === 'pillars') {
        const ready = config.pillars.filter((p) => p.ready);

        // ── AN ASSIGNMENT IS NOT A CAPABILITY (2026-09-19) ──────────────────
        //
        // Found by the FIRST OUTSIDE REVIEW. Asked "what models are assigned to
        // your pillars?", this report answered:
        //
        //     Pillars with a model assigned: 7 of 7
        //     CRUCIBLE: qwen3.5:122b
        //
        // on a machine where `qwen3.5:122b` was NOT installed and the DGX Spark
        // that holds it was offline. The header was simultaneously showing
        // LOADING QWEN2.5-CODER:14B, because that is what actually ran.
        //
        // `ready` means `Boolean(model)` — a name is written in
        // fleet_config.json. That is a fact about a FILE, reported in answer to
        // a question about the MACHINE.
        //
        // The infuriating part is that CAIRN already knew. `auditPillarPins`
        // exists, is tested, asks "dispatchable, not known" for exactly this
        // reason, and answeringBacking.js records the identical scenario from a
        // live machine on 2026-09-01 -- "five of seven pillars pinned to
        // qwen3.5:122b on a DGX Spark whose SSH forward was not up". The audit
        // ran at BOOT, warned a console a packaged app does not have, and
        // broadcast a panel notice. It was never asked by the surface an
        // operator actually queries, and a host that drops AFTER boot was never
        // re-checked at all.
        //
        // So this calls the same audit, live, rather than reading a fourth
        // opinion of "what is this pillar set to". It is probe-free -- an
        // in-memory index lookup -- so the report stays a report.
        //
        // UNKNOWN IS NOT A PASS, and it is not a failure either: before
        // `refreshModels()` has populated the index every model would look
        // unserved, and a status page that accuses seven healthy pillars is its
        // own dishonesty. When the index is empty this says it did not check.
        let unavailableByRole = new Map();
        let reachabilityChecked = false;
        try {
            const { auditPillarPins } = await import('../fleet/pinAudit.js');
            const { endpointsForModel, modelIndexSnapshot } = await import('../fleet/inferenceEndpoint.js');
            const { getFleetConfig, getBestModelForCapability } = await import('../fleet/index.js');
            reachabilityChecked = Object.keys(modelIndexSnapshot()).length > 0;
            if (reachabilityChecked) {
                const report = auditPillarPins(getFleetConfig(), {
                    isDispatchable: (m) => endpointsForModel(m).length > 0,
                    localFallbackFor: (role) => {
                        try {
                            return getBestModelForCapability(role) || null;
                        } catch {
                            return null;
                        }
                    },
                });
                unavailableByRole = new Map(report.unavailable.map((u) => [u.role, u]));
            }
        } catch {
            // A diagnostic must never take the report down with it. Unchecked
            // is then reported as unchecked, two lines below.
            reachabilityChecked = false;
        }

        out.push(`Pillars with a model assigned: ${ready.length} of ${config.pillars.length}.`);
        if (reachabilityChecked && unavailableByRole.size > 0) {
            out.push(
                `  ${unavailableByRole.size} of those ${unavailableByRole.size === 1 ? 'is a pin nothing reachable is serving' : 'are pins nothing reachable is serving'} — assignment is not availability, and the lines below say which.`,
            );
        }
        for (const p of config.pillars) {
            const miss = unavailableByRole.get(String(p.name).toLowerCase());
            const suffix = miss
                ? ` — NOT SERVED by any reachable host.${miss.fallback ? ` It answers with ${miss.fallback} instead.` : ' No local model resolved for it, so it will refuse rather than degrade.'}`
                : '';
            out.push(`  ${p.name}: ${p.model || 'not assigned, will use the baseline model'}${suffix}`);
        }
        if (!reachabilityChecked) {
            out.push(
                `  Reachability was NOT checked for these — the live model index is empty, which usually means the fleet has not finished starting. These are the CONFIGURED assignments, not a statement that each model can run.`,
            );
        } else if (unavailableByRole.size > 0) {
            out.push(
                `  Where a pin is not served, the host that holds that model is the thing to check — re-pinning seven pillars around one outage is the wrong repair.`,
            );
        }

        // ── AN ASSIGNMENT THAT WAS SET ASIDE IS REPORTED, NOT SWALLOWED ─────
        // `getBestModelForCapability` refuses an override or pin that fails the
        // pillar's declared contract — a chat model in ATLAS, a 30B on CAIRN's
        // sub-30ms gate. Refusing without telling anyone would trade one silent
        // wrong answer for another, so /status is the surface that says it. The
        // pillar list above prints the CONFIGURED model; this says which of them
        // is not the model actually in use, and what to do about it.
        const { getRejectedPillarOverrides } = await import('../fleet/index.js');
        const rejected = getRejectedPillarOverrides();
        if (rejected.length > 0) {
            out.push(
                `${rejected.length} pillar assignment${rejected.length > 1 ? 's are' : ' is'} being ignored because ${rejected.length > 1 ? 'they do' : 'it does'} not meet the pillar's requirements:`,
            );
            for (const r of rejected) {
                out.push(`  ${r.role.toUpperCase()}: '${r.model}' (${r.source}) — ${r.reason}`);
                out.push(
                    `    Using the best model that does meet it instead. Change this pillar in Settings > Model Fleet to stop the warning.`,
                );
            }
        }
    }
    if (section === 'all' || section === 'collection') {
        // ── A FAILING COLLECTION MUST BE SOMEWHERE SOMEBODY LOOKS ───────────
        //
        // `docs/D2-COLLECTION-PLAN.md` §5 states the rule: *"A scheduled job
        // that stops working looks exactly like a node with nothing to report.
        // An export that cannot write its destination must be recorded where
        // somebody sees it."*
        //
        // On the release live pass its only readers were a `console.warn` at
        // boot and the audit trail. **A packaged desktop app has no console**,
        // so the rule was written, obeyed in the code, and reaching nobody —
        // §82's shape in a module hours old, and the same way the trial
        // disclosure was found: by running it rather than by reading it.
        try {
            const { describeExportSchedule } = await import('../compliance/scheduledExport.js');
            const health = await describeExportSchedule();
            // OFF is reported too, not only failure. "No collection configured"
            // and "collection is broken" are different, and from the far end of
            // a share they look identical.
            out.push(`Evidence collection: ${health.state}. ${health.summary}`);
        } catch (e) {
            // Never silent. Not knowing is a third state, and it is not "off".
            out.push(`Evidence collection: UNKNOWN — the schedule could not be read (${e.message}).`);
        }
    }
    if (section === 'all' || section === 'housekeeping' || section === 'learning') {
        const { findings } = await gatherHousekeeping();
        if (findings.length === 0) {
            out.push('Housekeeping: nothing needs attention.');
        } else {
            out.push('Housekeeping:');
            for (const f of findings) out.push(`  [${f.severity}] ${f.title}. ${f.detail}`);
        }
    }
    // ── SECTIONS ADDED FOR SLASH COMMANDS (2026-08-16) ──────────────────
    // Each reports something the machine already knows. They live here, on
    // one tool behind the single governance gate, rather than as eight new
    // tools — and each one states its basis, so "not measured" never reads
    // as "measured zero".
    if (section === 'privacy') {
        const { derivePrivacyPosture } = await import('../trust/privacyPosture.js');
        const {
            CLOUD_API_KEY,
            CLOUD_PROVIDER,
            CLOUD_MODEL,
            VAULT_DIR: V,
            // '../config/index.js' from src/onboarding/ resolves to
            // src/config/index.js, which does not exist. The same slip as the
            // version section below, in the same file, found by the same loop.
        } = await import('../../config/index.js');
        let fleetConfig = {};
        try {
            fleetConfig = JSON.parse(await fs.readFile(path.join(V, 'fleet_config.json'), 'utf8'));
        } catch {
            /* absent config means no pillar overrides; routing egress still stands */
        }
        const { describeInferencePlacement } = await import('../fleet/inferenceEndpoint.js');
        const p = derivePrivacyPosture({
            cloudKeyPresent: Boolean(CLOUD_API_KEY),
            provider: CLOUD_PROVIDER,
            model: CLOUD_MODEL,
            fleetConfig,
            inference: describeInferencePlacement(),
        });
        out.push(p.headline);
        out.push('');
        out.push(p.invariant);
        out.push('');
        for (const d of p.details) out.push(`- ${d}`);
    }

    if (section === 'spend') {
        try {
            const { spendSince } = await import('../economics/meter.js');
            const now = new Date();
            const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
            const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
            const day = await spendSince(startOfDay);
            const month = await spendSince(startOfMonth);
            out.push(`Cloud spend today: $${Number(day.total || 0).toFixed(4)}`);
            out.push(`Cloud spend this month: $${Number(month.total || 0).toFixed(4)}`);
            // Unpriced calls are stated rather than folded into the total. A
            // figure that silently excludes calls it could not price reads as
            // complete when it is not.
            if (month.unpricedCalls) {
                out.push(
                    `${month.unpricedCalls} call(s) this month could not be priced and are NOT in that total.`,
                );
            }
            out.push('Local execution is free and unmetered.');
        } catch (e) {
            out.push(`Cloud spend could not be read: ${e.message}`);
        }
    }

    if (section === 'verification') {
        try {
            const { describeExecutionCapability } = await import('../utils/sandbox.js');
            const cap = await describeExecutionCapability();
            out.push('What CAIRN can run, and what it can check:');
            for (const [lang, v] of Object.entries(cap || {})) {
                // Rendered, not stringified. The first version pushed
                // JSON.stringify(v) and the panel showed a wall of braces —
                // technically the same information, and unreadable, which for
                // a card whose whole job is disclosure is the same as not
                // showing it.
                if (typeof v !== 'object' || v === null) {
                    out.push(`  ${lang}: ${v}`);
                    continue;
                }
                const ready = v.state === 'ready';
                out.push(
                    `  ${lang.padEnd(12)} ${ready ? 'can execute' : 'syntax check only'}` +
                        (v.engine ? ` · ${v.engine}` : '') +
                        (v.image ? ` · ${v.image}` : ''),
                );
                if (v.reason) out.push(`               ${v.reason}`);
            }
            out.push('');
            out.push(
                'Executing and checking are separate capabilities: a missing container image ' +
                    'means CAIRN can still parse that language, but cannot run it. Nothing here ' +
                    'downloads an image on its own.',
            );
        } catch (e) {
            out.push(`Verification capability could not be established: ${e.message}`);
        }
    }

    if (section === 'routing') {
        try {
            const { getRoutingReport } = await import('../fleet/index.js');
            const report = getRoutingReport() || {};
            // Keyed by "capability (source)", each holding an array of models.
            const rows = Object.entries(report).flatMap(([key, models]) =>
                (Array.isArray(models) ? models : []).map((m) => ({ ...m, key })),
            );
            if (!rows.length) {
                out.push(
                    'Nothing measured yet. CAIRN routes on published capability until it has run a model enough times to have evidence of its own, and reports that as a heuristic rather than as a measurement.',
                );
            } else {
                out.push('Measured on this machine:');
                for (const row of rows) {
                    out.push(
                        `  ${row.model} · ${row.key}: ${row.observations} run(s), ${row.verifiedSuccess}` +
                            (row.trusted ? '' : ' — not yet trusted, too few observations'),
                    );
                }
            }
        } catch (e) {
            out.push(`Routing evidence could not be read: ${e.message}`);
        }
    }

    if (section === 'skills') {
        try {
            const { listInducedSkills } = await import('../learning/skillInduction.js');
            const skills = await listInducedSkills();
            if (!skills.length) {
                // The bar working, not a fault — and saying so, because an
                // empty list with no explanation reads as broken.
                out.push(
                    'No skills promoted yet. Work enters the reuse library only when it reached the deterministic assurance grade, which needs sandboxed execution plus a behavioural check against the acceptance criteria. Until then CAIRN learns which model to route to, and does not yet reuse previous work.',
                );
            } else {
                out.push(`${skills.length} proven skill(s):`);
                for (const s of skills) {
                    out.push(`  ${s.name || s.id} — reused ${s.timesReused || 0} time(s)`);
                }
            }
        } catch (e) {
            out.push(`The skill library could not be read: ${e.message}`);
        }
    }

    if (section === 'version') {
        // '../src/version.js' from here resolves to src/src/version.js, which has
        // never existed. Broken since 2.4.0 on 2026-08-21, in the one section
        // whose whole job is to say which build this is, and found on the 2.10.0
        // release live pass by asking a packaged build for it. Line 325 below had
        // the path right the whole time.
        const { VERSION, GIT_SHA, BUILT_AT, BUILT_FROM_DIRTY_TREE } = await import('../version.js');
        out.push(`CAIRN Trust Fabric ${VERSION}`);
        out.push(GIT_SHA ? `Commit: ${GIT_SHA}` : 'No commit was recorded for this build.');
        out.push(`Built: ${BUILT_AT}`);
        if (BUILT_FROM_DIRTY_TREE) {
            out.push('Built from a tree with uncommitted changes, so it cannot be tied to a single commit.');
        }
    }

    // ── WHAT CAIRN IS, AND WHAT IT CAN DO ───────────────────────────────
    // Answered here rather than by a model, because a model asked "what can
    // you do?" answers as ITSELF. Observed on 2026-08-17, from the starter
    // suggestion the greeting has always carried:
    //
    //   "I am CAIRN Trust Fabric, and I am a large language model. I can
    //    communicate, generate text ... I am currently under development ...
    //    I have been granted an OEM license"
    //
    // CAIRN is not a language model — it is the layer that routes to them
    // and governs what they do — and nothing is "under development and
    // learning". Both are wrong, and both are what a MODEL says when asked
    // "what can you do", because it answers as itself.
    //
    // The OEM licence line was, on inspection, CORRECT: this machine holds a
    // valid `oem` licence. That is the more interesting half. The model was
    // reading real context and still produced an answer that misdescribed
    // the product, so the defect is not that it lied about everything — it
    // is that nothing constrained WHICH parts were grounded. A reply that is
    // two-thirds wrong and one-third right, in one voice, is harder to catch
    // than one that is wrong throughout.
    //
    // This is §6 exactly — a phrase CAIRN invites must resolve
    // deterministically — and the invitation became one click away when the
    // starter chips shipped. So it is measured state, not a blurb: the
    // counts below are read from this machine, and the licence line says
    // what the licence file actually says.
    if (section === 'capabilities') {
        const { VERSION } = await import('../version.js');
        out.push(`CAIRN Trust Fabric ${VERSION}.`);
        out.push('');
        out.push(
            'CAIRN is not a language model. It is the layer between you and the models: it routes each request to a local or cloud model, checks the result, and records what it did.',
        );
        out.push('');
        out.push('What I can do for you:');
        out.push('  Answer questions, and look things up on the web.');
        out.push(
            '  Write scripts, check them, and run them in an isolated sandbox before they touch this machine.',
        );
        out.push('  Automate work on this computer, on a schedule or in the background.');
        out.push('  Remember what you have told me and what has worked before.');
        out.push('');

        try {
            const { toolRegistry } = await import('../gateway/toolRegistry.js');
            const all = toolRegistry.getAllTools();
            const n = ['native', 'gateway', 'vault', 'mcp'].reduce(
                (t, k) => t + (Array.isArray(all[k]) ? all[k].length : 0),
                0,
            );
            // Zero means the registry has not been initialised — this can be
            // reached before discovery finishes — and that is NOT the same
            // fact as "this build has no tools". Reporting "0 tools are
            // registered" would be a startup state rendered as a
            // measurement, which is the whole reason this section exists.
            out.push(
                n > 0
                    ? `${n} tools are registered, and every call to one passes the same governance gate.`
                    : 'The tool registry has not finished loading, so the tool count is not available yet. Every call to one still passes the same governance gate.',
            );
        } catch {
            out.push('The registered tool count could not be read.');
        }

        out.push(
            'Anything that changes a file, runs a command or reaches the internet stops and asks you the first time.',
        );

        // The licence is READ, never asserted. The fabrication that prompted
        // this section invented one.
        out.push('');
        out.push(
            config.licenceValid
                ? `Licence: ${config.edition || 'active'}${config.licensee ? `, issued to ${config.licensee}` : ''}` +
                      `${config.licenceTrial ? ` — evaluation, ${config.licenceDaysRemaining ?? '?'} day(s) left` : ''}.`
                : 'Licence: Community. Governance, the decision ledger, sandboxed execution and audit are all included and are never gated.',
        );
        out.push('');
        out.push('Type / to see the commands I answer directly, without a model in the loop.');
    }

    if (section === 'all' || section === 'prerequisites') {
        // ── WHAT THIS MACHINE IS MISSING ────────────────────────────────────
        //
        // Found by installing 2.10.0 on a machine that had never had CAIRN
        // (`docs/USABILITY-PLAN.md` T1). On a box with no model runtime at all,
        // this report said *"Pillars with a model assigned: 0 of 7 … will use
        // the baseline model"* — and there was no baseline model to use — then
        // offered three next steps, none of which was the one thing that had to
        // happen first.
        //
        // What makes that sharp rather than a nicety: **the same report handles
        // a missing Python parser impeccably**, naming what it tried and saying
        // plainly that nothing was checked. The disclosure discipline existed
        // and was simply not applied to the prerequisite without which nothing
        // works.
        //
        // `checkPrerequisites()` already knew — it tests for Ollama and carries
        // an install link. It was reachable only from `/api/setup/hardware`,
        // the setup wizard: on the path a user takes ONCE, and not on the path
        // they take when they ask what is wrong. §82's shape, softened — not a
        // dead control, a control on the wrong path.
        try {
            const { checkPrerequisites } = await import('../hardware/system.js');
            const prereq = await checkPrerequisites();
            // 'MISSING', not 'FAILED'. The first draft of this filtered on
            // FAILED, which `checkPrerequisites` never sets, so it would have
            // found nothing and reported nothing -- a control that runs and
            // establishes zero, which is the exact shape this codebase keeps
            // finding. Caught by reading the values rather than assuming them.
            const missing = Object.values(prereq || {}).filter((p) => p && p.status === 'MISSING');
            if (!missing.length) {
                // Said, not omitted. A section that finds nothing and prints
                // nothing falls through to "there is no such section", which
                // tells an operator their question was wrong when the answer was
                // "nothing is wrong" -- the Empty Register Paradox, on a surface
                // whose whole job is to distinguish those two.
                if (section === 'prerequisites') {
                    out.push('Nothing is missing on this machine that CAIRN checks for.');
                }
            } else {
                out.push('Missing on this machine:');
                for (const m of missing) {
                    // The install command, not just the name. An operator told
                    // something is missing and not told how to get it has been
                    // given a problem rather than an answer.
                    const how = m.command
                        ? ` Install with: ${m.command}`
                        : m.installLink
                          ? ` See ${m.installLink}`
                          : '';
                    out.push(`  ${m.name} — ${m.requirement}${how}`);
                }
            }
        } catch (e) {
            // Not knowing is a third state and it is not "nothing is missing".
            out.push(
                `Missing on this machine: UNKNOWN — the prerequisite check could not run (${e.message}).`,
            );
        }
    }

    if (section === 'all') {
        const steps = await outstandingSteps(config);
        if (steps.length) {
            out.push('Outstanding configuration:');
            for (const s of steps) out.push(`  ${s.title}. ${s.action}`);
        }
    }

    // A section name nobody handles must say so. Returning an empty string
    // would render as a blank reply, which is indistinguishable from a
    // command that ran and found nothing.
    if (out.length === 0) {
        return `There is no "${section}" section. Try: ${SECTIONS.join(', ')}.`;
    }
    return out.join('\n');
}
