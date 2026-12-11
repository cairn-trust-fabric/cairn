import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Standard CRC32 table for PNG chunk checksums
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c;
}

function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
    const len = data.length;
    const buf = Buffer.alloc(8 + len + 4);
    buf.writeUInt32BE(len, 0);
    buf.write(type, 4, 4, 'ascii');
    data.copy(buf, 8);
    const typeAndData = buf.subarray(4, 8 + len);
    const crcVal = crc32(typeAndData);
    buf.writeUInt32BE(crcVal, 8 + len);
    return buf;
}

function create256x256PNG() {
    const width = 256;
    const height = 256;

    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // IHDR Data (13 bytes): width (4), height (4), depth (1), color (1), comp (1), filter (1), interlace (1)
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(width, 0);
    ihdrData.writeUInt32BE(height, 4);
    ihdrData[8] = 8; // bit depth
    ihdrData[9] = 6; // RGBA color type
    ihdrData[10] = 0; // compression
    ihdrData[11] = 0; // filter
    ihdrData[12] = 0; // interlace

    const ihdrChunk = makeChunk('IHDR', ihdrData);

    // Raw image data: 256 scanlines, each having 1 filter byte (0) + 256 * 4 bytes RGBA
    const rowSize = 1 + width * 4;
    const rawData = Buffer.alloc(height * rowSize);

    const cx = 128;
    const cy = 128;

    for (let y = 0; y < height; y++) {
        const offset = y * rowSize;
        rawData[offset] = 0; // Filter type 0 (None)
        for (let x = 0; x < width; x++) {
            const pxOffset = offset + 1 + x * 4;

            const dx = x - cx;
            const dy = y - cy;
            const dist = Math.sqrt(dx * dx + dy * dy);
            const angle = Math.atan2(dy, dx) * (180 / Math.PI); // -180 to 180

            let r = 15,
                g = 23,
                b = 42,
                a = 255;

            // Squircle mask (corner radius ~120)
            const cornerDist = Math.pow(Math.abs(dx), 2.2) + Math.pow(Math.abs(dy), 2.2);
            const maxCorner = Math.pow(116, 2.2);

            if (cornerDist > maxCorner + 3000) {
                // Transparent background outside icon border
                r = 0;
                g = 0;
                b = 0;
                a = 0;
            } else if (cornerDist >= maxCorner - 1000) {
                // Glowing cyan border edge
                r = 56;
                g = 189;
                b = 248;
                a = 240;
            } else {
                // Dark slate background gradient
                r = Math.floor(15 + (y / height) * 15);
                g = Math.floor(23 + (y / height) * 20);
                b = Math.floor(42 + (x / width) * 35);

                // Cyber Outer Ring (dist 88..98)
                if (dist >= 88 && dist <= 98) {
                    const glow = 1 - Math.abs(dist - 93) / 5;
                    r = Math.floor(r + (14 - r) * glow);
                    g = Math.floor(g + (165 - g) * glow);
                    b = Math.floor(b + (233 - b) * glow);
                }

                // Stylized CAIRN 'C' Emblem (Arc radius 44..72, gap at right)
                if (dist >= 44 && dist <= 72 && (angle < -35 || angle > 35)) {
                    const thicknessT = 1 - Math.abs(dist - 58) / 14;
                    const colorT = (angle + 180) / 360;
                    const er = Math.floor(16 + colorT * 40);
                    const eg = Math.floor(185 + (1 - colorT) * 60);
                    const eb = Math.floor(248 - colorT * 100);

                    r = Math.floor(r + (er - r) * thicknessT);
                    g = Math.floor(g + (eg - g) * thicknessT);
                    b = Math.floor(b + (eb - b) * thicknessT);
                }

                // Center Illuminated Diamond Core (dist 0..20)
                if (dist <= 20) {
                    const coreT = 1 - dist / 20;
                    r = Math.floor(r + (248 - r) * coreT);
                    g = Math.floor(g + (250 - g) * coreT);
                    b = Math.floor(b + (255 - b) * coreT);
                }
            }

            rawData[pxOffset] = r;
            rawData[pxOffset + 1] = g;
            rawData[pxOffset + 2] = b;
            rawData[pxOffset + 3] = a;
        }
    }

    const compressed = zlib.deflateSync(rawData);
    const idatChunk = makeChunk('IDAT', compressed);
    const iendChunk = makeChunk('IEND', Buffer.alloc(0));

    return Buffer.concat([signature, ihdrChunk, idatChunk, iendChunk]);
}

// Convert 256x256 PNG buffer into a valid ICO container buffer
function pngToIco(pngBuffer) {
    const iconDir = Buffer.alloc(6);
    iconDir.writeUInt16LE(0, 0); // Reserved
    iconDir.writeUInt16LE(1, 2); // Image type (1 = ICO)
    iconDir.writeUInt16LE(1, 4); // Number of images (1)

    const iconEntry = Buffer.alloc(16);
    iconEntry[0] = 0; // Width 256 (0 means 256 in ICO spec)
    iconEntry[1] = 0; // Height 256 (0 means 256 in ICO spec)
    iconEntry[2] = 0; // Color count
    iconEntry[3] = 0; // Reserved
    iconEntry.writeUInt16LE(1, 4); // Color planes
    iconEntry.writeUInt16LE(32, 6); // Bits per pixel
    iconEntry.writeUInt32BE(pngBuffer.length, 8); // Size of image data
    iconEntry.writeUInt32LE(22, 12); // Offset of image data (6 header + 16 entry = 22)

    return Buffer.concat([iconDir, iconEntry, pngBuffer]);
}

const assetsDir = path.join(__dirname, '..', 'public', 'assets');
if (!fs.existsSync(assetsDir)) {
    fs.mkdirSync(assetsDir, { recursive: true });
}

const png256 = create256x256PNG();
const ico256 = pngToIco(png256);

fs.writeFileSync(path.join(assetsDir, 'icon.png'), png256);
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico256);

console.log('[Assets] Successfully generated valid 256x256 icon.png and icon.ico!');
