/**
 * tests/hardware_cpu_brand_empty.test.js
 * ---------------------------------------
 * The CPU label is the OS's own name for the processor, and an empty one is
 * recorded as unknown, not as a measured empty string.
 *
 * The 2.10.9 walk (HANDOVER §148.4): in Windows Sandbox `systeminformation`
 * reported an empty brand, the profile still said `probed: true`, and Setup
 * printed a CPU label over nothing. Every reader already treats null as "not
 * established"; an empty string slipped past all of them.
 *
 * The 2.11.0 walk: `systeminformation` turned "12th Gen Intel(R) Core(TM)
 * i9-12900K" into "Gen Intel® Core™ i9-12900K". `os.cpus()` carries the
 * unparsed name, so it is preferred and the library is the fallback.
 */

import { jest } from '@jest/globals';
import realOs from 'os';

let brand = '';
let osModel = '';
jest.unstable_mockModule('systeminformation', () => ({
    default: {
        cpu: async () => ({ brand }),
        mem: async () => ({ total: 8 * 1024 ** 3 }),
        graphics: async () => ({ controllers: [] }),
    },
}));
jest.unstable_mockModule('os', () => {
    const mocked = { ...realOs, cpus: () => [{ model: osModel }] };
    return { ...mocked, default: mocked };
});

const { getHardwareProfile, cpuLabel } = await import('../src/hardware/index.js');

test('an empty brand from both sources becomes null, and the probe still counts as a measurement', async () => {
    brand = '';
    osModel = '';
    const p = await getHardwareProfile();
    expect(p.cpuBrand).toBeNull();
    expect(p.probed).toBe(true);
});

test('whitespace is not a brand either', async () => {
    brand = '   ';
    osModel = '  ';
    expect((await getHardwareProfile()).cpuBrand).toBeNull();
});

test("the OS name wins over the library's parse, which drops a leading generation", async () => {
    brand = 'Gen Intel® Core™ i9-12900K';
    osModel = '12th Gen Intel(R) Core(TM) i9-12900K';
    expect((await getHardwareProfile()).cpuBrand).toBe('12th Gen Intel Core i9-12900K');
});

test("the library's brand is the fallback when the OS gives none", async () => {
    brand = 'Intel(R) Core(TM) i9-12900K';
    osModel = '';
    expect((await getHardwareProfile()).cpuBrand).toBe('Intel Core i9-12900K');
});

test('cpuLabel drops trademark marks and padding, nothing else', () => {
    expect(cpuLabel('', 'AMD Ryzen 9 7950X 16-Core Processor            ')).toBe(
        'AMD Ryzen 9 7950X 16-Core Processor',
    );
    expect(cpuLabel('Apple M2 Pro', undefined)).toBe('Apple M2 Pro');
    expect(cpuLabel(null, null)).toBeNull();
});
