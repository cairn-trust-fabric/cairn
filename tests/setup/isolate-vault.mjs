/**
 * tests/setup/isolate-vault.mjs
 * -----------------------------
 * Point every test suite at a throwaway vault, before any product module loads.
 *
 * WHY THIS IS A `setupFiles` ENTRY AND NOT 16 EDITS
 * `VAULT_DIR` is resolved once, when `config/index.js` is imported, so a suite can
 * only redirect it by setting `CAIRN_VAULT_DIR` BEFORE its first product import.
 * Nineteen suites do that correctly. Seventeen did not, and wrote to the operator's
 * real vault on every `npm test`:
 *
 *   - `tunables.json` from 16 suites — written by config/index.js itself at import
 *     time when the file is absent, so merely importing the product touches the
 *     vault;
 *   - `memory.db` from 5 — which now holds `model_outcomes`, the table Tier 2
 *     routing reads. Staged test rows in there teach the router from runs that
 *     never happened;
 *   - `audit.jsonl` from 5 — 56 records naming a deliberately-absent checker
 *     (`cairn-definitely-not-installed-9d3f`) had accumulated in the operator's
 *     real audit log, which is the corpus the defect ledger and any future
 *     self-critique read.
 *
 * Adding the env var to each of the seventeen would fix today and not tomorrow: the
 * next new suite starts unredirected by default, and whoever writes it has no
 * reason to know. That is the same reasoning that moved the turn disclosures to a
 * single exit point and put the `Say "…"` check on a source scan rather than a
 * maintained list — a rule enforced by remembering is a rule that lapses.
 *
 * This has happened at least three times before: `speech_accessibility` staged into
 * the live model directory (§9 lesson 7), `licensing` wrote to the real issuer
 * keypair and left 75 backup directories (§9 lesson 8), and seven contracts with
 * `goal: "test"` sat in `vault/contracts/`. Each was fixed in place. None of the
 * fixes stopped the fourth instance.
 *
 * UNCONDITIONAL, DELIBERATELY
 * This overwrites `CAIRN_VAULT_DIR` even when it is already set in the ambient
 * environment. A conditional version would leave the guarantee resting on the
 * developer's shell: an operator with `CAIRN_VAULT_DIR` exported to their real
 * vault — entirely reasonable for running the app — would silently get the old
 * behaviour back, on the one run where they would never think to check.
 *
 * Suites that need their own vault still get one: they set the variable in
 * `beforeAll`, which runs after this file and before their first dynamic import.
 * That pattern is unaffected, and it is how all nineteen already work.
 *
 * A random component in the directory name, per AGENTS.md — `Date.now()` alone
 * collides, which is exactly how one rotation overwrote another archive and
 * destroyed ~2,500 audit records.
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

/** Shared parent so globalTeardown can remove every per-file vault in one call. */
export const TEST_VAULT_ROOT = path.join(os.tmpdir(), 'cairn-test-vaults');

// setupFiles runs once per test FILE, so this yields one vault per suite — better
// isolation than the shared real vault it replaces, and no suite can observe
// another's leftovers.
const dir = path.join(TEST_VAULT_ROOT, `${process.pid}-${randomUUID().slice(0, 8)}`);
fs.mkdirSync(dir, { recursive: true });

process.env.CAIRN_VAULT_DIR = dir;
