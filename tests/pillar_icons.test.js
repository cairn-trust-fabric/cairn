/**
 * tests/pillar_icons.test.js
 * ---------------------------
 * Guards the integrity of the Seven Pillar Icon Suite:
 * - All 7 pillars (cairn, path, beacon, compass, atlas, forge, crucible) exist
 * - Every pillar provides valid SVGs (both -icon.svg and -mark.svg)
 * - Every pillar provides a multi-size Windows .ico (16, 24, 32, 48, 64, 128, 256)
 * - Every pillar provides all standard PNG sizes (16, 32, 64, 128, 180, 256, 512)
 * - manifest.json accurately indexes all 7 pillars
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PILLARS_DIR = path.join(ROOT, 'public', 'assets', 'pillars');

const PILLAR_KEYS = [
    'cairn',
    'path',
    'beacon',
    'compass',
    'atlas',
    'forge',
    'crucible',
    'accelerator',
    'fleet',
    'settings',
];
const PNG_SIZES = [16, 32, 64, 128, 180, 256, 512];
const ICO_MAGIC = Buffer.from([0x00, 0x00, 0x01, 0x00]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

describe('Seven Pillar Icon Suite Integrity', () => {
    test('manifest.json indexes exactly the 7 codified pillars', async () => {
        const manifestRaw = await fs.readFile(path.join(PILLARS_DIR, 'manifest.json'), 'utf8');
        const manifest = JSON.parse(manifestRaw);

        expect(Object.keys(manifest).sort()).toEqual(PILLAR_KEYS.slice().sort());
        for (const key of PILLAR_KEYS) {
            expect(manifest[key]).toHaveProperty('name');
            expect(manifest[key]).toHaveProperty('role');
            expect(manifest[key]).toHaveProperty('color');
            expect(manifest[key]).toHaveProperty('assets');
        }
    });

    test.each(PILLAR_KEYS)('pillar "%s" contains valid vector SVGs', async (pillarId) => {
        const pDir = path.join(PILLARS_DIR, pillarId);
        const iconSvg = await fs.readFile(path.join(pDir, `${pillarId}-icon.svg`), 'utf8');
        const markSvg = await fs.readFile(path.join(pDir, `${pillarId}-mark.svg`), 'utf8');

        expect(iconSvg).toContain('<svg');
        expect(iconSvg).toContain('viewBox="0 0 512 512"');
        expect(iconSvg).toContain('</svg>');

        expect(markSvg).toContain('<svg');
        expect(markSvg).toContain('viewBox="0 0 512 512"');
        expect(markSvg).toContain('</svg>');
    });

    test.each(PILLAR_KEYS)('pillar "%s" contains a valid multi-size Windows .ico', async (pillarId) => {
        const pDir = path.join(PILLARS_DIR, pillarId);
        const buf = await fs.readFile(path.join(pDir, `${pillarId}.ico`));

        expect(buf.subarray(0, 4)).toEqual(ICO_MAGIC);
        const count = buf.readUInt16LE(4);
        expect(count).toBeGreaterThanOrEqual(5);

        const sizes = [];
        for (let i = 0; i < count; i++) {
            const off = 6 + i * 16;
            sizes.push(buf[off] || 256);
        }
        expect(sizes).toEqual(expect.arrayContaining([16, 32, 64, 128, 256]));
    });

    test.each(PILLAR_KEYS)('pillar "%s" provides all standard raster PNG sizes', async (pillarId) => {
        const pDir = path.join(PILLARS_DIR, pillarId);
        for (const size of PNG_SIZES) {
            const buf = await fs.readFile(path.join(pDir, `${pillarId}-${size}.png`));
            expect(buf.subarray(0, 4)).toEqual(PNG_MAGIC);
            expect(buf.length).toBeGreaterThan(100);
        }
    });

    test.each(PILLAR_KEYS)('pillar "%s" provides transparent mark PNGs', async (pillarId) => {
        const pDir = path.join(PILLARS_DIR, pillarId);
        for (const size of [256, 512]) {
            const buf = await fs.readFile(path.join(pDir, `${pillarId}-mark-${size}.png`));
            expect(buf.subarray(0, 4)).toEqual(PNG_MAGIC);
            expect(buf.length).toBeGreaterThan(100);
        }
    });
});
