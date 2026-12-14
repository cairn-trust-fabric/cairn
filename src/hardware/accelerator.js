/**
 * src/hardware/accelerator.js
 * ----------------------------
 * Is there something on this machine that can actually run a model?
 *
 * ── WHY A NUMBER WAS NOT ENOUGH ─────────────────────────────────────────────
 *
 * The profile derived graphics memory by summing every controller's `vram` and
 * treating a non-zero total as discrete graphics:
 *
 *     const rawVramGB = controllers.reduce((a, c) => a + (c.vram || 0), 0) / 1024;
 *     const isUnified = brand.includes('apple') || rawVramGB === 0;
 *
 * On a VMware Workstation VDI — which is how an enterprise actually pilots this
 * — the virtual SVGA adapter reports 256 MB. That is a **display** adapter with
 * no compute capability at all, and the arithmetic turned it into a graphics card
 * with 0.25 GB. `assessPlacement` then computed `usableVram = max(0, 0.25 - 1)`
 * = 0 and reported every model, down to a 1.3 GB one, as `spill_to_system_ram`.
 *
 * A spill from a card that does not exist. Measured on the reported install:
 * every model spilled where every model should have been judged on system memory.
 *
 * ── THE DISTINCTION THAT MATTERS ────────────────────────────────────────────
 *
 * Three different facts, which a single VRAM number cannot express:
 *
 *   discrete    A card with its own memory. Over-commit is a hard OOM.
 *   integrated  Shares system memory. There is one pool and no spill to model.
 *   virtual     A display adapter in a VM. No compute. Inference runs on CPU.
 *   none        Nothing was found, or nothing could be read.
 *
 * `none` and `virtual` both mean **there is no graphics memory budget**, and the
 * honest representation is `vramGB: null` rather than a small number. The fleet
 * already handles a null correctly and says why — *"not knowing how much graphics
 * memory a machine has is not evidence that a model would spill"* — so making the
 * data honest is enough; no branch downstream has to learn about VMs.
 *
 * ── WHAT THIS DOES NOT DO ───────────────────────────────────────────────────
 *
 * It does not test that inference works. A card can be present, listed, and
 * unusable — wrong driver, no CUDA runtime, a GPU the hypervisor exposes but does
 * not pass through. This reports what the machine SAYS it has, and the benchmark
 * is what establishes what it can do. Saying otherwise would be the same
 * over-claim the number version made, one level up.
 */

/**
 * Vendors and model strings that mean "this is a virtual display adapter".
 *
 * Matched on the controller's own vendor/model strings rather than on whether the
 * host looks virtualised: a VM with a passed-through RTX card is a real
 * accelerator, and refusing it because the machine is a guest would be the
 * opposite error.
 */
const VIRTUAL_ADAPTERS =
    /vmware|svga(ii|3d)?\b|virtualbox|vbox|hyper-?v|microsoft (basic|remote) display|parallels|qemu|virtio|citrix|spice|red hat|standard vga|remote desktop/i;

/** Vendors whose cards carry their own memory. */
const DISCRETE_VENDORS = /nvidia|advanced micro devices|\bamd\b|\bati\b/i;

/** Integrated graphics, which share system memory rather than having their own. */
const INTEGRATED =
    /\b(uhd|iris|hd graphics|vega \d+ graphics|radeon graphics|adreno|mali)\b|intel.*graphics/i;

export const ACCELERATOR = {
    DISCRETE: 'discrete',
    INTEGRATED: 'integrated',
    UNIFIED: 'unified',
    VIRTUAL: 'virtual',
    NONE: 'none',
};

/**
 * Classify one graphics controller.
 *
 * Order matters: a virtual adapter can carry a vendor string that looks discrete
 * (VMware reports "VMware SVGA 3D" under a vendor of "VMware, Inc."), so the
 * virtual test runs first.
 */
export function classifyController(controller = {}) {
    const text = `${controller.vendor || ''} ${controller.model || ''}`.trim();
    const vramGB = Number(controller.vram) > 0 ? Number(controller.vram) / 1024 : null;
    const name = controllerName(controller);

    if (!text) return { kind: ACCELERATOR.NONE, vramGB: null, name: null };
    if (VIRTUAL_ADAPTERS.test(text)) return { kind: ACCELERATOR.VIRTUAL, vramGB: null, name };
    if (INTEGRATED.test(text)) return { kind: ACCELERATOR.INTEGRATED, vramGB: null, name };
    if (DISCRETE_VENDORS.test(text)) return { kind: ACCELERATOR.DISCRETE, vramGB, name };

    // Unrecognised. Not claimed as discrete on the strength of a VRAM figure,
    // because that is exactly the inference that turned a VMware display adapter
    // into a graphics card.
    return { kind: ACCELERATOR.NONE, vramGB: null, name };
}

/**
 * The label shown for a controller. Classification still reads vendor and
 * model together; only the display changes. Windows usually repeats the vendor
 * at the start of the model ("Microsoft" + "Microsoft Remote Display Adapter",
 * "NVIDIA" + "NVIDIA GeForce RTX 3080"), and joining the two printed it twice.
 * The vendor is kept only when the model does not already begin with its
 * first word, so "Advanced Micro Devices, Inc." + "AMD Radeon RX 7900" is
 * unchanged.
 */
export function controllerName(controller = {}) {
    const vendor = String(controller.vendor || '').trim();
    const model = String(controller.model || '').trim();
    if (!model) return vendor || null;
    const firstWord = vendor.split(/[\s,]+/)[0]?.toLowerCase();
    if (!vendor || (firstWord && model.toLowerCase().startsWith(firstWord))) return model;
    return `${vendor} ${model}`;
}

/**
 * What will run inference on this machine.
 *
 * Takes the BEST accelerator rather than the sum of all of them. Two cards cannot
 * pool their memory for one model, so summing a 256 MB display adapter and a
 * 10 GB card describes a 10.25 GB card that nobody has.
 */
export function describeAcceleration(controllers = [], cpuBrand = '', ramGB = null) {
    if (/apple/i.test(cpuBrand)) {
        return {
            kind: ACCELERATOR.UNIFIED,
            name: cpuBrand,
            vramGB: Number.isFinite(ramGB) ? ramGB : null,
            computeCapable: true,
            summary: 'Apple unified memory — graphics and system memory are the same pool.',
        };
    }

    const seen = controllers.map(classifyController);
    const discrete = seen
        .filter((c) => c.kind === ACCELERATOR.DISCRETE && Number.isFinite(c.vramGB))
        .sort((a, b) => b.vramGB - a.vramGB)[0];

    if (discrete) {
        return {
            kind: ACCELERATOR.DISCRETE,
            name: discrete.name,
            vramGB: discrete.vramGB,
            computeCapable: true,
            summary: `${discrete.name} with ${discrete.vramGB.toFixed(1)} GB of its own memory.`,
        };
    }

    const integrated = seen.find((c) => c.kind === ACCELERATOR.INTEGRATED);
    if (integrated) {
        return {
            kind: ACCELERATOR.INTEGRATED,
            name: integrated.name,
            // Null, not a carve-out. Integrated graphics share system memory, so
            // there is no separate budget to spill out of.
            vramGB: null,
            computeCapable: true,
            summary: `${integrated.name} — integrated, sharing system memory. Models are judged against RAM.`,
        };
    }

    const virtual = seen.find((c) => c.kind === ACCELERATOR.VIRTUAL);
    if (virtual) {
        return {
            kind: ACCELERATOR.VIRTUAL,
            name: virtual.name,
            vramGB: null,
            computeCapable: false,
            summary: `${virtual.name} — a virtual display adapter, not an accelerator. Inference will run on the CPU.`,
        };
    }

    return {
        kind: ACCELERATOR.NONE,
        name: seen.find((c) => c.name)?.name || null,
        vramGB: null,
        computeCapable: false,
        summary: 'No graphics accelerator was identified. Inference will run on the CPU.',
    };
}
