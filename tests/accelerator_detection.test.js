/**
 * tests/accelerator_detection.test.js
 * ------------------------------------
 * What will actually run a model, and what will not.
 *
 * ── WHAT THE CLAIM IS ───────────────────────────────────────────────────────
 *
 * That the hardware profile describes the accelerator a machine HAS, rather than
 * inferring one from a VRAM number. The number was not enough, and the case that
 * proved it is the one an enterprise will hit first.
 *
 * On a VMware Workstation VDI the virtual SVGA adapter reports 256 MB. The old
 * profile summed every controller's `vram` and treated a non-zero total as
 * discrete graphics, so the machine was described as a graphics card with
 * 0.25 GB. `assessPlacement` then computed `usableVram = max(0, 0.25 - 1) = 0`
 * and reported every model — down to a 1.3 GB one — as spilling out of graphics
 * memory that does not exist.
 *
 * ── WHAT WOULD PASS A BAD VERSION OF THIS SUITE ─────────────────────────────
 *
 * A classifier that answered "no accelerator" for everything. It would fix the VM
 * case and destroy the machine that actually has a card, so the load-bearing
 * tests are [1] and [6]: a real discrete card is still found, with its own
 * memory, and a passed-through card in a VM is not dismissed for being in a VM.
 */

import {
    describeAcceleration,
    classifyController,
    controllerName,
    ACCELERATOR,
} from '../src/hardware/accelerator.js';
import { assessVariant } from '../src/fleet/modelLibrary.js';

const NVIDIA = { vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 3080', vram: 10240 };
const VMWARE = { vendor: 'VMware, Inc.', model: 'VMware SVGA 3D', vram: 256 };
const INTEL_IGPU = { vendor: 'Intel Corporation', model: 'Intel(R) UHD Graphics 770', vram: 128 };

describe('an accelerator is identified, not inferred from a number', () => {
    test('[1] a discrete card is found, with its own memory', () => {
        const a = describeAcceleration([NVIDIA], 'Intel Core i9-12900K', 31);
        expect(a.kind).toBe(ACCELERATOR.DISCRETE);
        expect(a.vramGB).toBe(10);
        expect(a.computeCapable).toBe(true);
    });

    test('[2] a virtual display adapter is NOT a graphics card', () => {
        // The case that started this. 256 MB of VMware SVGA is a display, and
        // reporting 0.25 GB of graphics memory is how a spill got invented.
        const a = describeAcceleration([VMWARE], 'Intel Core i9-12900K', 13);
        expect(a.kind).toBe(ACCELERATOR.VIRTUAL);
        expect(a.vramGB).toBeNull();
        expect(a.computeCapable).toBe(false);
        expect(a.summary).toMatch(/CPU/);
    });

    test('[3] integrated graphics report no separate budget', () => {
        // An iGPU shares system memory. There is no separate pool, so there is
        // nothing to spill out of, and a carve-out figure would say otherwise.
        const a = describeAcceleration([INTEL_IGPU], 'Intel Core i7', 16);
        expect(a.kind).toBe(ACCELERATOR.INTEGRATED);
        expect(a.vramGB).toBeNull();
        expect(a.computeCapable).toBe(true);
    });

    test('[4] the best card is taken, never the sum', () => {
        // Two cards cannot pool their memory for one model. Summing described a
        // 24.13 GB card that nobody has.
        const a = describeAcceleration(
            [INTEL_IGPU, { vendor: 'NVIDIA', model: 'RTX 4090', vram: 24576 }],
            'Intel',
            64,
        );
        expect(a.kind).toBe(ACCELERATOR.DISCRETE);
        expect(a.vramGB).toBe(24);

        // TWO DISCRETE cards, which is what actually distinguishes "best" from
        // "sum". The first version of this test paired an iGPU with a card, and
        // the iGPU is filtered out before the choice is made -- so summing and
        // choosing gave the same answer and a mutation restoring the sum passed.
        const two = describeAcceleration(
            [
                { vendor: 'NVIDIA', model: 'RTX 3080', vram: 10240 },
                { vendor: 'NVIDIA', model: 'RTX 4090', vram: 24576 },
            ],
            'Intel',
            64,
        );
        expect(two.vramGB).toBe(24);
        expect(two.name).toMatch(/4090/);
    });

    test('[5] Apple silicon is one pool, and says so', () => {
        const a = describeAcceleration([], 'Apple M3 Max', 64);
        expect(a.kind).toBe(ACCELERATOR.UNIFIED);
        expect(a.vramGB).toBe(64);
    });

    test('[6] a passed-through card in a VM is still a card', () => {
        // The opposite error to [2], and the one a "detect virtualisation and
        // give up" fix would make. Classification is on the CONTROLLER, never on
        // whether the host looks like a guest.
        const a = describeAcceleration([VMWARE, NVIDIA], 'Intel Core i9', 31);
        expect(a.kind).toBe(ACCELERATOR.DISCRETE);
        expect(a.vramGB).toBe(10);
    });

    test('[7] nothing recognised is "none", not a guess from vram', () => {
        const a = describeAcceleration(
            [{ vendor: 'Acme', model: 'Mystery Adapter', vram: 4096 }],
            'Some CPU',
            16,
        );
        expect(a.kind).toBe(ACCELERATOR.NONE);
        expect(a.vramGB).toBeNull();
    });

    test('[8] an empty controller list is not an accelerator', () => {
        expect(describeAcceleration([], 'Some CPU', 16).kind).toBe(ACCELERATOR.NONE);
        expect(classifyController({}).kind).toBe(ACCELERATOR.NONE);
    });
});

describe('the placement a VDI actually gets', () => {
    test('[9] models are judged against system memory, not a phantom card', () => {
        // Before: vramGB 0.25 -> usableVram 0 -> every model "spill_to_system_ram".
        // After: vramGB null -> the fleet judges against system memory and says
        // nothing about graphics, which is the reasoning already written into
        // assessPlacement for exactly this case.
        const vdi = {
            vramGB: null,
            systemMemoryGB: 10,
            headroomGB: 10,
            isUnifiedMemory: false,
            platformTags: [],
        };
        for (const sizeGB of [1.3, 1.6, 4.7]) {
            expect(assessVariant({ sizeGB, tag: 'q4' }, vdi).placement).toBe('gpu');
        }
        // And a model genuinely too large for the machine is still refused.
        expect(assessVariant({ sizeGB: 40, tag: 'q4' }, vdi).fitsInMemory).toBe(false);
    });

    test('[10] a real card still constrains what fits', () => {
        // The load-bearing negative for [9]: making the VM honest must not make
        // every machine unconstrained.
        const real = {
            vramGB: 10,
            systemMemoryGB: 24,
            headroomGB: 24,
            isUnifiedMemory: false,
            platformTags: [],
        };
        expect(assessVariant({ sizeGB: 4.7, tag: 'q4' }, real).placement).toBe('gpu');
        expect(assessVariant({ sizeGB: 20, tag: 'q4' }, real).placement).toBe('spill_to_system_ram');
    });
});

describe('the adapter label does not repeat the vendor', () => {
    // The 2.11.0 walk showed "Microsoft Microsoft Remote Display Adapter": Windows
    // repeats the vendor at the start of the model, and the two were joined.
    test('a model that already names its vendor is shown alone', () => {
        expect(controllerName({ vendor: 'Microsoft', model: 'Microsoft Remote Display Adapter' })).toBe(
            'Microsoft Remote Display Adapter',
        );
        expect(controllerName({ vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 3080' })).toBe(
            'NVIDIA GeForce RTX 3080',
        );
        expect(
            classifyController({ vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 3080', vram: 10240 }).name,
        ).toBe('NVIDIA GeForce RTX 3080');
    });

    test('a model that does not name its vendor keeps the vendor', () => {
        expect(controllerName({ vendor: 'Advanced Micro Devices, Inc.', model: 'AMD Radeon RX 7900' })).toBe(
            'Advanced Micro Devices, Inc. AMD Radeon RX 7900',
        );
        expect(controllerName({ vendor: 'VMware, Inc.', model: 'SVGA 3D' })).toBe('VMware, Inc. SVGA 3D');
    });

    test('a missing half is not invented', () => {
        expect(controllerName({ vendor: 'Intel', model: '' })).toBe('Intel');
        expect(controllerName({ vendor: '', model: 'Basic Display' })).toBe('Basic Display');
        expect(controllerName({})).toBeNull();
    });

    test('classification still reads vendor and model together', () => {
        expect(classifyController({ vendor: 'VMware, Inc.', model: 'SVGA 3D', vram: 256 }).kind).toBe(
            ACCELERATOR.VIRTUAL,
        );
    });
});
