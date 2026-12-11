/**
 * tests/unattended_execution_off_by_default.test.js
 *
 * docs/CLAIMS.md: "Unattended execution is off by default" -- Works.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 * The row was one of nine `Works` rows citing no test
 * (scripts/enforcement/claims-evidence.baseline.json). Two test files mention
 * CAIRN_ENABLE_AUTONOMOUS_SCRIPTS, and both only in comments. Nothing ran the
 * default.
 *
 * ── WHAT "UNATTENDED" COVERS ───────────────────────────────────────────────
 * The row cited one mechanism, CAIRN_ENABLE_AUTONOMOUS_SCRIPTS, which gated a
 * five-minute cron in src/hardware/system.js. Writing this file found that
 * NOTHING CALLED IT -- in src/, the entry scripts, or the shipped 2.10.7
 * app.asar -- so setting the flag did nothing. That cron, the Downloads sensor
 * beside it and a clipboard monitor were removed on 2026-09-21.
 *
 * The unattended path that runs is the scheduler: `tools/scheduler.js` fires
 * `run_saved_script` with NO broadcast channel. run_saved_script gates itself,
 * and with no channel to ask on, requestApproval() denies immediately.
 *
 * Every refusal below has a POSITIVE CONTROL beside it: the same thing, once
 * approved, demonstrably runs. Without that, a missing script, a static-scan
 * block or a broken import would all look exactly like the gate working.
 */

import fs from 'fs/promises';
import path from 'path';

// ── The removed entry points stay removed ───────────────────────────────

describe('the removed proactive entry points stay removed', () => {
    /**
     * Found writing this file, 2026-09-21. src/hardware/system.js exports three
     * "proactive" entry points and NOTHING calls any of them -- not in src/, not
     * in the entry scripts, and not in the shipped 2.10.7 app.asar, which was
     * scanned directly (204 files read, all three definitions found, zero calls).
     *
     *   startProactiveAgency()   the C-4 autonomous cron. The register cites its
     *                            flag as the mechanism for this claim. The flag
     *                            gates a function nothing runs, so setting it to
     *                            "true" does nothing.
     *   setupAutonomousSensors() watches Downloads and, on any new file, sends the
     *                            agent a prompt BUILT FROM THE FILE'S PATH that
     *                            invites execute_command. A download's name is
     *                            chosen by whoever serves it. Dormant, and one
     *                            import away from being an unattended prompt
     *                            injection with no user in the loop.
     *   startContextMonitors()   polls the active window and the clipboard every
     *                            two seconds.
     *
     * All three were REMOVED on 2026-09-21. If any name reappears in code, this
     * fails ON PURPOSE: the claim, the register row and the Downloads sensor's
     * design all need revisiting before anything like them is wired in.
     */
    const ENTRY_DIRS = ['src', 'tools', 'bin', 'config'];
    const ENTRY_FILES = ['bootstrap.js', 'bootstrap-service.js'];
    const FNS = ['startProactiveAgency', 'setupAutonomousSensors', 'startContextMonitors'];

    async function walk(dir, out = []) {
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            return out;
        }
        for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) await walk(p, out);
            else if (/\.(m?js|cjs)$/.test(e.name)) out.push(p);
        }
        return out;
    }

    // Looks for the NAME anywhere, not for `name(`.
    // The first version matched call syntax, and a mutation that wired the sensor
    // in through `import { setupAutonomousSensors as s }` then called `s()` passed
    // it untouched. Wiring any of these in from another module has to import the
    // name, aliased or not, so the name appearing at all is the thing to catch.
    test('no code anywhere so much as names them', async () => {
        const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
        const files = [];
        for (const d of ENTRY_DIRS) await walk(path.join(root, d), files);
        for (const f of ENTRY_FILES) files.push(path.join(root, f));

        let read = 0;
        const calls = [];
        for (const f of files) {
            let src;
            try {
                src = await fs.readFile(f, 'utf8');
            } catch {
                continue;
            }
            read++;
            for (const line of src.split('\n')) {
                const t = line.trim();
                if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
                for (const fn of FNS) {
                    if (!line.includes(fn)) continue;
                    calls.push(`${path.relative(root, f)}: ${t}`);
                }
            }
        }
        // A scan that read nothing would also find no calls. Prove it looked.
        expect(read).toBeGreaterThan(50);
        expect(calls).toEqual([]);
    });
});

// ── Path 2: a scheduled task firing ───────────────────────────────────────────

describe('path 2: a scheduled task firing run_saved_script with no channel', () => {
    const MARKER = 'UNATTENDED_EXECUTION_MARKER_7f3a';
    const SCRIPT = 'unattended_probe.js';
    let executeTool;
    let addApprovedCommand;

    beforeAll(async () => {
        const vault = process.env.CAIRN_VAULT_DIR;
        await fs.mkdir(path.join(vault, 'scripts'), { recursive: true });
        // Prints and does nothing else, so a static-scan block cannot be the
        // reason it did not run. The positive control below proves that.
        await fs.writeFile(path.join(vault, 'scripts', SCRIPT), `console.log('${MARKER}');\n`);
        ({ executeTool, addApprovedCommand } = await import('../tools/executor.js'));
    });

    /** Exactly the call tools/scheduler.js makes when a cron fires. */
    const fireLikeTheScheduler = () => executeTool('run_saved_script', { scriptName: SCRIPT }, [], null);

    test('on a fresh install the script is REFUSED, and does not run', async () => {
        const out = String(await fireLikeTheScheduler());
        expect(out).toMatch(/SECURITY BLOCK/);
        expect(out).not.toContain(MARKER);
    });

    test('the refusal is recorded, with the reason, rather than silent', async () => {
        await fireLikeTheScheduler();
        // logAudit is fire-and-forget. Reading the file straight after the call
        // passed only because the write happened to land first -- a timing
        // dependency, and a candidate for exactly the one-in-eight flake seen on
        // 2026-09-21. Drain, then read.
        const { _drainPendingWrites } = await import('../src/utils/audit.js');
        await _drainPendingWrites();
        const audit = await fs.readFile(path.join(process.env.CAIRN_VAULT_DIR, 'audit.jsonl'), 'utf8');
        const denies = audit
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
            .filter(
                (r) =>
                    JSON.stringify(r).includes('GOVERNANCE_DENY') && JSON.stringify(r).includes('no_channel'),
            );
        expect(denies.length).toBeGreaterThan(0);
    });

    test('POSITIVE CONTROL: once explicitly approved, the same call DOES run', async () => {
        // The only thing that changes is an explicit approval of this exact
        // command -- which is what "off by default" means: on by decision.
        await addApprovedCommand(SCRIPT);
        const out = String(await fireLikeTheScheduler());
        expect(out).toContain(MARKER);
    }, 30000);
});
