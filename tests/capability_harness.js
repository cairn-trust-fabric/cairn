/**
 * tests/capability_harness.js
 * ----------------------------
 * CLI front end for the fleet capability harness. Not a Jest suite — the runner
 * only picks up `*.test.js`, and this is a script you invoke by hand:
 *
 *     node tests/capability_harness.js                    core suite, no writes
 *     node tests/capability_harness.js --rapid            two-task staleness check
 *     node tests/capability_harness.js --model qwen2.5-coder:14b
 *     node tests/capability_harness.js --persist          write to fleet_config.json
 *
 * WHY THIS FILE IS NOW FOUR LINES OF WORK AND NOT A HUNDRED
 *
 * It used to carry its own copy of the evaluation loop, and the copy had drifted
 * badly enough that it was producing different — worse — data than the harness it
 * shadowed:
 *
 *   - Its mock recorded nothing, so tool ARGUMENTS were invisible. There was a
 *     stub `argsPass` block that computed nothing, and `passed` never referenced
 *     it. Every task with an `expectedArgsRegex` scored on the tool name alone.
 *   - Tool identity came from parsing the string "Calling tool: X" out of a
 *     broadcast log line, so a change to that message would have silently zeroed
 *     every tool assertion with no test failing.
 *   - It wrote `fleetConfig[model].benchmarks = stats` — a wholesale REPLACE,
 *     against the harness's own rule 2, so running the CLI destroyed whatever the
 *     UI-triggered run had recorded.
 *   - It built the vault path by hand as `process.cwd() + '/vault'`, which is the
 *     ADR-0012 defect: correct in a dev checkout, wrong in the packaged app.
 *   - And it wrote unconditionally, so a benchmark mutated the fleet it measured.
 *
 * None of that was a bug anyone introduced. It is what a second implementation
 * becomes. The fix is not to repair it — it is to not have one.
 */

import { toolRegistry } from '../src/gateway/toolRegistry.js';
import { refreshModels } from '../src/fleet/index.js';
import { runFleetHarness } from '../src/fleet/harness.js';

function parseArgs(argv) {
    const opts = { rapid: false, persist: false, onlyModels: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--rapid') opts.rapid = true;
        else if (a === '--full') opts.rapid = false;
        // Writing is opt-in. A benchmark that changes the thing it measures is a
        // surprise the CLI should not spring on anyone reaching for a quick check.
        else if (a === '--persist') opts.persist = true;
        else if (a === '--model') opts.onlyModels = [...(opts.onlyModels || []), argv[++i]];
        else if (a.startsWith('--model=')) opts.onlyModels = [...(opts.onlyModels || []), a.slice(8)];
        else if (a === '--help' || a === '-h') opts.help = true;
        else {
            console.error(`Unknown argument: ${a}`);
            opts.help = true;
        }
    }
    return opts;
}

const USAGE = `
Fleet capability harness

  node tests/capability_harness.js [options]

  --rapid           two-task staleness check instead of the full core suite
  --full            the core suite (default)
  --model <tag>     restrict to one model; repeatable
  --persist         write results to the vault fleet config (default: do not)
  -h, --help        this message

Results are printed either way. Without --persist nothing on disk changes.
`;

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(USAGE);
        process.exit(0);
    }

    console.log('Loading tools and models...');
    await toolRegistry.discover();
    await refreshModels();

    // Progress goes to stdout. `runFleetHarness` speaks in broadcast messages
    // because the UI path needs them; the CLI just prints the ones with text.
    const broadcastMsg = (msg) => {
        if (msg?.type === 'log' && msg.message) console.log(msg.message);
        else if (msg?.type === 'status' && msg.message) console.log(`  ${msg.message}`);
    };

    const summary = await runFleetHarness(broadcastMsg, null, {
        rapid: opts.rapid,
        persist: opts.persist,
        onlyModels: opts.onlyModels,
    });

    console.log('\n===========================================');
    console.log('EVALUATION SUMMARY');
    console.log('===========================================');
    for (const [model, b] of Object.entries(summary)) {
        const pct = b.total > 0 ? ((b.passed / b.total) * 100).toFixed(1) : 'n/a';
        console.log(`Model: ${model}`);
        console.log(`  Speed:   ${b.tps ? b.tps.toFixed(1) : '0'} t/s`);
        console.log(`  Overall: ${b.passed}/${b.total} (${pct}%) — ${b.suite} suite`);
        for (const [domain, ds] of Object.entries(b.scores || {})) {
            console.log(`    ${domain}: ${ds.passed}/${ds.total}`);
        }
        // Surfaced, not hidden. A task excluded from the denominator makes the
        // percentage look better, so the reason has to travel with the number.
        const ungradable = b.suites?.[b.suite]?.ungradable || [];
        for (const u of ungradable) {
            console.log(`    UNGRADABLE ${u.id}: ${u.reason}`);
        }
    }

    if (!opts.persist) {
        console.log('\nNothing was written. Re-run with --persist to record these results.');
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
