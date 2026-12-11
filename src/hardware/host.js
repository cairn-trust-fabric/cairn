/**
 * src/hardware/host.js
 * --------------------
 * One description of this machine, in the shape the fit assessors expect.
 *
 * ── WHY THIS IS ITS OWN MODULE ──────────────────────────────────────────────
 * `describeHostForLibrary()` lived inside src/api/server.js, so the only code
 * that could ask "what can this machine hold" was code holding an HTTP request.
 * The recommendation path in src/fleet/harness.js had no access to it and used
 * `effectiveMemoryGB || vramGB || ramGB || 8` instead — a single number that
 * answers "will this load" and cannot answer "will this be usable", which is the
 * distinction §16 added `placement` for. Two answers to one question, and the
 * weaker one was the one making the recommendation.
 *
 * ── AND A PROBE THAT FAILED REPORTED ITSELF AS A MEASUREMENT ────────────────
 * `getHardwareProfile()` catches its own failure and returns 8/8/8 at tier C.
 * The caller then computed `hostMeasured` as `Boolean(effectiveMemoryGB)` —
 * true, for the fabricated profile. So a machine that could not be probed was
 * described in exactly the words used for one that had been, and the label §16
 * added to stop that ("assume a conservative 8 GB") could not fire, because the
 * thing it was gated on was reading the fallback's own invented figure.
 *
 * That is §1: a failure returning something indistinguishable from success. The
 * profile now carries `probed`, set at the point where the truth is known, and
 * every surface that prints a capacity reads it.
 */

import { systemHardwareProfile } from '../../config/index.js';

/** The conservative figure used when nothing could be established. Labelled everywhere it is used. */
export const ASSUMED_MEMORY_GB = 8;

/**
 * Turn a hardware profile into the host shape `assessVariant` reads.
 *
 * Synchronous and side-effect free, because the fallback broadcast path is
 * synchronous — `broadcastStaticMatrix(null, 64)` is called directly by its
 * tests and by an API catch block, and making it async to fetch a fact already
 * in memory would have turned a guarantee into a promise.
 */
export function hostFromProfile(profile, { assumedMemoryGB = ASSUMED_MEMORY_GB } = {}) {
    // `probed === false` is the fabricated fallback. A profile from an older
    // caller that predates the field is judged the way it always was, on whether
    // it carries a memory figure at all.
    const probed = profile?.probed === false ? false : Boolean(profile?.effectiveMemoryGB || profile?.vramGB);

    return {
        platformTags: profile?.platformTags || [],
        headroomGB: profile?.effectiveMemoryGB || profile?.vramGB || assumedMemoryGB,
        // Kept apart deliberately. `headroomGB` is max(vram, ram * 0.8): on a
        // 31 GB machine with a 10 GB card it reads 24, and an 18 GB dense build
        // judged against it "fits" while running at single-digit tokens a second.
        vramGB: profile?.vramGB ?? null,
        systemMemoryGB: profile?.effectiveMemoryGB ?? profile?.ramGB ?? null,
        isUnifiedMemory: profile?.isUnifiedMemory ?? null,
        ramGB: profile?.ramGB ?? null,
        cpuBrand: profile?.cpuBrand || null,
        // `tier` is not defaulted. The fallback profile's 'C' is a consequence of
        // the invented 8 GB, and printing it beside "could not be probed" would
        // be the same sentence disagreeing with itself.
        tier: probed ? profile?.tier || null : null,
        hostMeasured: probed,
        hostNote: probed
            ? null
            : `This machine could not be probed, so the figures shown assume a conservative ${assumedMemoryGB} GB rather than a measurement.`,
    };
}

/**
 * Probe on demand, then describe.
 *
 * `getHardwareProfile()` only ever ran from the setup wizard's POST and the
 * weekly assessor, so in an ordinary session nothing had set the profile and
 * every size verdict on a 128 GB machine was computed against 8 GB. It caches
 * into config, so this costs once per process.
 */
export async function describeHost() {
    let profile = systemHardwareProfile;
    if (!profile?.effectiveMemoryGB && !profile?.vramGB) {
        try {
            const { getHardwareProfile } = await import('./index.js');
            profile = await getHardwareProfile();
        } catch {
            /* hostFromProfile labels the result rather than asserting one */
        }
    }
    return hostFromProfile(profile);
}

/**
 * The model sizes this host can be expected to run well, in billions of
 * parameters.
 *
 * ── WHY THIS IS BANDS AND NOT A FORMULA ─────────────────────────────────────
 * The number that matters to an operator choosing a model is "roughly how big",
 * and a computed 11.3B would be a precision the inputs do not support: the
 * weights-per-parameter figure is an estimate, the KV cache depends on a context
 * window nobody has chosen yet, and the runtime reserve is a floor rather than a
 * model of one. Bands say what is known at the resolution it is known.
 *
 * `comfortable` is what fits in graphics memory. `limit` is what fits at all,
 * with the spill stated. On a machine where those differ the difference IS the
 * advice, which is why both are returned rather than one blended figure.
 */
export function modelEnvelopeForHost(host) {
    const vram = Number(host?.vramGB);
    const system = Number(host?.systemMemoryGB ?? host?.headroomGB);
    const unified = host?.isUnifiedMemory === true;

    // 0.62 GB per billion parameters at Ollama's default quantisation, the same
    // figure recommendationFit.js uses and for the same stated reason. One GB is
    // reserved on the card for the KV cache and the runtime.
    const toParams = (gb) => (Number.isFinite(gb) && gb > 0 ? gb / 0.62 : null);

    const gpuPool = unified || !Number.isFinite(vram) ? system : Math.max(0, vram - 1);
    const comfortable = toParams(gpuPool);
    const limit = toParams(system);

    // ── THE BANDS NAME A SIZE AND NOTHING ELSE ──────────────────────────────
    // Two of them used to read "up to 27B" and "up to 32B", which rendered as
    // "Up to up to 32B will load by spilling into system memory" once the
    // sentence around them added its own qualifier. Invisible in the source,
    // obvious on the page — which is why this was read off the running screen.
    // A value that carries part of its sentence cannot be put in another one.
    const band = (n) => {
        if (n === null) return null;
        if (n < 2) return '1B';
        if (n < 4) return '3B';
        if (n < 9) return '7B to 8B';
        if (n < 15) return '9B to 14B';
        if (n < 30) return '27B';
        if (n < 40) return '32B';
        return '70B or larger';
    };

    return {
        comfortableParams: comfortable,
        limitParams: limit,
        comfortable: band(comfortable),
        limit: band(limit),
        // True when spilling into system memory buys a genuinely larger model.
        // When it does not, saying "max limit" would name the same band twice.
        spillAddsHeadroom: comfortable !== null && limit !== null && band(limit) !== band(comfortable),
        basis: host?.hostMeasured ? (host?.hostSource === 'declared' ? 'declared' : 'measured') : 'assumed',
    };
}
