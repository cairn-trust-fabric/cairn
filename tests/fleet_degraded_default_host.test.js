/**
 * tests/fleet_degraded_default_host.test.js
 * ------------------------------------------
 * One unreachable declared host must not blank the whole fleet.
 *
 * FOUND BY RUNNING THE PACKAGED 2.8.0 BUILD, 2026-08-29 — not by a test.
 *
 * The operator's default inference endpoint is `dgx-spark`; the Spark was off.
 * `127.0.0.1:11434` answered 200 with ten models the whole time, and is declared
 * in the same registry. CAIRN reported:
 *
 *     [FLEET VERIFICATION] Ollama registry empty or offline. Preserving configured overrides.
 *
 * and every pillar had no model at all.
 *
 * `refreshModels` enumerates EVERY declared endpoint — ADR-0022 §8 — and does so
 * after `ensureOllamaService`, which gated on `ollamaResponding()`, which probes
 * `inferenceBase()`: the default alone. A correct enumeration sitting behind a
 * gate that never let it run.
 *
 * A second fault in the same place: because the probe failed, CAIRN went on to
 * try SPAWNING a local Ollama binary. A LAN accelerator being switched off is not
 * a reason to launch a process on this desktop, and the attempt failed with
 * "exited immediately with code 1" because Ollama was already running — so the
 * log reported a launch failure and pointed the operator at a local install with
 * nothing wrong with it.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fleet = fs.readFileSync(path.join(ROOT, 'src/fleet/index.js'), 'utf8');

describe('reachability is a property of the fleet, not of one host', () => {
    test('every declared endpoint is probed before the fleet is called offline', () => {
        expect(fleet).toMatch(/async function reachableEndpoints\(/);
        expect(fleet).toMatch(/const reachable = await reachableEndpoints\(\);/);
    });

    test('a reachable host short-circuits the failure path', () => {
        // Returning ok lets refreshModels reach its own enumeration, which was
        // always correct and was never being run.
        expect(fleet).toMatch(/if \(reachable\.length > 0\) \{/);
        expect(fleet).toMatch(/degraded: true/);
    });

    test('the operator is told the fleet is degraded, and what is missing from it', () => {
        expect(fleet).toMatch(/The default inference host is not responding, but/);
        expect(fleet).toMatch(/Models that live only on the unreachable host will not be available/);
    });

    test('a local spawn is attempted only when nothing declared answers', () => {
        // Ordering is the assertion: the reachability check must come before the
        // spawn loop, or the spawn still runs for a LAN host being switched off.
        const reachIdx = fleet.indexOf('const reachable = await reachableEndpoints();');
        const spawnIdx = fleet.indexOf('for (const binPath of ollamaCandidatePaths())');
        expect(reachIdx).toBeGreaterThan(-1);
        expect(spawnIdx).toBeGreaterThan(-1);
        expect(reachIdx).toBeLessThan(spawnIdx);
        expect(fleet).toMatch(
            /No declared inference host is responding\. Searching for a local Ollama binary/,
        );
    });
});

describe('a capability that has not been measured is not a capability that is absent', () => {
    test('the unprobed window is read from the field that states it', () => {
        // `nativeToolCalling` is SEEDED false and only becomes true after
        // probeModelCapabilities runs, asynchronously, after refreshModels has
        // returned. `contextBasis: 'not_probed'` is the registry's own marker for
        // that window, set by the same probe.
        expect(fleet).toMatch(
            /const unprobed =\s*\n?\s*meta\.nativeToolCalling === undefined \|\| meta\.contextBasis === 'not_probed'/,
        );
    });

    test('only the measured capability is exempted, not the tag-derived ones', () => {
        // `embedding` and `thinking` come from the TAG and are always available,
        // so exempting them would let a chat model into ATLAS on a technicality.
        expect(fleet).toMatch(/if \(c === 'tools' && unprobed\) return false;/);
    });

    test('the exclusion check is not exempted at all', () => {
        // ATLAS requires embedding and the chat pillars exclude it; both are
        // derived from the tag, so neither has an unmeasured window.
        const start = fleet.indexOf('export function installedModelMeetsRole');
        const body = fleet.slice(start, start + 4000);
        const disqualIdx = body.indexOf('const disqualifying =');
        expect(disqualIdx).toBeGreaterThan(-1);
        expect(body.slice(disqualIdx, disqualIdx + 300)).not.toMatch(/unprobed/);
    });
});
