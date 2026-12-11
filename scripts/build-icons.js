#!/usr/bin/env node
/**
 * scripts/build-icons.js
 * -----------------------
 * Rasterise the brand SVGs into every icon file the product ships.
 *
 * WHY THIS IS A SCRIPT AND NOT A CHECKED-IN BINARY
 * `build/icon.ico` and `public/assets/icon.png` were 128 KB and 318 KB binaries
 * committed in July, with no source anywhere in the tree. Changing the logo meant
 * finding whatever tool produced them, and nothing recorded what that was. The
 * SVG is now the source and these are outputs; regenerating is one command.
 *
 * THE ICON IS BUILT FROM cairn-icon.svg, NOT cairn-mark.svg
 * The mark is transparent and its stones are pale on their left faces. An app
 * icon has no control over what sits behind it — a light Windows taskbar, a
 * browser tab strip, a macOS dock — and on white the top of the stack vanishes.
 * The icon file carries its own navy plate for that reason.
 *
 * ON THE .ico ENCODER BELOW
 * Written here rather than pulled in as a dependency. An ICO is a six-byte
 * header, a sixteen-byte directory entry per image, and the image payloads; since
 * Windows Vista those payloads may be PNG, which is what sharp already produces.
 * That is forty lines. Adding a dependency to the packaging path to avoid writing
 * them would be the larger risk.
 *
 * Run:  npm run build:icons
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICON_SVG = path.join(ROOT, 'public', 'assets', 'cairn-icon.svg');
const MARK_SVG = path.join(ROOT, 'public', 'assets', 'cairn-mark.svg');

/**
 * Sizes Windows actually asks for. 16 and 32 are the ones a user sees most (tab,
 * taskbar, title bar) and the ones a logo most often fails at, so they are
 * rendered from the vector at that size rather than downscaled from 256 — a
 * downscaled 256 turns the seams between stones to grey mush.
 */
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

/** Build a Vista-style ICO whose payloads are PNGs. */
function encodeIco(images) {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0); // reserved
    header.writeUInt16LE(1, 2); // 1 = icon
    header.writeUInt16LE(images.length, 4);

    const entries = [];
    let offset = 6 + images.length * 16;
    for (const { size, data } of images) {
        const e = Buffer.alloc(16);
        // 256 is written as 0. A byte cannot hold 256, and writing 255 here is
        // the classic way to produce an icon Windows renders one pixel short.
        e.writeUInt8(size >= 256 ? 0 : size, 0);
        e.writeUInt8(size >= 256 ? 0 : size, 1);
        e.writeUInt8(0, 2); // palette size — 0 for true colour
        e.writeUInt8(0, 3); // reserved
        e.writeUInt16LE(1, 4); // colour planes
        e.writeUInt16LE(32, 6); // bits per pixel
        e.writeUInt32LE(data.length, 8);
        e.writeUInt32LE(offset, 12);
        entries.push(e);
        offset += data.length;
    }

    return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

async function render(svgPath, size) {
    const svg = await fs.readFile(svgPath);
    // `density` matters: sharp rasterises SVG through libvips at a DPI, and the
    // default 72 makes a 512-unit viewBox render at 512px and then get scaled
    // DOWN to 16, which is exactly the mush this function exists to avoid.
    const density = Math.max(72, Math.ceil((size / 512) * 72 * 12));
    return sharp(svg, { density })
        .resize(size, size, { fit: 'contain' })
        .png({ compressionLevel: 9 })
        .toBuffer();
}

async function write(target, buf) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, buf);
    console.log(`  ${path.relative(ROOT, target)}  ${(buf.length / 1024).toFixed(1)} KB`);
}

async function main() {
    console.log('Rendering icons from public/assets/cairn-icon.svg\n');

    const images = [];
    for (const size of ICO_SIZES) {
        images.push({ size, data: await render(ICON_SVG, size) });
    }

    const ico = encodeIco(images);
    await write(path.join(ROOT, 'build', 'icon.ico'), ico);
    await write(path.join(ROOT, 'public', 'assets', 'icon.ico'), ico);

    // electron-builder wants a 512 PNG for macOS and Linux.
    const png512 = await render(ICON_SVG, 512);
    await write(path.join(ROOT, 'build', 'icon.png'), png512);
    await write(path.join(ROOT, 'public', 'assets', 'icon.png'), png512);

    // Favicons. 32 covers every current browser; the 180 apple-touch size is the
    // one that gets used if anyone ever pins the local UI on iOS.
    await write(path.join(ROOT, 'public', 'assets', 'favicon-32.png'), await render(ICON_SVG, 32));
    await write(path.join(ROOT, 'public', 'assets', 'favicon-180.png'), await render(ICON_SVG, 180));

    // The transparent mark, for anywhere the navy plate would be a visible box.
    await write(path.join(ROOT, 'public', 'assets', 'cairn-mark-256.png'), await render(MARK_SVG, 256));

    // ── TRAY ICONS ──────────────────────────────────────────────────────────
    // Rendered at their final size rather than left for Electron to downscale
    // the 512. A system tray slot is 16 or 32 logical pixels; handing it a 512
    // PNG produces a soft, muddy icon beside every other application's crisp
    // one, and the stones lose their seams first.
    //
    // Both sizes ship because Windows picks by DPI: 16 at 100%, 32 at 200%.
    await write(path.join(ROOT, 'public', 'assets', 'tray-16.png'), await render(ICON_SVG, 16));
    await write(path.join(ROOT, 'public', 'assets', 'tray-32.png'), await render(ICON_SVG, 32));

    console.log('\nDone. Commit the outputs — a packaged build must not depend on this having been run.');
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
