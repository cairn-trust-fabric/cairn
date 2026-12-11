/**
 * tests/hardware_cpu_brand_empty.test.js
 * ---------------------------------------
 * An empty CPU brand is recorded as unknown, not as a measured empty string.
 *
 * The 2.10.9 walk (HANDOVER §148.4): in Windows Sandbox `systeminformation`
 * reported an empty brand, the profile still said `probed: true`, and Setup
 * printed a CPU label over nothing. Every reader already treats null as "not
 * established"; an empty string slipped past all of them.
 */

import { jest } from '@jest/globals';

let brand = '';
jest.unstable_mockModule('systeminformation', () => ({
    default: {
        cpu: async () => ({ brand }),
        mem: async () => ({ total: 8 * 1024 ** 3 }),
        graphics: async () => ({ controllers: [] }),
    },
}));

const { getHardwareProfile } = await import('../src/hardware/index.js');

test('an empty brand becomes null, and the probe still counts as a measurement', async () => {
    brand = '';
    const p = await getHardwareProfile();
    expect(p.cpuBrand).toBeNull();
    expect(p.probed).toBe(true);
});

test('whitespace is not a brand either', async () => {
    brand = '   ';
    expect((await getHardwareProfile()).cpuBrand).toBeNull();
});

test('a real brand is kept as reported', async () => {
    brand = 'Intel(R) Core(TM) i9-12900K';
    expect((await getHardwareProfile()).cpuBrand).toBe('Intel(R) Core(TM) i9-12900K');
});
