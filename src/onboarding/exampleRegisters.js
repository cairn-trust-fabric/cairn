/**
 * src/onboarding/exampleRegisters.js
 * -----------------------------------
 * Offer a worked example of an operator-declared control. Never install one
 * unasked.
 *
 * ── THE PROBLEM, STATED HONESTLY ────────────────────────────────────────────
 *
 * Both operator-declared controls ship declaring nothing. `docs/CLAIMS.md`
 * carries each as **Partial** with that limitation in the claim, and the record
 * says so per decision: consequence is `assessed: false`, the ladder is
 * `enforced: false`, each with a reason. None of that is dishonest.
 *
 * It does mean a stock node demonstrates neither control. Phase 2 built the
 * mechanism and Phase 3 built the ladder, and on an unconfigured machine both
 * are mechanism with no input — which is, operationally, not the control.
 *
 * ── WHY THIS DOES NOT SHIP A DEFAULT REGISTER ───────────────────────────────
 *
 * The obvious fix is to ship a populated register. It is the wrong one, and the
 * reason is the bargain the whole design rests on: **CAIRN cannot know which of
 * your systems matter, and guessing would be worse than saying so.**
 *
 * A register CAIRN populated is no longer operator-declared. Every grade it
 * produced would rest on targets nobody chose, on a machine where nobody had
 * considered the question — and the first time one of those invented targets
 * raised a grade, the operator would learn that the control had been enforcing
 * something they never agreed to. A target nobody chose is a target nobody
 * maintains, and an unmaintained register is worse than an empty one because the
 * empty one is honest about what it knows.
 *
 * So this module offers. It shows the file, states plainly that the example is
 * illustrative, writes only when asked, and never touches a register the
 * operator already has.
 *
 * ── AND IT REFUSES TO OVERWRITE ─────────────────────────────────────────────
 *
 * `install()` will not replace an existing register unless the caller passes
 * `overwrite: true`, and there is no code path that passes it from an offer. An
 * onboarding affordance that could silently replace a hand-written register with
 * a demonstration is a data-loss bug wearing a friendly label.
 *
 * See docs/NEXT-BUILD-PLAN.md A2.
 */

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';

/**
 * The examples this build ships, and where each belongs.
 *
 * `corporate_policy.json` is deliberately NOT here. It must be Ed25519-signed by
 * an organisation to be enforced, so an unsigned example copied into the vault
 * would be loaded, found unverified and ignored — an offer whose only possible
 * outcome is a control that does not work. `examples/README.md` explains that
 * one in prose instead, which is the honest surface for it.
 */
export const EXAMPLE_REGISTERS = Object.freeze([
    {
        key: 'protectedTargets',
        title: 'Protected targets',
        exampleFile: 'protectedTargets.example.json',
        vaultFile: 'protectedTargets.json',
        whenAbsent:
            'Consequence is recorded as not assessed, and risk is graded from the mechanism alone — ' +
            'so running a script grades the same whether it prints a message or reconfigures a cluster.',
        whenPresent:
            'Actions touching a target you have declared are graded at the criticality you gave it, ' +
            'and the record keeps the mechanism grade beside the final one so the two stay distinguishable.',
    },
    {
        key: 'autonomyPolicy',
        title: 'Autonomy ladder',
        exampleFile: 'autonomyPolicy.example.json',
        vaultFile: 'autonomyPolicy.json',
        whenAbsent:
            'No ceiling is applied, and the record says the ladder is not enforced rather than ' +
            'reporting a grant of autonomous execution.',
        whenPresent:
            'Each action is capped at the level your policy permits for its action class, target ' +
            'class and identity. Rules combine by lowering only, so adding one can never widen what is allowed.',
    },
]);

/** Where the shipped examples live — inside the asar in a packaged build. */
const EXAMPLES_DIR = () => path.join(ROOT_DIR, 'examples');

const vaultPath = (vaultFile) => path.join(VAULT_DIR, vaultFile);

async function readIfPresent(p) {
    try {
        return await fs.readFile(p, 'utf8');
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
    }
}

/**
 * What is on offer, and what the operator already has.
 *
 * Returns the example's full content, deliberately. The offer must be able to
 * show the file before it writes it — asking somebody to accept a governance
 * control they have not read is asking them to trust rather than to decide, and
 * this product's entire argument is the difference between those two.
 */
export async function listExampleRegisters() {
    const offers = [];

    for (const spec of EXAMPLE_REGISTERS) {
        const source = path.join(EXAMPLES_DIR(), spec.exampleFile);
        const content = await readIfPresent(source);
        const installedAt = vaultPath(spec.vaultFile);
        const installed = await readIfPresent(installedAt);

        offers.push({
            ...spec,
            // `available: false` means this build does not carry the example —
            // the state an installer missing `examples/**/*` produces. Reported
            // rather than thrown, so a broken build degrades to "no offer" and
            // never to a broken settings page.
            available: content !== null,
            content,
            installedAt,
            // Whether a register is already declared, and whether it is this
            // example. An operator who has written their own must not be offered
            // a replacement as though they had nothing.
            declared: installed !== null,
            matchesExample: installed !== null && content !== null && installed === content,
        });
    }

    return {
        vaultDir: VAULT_DIR,
        offers,
        // Travels with the offer so no surface has to compose it, and none can
        // omit it by not thinking to.
        disclaimer:
            'These examples are illustrative. They name systems that are not yours, and adopting one ' +
            'unedited declares protection for things that do not exist while leaving what matters to ' +
            'you undeclared. Copy it, then edit it to name your own systems.',
    };
}

/**
 * Install one example into the vault.
 *
 * @param {string} key one of EXAMPLE_REGISTERS[].key
 * @param {object} [opts]
 * @param {boolean} [opts.overwrite] replace an existing register. Never passed
 *   by an offer; exists for an explicit, operator-initiated "reset to example".
 * @returns {{installed: boolean, reason: string|null, path: string|null}}
 */
export async function installExampleRegister(key, { overwrite = false } = {}) {
    const spec = EXAMPLE_REGISTERS.find((s) => s.key === key);
    if (!spec) {
        return { installed: false, reason: `Unknown example register '${key}'.`, path: null };
    }

    const source = path.join(EXAMPLES_DIR(), spec.exampleFile);
    const content = await readIfPresent(source);
    if (content === null) {
        return {
            installed: false,
            reason:
                `This build does not carry ${spec.exampleFile}. The examples directory is missing from ` +
                `the installed application, so there is nothing to copy.`,
            path: null,
        };
    }

    const target = vaultPath(spec.vaultFile);
    const existing = await readIfPresent(target);

    if (existing !== null && !overwrite) {
        // The refusal that matters. Replacing a register the operator wrote —
        // with a demonstration, from a button offering help — would destroy
        // declared governance and look like a feature while doing it.
        return {
            installed: false,
            reason:
                `${spec.vaultFile} already exists and was not replaced. An existing register is the ` +
                `operator's own declaration; overwriting it from an offer would discard governance ` +
                `somebody chose.`,
            path: target,
        };
    }

    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');

    // ── THE CACHES ARE DROPPED HERE, NOT AT THE CALL SITE ───────────────────
    // Both loaders cache, so a register written while a stale cache is held is a
    // file on disk that nothing reads. Found by the end-to-end check on
    // 2026-08-21: installing both examples and immediately re-simulating still
    // reported UNCONFIGURED, because the simulation before the install had
    // populated the cache.
    //
    // The HTTP route cleared them and the module did not, which is the
    // divergence §11 records for the fleet panel and §4 for `detectLanguage` —
    // two places doing one job, and the second caller forgets. An operator who
    // adopted a control and saw nothing change would reasonably conclude the
    // control does not work.
    //
    // Doing it here covers every caller, including the CLI and the tests.
    // Imported lazily so this onboarding module does not pull the trust modules
    // into every surface that merely lists what is on offer.
    try {
        const [{ clearProtectedTargetsCache }, { clearAutonomyPolicyCache }] = await Promise.all([
            import('../trust/protectedTargets.js'),
            import('../trust/autonomy.js'),
        ]);
        clearProtectedTargetsCache();
        clearAutonomyPolicyCache();
    } catch (e) {
        // The file is written either way. A cache that could not be dropped
        // costs a restart, and reporting the install as failed would be worse —
        // the operator would try again and be refused for the file existing.
        console.error('[ONBOARDING] Register installed but caches were not dropped:', e.message);
    }

    return {
        installed: true,
        reason: null,
        path: target,
        replaced: existing !== null,
    };
}
