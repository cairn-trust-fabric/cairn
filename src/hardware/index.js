import si from 'systeminformation';
import os from 'os';
import { setSystemHardwareProfile } from '../../config/index.js';

/**
 * The processor's name as the operating system reports it.
 *
 * systeminformation's `brand` mangles names that start with a number: on this
 * project's own desktop it turned "12th Gen Intel(R) Core(TM) i9-12900K" into
 * "Gen Intel® Core™ i9-12900K", and Setup showed that. Node's `os.cpus()` model
 * is the unparsed OS string (the registry on Windows, /proc/cpuinfo on Linux),
 * so it is preferred; the library's value is only the fallback. Trademark marks
 * and padding are dropped because they are noise in a label, not information.
 * Empty from both is null — "not established", as before.
 */
export function cpuLabel(siBrand, osModel) {
    const tidy = (s) =>
        String(s ?? '')
            .replace(/\((?:R|TM|C)\)|[®™©]/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
    return tidy(osModel) || tidy(siBrand) || null;
}

/**
 * What build formats can this host actually load?
 *
 * A model tag's suffix encodes a PLATFORM constraint, not a size trade-off:
 * `muse-glimmer:30b-mlx` runs on Apple Silicon and nowhere else, `-nvfp4` wants
 * NVIDIA. Without these tags, model selection offers a Windows operator an MLX
 * build that will never load. See src/fleet/modelLibrary.js.
 *
 * Derived from what is observed, never assumed: an absent GPU controller yields
 * no vendor tag rather than a guessed one, and a variant needing that vendor is
 * then reported as unsupported instead of quietly recommended.
 */
export function derivePlatformTags(controllers = [], platform = process.platform, arch = os.arch()) {
    const tags = [];
    if (platform === 'darwin' && arch === 'arm64') tags.push('darwin-arm64');
    for (const c of controllers) {
        const v = `${c?.vendor || ''} ${c?.model || ''}`.toLowerCase();
        if (v.includes('nvidia') && !tags.includes('nvidia')) tags.push('nvidia');
        if (
            (v.includes('amd') || v.includes('advanced micro') || v.includes('radeon')) &&
            !tags.includes('amd')
        )
            tags.push('amd');
        if (v.includes('intel') && !tags.includes('intel')) tags.push('intel');
    }
    return tags;
}

import { describeAcceleration, ACCELERATOR } from './accelerator.js';

export let systemHardwareProfile = null;

export async function getHardwareProfile() {
    try {
        const cpu = await si.cpu();
        const mem = await si.mem();
        const graphics = await si.graphics();

        const ramGB = Math.floor(mem.total / 1024 ** 3);

        // ── WHAT WILL ACTUALLY RUN A MODEL ──────────────────────────────────
        // This used to sum every controller's `vram` and treat a non-zero total
        // as discrete graphics. On a VMware Workstation VDI -- which is how an
        // enterprise pilots this -- the virtual SVGA adapter reports 256 MB, so
        // the machine was described as having a graphics card with 0.25 GB.
        // `assessPlacement` then computed usableVram = max(0, 0.25 - 1) = 0 and
        // reported every model, down to a 1.3 GB one, as spilling out of graphics
        // memory that does not exist.
        //
        // It also SUMMED, so an iGPU beside a 24 GB card described a 24.13 GB card
        // nobody has. Two cards cannot pool their memory for one model.
        //
        // `describeAcceleration` takes the best real accelerator and returns
        // `vramGB: null` when there is no graphics-memory budget to speak of.
        // Null is already handled correctly downstream, and for a stated reason:
        // not knowing how much graphics memory a machine has is not evidence that
        // a model would spill.
        const acceleration = describeAcceleration(graphics.controllers, cpu.brand, ramGB);
        const vramGB = acceleration.vramGB;
        const isUnified = acceleration.kind === ACCELERATOR.UNIFIED;

        // The pool a model is actually judged against. With no discrete card that
        // is system memory, which is the honest answer rather than a small number
        // dressed as graphics memory.
        const effectiveMemoryGB = Math.max(Number.isFinite(vramGB) ? vramGB : 0, Math.floor(ramGB * 0.8));

        let tier = 'C';
        if (effectiveMemoryGB >= 128) tier = 'S+';
        else if (effectiveMemoryGB >= 64) tier = 'S';
        else if (effectiveMemoryGB >= 32) tier = 'A';
        else if (effectiveMemoryGB >= 16) tier = 'B';

        systemHardwareProfile = {
            // A brand is reported by the OS, and some report none: Windows Sandbox
            // returned an empty string on the 2.10.9 walk, and Setup printed a CPU
            // label over a blank. Empty is NOT a measurement of anything, so it is
            // recorded as null -- which every reader here already handles as
            // "not established" (host.js, the Model Fleet panel, Setup).
            cpuBrand: cpuLabel(cpu.brand, os.cpus()?.[0]?.model),
            ramGB,
            vramGB,
            effectiveMemoryGB,
            tier,
            // Every figure above came off this machine. The catch below returns
            // the same field names with invented values, and without this flag
            // the two are indistinguishable to every caller — which is how a
            // failed probe came to be reported as "8 GB of measured headroom".
            probed: true,
            // Computed here since the first version of this function and then
            // discarded, which mattered once ADR-0014 made it decision-relevant.
            // On discrete VRAM an over-commit is a hard OOM; on unified memory it
            // is eviction and swap — correct answers, far slower, nothing thrown,
            // every health check green. Those need different handling, so the
            // distinction has to leave this function.
            isUnifiedMemory: isUnified,
            // What will run inference, named. A number cannot distinguish a
            // virtual display adapter from a small graphics card, and the setup
            // wizard has to tell an operator which one they have before they
            // spend twenty minutes downloading models.
            acceleration,
            platformTags: derivePlatformTags(graphics.controllers),
        };

        setSystemHardwareProfile(systemHardwareProfile);
        return systemHardwareProfile;
    } catch (e) {
        // ── A FALLBACK THAT DOES NOT PRETEND TO BE A MEASUREMENT ─────────────
        // These numbers describe a plausible small machine and nothing probed
        // them. `probed: false` is the only thing separating this object from
        // the real one, so it is load-bearing: `hostFromProfile` refuses to
        // print a tier or the word "measured" without it, and the panel says
        // the figures are assumed. Deleting the flag restores a defect where a
        // 128 GB host was filtered as an 8 GB laptop with nothing saying so.
        systemHardwareProfile = {
            cpuBrand: 'Unknown',
            ramGB: 8,
            vramGB: 8,
            effectiveMemoryGB: 8,
            tier: 'C',
            probed: false,
            probeError: e?.message || String(e),
            // Unknown, not false. Claiming discrete memory here would let a
            // variant be recommended on evidence that was never gathered.
            isUnifiedMemory: null,
            // Unknown, like every other figure in this branch. An absent probe is
            // not evidence of absent hardware.
            acceleration: {
                kind: 'unknown',
                name: null,
                vramGB: null,
                computeCapable: null,
                summary:
                    'The hardware probe did not run, so nothing is known about acceleration on this machine.',
            },
            platformTags: [],
        };
        setSystemHardwareProfile(systemHardwareProfile);
        return systemHardwareProfile;
    }
}
