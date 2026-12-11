/**
 * tests/scheduled_export.test.js
 * -------------------------------
 * v3 D2 T1 + T2. Evidence leaves the node on its own, to a directory.
 *
 * ── WHAT THESE TESTS ARE SHAPED AROUND ──────────────────────────────────────
 *
 * Not "does it copy a folder". The failures that matter to an organisation
 * relying on collection are the ones where nothing appears to be wrong:
 *
 *   **a schedule that has silently stopped.** From the far end — a share with no
 *   new bundles in it — a broken export and a quiet machine are the same thing.
 *   That is D1's second honesty rule with a new subject, and it is the failure
 *   this whole item exists to prevent, so it is asserted rather than intended.
 *
 *   **a delivery failure that costs the node its evidence.** The local bundle is
 *   the evidence; the copy on the share is a convenience. An unreachable share
 *   must cost the estate a copy and never cost the node its record.
 *
 *   **two export paths that drift.** The manual route and the schedule must
 *   produce the same artefact, licensed the same way. `#processIntentInner` and
 *   `#processIntentLocalFirstInner` have disagreed five times in this codebase;
 *   a second export path written by hand would be the sixth.
 *
 *   **a destination that quietly becomes a transport.** A URL in that field is
 *   somebody asking for the push client D2 §3 declined to build.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `sched-export-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const {
    EXPORT_CONFIG_STATE,
    isPlausibleDestination,
    readExportConfig,
    readExportState,
    shouldExportNow,
    deliverBundle,
    destinationNameFor,
    runScheduledExport,
    describeExportSchedule,
} = await import('../src/compliance/scheduledExport.js');

const { nameNode } = await import('../src/trust/nodeIdentity.js');

const CONFIG = path.join(SUITE_VAULT, 'evidenceExport.json');
const STATE = path.join(SUITE_VAULT, 'evidence_export_state.json');

const writeConfig = (o) => fs.writeFile(CONFIG, JSON.stringify(o, null, 2), 'utf8');
const clear = async () => {
    await fs.rm(CONFIG, { force: true });
    await fs.rm(STATE, { force: true });
};

/** A stand-in for a real export: it makes a directory with a file in it. */
async function fakeExport({ label = 'bundle' } = {}) {
    const dir = path.join(SUITE_VAULT, 'compliance', `${label}-${randomUUID().slice(0, 8)}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ bundleVersion: 1 }), 'utf8');
    return { dir };
}

beforeEach(clear);

describe('a destination is a directory, and never a transport', () => {
    test('paths are accepted, schemes are not', () => {
        for (const ok of ['D:\\evidence', '\\\\fileserver\\cairn', '/mnt/share', './out']) {
            expect(isPlausibleDestination(ok)).toBe(true);
        }
        // Each of these is somebody asking for the push client D2 §3 declined to
        // build. Accepting one silently — and then writing a directory called
        // `https:` — would be worse than refusing it.
        for (const bad of [
            's3://bucket/evidence',
            'https://collector.example',
            'ssh://host/path',
            '',
            null,
        ]) {
            expect(isPlausibleDestination(bad)).toBe(false);
        }
    });

    test('a scheme in the config makes the whole config UNREADABLE, not a default', async () => {
        await writeConfig({ enabled: true, destination: 'https://collector.example' });
        const config = await readExportConfig();

        expect(config.state).toBe(EXPORT_CONFIG_STATE.UNREADABLE);
        expect(config.reason).toMatch(/deliberately not built/i);
        // And nothing is scheduled against a destination nobody can honour.
        expect((await shouldExportNow()).due).toBe(false);
    });
});

describe('absent configuration is a state, not an error', () => {
    test('no file: NOT_CONFIGURED, and the export stays local', async () => {
        const config = await readExportConfig();
        expect(config.state).toBe(EXPORT_CONFIG_STATE.NOT_CONFIGURED);
        expect(config.destination).toBeNull();
        expect(config.reason).toMatch(/not an error/i);
    });

    test('a damaged file is left in place and nothing is scheduled', async () => {
        const damaged = '{ this was never JSON';
        await fs.writeFile(CONFIG, damaged, 'utf8');

        const config = await readExportConfig();
        expect(config.state).toBe(EXPORT_CONFIG_STATE.UNREADABLE);
        // `vaultOwner` rule 3, fifth subject: the damaged record is the only
        // evidence of what happened to it.
        expect(await fs.readFile(CONFIG, 'utf8')).toBe(damaged);
        expect((await shouldExportNow()).due).toBe(false);
    });

    test('present but disabled is not due', async () => {
        await writeConfig({ enabled: false, destination: 'D:\\evidence' });
        expect((await shouldExportNow()).due).toBe(false);
    });
});

describe('due-ness comes from a timestamp in the vault, not from a cron', () => {
    test('never exported: due', async () => {
        await writeConfig({ enabled: true, everyDays: 7, destination: path.join(SUITE_VAULT, 'share') });
        const v = await shouldExportNow();
        expect(v.due).toBe(true);
        expect(v.reason).toMatch(/no scheduled export has been recorded/i);
    });

    test('a machine that was off for a fortnight exports when it next runs', async () => {
        // The property an in-process cron does not have: it fires only while the
        // process is running, so a desktop that is off at 02:00 would simply
        // never export and nothing would say so.
        await writeConfig({ enabled: true, everyDays: 7, destination: path.join(SUITE_VAULT, 'share') });
        const long = new Date(Date.now() - 14 * 86_400_000).toISOString();
        await fs.writeFile(STATE, JSON.stringify({ lastExportAt: long }), 'utf8');

        expect((await shouldExportNow()).due).toBe(true);
    });

    test('exported yesterday on a weekly schedule: not due', async () => {
        await writeConfig({ enabled: true, everyDays: 7, destination: path.join(SUITE_VAULT, 'share') });
        const y = new Date(Date.now() - 86_400_000).toISOString();
        await fs.writeFile(STATE, JSON.stringify({ lastExportAt: y }), 'utf8');

        expect((await shouldExportNow()).due).toBe(false);
    });

    test('an unreadable timestamp is DUE, because the asymmetry decides it', async () => {
        // Exporting twice costs a duplicate bundle, and the aggregator
        // deduplicates on record id, so the cost is nothing. Never exporting
        // costs the estate its evidence.
        await writeConfig({ enabled: true, everyDays: 7, destination: path.join(SUITE_VAULT, 'share') });
        await fs.writeFile(STATE, JSON.stringify({ lastExportAt: 'not a date' }), 'utf8');

        expect((await shouldExportNow()).due).toBe(true);
    });
});

describe('delivery', () => {
    test('a bundle is copied whole, under a name that says which node', async () => {
        await nameNode('edge-01');
        const share = path.join(SUITE_VAULT, 'share-a');
        const { dir } = await fakeExport();

        const r = await deliverBundle(dir, share);
        expect(r.delivered).toBe(true);
        expect(path.basename(r.path)).toMatch(/^edge-01--/);
        expect(JSON.parse(await fs.readFile(path.join(r.path, 'manifest.json'), 'utf8')).bundleVersion).toBe(
            1,
        );
    });

    test('THE PROPERTY: an unreachable destination never costs the node its evidence', async () => {
        const { dir } = await fakeExport();
        // A file where a directory must go: the closest reproducible stand-in
        // for a share that is offline.
        const blocked = path.join(SUITE_VAULT, 'not-a-directory');
        await fs.writeFile(blocked, 'this is a file', 'utf8');

        const r = await deliverBundle(dir, blocked);
        expect(r.delivered).toBe(false);
        expect(r.reason).toMatch(/local copy in the vault is intact/i);
        // The evidence is still here. Delivery is a convenience; this is the record.
        expect(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')).toBeTruthy();
    });

    test('an unnamed node still delivers, under a name derived from its fingerprint', async () => {
        await fs.rm(path.join(SUITE_VAULT, 'node.json'), { force: true });
        const name = await destinationNameFor('/tmp/evidence-x');
        // Not `unnamed-node`: the fingerprint is derived and available even when
        // nobody has named the machine, so a shared drive stays navigable.
        expect(name).toMatch(/^node-[0-9a-f]{12}--/);
    });
});

describe('a scheduled run, end to end', () => {
    const share = () => path.join(SUITE_VAULT, `share-${randomUUID().slice(0, 6)}`);

    test('it runs, delivers, and records when it did', async () => {
        await nameNode('edge-01');
        const dest = share();
        await writeConfig({ enabled: true, everyDays: 7, destination: dest });

        const out = await runScheduledExport({ performExport: fakeExport });
        expect(out.ran).toBe(true);
        expect(out.delivered).toBe(true);
        expect((await readExportState()).lastExportAt).toBeTruthy();
        expect((await fs.readdir(dest)).length).toBe(1);

        // And is then not due, so a restart loop cannot fill a share.
        expect((await shouldExportNow()).due).toBe(false);
    });

    test('a failed delivery still records the export, and names the failure', async () => {
        const blocked = path.join(SUITE_VAULT, `blocked-${randomUUID().slice(0, 6)}`);
        await fs.writeFile(blocked, 'file', 'utf8');
        await writeConfig({ enabled: true, everyDays: 7, destination: blocked });

        const logged = [];
        const out = await runScheduledExport({ performExport: fakeExport, log: async (f) => logged.push(f) });

        expect(out.ran).toBe(true);
        expect(out.delivered).toBe(false);
        // The export RAN. Retrying it because a share was offline would rebuild
        // an identical bundle and change nothing.
        const state = await readExportState();
        expect(state.lastExportAt).toBeTruthy();
        expect(state.lastFailure.stage).toBe('delivery');
        // Written where somebody sees it, not only into a state file.
        expect(logged).toHaveLength(1);
    });

    test('an export that throws is recorded as a failure and does not claim to have run', async () => {
        await writeConfig({ enabled: true, everyDays: 7, destination: share() });
        const out = await runScheduledExport({
            performExport: async () => {
                throw new Error('licence does not permit audit.export');
            },
        });

        expect(out.ran).toBe(false);
        expect(out.failed).toBe(true);
        const state = await readExportState();
        expect(state.lastFailure.stage).toBe('export');
        // NOT stamped as exported. A timestamp here would make the next run not
        // due, and a permanently broken export would go quiet.
        expect(state.lastExportAt).toBeNull();
    });
});

describe('a collection that has stopped is not a node with nothing to report', () => {
    test('OFF, ON and FAILING are three different answers', async () => {
        // From the far end — a share with no new bundles — a broken export and a
        // machine nobody configured look identical. This is where they stop.
        expect((await describeExportSchedule()).state).toBe('OFF');

        const blocked = path.join(SUITE_VAULT, `blocked-${randomUUID().slice(0, 6)}`);
        await fs.writeFile(blocked, 'file', 'utf8');
        await writeConfig({ enabled: true, everyDays: 7, destination: blocked });
        await runScheduledExport({ performExport: fakeExport });

        const failing = await describeExportSchedule();
        expect(failing.state).toBe('FAILING');
        expect(failing.healthy).toBe(false);
        expect(failing.summary).toMatch(/nothing to report/i);

        await clear();
        const dest = path.join(SUITE_VAULT, `share-${randomUUID().slice(0, 6)}`);
        await writeConfig({ enabled: true, everyDays: 7, destination: dest });
        await runScheduledExport({ performExport: fakeExport });

        const on = await describeExportSchedule();
        expect(on.state).toBe('ON');
        expect(on.healthy).toBe(true);
    });

    test('OFF says what being off costs, rather than reading as fine', async () => {
        const off = await describeExportSchedule();
        // "Healthy" here means nothing is broken, not that the estate can see
        // this node. The summary has to say the second part.
        expect(off.healthy).toBe(true);
        expect(off.summary).toMatch(/no other machine can see this node/i);
    });
});

describe('a failing collection reaches somebody who is looking', () => {
    // ── FOUND ON THE RELEASE LIVE PASS, 2026-09-05 ──────────────────────────
    //
    // `docs/D2-COLLECTION-PLAN.md` §5 says an export that cannot write its
    // destination "must be recorded where somebody sees it". It was: an audit
    // event, and a `console.warn` at boot.
    //
    // **A packaged desktop application has no console.** So the rule was
    // written, obeyed in the code, and reaching nobody — §82's shape in a module
    // hours old, and exactly how the trial disclosure was found: by running the
    // product rather than by reading it. The status report is the surface an
    // operator actually asks.

    test('THE PROPERTY: the state is reported, whatever it is', async () => {
        const { buildStatusReport } = await import('../src/onboarding/statusReport.js');

        // Nothing configured. Reported, not omitted — "no collection" and
        // "collection is broken" look identical from the far end of a share.
        expect(await buildStatusReport('collection')).toMatch(/Evidence collection: OFF/);

        const blocked = path.join(SUITE_VAULT, `seen-${randomUUID().slice(0, 6)}`);
        await fs.writeFile(blocked, 'file', 'utf8');
        await writeConfig({ enabled: true, everyDays: 7, destination: blocked });
        await runScheduledExport({ performExport: fakeExport });

        const failing = await buildStatusReport('collection');
        expect(failing).toMatch(/Evidence collection: FAILING/);
        // The reason, not just the state: an operator told only "failing" has to
        // go looking for a log they cannot reach.
        expect(failing).toMatch(/Could not write the evidence bundle/);
    });

    test('THE FENCE: the section is on the allow-list, or it is unreachable', async () => {
        // `TRUST_SECTIONS` is explicit rather than derived, deliberately — the
        // route's own comment says a section added later "should have to be
        // considered here rather than inherited by default". The cost of that
        // choice is a reader that exists and cannot be asked for, which is what
        // this catches.
        const src = await fs.readFile('src/api/server.js', 'utf8');
        const list = src.match(/const TRUST_SECTIONS = new Set\(\[[\s\S]*?\]\)/)?.[0];
        expect(list).toBeTruthy();
        expect(list).toMatch(/'collection'/);
    });
});

describe('the seal comes from the key the product is pointed at', () => {
    // ── FOUND BY RUNNING IT, 2026-09-05 ─────────────────────────────────────
    //
    // `exportRun.js` computed the issuer key path itself — `ROOT_DIR` plus a
    // filename — which was a second copy of a decision `licenseManager` already
    // owns, and it ignored `__setIssuerKeyPathsForTests`. Two consequences, and
    // the second is the serious one:
    //
    //   a suite that redirects the keypair produced UNSIGNED bundles while
    //   appearing to test signing;
    //
    //   and on a machine that HAS a real `ISSUER-PRIVATE-KEY.pem` at the repo
    //   root — this one does — a redirected run would have sealed evidence with
    //   **the operator's real issuer key**. That is the class of incident the
    //   override machinery was built for, after 75 stray backup directories and
    //   a batch of licences that no longer verified.
    //
    // A green suite could not see either. The end-to-end run could.

    test('THE FENCE: exportRun does not construct the key path itself', async () => {
        const src = (await fs.readFile('src/compliance/exportRun.js', 'utf8')).replace(
            /\/\*[\s\S]*?\*\//g,
            '',
        );
        expect(src).toContain('issuerPrivateKeyPath()');
        // The two halves of the old path, so this fails however it is rebuilt.
        expect(src).not.toMatch(/ROOT_DIR/);
        expect(src).not.toMatch(/ISSUER-PRIVATE-KEY/);
    });

    test('and the path it asks for follows the test override', async () => {
        const lm = await import('../src/licensing/licenseManager.js');
        const elsewhere = path.join(SUITE_VAULT, 'issuer-elsewhere');
        try {
            lm.__setIssuerKeyPathsForTests(elsewhere);
            expect(lm.issuerPrivateKeyPath().startsWith(elsewhere)).toBe(true);
        } finally {
            lm.__setIssuerKeyPathsForTests(null);
        }
        // And without an override it is the repo root, which is where a real
        // install keeps it.
        expect(lm.issuerPrivateKeyPath()).toMatch(/ISSUER-PRIVATE-KEY\.pem$/);
    });
});

describe('one export path, not two', () => {
    test('THE FENCE: nothing outside exportRun.js calls exportEvidenceBundle', async () => {
        // The structural form of "the bundle an auditor checks and the bundle
        // the estate collects are the same artefact". A second call site is how
        // the licence gate, the signing key or the audit record would end up
        // applying to one path and not the other.
        const { readdir, readFile } = await import('fs/promises');
        const roots = ['src'];
        const callers = [];

        async function walk(dir) {
            for (const e of await readdir(dir, { withFileTypes: true })) {
                const full = path.join(dir, e.name);
                if (e.isDirectory()) await walk(full);
                else if (e.name.endsWith('.js')) {
                    const src = (await readFile(full, 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
                    if (/\bexportEvidenceBundle\s*\(/.test(src)) callers.push(full.replace(/\\/g, '/'));
                }
            }
        }
        for (const r of roots) await walk(r);

        // Its definition, and the one function permitted to call it.
        expect(callers.sort()).toEqual(['src/compliance/evidenceBundle.js', 'src/compliance/exportRun.js']);
    });
});
