/**
 * jest.config.mjs
 * ----------------
 * Part of WS-10 (hermetic test/CI).
 *
 * The project is ESM ("type": "module") and the suites use native `import`, so
 * Jest must run with --experimental-vm-modules (already in the npm test script)
 * and with transforms disabled — there is no Babel step in this project and
 * adding one would only introduce a build stage between the source and what is
 * actually tested.
 *
 * `testRunner` is pinned explicitly: Jest 30's internal resolution of
 * jest-circus/runner failed on this tree, while `require.resolve` on the exact
 * same specifier succeeded. Naming the entry point removes the ambiguity rather
 * than leaving a resolution quirk to resurface in CI.
 *
 * COVERAGE POLICY
 * The global floor is deliberately modest — most of this codebase is not yet
 * under test, and setting an aspirational number that CI cannot meet would just
 * train everyone to ignore a red build.
 *
 * The security and governance modules are held to a much higher bar, because a
 * coverage gap there is not a missing test, it is an unverified control: the
 * ledger, the governance gate, the static scanner and the script-integrity gate
 * are the mechanisms the C-1..C-4 fixes actually rest on.
 */

// ── MUST BE RUN WITH --experimental-vm-modules ───────────────────────────────
// `npx jest --config jest.config.mjs` FAILS with "Cannot use import statement
// outside a module". That is not a config error: Jest can only load native ESM
// when Node is started with --experimental-vm-modules, and `npx jest` spawns a
// bare node without it. The flag lives in package.json's scripts, so:
//
//     npm test                 ✅  (all suites)
//     npm run test:coverage    ✅  (with thresholds)
//     npx jest                 ❌  (no ESM support — will fail every suite)
//
// This guard turns the confusing SyntaxError into a message that says what to do.
if (
    !process.execArgv.some((a) => a.includes('experimental-vm-modules')) &&
    !String(process.env.NODE_OPTIONS || '').includes('experimental-vm-modules')
) {
    throw new Error(
        "\n\nCAIRN test suites are native ESM and require Node's VM modules flag.\n" +
            'Run "npm test" (or "npm run test:coverage") instead of "npx jest".\n' +
            'To invoke Jest directly:  node --experimental-vm-modules node_modules/jest/bin/jest.js --config jest.config.mjs\n',
    );
}

export default {
    testEnvironment: 'node',

    // No transform: run the ESM sources exactly as they ship. Adding Babel would
    // insert a build step between the source and what is actually tested.
    transform: {},

    testMatch: ['**/tests/**/*.test.js'],

    // ── NO SUITE TOUCHES THE REAL VAULT ──────────────────────────────────────
    // `setupFiles` runs before the test framework and before the test file's own
    // imports, which is the only window in which CAIRN_VAULT_DIR can still be set:
    // `VAULT_DIR` is resolved when config/index.js loads.
    //
    // Seventeen suites were writing to the operator's live vault on every run —
    // tunables.json from sixteen (config/index.js writes it at import), memory.db
    // from five (which now holds model_outcomes, the table Tier 2 routing reads),
    // and audit.jsonl from five. Fixing them one at a time is what was done for
    // speech_accessibility, for licensing, and for the stray test contracts, and it
    // did not stop the next instance, because a new suite is unredirected by
    // default. This makes isolation the default instead.
    //
    // tests/vault_isolation.test.js asserts the property rather than this config,
    // so removing the line here fails the build.
    // The two files are `.mjs`, so testMatch's `*.test.js` never picks them up as
    // suites — no ignore pattern needed.
    setupFiles: ['<rootDir>/tests/setup/isolate-vault.mjs'],

    // ── AND NO SUITE LEAVES A HANDLE OPEN ────────────────────────────────────
    // Same reasoning as the line above, applied to teardown instead of setup. A
    // worker still holding a handle is force-exited by Jest and never writes its
    // coverage fragment, which is what made `npm run test:coverage` fail its
    // thresholds at random on an unchanged tree. Opt-in cleanup would leave the
    // next suite leaking by default; see tests/setup/close-handles.mjs.
    //
    // tests/handle_hygiene.test.js asserts the property, so removing this line
    // fails the build.
    setupFilesAfterEnv: ['<rootDir>/tests/setup/close-handles.mjs'],

    globalTeardown: '<rootDir>/tests/setup/teardown-vaults.mjs',

    // These require a live Ollama / Docker / Windows Sandbox / cloud credentials
    // and therefore cannot run hermetically. They are excluded from the default
    // run and are expected to be executed on a tagged, environment-provisioned
    // job. Each one is gated internally too, so running the file directly reports
    // a skip rather than a false green.
    testPathIgnorePatterns: [
        '/node_modules/',
        // ── A WORKTREE IS SOMEBODY ELSE'S TREE ──────────────────────────────
        // Spawned background tasks get their own git worktree under
        // .claude/worktrees/, each a full copy of this repository. Jest walks
        // them: on 2026-08-30 `npm test` went from 164 suites to 491 and reported
        // five failures, none of which were in this tree — they were in-flight
        // work on two other branches.
        //
        // That is worse than noise. "npm test is green" is the sentence this
        // project's handover uses as evidence, and it has to mean THIS tree, or an
        // unrelated branch mid-edit can turn it red while a real regression hides
        // among failures nobody here caused.
        '/\\.claude/worktrees/',
        '/tests/live_6pillar_end2end\\.test\\.js$',
        '/tests/live_windows_sandbox\\.test\\.js$',
    ],

    collectCoverageFrom: ['src/**/*.js', 'tools/**/*.js', '!src/desktop/**', '!**/node_modules/**'],

    coverageThreshold: {
        global: { statements: 25, branches: 20, functions: 25, lines: 25 },

        // Controls, not features. A gap here means something is unverified.
        './src/trust/ledgerStore.js': { statements: 85, branches: 70, functions: 85, lines: 85 },
        './src/trust/governanceGate.js': { statements: 80, branches: 65, functions: 80, lines: 80 },
        './src/security/staticScan.js': { statements: 85, branches: 70, functions: 85, lines: 85 },
        // Added 2026-08-21. Structural analysis of JavaScript — the only other
        // language that reaches HOST execution (`tools/executor.js` runs a saved
        // `.js` script as `node <path>`, unsandboxed). It parses in process, so
        // unlike the PowerShell analyser there is no unreachable failure
        // handling and the floor can sit close to the measured figure.
        './src/security/javascriptAst.js': { statements: 90, branches: 85, functions: 95, lines: 95 },

        // Added 2026-08-21. Structural analysis of PowerShell, and the control
        // that closes the obfuscation evasions an adversarial audit demonstrated
        // against `staticScan.js`. It decides whether code reaches the host, so
        // the same rule applies: a gap here is an unverified control.
        //
        // The branch floor is lower than the others deliberately — a third of
        // this module is failure handling for a process that cannot be made to
        // fail on demand in a unit test (PowerShell missing, timing out,
        // emitting unparseable output), and pretending otherwise would mean
        // mocking the analyser and asserting against the mock.
        './src/security/powershellAst.js': { statements: 85, branches: 60, functions: 80, lines: 85 },

        // Raised 2026-08-21 from 75/60/75/75, which the module had been FAILING
        // — 66.26% statements — for long enough that `npm run test:coverage`
        // could not go green at all. `tests/script_integrity.test.js` closed it
        // by covering the refusal branches rather than the happy path, and the
        // floor now sits below the measured 100/90.24/100/100 with headroom
        // rather than at the old aspirational number nothing met.
        './src/security/scriptIntegrity.js': { statements: 95, branches: 85, functions: 95, lines: 95 },

        // Added 2026-08-22. The environment handed to a child process that runs
        // generated code. It is small, synchronous and has no unreachable failure
        // path — nothing here talks to a process that can refuse — so the floor
        // sits high with no excuse for a gap.
        './src/security/childEnv.js': { statements: 95, branches: 90, functions: 95, lines: 95 },

        // Added 2026-08-22, and the number is low on purpose rather than by
        // aspiration. Until this date `secretStore.js` — the module the whole
        // credential story rests on — had NO test of its own; the only file
        // mentioning it was `connector_github.test.js`, which uses it incidentally.
        //
        // What is covered: the redaction path, end to end, including cache
        // invalidation on rotation and deletion (`audit_secret_redaction.test.js`).
        // What is NOT: the DPAPI round trip, the AES key-file fallback, backend
        // detection and its downgrade reporting, and `migrateFromEnvFile`. Those
        // need a host whose DPAPI can be made to fail on demand, which a unit test
        // cannot arrange — the same constraint recorded for `powershellAst.js`.
        //
        // So this floor holds the line at what is genuinely verified and stops it
        // slipping. It is not a statement that the module is well covered, and the
        // gap is named in `docs/SECURITY-AND-SELECTION-PLAN.md` rather than left to
        // be rediscovered by another inventory.
        './src/security/secretStore.js': { statements: 50, branches: 40, functions: 55, lines: 50 },

        // Added 2026-08-20. Not a control that stops an action, but the artefact
        // a customer hands to an auditor — and it shipped with no test at all for
        // long enough to be found by an inventory rather than by a failure. The
        // same reasoning applies: a gap here is an unverified claim about
        // evidence, which is the worst kind to leave unverified.
        './src/compliance/evidenceBundle.js': { statements: 80, branches: 60, functions: 80, lines: 80 },

        // §29 Phases 1 and 2. The consequence half of the risk grade, and the
        // check that a record represents the evidence it was given. Both are
        // controls in the sense this block means: a gap is not a missing test,
        // it is an unverified claim about a governance property.
        './src/trust/protectedTargets.js': { statements: 90, branches: 80, functions: 95, lines: 90 },
        './src/trust/decision.js': { statements: 90, branches: 80, functions: 95, lines: 90 },

        // §29 Phase 3. The ladder decides how far the agent may go, and its
        // guarantee is that the model has no say — a gap here is an unverified
        // claim about exactly that.
        './src/trust/autonomy.js': { statements: 90, branches: 80, functions: 95, lines: 90 },

        // §29 Phase 4. Branches here are mostly defensive fallbacks on paths that
        // only occur when something else has already failed — a ledger write that
        // threw, a decision with no fidelity assessment — so the branch floor is
        // lower than the others by measurement rather than by concession.
        './src/trust/idr.js': { statements: 85, branches: 45, functions: 95, lines: 90 },

        // §29 Phase 5. Evidence mutation: whether a decision is still current, and
        // whether a re-evaluation re-evaluated. Both answers are arithmetic, and an
        // untested branch here is a staleness alert that may not fire.
        './src/trust/revision.js': { statements: 90, branches: 70, functions: 90, lines: 90 },

        // The wire that makes all of the above fire without being called. An
        // untested branch here is a consequential turn that quietly produces no
        // record, which is the condition every phase above was built to end.
        './src/trust/turnDecision.js': { statements: 85, branches: 60, functions: 85, lines: 85 },
    },

    // ── THE RUN ENDS BECAUSE NOTHING IS HOLDING IT, NOT BECAUSE IT WAS KILLED ─
    // `forceExit: true` used to sit here, and `--forceExit` was also on both npm
    // scripts — the flag was redundant with the setting, so removing it from
    // package.json alone changed nothing. Both are gone.
    //
    // It was masking three real leaks, all now fixed:
    //
    //   - an unclosed SQLite handle (tests/setup/close-handles.mjs), which also
    //     made the vault teardown report EBUSY on `memory.db` on green runs;
    //   - a `Promise.race` timeout in mcpServerClient.js that was never
    //     cleared, so every successful MCP connection left a 15s timer live;
    //   - a real Windows toast spawned by tests/monitoring_honesty.test.js,
    //     which fired a desktop notification at whoever ran `npm test` and
    //     outlived the assertion.
    //
    // The cost of masking them was not tidiness. A worker still holding a handle
    // is force-exited by Jest and never writes its coverage fragment, so the
    // merged report silently omitted whatever that worker measured — and
    // `npm run test:coverage` failed its thresholds at random on an unchanged
    // tree. Measured 2026-08-20: `ledgerStore.js` at 61.97% against its 85%
    // floor, then 88.02% twice with an identical uncovered-line list.
    //
    // Leaving this false is therefore load-bearing: a coverage figure is only a
    // measurement if the run that produced it finished on its own. If a future
    // suite reintroduces a leak, the correct response is to close the handle,
    // NOT to turn this back on.
    detectOpenHandles: false,
    testTimeout: 30000,
    verbose: false,
};
