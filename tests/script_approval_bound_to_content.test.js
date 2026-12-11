/**
 * tests/script_approval_bound_to_content.test.js
 *
 * docs/CLAIMS.md: "Unattended scripts run only if registered and unmodified".
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * Found false 2026-09-21. The row cited the SHA-256 manifest in
 * src/security/scriptIntegrity.js, checked only by a cron that nothing called.
 * The unattended paths that run -- a schedule firing run_saved_script, and a
 * daemon -- approved a script by its NAME. Approved once, a script could be
 * edited and would keep running on its timer with no one asked again.
 *
 * Now an approval is pinned to the SHA-256 of the content approved, and a
 * script that no longer matches is asked about again -- which, with nobody to
 * ask, is a refusal.
 *
 * Every run here goes through executeTool() exactly as tools/scheduler.js calls
 * it: `executeTool('run_saved_script', { scriptName }, [], null)`. Scripts print
 * a marker, so "it ran" and "it did not" are read from the output, and each
 * refusal has a run beside it proving the same script can run.
 */

import fs from 'fs/promises';
import path from 'path';

const { executeTool, addApprovedCommand, checkScriptApproval } = await import('../tools/executor.js');
const { resolveApproval } = await import('../src/api/approvals.js');
const { _drainPendingWrites } = await import('../src/utils/audit.js');

const VAULT = process.env.CAIRN_VAULT_DIR;
const SCRIPTS = path.join(VAULT, 'scripts');

async function writeScript(name, marker) {
    await fs.mkdir(SCRIPTS, { recursive: true });
    await fs.writeFile(path.join(SCRIPTS, name), `console.log('${marker}');\n`);
}

/** The exact call a schedule makes when it fires: no channel, nobody to ask. */
const fireLikeTheScheduler = async (name) =>
    String(await executeTool('run_saved_script', { scriptName: name }, [], null));

/** An operator at the keyboard, answering the approval prompt. */
const runWithOperator = async (name, answer) =>
    String(
        await executeTool('run_saved_script', { scriptName: name }, [], (m) => {
            if (m.type === 'approval_required') setImmediate(() => resolveApproval(m.requestId, answer));
        }),
    );

async function audit() {
    await _drainPendingWrites();
    return fs.readFile(path.join(VAULT, 'audit.jsonl'), 'utf8').catch(() => '');
}

beforeEach(() => {
    delete global.wss;
});

describe('an approval covers the content that was approved, and nothing else', () => {
    test('approved-always, then run on a schedule: POSITIVE CONTROL, it runs', async () => {
        await writeScript('monitor_a.js', 'ORIGINAL_A');
        expect(await runWithOperator('monitor_a.js', 'approve_always')).toContain('ORIGINAL_A');
        expect(await fireLikeTheScheduler('monitor_a.js')).toContain('ORIGINAL_A');
    });

    test('THE DEFECT: edited after approval, the schedule refuses it -- neither version runs', async () => {
        await writeScript('monitor_b.js', 'ORIGINAL_B');
        expect(await runWithOperator('monitor_b.js', 'approve_always')).toContain('ORIGINAL_B');

        await writeScript('monitor_b.js', 'EDITED_B');
        const out = await fireLikeTheScheduler('monitor_b.js');
        expect(out).toMatch(/has changed since it was approved/);
        expect(out).not.toContain('EDITED_B');
        expect(out).not.toContain('ORIGINAL_B');

        expect(await audit()).toMatch(/SCRIPT_CHANGED_SINCE_APPROVAL[^\n]*monitor_b\.js/);
    });

    test('the operator can approve the change, and the schedule then runs the new content', async () => {
        await writeScript('monitor_c.js', 'ORIGINAL_C');
        await runWithOperator('monitor_c.js', 'approve_always');
        await writeScript('monitor_c.js', 'EDITED_C');

        expect(await fireLikeTheScheduler('monitor_c.js')).toMatch(/has changed since it was approved/);
        expect(await runWithOperator('monitor_c.js', 'approve_always')).toContain('EDITED_C');
        expect(await fireLikeTheScheduler('monitor_c.js')).toContain('EDITED_C');
    });

    test('approving a change ONCE runs it once, and does not re-pin it for the schedule', async () => {
        await writeScript('monitor_d.js', 'ORIGINAL_D');
        await runWithOperator('monitor_d.js', 'approve_always');
        await writeScript('monitor_d.js', 'EDITED_D');

        expect(await runWithOperator('monitor_d.js', 'approve')).toContain('EDITED_D');
        expect(await fireLikeTheScheduler('monitor_d.js')).toMatch(/has changed since it was approved/);
    });

    test('changing it back to exactly what was approved is approved again', async () => {
        await writeScript('monitor_e.js', 'ORIGINAL_E');
        await runWithOperator('monitor_e.js', 'approve_always');
        await writeScript('monitor_e.js', 'EDITED_E');
        expect(await fireLikeTheScheduler('monitor_e.js')).toMatch(/has changed/);
        await writeScript('monitor_e.js', 'ORIGINAL_E');
        expect(await fireLikeTheScheduler('monitor_e.js')).toContain('ORIGINAL_E');
    });
});

describe('approvals made before pins existed (2.10.7 and earlier)', () => {
    test('the first run pins what is there, says so, and runs; an edit after that is refused', async () => {
        await writeScript('legacy_monitor.js', 'LEGACY_ORIGINAL');
        // An approval as 2.10.7 recorded it: the name, and nothing about content.
        await addApprovedCommand('legacy_monitor.js');

        expect(await fireLikeTheScheduler('legacy_monitor.js')).toContain('LEGACY_ORIGINAL');
        expect(await audit()).toMatch(/SCRIPT_APPROVAL_PINNED[^\n]*legacy_monitor\.js/);

        await writeScript('legacy_monitor.js', 'LEGACY_EDITED');
        expect(await fireLikeTheScheduler('legacy_monitor.js')).toMatch(/has changed since it was approved/);
    });

    test('a script nobody approved is refused, and is not pinned by being run', async () => {
        await writeScript('never_approved.js', 'NEVER');
        expect(await fireLikeTheScheduler('never_approved.js')).toMatch(/SECURITY BLOCK/);
        expect((await checkScriptApproval('never_approved.js', "console.log('NEVER');\n")).approved).toBe(
            false,
        );
    });
});

describe('daemons are bound the same way', () => {
    test('an approved daemon edited afterwards does not start', async () => {
        await writeScript('watcher_daemon.js', 'DAEMON_ORIGINAL');
        await addApprovedCommand('watcher_daemon.js');
        // Pin the original, as the first run after upgrade would.
        expect(
            (await checkScriptApproval('watcher_daemon.js', "console.log('DAEMON_ORIGINAL');\n")).approved,
        ).toBe(true);

        await writeScript('watcher_daemon.js', 'DAEMON_EDITED');
        const out = String(
            await executeTool('run_daemon_script', { scriptName: 'watcher_daemon.js' }, [], null),
        );
        expect(out).toMatch(/daemon 'watcher_daemon\.js' has changed since it was approved/);
        expect(out).toMatch(/did not start/);
    });
});
