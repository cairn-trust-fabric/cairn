/**
 * tests/status_reports_reachability.test.js
 * -----------------------------------------
 * An ASSIGNMENT is not a CAPABILITY, and the status surface must say which.
 *
 * ── THE DEFECT, FOUND BY THE FIRST OUTSIDE REVIEW (2026-09-19) ──────────────
 *
 * Asked "what is your status and what models are assigned to your pillars?",
 * CAIRN answered:
 *
 *     Pillars with a model assigned: 7 of 7
 *     CRUCIBLE: qwen3.5:122b
 *
 * on a machine where `qwen3.5:122b` was not installed and the DGX Spark that
 * holds it was offline. The product header was showing LOADING
 * QWEN2.5-CODER:14B at the same moment, because that is what actually ran.
 *
 * `gatherConfigState` sets `ready: Boolean(model)`. That is a fact about a FILE
 * -- a name is present in fleet_config.json -- returned in answer to a question
 * about the MACHINE.
 *
 * ── WHY THE EXISTING GUARD DID NOT CATCH IT ─────────────────────────────────
 *
 * tests/status_matches_dispatch.test.js is named for this property and was
 * written for the 2026-09-02 defect where the status surface read
 * `fleetCfg[key].model` while dispatch read `overrides`. It asserts that the
 * model NAMED matches the model dispatch would CHOOSE.
 *
 * It never asks whether that model can run. It is a guard about precedence
 * between two readings of a config file, and it passes perfectly while the
 * product tells an operator that seven pillars are staffed by a model no
 * reachable host is serving.
 *
 * Written to the instance, not to the class -- the fifth instance of that shape
 * recorded on 2026-09-19 alone. The class is: what the status surface SAYS must
 * match what the machine WOULD DO.
 *
 * ── AND CAIRN ALREADY KNEW ──────────────────────────────────────────────────
 *
 * `auditPillarPins` exists and is tested, and asks "dispatchable, not known"
 * for exactly this reason. answeringBacking.js records the same scenario from a
 * live machine on 2026-09-01. The audit ran at BOOT, warned a console a
 * packaged desktop app does not have, and broadcast a panel notice -- and the
 * surface an operator actually asks never consulted it, so a host that dropped
 * after boot was never re-checked.
 */

import { jest } from '@jest/globals';

const PILLAR_NAMES = ['CAIRN', 'PATH', 'BEACON', 'COMPASS', 'ATLAS', 'FORGE', 'CRUCIBLE'];

/** The reviewer's machine: everything pinned, one pin on an offline host. */
const FLEET = {
    overrides: {
        cairn: 'llama3.2:1b',
        path: 'qwen2.5-coder:14b',
        beacon: 'qwen2.5-coder:14b',
        compass: 'qwen2.5-coder:14b',
        atlas: 'qwen2.5-coder:14b',
        forge: 'qwen2.5-coder:14b',
        crucible: 'qwen3.5:122b', // lives on the DGX Spark, which is offline
    },
};

/** What the local index is actually serving. Note the absent 122b. */
const SERVED = ['llama3.2:1b', 'qwen2.5-coder:14b'];

function configState() {
    return {
        edition: 'professional',
        licenceValid: true,
        licenceTrial: false,
        licenceDaysRemaining: null,
        licensee: 'Test',
        licenceReason: null,
        pillars: PILLAR_NAMES.map((name) => ({
            name,
            role: `${name} role`,
            model: FLEET.overrides[name.toLowerCase()] || null,
            ready: Boolean(FLEET.overrides[name.toLowerCase()]),
        })),
        pillarsConfigured: 7,
        cloudModel: null,
        cloudKeyPresent: false,
    };
}

/**
 * `modelIndexSnapshot` decides whether reachability is KNOWN at all. Empty means
 * the fleet has not finished starting, and an empty index must not be read as
 * "nothing is served" -- that would accuse seven healthy pillars, which is its
 * own dishonesty.
 */
function mockFleet({ indexPopulated }) {
    jest.unstable_mockModule('../src/onboarding/firstRunGuide.js', () => ({
        gatherConfigState: async () => configState(),
        outstandingSteps: () => [],
    }));
    jest.unstable_mockModule('../src/onboarding/weeklyDigest.js', () => ({
        gatherHousekeeping: async () => ({ findings: [] }),
    }));
    jest.unstable_mockModule('../src/fleet/inferenceEndpoint.js', () => ({
        endpointsForModel: (m) => (SERVED.includes(m) ? [{ id: 'local' }] : []),
        modelIndexSnapshot: () =>
            indexPopulated ? Object.fromEntries(SERVED.map((m) => [m, [{ id: 'local' }]])) : {},
    }));
    jest.unstable_mockModule('../src/fleet/index.js', () => ({
        getFleetConfig: () => FLEET,
        getBestModelForCapability: () => 'qwen2.5-coder:14b',
        getRejectedPillarOverrides: () => [],
    }));
}

async function pillarsReport() {
    const { buildStatusReport } = await import('../src/onboarding/statusReport.js');
    return buildStatusReport('pillars');
}

afterEach(() => {
    jest.resetModules();
});

describe('the status surface does not present an assignment as a capability', () => {
    test('THE PROPERTY: a pin nothing reachable serves is named as NOT SERVED', async () => {
        mockFleet({ indexPopulated: true });
        const text = await pillarsReport();

        expect(text).toMatch(/CRUCIBLE: qwen3\.5:122b/);
        expect(text).toMatch(/NOT SERVED/);
        // Says what IS running, not only what is not -- the operator's next
        // question, answered before they ask it.
        expect(text).toMatch(/answers with qwen2\.5-coder:14b instead/i);
    });

    test('the pillars that ARE served carry no warning, so the signal stays a signal', async () => {
        mockFleet({ indexPopulated: true });
        const text = await pillarsReport();
        const beacon = text.split('\n').find((l) => l.includes('BEACON:'));
        expect(beacon).toBeTruthy();
        expect(beacon).not.toMatch(/NOT SERVED/);
    });

    test('it points at the host rather than at the pin, which is the right repair', async () => {
        mockFleet({ indexPopulated: true });
        expect(await pillarsReport()).toMatch(/host that holds that model is the thing to check/i);
    });

    test('a fully served fleet says nothing extra at all', async () => {
        jest.resetModules();
        const served = { ...FLEET, overrides: { ...FLEET.overrides, crucible: 'qwen2.5-coder:14b' } };
        jest.unstable_mockModule('../src/onboarding/firstRunGuide.js', () => ({
            gatherConfigState: async () => ({
                ...configState(),
                pillars: PILLAR_NAMES.map((name) => ({
                    name,
                    role: `${name} role`,
                    model: served.overrides[name.toLowerCase()],
                    ready: true,
                })),
            }),
            outstandingSteps: () => [],
        }));
        jest.unstable_mockModule('../src/onboarding/weeklyDigest.js', () => ({
            gatherHousekeeping: async () => ({ findings: [] }),
        }));
        jest.unstable_mockModule('../src/fleet/inferenceEndpoint.js', () => ({
            endpointsForModel: () => [{ id: 'local' }],
            modelIndexSnapshot: () => ({ 'qwen2.5-coder:14b': [{ id: 'local' }] }),
        }));
        jest.unstable_mockModule('../src/fleet/index.js', () => ({
            getFleetConfig: () => served,
            getBestModelForCapability: () => 'qwen2.5-coder:14b',
            getRejectedPillarOverrides: () => [],
        }));

        const text = await pillarsReport();
        expect(text).not.toMatch(/NOT SERVED/);
        expect(text).not.toMatch(/Reachability was NOT checked/);
    });

    test('UNKNOWN IS NOT A PASS: an empty index reports that it did not check', async () => {
        mockFleet({ indexPopulated: false });
        const text = await pillarsReport();

        // It must NOT accuse seven healthy pillars on the strength of an index
        // that has not been built yet.
        expect(text).not.toMatch(/NOT SERVED/);
        expect(text).toMatch(/Reachability was NOT checked/);
        expect(text).toMatch(/CONFIGURED assignments, not a statement that each model can run/);
    });
});
