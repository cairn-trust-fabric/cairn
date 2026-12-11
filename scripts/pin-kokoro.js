/**
 * scripts/pin-kokoro.js
 * ----------------------
 * Record SHA-256 pins for the Kokoro artefacts.
 *
 * The installer refuses to fetch anything until every artefact has a pin, so this
 * is the step that makes the offline voice installable at all. Run it once per
 * release, from a machine you trust, and commit the result.
 *
 * WHY THIS IS A DELIBERATE HUMAN STEP
 * It would be easy to have the app hash whatever it downloaded and record that as
 * the pin. That is worth naming as the wrong thing to build: a checksum computed
 * from the artefact it is meant to check proves only that the file did not change
 * between two moments in the same download. It would produce a green tick and no
 * security whatsoever, which is worse than no check, because the tick gets believed.
 *
 * A pin is only meaningful if it was established independently — on a trusted
 * machine, at a known good moment, by someone accountable for it.
 *
 * Usage:
 *   node scripts/pin-kokoro.js            fetch from Hugging Face and print pins
 *   node scripts/pin-kokoro.js <dir>      hash a local directory instead
 */

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import os from 'os';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_URL = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main';

async function sha256(file) {
    const h = crypto.createHash('sha256');
    for await (const c of fs.createReadStream(file)) h.update(c);
    return h.digest('hex');
}

async function main() {
    const { VARIANTS, COMMON_FILES } = await import(
        `file://${path.join(ROOT, 'src/voice/kokoroInstaller.js')}`
    );

    const localDir = process.argv[2] || null;
    const rels = [
        ...Object.values(VARIANTS).map((v) => `onnx/${v.quant}`),
        ...COMMON_FILES.map((f) => f.rel),
    ];

    const work = localDir || (await fsp.mkdtemp(path.join(os.tmpdir(), 'kokoro-pin-')));
    const pins = {};

    for (const rel of rels) {
        const abs = path.join(work, rel);
        if (!localDir) {
            process.stdout.write(`  fetching ${rel} … `);
            await fsp.mkdir(path.dirname(abs), { recursive: true });
            const res = await fetch(`${BASE_URL}/${rel}`, { redirect: 'follow' });
            if (!res.ok) {
                console.log(`HTTP ${res.status} — skipped`);
                continue;
            }
            await fsp.writeFile(abs, Buffer.from(await res.arrayBuffer()));
            process.stdout.write('ok\n');
        }
        try {
            pins[rel] = await sha256(abs);
        } catch (e) {
            console.log(`  ${rel}: not found (${e.code})`);
        }
    }

    console.log('\nPins — paste these into src/voice/kokoroInstaller.js:\n');
    for (const [rel, hash] of Object.entries(pins)) {
        console.log(`  ${rel.padEnd(34)} ${hash}`);
    }
    console.log(
        `\nRecord the date and the source you fetched from alongside them. A pin with no\n` +
            `provenance is a number someone has to take on trust.\n`,
    );
}

main().catch((e) => {
    console.error(`[PIN] Failed: ${e.message}`);
    process.exit(1);
});
