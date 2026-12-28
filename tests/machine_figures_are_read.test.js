/**
 * tests/machine_figures_are_read.test.js
 * ---------------------------------------
 * The console showed DISK 42 % on every machine because 42 was typed into the
 * code, and VRAM 171798650978 % because a broken driver was believed.
 */

import fs from 'fs/promises';

import { VAULT_DIR } from '../config/index.js';
import { getPcDiagnostics, percentOf } from '../src/hardware/system.js';

test('a reading that cannot be a percentage is not known', () => {
    expect(percentOf(17592181860172, 10240)).toBeNull();
    expect(percentOf(undefined, 10240)).toBeNull();
    expect(percentOf(5, 0)).toBeNull();
    expect(percentOf(-1, 10)).toBeNull();
    expect(percentOf(0, 10240)).toBe(0);
    expect(percentOf(2560, 10240)).toBe(25);
});

test('the disk figure is the disk', async () => {
    await fs.mkdir(VAULT_DIR, { recursive: true });
    const { blocks, bfree } = await fs.statfs(VAULT_DIR);
    const { disk } = await getPcDiagnostics();
    expect(Math.abs(disk - ((blocks - bfree) / blocks) * 100)).toBeLessThan(2);
});

test('the first processor reading is not known, because it takes two to measure one', async () => {
    const fresh = await import(`../src/hardware/system.js?first`);
    expect((await fresh.getPcDiagnostics()).cpu).toBeNull();
});
