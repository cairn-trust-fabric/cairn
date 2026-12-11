/**
 * tests/model_advisor.test.js
 * ----------------------------
 * One resolver, both callers.
 *
 * WHY IT EXISTS
 * "Which models should this machine run" had two implementations: `harness.js`
 * for the Settings panel, and `src/setup/index.js` for a clean install, with its
 * own Gemini prompt, its own VRAM rule and its own static fallback. The
 * provenance fix of 2026-08-12 touched only the first, so first run — the path
 * an operator hits before they have any reason to trust the product — kept the
 * older behaviour. Two implementations of one decision is §11's fleet-panel
 * defect and §4's detectLanguage defect.
 *
 * THE PROPERTY THAT MATTERS MOST HERE
 * A cloud model's suggestion may only REORDER entries the registry independently
 * confirmed. It may never introduce a name. That ordering is what makes the
 * result verifiable, and it is asserted directly below.
 */

import {
    recommendFleet,
    resolveModelForHost,
    meetsRole,
    rankScore,
    ROLE_REQUIREMENTS,
    PILLARS,
} from '../src/fleet/modelAdvisor.js';
import { RECOMMENDATION_PROVENANCE } from '../src/fleet/modelLibrary.js';

const WINDOWS_128GB = { platformTags: ['amd'], headroomGB: 96 };

let indexHtml;
let tagsHtml;
beforeAll(async () => {
    const fs = await import('fs/promises');
    const path = await import('path');
    const { fileURLToPath } = await import('url');
    const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
    indexHtml = await fs.readFile(path.join(DIR, 'ollama-library-index.html'), 'utf8');
    tagsHtml = await fs.readFile(path.join(DIR, 'ollama-muse-glimmer-tags.html'), 'utf8');
});

const fixtureFetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (String(url).includes('/tags') ? tagsHtml : indexHtml),
});

describe('Roles are matched on published capabilities, not on names', () => {
    test('ATLAS requires embedding, and a chat model cannot fill it', () => {
        // Not a preference. A chat model in the vector slot produces vectors
        // that are not vectors. getBestModelForCapability picked by substring and
        // "cannot tell a 1.5B coder from a 32B one" — its own comment.
        expect(meetsRole({ capabilities: ['tools', 'thinking'] }, 'atlas').ok).toBe(false);
        expect(meetsRole({ capabilities: ['embedding'] }, 'atlas').ok).toBe(true);
    });

    test('a refusal explains itself', () => {
        // "No models available" with no reason reads as a broken product.
        const r = meetsRole({ capabilities: [] }, 'forge');
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/FORGE requires tools/);
    });

    test('every pillar has a requirement entry', () => {
        // A pillar missing from the table would silently accept anything.
        expect(PILLARS).toHaveLength(7);
        for (const p of PILLARS) expect(ROLE_REQUIREMENTS[p]).toBeDefined();
    });

    test("this machine's own results outrank published facts", () => {
        // The library publishes no coding badge, so FORGE cannot be told apart
        // from PATH on capability alone. The tempting fix is to match "-coder"
        // in the name, which is the substring heuristic outcomeRouting exists to
        // replace. The honest discriminator is Tier 2.
        const entry = { capabilities: ['tools'], pulls: 1000, ageDays: 400 };
        const unmeasured = rankScore(entry, 'forge', null);
        const goodHere = rankScore(entry, 'forge', { observations: 12, successRate: 0.9 });
        const badHere = rankScore(entry, 'forge', { observations: 12, successRate: 0.1 });

        expect(goodHere).toBeGreaterThan(unmeasured);
        // Centred on 0.5, so a model that FAILS here is pushed below unmeasured
        // rather than merely left unpromoted. A dataset of wins teaches routing
        // nothing.
        expect(badHere).toBeLessThan(unmeasured);
    });

    test('too few observations is not evidence', () => {
        // Mirrors MIN_OBSERVATIONS in outcomeRouting: one lucky first run must
        // not let a model capture the top slot.
        const entry = { capabilities: ['tools'], pulls: 1000, ageDays: 400 };
        expect(rankScore(entry, 'forge', { observations: 1, successRate: 1 })).toBe(
            rankScore(entry, 'forge', null),
        );
    });

    test('ATLAS has no measured capability, because embeddings are not scored', () => {
        // A success rate for an embedding model would be a number with nothing
        // behind it — Tier 2 records coding, reasoning, os and general.
        expect(ROLE_REQUIREMENTS.atlas.capability).toBeNull();
        expect(ROLE_REQUIREMENTS.forge.capability).toBe('coding');
    });

    test('popularity orders but never dominates a capability match', () => {
        // A 118M-pull model without the preferred capability must not outrank a
        // newer one that has it, or the list just recites the most-downloaded
        // models forever. Popularity is log-scaled for exactly this reason.
        const popularNoPref = { capabilities: ['tools'], pulls: 118_400_000, ageDays: 365 };
        const freshWithPref = { capabilities: ['tools', 'thinking'], pulls: 31_500, ageDays: 1 };
        expect(rankScore(freshWithPref, 'forge')).toBeGreaterThan(rankScore(popularNoPref, 'forge'));
    });
});

describe('The registry decides what exists; a model may only reorder it', () => {
    test('every candidate is registry_verified', async () => {
        const r = await recommendFleet(WINDOWS_128GB, { fetchImpl: fixtureFetch });
        expect(r.ok).toBe(true);
        for (const role of PILLARS) {
            for (const c of r.roles[role].candidates) {
                expect(c.provenance).toBe(RECOMMENDATION_PROVENANCE.REGISTRY_VERIFIED);
            }
        }
    });

    test('a lead that the registry does not list is silently absent, not injected', async () => {
        // The whole point of the ordering. If a cloud model names something
        // plausible and wrong, it must not reach a card beside an Install button.
        const r = await recommendFleet(WINDOWS_128GB, {
            fetchImpl: fixtureFetch,
            leads: ['totally-invented-model-9000'],
        });
        const names = PILLARS.flatMap((p) => r.roles[p].candidates.map((c) => c.name));
        expect(names).not.toContain('totally-invented-model-9000');
    });

    test('a lead the registry DOES list is promoted, and marked as suggested', async () => {
        const r = await recommendFleet(WINDOWS_128GB, {
            fetchImpl: fixtureFetch,
            leads: ['llama3.1'],
        });
        const top = r.roles.beacon.candidates[0];
        expect(top.name).toBe('llama3.1');
        expect(top.suggestedByModel).toBe(true);
    });

    test('ATLAS returns only embedding models from the real fixture', async () => {
        const r = await recommendFleet(WINDOWS_128GB, { fetchImpl: fixtureFetch });
        const atlas = r.roles.atlas.candidates;
        expect(atlas.length).toBeGreaterThan(0);
        for (const c of atlas) expect(c.capabilities).toContain('embedding');
    });

    test('an unreachable registry is not an empty recommendation set', async () => {
        // Only one of "the registry is down" and "nothing suits this machine" is
        // worth retrying, so the caller has to be able to tell them apart.
        const r = await recommendFleet(WINDOWS_128GB, {
            fetchImpl: async () => {
                throw new Error('ENOTFOUND');
            },
        });
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/Could not reach/);
        expect(r.roles).toEqual({});
    });

    test('a role with no eligible model says why rather than returning nothing', async () => {
        const r = await recommendFleet(WINDOWS_128GB, { fetchImpl: fixtureFetch });
        for (const role of PILLARS) {
            const slot = r.roles[role];
            if (slot.candidates.length === 0) expect(slot.emptyReason).toBeTruthy();
        }
    });
});

describe('First run and Settings share the one resolver', () => {
    // A source scan, because runSetupWizard is an interactive inquirer flow with
    // no seam to call. The scanner is guarded: comments are stripped first,
    // since the ones added to setup/index.js quote the defect they replaced.
    const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

    let setup;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        setup = stripComments(await fs.readFile(path.join(ROOT, 'src/setup/index.js'), 'utf8'));
    });

    test('first run resolves through the advisor, not its own logic', () => {
        expect(setup).toMatch(/recommendFleet/);
        expect(setup).toMatch(/resolveFleetViaRegistry/);
    });

    test('the cloud is consulted for leads, not for the fleet itself', () => {
        // The defect being prevented: negotiateFleetWithGemini used to assign
        // finalFleet directly, so a name a model invented went straight into
        // auto-provisioning. It may now only produce `leads`.
        expect(setup).toMatch(/leads = \(suggested \|\| \[\]\)/);
        expect(setup).not.toMatch(/finalFleet = await negotiateFleetWithGemini/);
    });

    test('the static list is reached only when the registry is not', () => {
        // Reachable, because an offline first run must still complete, and
        // guarded, because it is not a current recommendation and says so.
        expect(setup).toMatch(/if \(!finalFleet\)/);
        expect(setup).toMatch(/getStaticFallbackFleet\(profile, installedModels\)/);
    });
});

describe('The library panel does not state what it did not measure', () => {
    // Source scans, because the panel is inline in index.html and the routes are
    // express handlers with no seam. Comments stripped first, since the ones
    // added here quote the defects they replaced.
    const stripComments = (src) =>
        src
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:])\/\/.*$/gm, '$1')
            .replace(/<!--[\s\S]*?-->/g, '');

    let html;
    let server;
    let hostModule;
    beforeAll(async () => {
        const fs = await import('fs/promises');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        html = stripComments(await fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8'));
        server = stripComments(await fs.readFile(path.join(ROOT, 'src/api/server.js'), 'utf8'));
        hostModule = stripComments(await fs.readFile(path.join(ROOT, 'src/hardware/host.js'), 'utf8'));
    });

    test('the host is probed on demand, and only labelled if that failed', () => {
        // Two rounds of one defect, both worth keeping.
        //
        // First: the route substituted 8GB and no platform tags when the profile
        // was absent — a real and plausible small machine, so a 128GB host would
        // filter identically to a laptop with nothing saying so. `hostMeasured`
        // fixed the silence.
        //
        // Then an operator hit that label during an ordinary session, because
        // getHardwareProfile() only ever ran from the setup wizard's POST and the
        // weekly assessor. A label explaining a wrong number is second best when
        // the right number is one cheap call away, so the route probes first.
        //
        // ── AND THE PROPERTY MOVED, SO THIS TEST MOVED WITH IT ──────────────
        // 2.2.3 lifted the host description into src/hardware/host.js, because
        // the recommendation path needed the same answer and could not reach a
        // function living inside an HTTP handler. This test went red on that
        // change, which is §15's rule arriving in practice: the example expired,
        // the property did not. The assertion is unchanged and now points at the
        // module that owns it.
        expect(hostModule).toMatch(/hostMeasured/);
        expect(hostModule).toMatch(/getHardwareProfile/);
        expect(html).toMatch(/hostMeasured/);

        // Asserted as a PROPERTY, not as the message text. The first version of
        // this pinned the exact sentence and went red the moment the wording
        // changed to match the new behaviour — §9 lesson 11, reproduced by
        // someone who had already written that lesson down twice this session.
        const fn = hostModule.slice(
            hostModule.indexOf('export async function describeHost'),
            hostModule.indexOf('export function modelEnvelopeForHost'),
        );
        expect(fn.length).toBeGreaterThan(100);
        // It must attempt a probe BEFORE concluding the host is unmeasured, and
        // `describeHost` now delegates the conclusion to `hostFromProfile` — so
        // the ordering is asserted across the two, in the order they run.
        expect(fn).toMatch(/getHardwareProfile/);
        expect(fn).toMatch(/hostFromProfile/);
        expect(hostModule.indexOf('getHardwareProfile')).toBeGreaterThan(
            hostModule.indexOf('export function hostFromProfile'),
        );
        // And the fallback must not describe itself as a measurement.
        expect(hostModule).toMatch(/hostNote/);
        expect(hostModule).toMatch(/rather than a measurement|conservative/i);
    });

    test('the API layer does not keep a second description of this machine', () => {
        // The reason the module exists. While `describeHostForLibrary` built the
        // shape inline, the fleet harness could not reach it and judged
        // recommendations on `effectiveMemoryGB || vramGB || ramGB || 8` — one
        // number that answers "will this load" and cannot answer "will this be
        // usable", which is the distinction `placement` was added for.
        //
        // A second inline copy here would not fail anything. It would simply
        // start drifting, which is how the panel and the fleet came to disagree
        // about what was installed in the first place.
        const fn = server.slice(
            server.indexOf('async function describeHostForLibrary'),
            server.indexOf("app.get('/api/fleet/library'"),
        );
        expect(fn.length).toBeGreaterThan(50);
        expect(fn).toMatch(/describeHost/);
        expect(fn).not.toMatch(/effectiveMemoryGB/);
        expect(fn).not.toMatch(/platformTags/);
    });

    test('an unreachable registry is a 502, not an empty list', () => {
        // Returning 200 with models: [] would make a network failure read as
        // "nothing matched your filter" in the panel.
        expect(server).toMatch(/status\(502\)/);
    });

    test('the panel distinguishes an empty filter result from a failure', () => {
        expect(html).toMatch(/The registry was read successfully/);
        expect(html).toMatch(/Could not read the registry/);
    });

    test('browsing and filtering never install anything', () => {
        // This test used to assert the panel contained no pull route at all.
        // That became wrong when the browse-to-assign route was added, and the
        // right response was to sharpen the property rather than weaken the
        // change — §9's note that the natural reaction to a red build is to
        // weaken the change instead of the test.
        //
        // The property that actually matters is unchanged: LOOKING costs
        // nothing. Loading the list and re-filtering it must have no install
        // side effect, however the assign path is built.
        const browse = html.slice(
            html.indexOf('_loadModelLibrary = async'),
            html.indexOf('_loadModelVariants = async'),
        );
        expect(browse.length).toBeGreaterThan(100);
        expect(browse).not.toMatch(/pull-model|apply-upgrade|fleet-overrides/);
    });

    test('installing is explicit, confirmed, and states its cost', () => {
        // Gigabytes and a changed pillar assignment. Both facts belong in the
        // question, not in a toast afterwards.
        expect(html).toMatch(/data-lib-assign=/);
        expect(html).toMatch(/confirm\(/);
        // The button states the size of the build it will actually download.
        //
        // This asserted the literal `Download ${d.chosen.sizeGB} GB and assign`
        // until 2026-08-16, when the panel stopped hardwiring the button to the
        // recommended build. The size is now written by `_syncLibrarySelection`
        // from whichever build is selected, so the assertion moved to the
        // property — the button names a size — rather than to one spelling of it.
        expect(html).toMatch(/btn\.textContent = `Download \$\{size\} GB and assign`/);
        expect(html).toMatch(/This replaces whatever/);
    });

    test('every listed build can be installed, not only the recommended one', () => {
        // The panel gave a download control to `d.chosen` alone and rendered
        // every other build as greyed-out text, which turned a recommendation
        // into a permission.
        expect(html).toMatch(/input type="radio" name="lib-build-/);
        // The recommendation is marked and preselected rather than enforced.
        expect(html).toMatch(/lib-build-recommended/);
        expect(html).toMatch(/Recommended/);
        // And the button reads the selection rather than a fixed build.
        expect(html).toMatch(/input\[name="lib-build-\$\{name\}"\]:checked/);
    });

    test('choosing a build CAIRN would not recommend states the consequence', () => {
        // Allowed, but never silently: the caveat appears beside the selection
        // and again in the confirmation.
        expect(html).toMatch(/part of it will run on the CPU/i);
        expect(html).toMatch(/may fail to load/i);
    });

    test('the panel does not write the assignment at all', () => {
        // ── WHY THIS ASSERTION CHANGED, 2026-08-16 ───────────────────────────
        // This test was called "the assignment is written only after the
        // download succeeds", and its comment named the defect precisely:
        // assigning first points a pillar at a model that is not on the machine.
        //
        // It then asserted a PROXY for that property — that the string
        // 'pull-model' appears before 'fleet-overrides' in the function source —
        // and the proxy was satisfied by the defective code. The two fetches
        // were in that order. What text order cannot see is that
        // `/api/fleet/pull-model` RETURNS BEFORE THE DOWNLOAD STARTS, so the
        // assignment ran milliseconds later against a model that did not exist.
        // The test was green for the entire life of the bug.
        //
        // The property is now structural rather than ordered: the panel cannot
        // write an assignment, because it does not have the call. The role
        // travels with the pull and the server applies it after checking the
        // registry. An assertion about ordering is replaced by one about
        // capability, which is the form that cannot be satisfied by accident.
        const fn = html.slice(
            html.indexOf('_assignLibraryModel = async'),
            html.indexOf('document.addEventListener'),
        );

        expect(fn).not.toMatch(/fleet-overrides/);
        expect(fn).toMatch(/assignRole/);
        // Completion is awaited from the server, not inferred from the response
        // to the request that starts the download.
        expect(fn).toMatch(/onComplete/);
        expect(fn).toMatch(/Nothing was assigned/);
        // Installed and assigned are reported as separate facts, because the
        // download can succeed while the assignment is refused.
        expect(fn).toMatch(/installed, but NOT assigned/);
    });

    test('the acceptance response is never read as completion', () => {
        const fn = html.slice(
            html.indexOf('_assignLibraryModel = async'),
            html.indexOf('document.addEventListener'),
        );
        // `pulled.success` — read off the response to the request that STARTS the
        // download — was what produced "installed and assigned" for a model with
        // zero bytes on disk. The route no longer sends that field and nothing
        // here may go looking for it.
        expect(fn).not.toMatch(/pulled\.success/);

        // Reading `success` off the pull_complete message is the correct source
        // and must remain: that one is sent when the download has genuinely
        // finished. The distinction between the two is the entire fix, so it is
        // asserted rather than left implied by the absence of the first.
        expect(fn).toMatch(/msg\.success/);
    });
});

describe('Resolving a model states what this machine would actually get', () => {
    test('the chosen build, its size and its context window', async () => {
        const m = await resolveModelForHost('muse-glimmer', WINDOWS_128GB, {
            fetchImpl: fixtureFetch,
        });
        expect(m.ok).toBe(true);
        // The dflash sibling became eligible on 2026-08-16, when speculative
        // decoding was recognised as a decoding strategy rather than an unknown
        // platform requirement. It is larger, so on a 128 GB host it wins the
        // "largest that fits" rule.
        expect(m.chosen.tag).toBe('30b-bf16-dflash');
        expect(m.chosen.sizeGB).toBe(59);
        // Stated BEFORE the pull. CAIRN capped every model at 4096 until
        // 2026-08-12, so "what window will I get" was previously unanswerable.
        expect(m.contextLength).toBe('128K');
    });

    test('every build is reported, not only the chosen one', async () => {
        // The operator picking manually needs to see why the others were not
        // chosen, or the choice looks arbitrary.
        const m = await resolveModelForHost('muse-glimmer', WINDOWS_128GB, {
            fetchImpl: fixtureFetch,
        });
        expect(m.variants.length).toBeGreaterThan(10);
        const mlx = m.variants.find((v) => v.tag === '30b-mlx');
        expect(mlx.platformSupported).toBe(false);
        expect(mlx.reason).toMatch(/darwin-arm64/);
    });

    test('a host that can run nothing is told so explicitly', async () => {
        const m = await resolveModelForHost(
            'muse-glimmer',
            { platformTags: ['amd'], headroomGB: 2 },
            { fetchImpl: fixtureFetch },
        );
        expect(m.chosen).toBeNull();
        expect(m.reason).toMatch(/No build of this model/);
    });
});
