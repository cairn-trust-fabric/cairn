/**
 * src/voice/kokoroInstaller.js
 * -----------------------------
 * Acquisition and integrity for the Kokoro-82M offline voice.
 *
 * WHAT THIS DOES AND DOES NOT DO
 * Inference happens in the renderer via kokoro-js, which runs the ONNX graph on
 * WebGPU or WebAssembly. Nothing here synthesises audio. This module exists purely
 * to get the weights onto the machine safely and to say honestly what is present.
 *
 * WHY DOWNLOADING NEEDS THIS MUCH CARE
 * CAIRN is local-first, so reaching out to the internet is not a neutral act — it
 * is the thing the product promises not to do silently. So the fetch is disclosed
 * before it starts, authorised through the same governance gate as any other
 * action, and recorded in the decision ledger. An air-gapped operator can sideload
 * the same files from a folder and never touch the network at all.
 *
 * INTEGRITY IS NOT OPTIONAL
 * An ONNX graph is executable-adjacent: it can carry custom operators and external
 * data references, and it is loaded by a runtime that will do what the graph says.
 * Treating a downloaded model as inert data would be the same mistake as treating a
 * downloaded script as inert text. Every artefact is pinned by SHA-256 and verified
 * BEFORE it is moved into place, using the same fail-closed posture as
 * checkScriptApproval() in tools/executor.js. A file that does not match is discarded, not
 * quarantined-and-used.
 *
 * WHY THE RECOMMENDATION IS COMPUTED, NOT GUESSED
 * Quantisation is a real trade: q8 sounds better and costs roughly twice the disk
 * and memory of q4. Rather than making the operator research it, the same hardware
 * profile that drives fleet selection picks a default and explains the reasoning.
 * The other option stays selectable — a recommendation that cannot be overridden is
 * just a decision wearing a friendlier label.
 */

import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import { VAULT_DIR, systemHardwareProfile } from '../../config/index.js';

const BASE_URL = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main';

export const MODEL_DIR = () => path.join(VAULT_DIR, 'models', 'kokoro');

/**
 * PIN PROVENANCE
 * --------------
 * Source:    https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX @ main
 * Fetched:   2026-08-03
 * By:        the maintainer, via `npm run kokoro:pin`
 *
 * These hashes were established independently of the app, on a trusted machine, at a
 * known moment. That provenance is the whole value: a checksum the application
 * computed from its own download would prove only that the file did not change
 * between two points in the same transfer — a green tick with no security behind it.
 *
 * If upstream republishes these artefacts the hashes will stop matching and
 * installation will fail closed. That is correct behaviour, not a bug: re-pin
 * deliberately, and record why the contents changed.
 */
export const VARIANTS = {
    q8: {
        id: 'q8',
        label: 'Standard quality',
        quant: 'model_quantized.onnx',
        approxBytes: 92_000_000,
        sha256: 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478',
        describe: 'Best quality. Around 92 MB on disk and noticeably heavier to run.',
    },
    q4: {
        id: 'q4',
        label: 'Compact',
        quant: 'model_q4.onnx',
        approxBytes: 45_000_000,
        sha256: '04cf570cf9c4153694f76347ed4b9a48c1b59ff1de0999e6605d123966b197c7',
        describe:
            'Around half the size and materially faster on modest hardware, with some loss of fidelity.',
    },
};

/** Files every variant needs, beyond the weights themselves. Exported so the pinning tool can fill them. */
export const COMMON_FILES = [
    { rel: 'config.json', sha256: 'df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f' },
    { rel: 'tokenizer.json', sha256: '77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34' },
    {
        rel: 'tokenizer_config.json',
        sha256: 'be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20',
    },
    {
        rel: 'voices/af_heart.bin',
        sha256: 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b',
    },
];

/**
 * Recommend a variant from measured hardware.
 *
 * Deliberately conservative. Speech is a foreground, real-time task competing with
 * a local model fleet for the same memory; a voice that stutters because the machine
 * is saturated is worse than a slightly less natural one that does not. So the
 * larger build is only recommended where there is genuine headroom.
 *
 * ── A DEFAULT WAS BEING PRINTED AS A MEASUREMENT (2026-08-16) ────────────────
 * This function defaulted `mem` to 8 and `tier` to 'C' when the profile was null,
 * then wrote "This machine reports 8GB effective memory (tier C)". Observed live
 * on a host that measures 31 GB RAM, 10 GB VRAM, 24 GB effective, tier B. The
 * panel was not reporting the machine; it was reporting this function's own
 * fallback, in the grammar of a reading.
 *
 * Probing earlier does not fix it. It narrows the window in which the string is
 * wrong and leaves the string unable to tell the two cases apart, which is the
 * `{valid:false}` versus `{checked:false}` distinction from handover §4 arriving
 * in the voice panel. So `basis` is returned, and the unprobed branch **names no
 * number at all** — a figure the caller invented is not evidence about anything,
 * and printing it invites the reader to act on it.
 *
 * The recommendation itself is unchanged in the unprobed case: without a
 * measurement, the compact build is the conservative answer for the same reason
 * it always was.
 *
 * @returns {{recommended:'q4'|'q8', basis:'measured'|'unprobed', reason:string}}
 */
export function recommendVariant(profile = systemHardwareProfile) {
    const p = profile || {};
    const mem = p.effectiveMemoryGB ?? p.ramGB ?? null;
    const tier = p.tier || null;

    if (mem === null || tier === null) {
        return {
            recommended: 'q4',
            basis: 'unprobed',
            reason:
                'This machine has not been probed in this process, so its available memory is not known here. ' +
                'Speech competes with the local model fleet for that memory, and a voice that stutters is worse ' +
                'than one that is slightly less natural, so the compact build is the safer default until a ' +
                'measurement exists. Standard quality remains selectable.',
        };
    }

    if (mem >= 16 && ['S+', 'S', 'A', 'B'].includes(tier)) {
        return {
            recommended: 'q8',
            basis: 'measured',
            reason:
                `This machine reports ${mem}GB effective memory (tier ${tier}), which leaves room for the ` +
                `larger build alongside the local model fleet. Standard quality is the better choice here.`,
        };
    }
    return {
        recommended: 'q4',
        basis: 'measured',
        reason:
            `This machine reports ${mem}GB effective memory (tier ${tier}). Speech competes with the local ` +
            `model fleet for that memory, and a voice that stutters is worse than one that is slightly less ` +
            `natural, so the compact build is the safer default. Standard quality remains selectable.`,
    };
}

function fileList(variantId) {
    const v = VARIANTS[variantId];
    if (!v) throw new Error(`Unknown Kokoro variant '${variantId}'.`);
    return [{ rel: `onnx/${v.quant}`, sha256: v.sha256 }, ...COMMON_FILES];
}

async function sha256File(p) {
    const h = crypto.createHash('sha256');
    const stream = fsSync.createReadStream(p);
    for await (const chunk of stream) h.update(chunk);
    return h.digest('hex');
}

/**
 * What is actually on disk right now.
 *
 * Reports per-file presence rather than a single boolean, so a partially completed
 * install is visible as partial. "Installed" that silently means "three of five
 * files" is how a feature ends up failing at the moment it is first used.
 */
export async function getInstallState(variantId = null) {
    const dir = MODEL_DIR();
    const results = {};
    for (const id of Object.keys(VARIANTS)) {
        if (variantId && id !== variantId) continue;
        const files = fileList(id);
        const present = [];
        const missing = [];
        for (const f of files) {
            const abs = path.join(dir, f.rel);
            try {
                const st = await fs.stat(abs);
                present.push({ rel: f.rel, bytes: st.size });
            } catch {
                missing.push(f.rel);
            }
        }
        results[id] = {
            complete: missing.length === 0,
            present: present.length,
            total: files.length,
            missing,
            bytesOnDisk: present.reduce((n, f) => n + f.bytes, 0),
        };
    }
    return { dir, variants: results, pinned: isPinned() };
}

/**
 * True only when EVERY artefact has a checksum. Partial pinning is treated as
 * unpinned: verifying four files out of five and installing the fifth unchecked
 * would give the reassurance of an integrity check without the property.
 */
export function isPinned(variantId = null) {
    return unpinnedFiles(variantId).length === 0;
}

/** Which artefacts still lack a pin, so the message can name them. */
export function unpinnedFiles(variantId = null) {
    const ids = variantId ? [variantId] : Object.keys(VARIANTS);
    const out = [];
    for (const id of ids) {
        for (const f of fileList(id)) {
            if (typeof f.sha256 !== 'string' || f.sha256.length !== 64) out.push(`${id}:${f.rel}`);
        }
    }
    return out;
}

/**
 * Install a variant.
 *
 * @param {object} opts
 * @param {string} opts.variantId          'q8' | 'q4'
 * @param {string|null} opts.sourceDir     sideload from a local folder instead of downloading
 * @param {function} opts.onProgress       ({file, receivedBytes, totalBytes, phase})
 * @param {boolean} opts.allowUnpinned     proceed without checksums (explicit operator choice)
 */
export async function installVariant({
    variantId = 'q4',
    sourceDir = null,
    onProgress = () => {},
    allowUnpinned = false,
} = {}) {
    const v = VARIANTS[variantId];
    if (!v) return { installed: false, reason: `Unknown variant '${variantId}'.` };

    if (!isPinned(variantId) && !allowUnpinned) {
        // Fail closed. Without pins there is no way to tell a good download from a
        // tampered one, and an ONNX graph is not inert data.
        const missing = unpinnedFiles(variantId);
        return {
            installed: false,
            reason:
                `Integrity cannot be verified for the ${variantId} build: ${missing.length} artefact(s) have no ` +
                `SHA-256 pin (${missing.slice(0, 3).join(', ')}${missing.length > 3 ? `, and ${missing.length - 3} more` : ''}). ` +
                `Installing anyway would mean trusting whatever the network returned. Pin the artefacts first, ` +
                `or sideload from media you control and pass allowUnpinned explicitly.`,
            needsPinning: true,
            unpinned: missing,
        };
    }

    const dir = MODEL_DIR();
    // A millisecond timestamp alone collides between two concurrent installs, and
    // the loser's staged files are then deleted mid-verify by the winner's cleanup.
    // Same rule as `tempFileId()` in src/forge/verifier.js, walked into again here.
    const staging = path.join(dir, `.staging-${Date.now()}_${crypto.randomBytes(4).toString('hex')}`);
    await fs.mkdir(staging, { recursive: true });

    const files = fileList(variantId);
    const verified = [];

    try {
        for (const f of files) {
            const dest = path.join(staging, f.rel);
            await fs.mkdir(path.dirname(dest), { recursive: true });

            if (sourceDir) {
                onProgress({ file: f.rel, phase: 'copy' });
                await fs.copyFile(path.join(sourceDir, f.rel), dest);
            } else {
                onProgress({ file: f.rel, phase: 'download' });
                await downloadTo(`${BASE_URL}/${f.rel}`, dest, (received, total) =>
                    onProgress({
                        file: f.rel,
                        phase: 'download',
                        receivedBytes: received,
                        totalBytes: total,
                    }),
                );
            }

            if (f.sha256) {
                onProgress({ file: f.rel, phase: 'verify' });
                const actual = await sha256File(dest);
                if (actual !== f.sha256) {
                    throw new Error(
                        `Integrity check failed for ${f.rel}. Expected ${f.sha256.slice(0, 16)}…, got ${actual.slice(0, 16)}…. Nothing has been installed.`,
                    );
                }
            }
            verified.push(f.rel);
        }

        // Only now does anything enter the live directory. Verifying in place would
        // leave a half-written model that the renderer could pick up mid-install.
        for (const f of files) {
            const finalPath = path.join(dir, f.rel);
            await fs.mkdir(path.dirname(finalPath), { recursive: true });
            await fs.rename(path.join(staging, f.rel), finalPath);
        }
        const cleaned = await discardStaging(staging);

        return {
            installed: true,
            variant: variantId,
            files: verified,
            integrityVerified: Boolean(v.sha256),
            dir,
            ...cleaned,
        };
    } catch (e) {
        // The cleanup used to be `.catch(() => {})`, so a staging directory that
        // could NOT be removed — a Windows file lock, an AV hold, a read-only
        // vault — returned exactly the same shape as one that was. The rejection
        // message said "Nothing has been installed" while a partially written
        // tree sat in the live model directory waiting for a later run to trip
        // over it. That is the §1 pattern in the cleanup path of an integrity
        // check: the one place the caller is being told the machine is clean.
        const cleaned = await discardStaging(staging);
        return {
            installed: false,
            reason: cleaned.stagingRemoved
                ? e.message
                : `${e.message} A staging directory could not be removed and is still present (${cleaned.stagingRemovalError}); it holds unverified files and should be deleted.`,
            variant: variantId,
            ...cleaned,
        };
    }
}

/**
 * Remove a staging directory and REPORT whether it went.
 *
 * Returns `{stagingRemoved: boolean, stagingRemovalError?: string}` rather than a
 * bare boolean, because the caller has to be able to say which of the two
 * happened in operator-facing text without re-deriving it.
 */
async function discardStaging(staging) {
    try {
        await fs.rm(staging, { recursive: true, force: true });
    } catch (e) {
        return { stagingRemoved: false, stagingRemovalError: e.message };
    }
    // `fs.rm` with force resolves for a path that was never there, so absence is
    // confirmed rather than assumed — the removal and the check are different
    // questions and only the second one is the claim being made.
    try {
        await fs.access(staging);
        return {
            stagingRemoved: false,
            stagingRemovalError: 'the directory still exists after removal reported success',
        };
    } catch {
        return { stagingRemoved: true };
    }
}

async function downloadTo(url, dest, onChunk) {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`Download failed for ${url}: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    let received = 0;

    const out = fsSync.createWriteStream(dest);
    for await (const chunk of res.body) {
        received += chunk.length;
        out.write(chunk);
        onChunk?.(received, total);
    }
    await new Promise((resolve, reject) => {
        out.end(resolve);
        out.on('error', reject);
    });
}

/** Remove installed weights. Offered rather than assumed, like vault data. */
export async function removeVariant(variantId) {
    const dir = MODEL_DIR();
    const v = VARIANTS[variantId];
    if (!v) return { removed: false, reason: `Unknown variant '${variantId}'.` };
    try {
        await fs.rm(path.join(dir, 'onnx', v.quant), { force: true });
        // Shared files are only removed when no variant remains.
        const state = await getInstallState();
        const anyLeft = Object.values(state.variants).some(
            (s) => s.present > 0 && s.missing.length < s.total,
        );
        if (!anyLeft) await fs.rm(dir, { recursive: true, force: true });
        return { removed: true };
    } catch (e) {
        return { removed: false, reason: e.message };
    }
}

/**
 * Everything the settings UI needs to present an honest choice.
 */
export async function describeOptions() {
    const state = await getInstallState();

    // Probe on demand rather than hoping something else already did.
    //
    // `getHardwareProfile()` caches into the shared profile, so this is cheap
    // after the first call and correct on the first one. The same fix was applied
    // to the model-library host builder in server.js and did not reach here —
    // handover §1's third-order trap, which is why the sweep for other readers of
    // `systemHardwareProfile` ran in the same commit.
    //
    // A failed probe still leaves `basis: 'unprobed'` rather than a fabricated
    // number, so this is an improvement to accuracy and not a load-bearing
    // guarantee.
    let profile = systemHardwareProfile;
    if (!profile) {
        try {
            const { getHardwareProfile } = await import('../hardware/index.js');
            profile = await getHardwareProfile();
        } catch {
            profile = null;
        }
    }

    const rec = recommendVariant(profile);
    return {
        recommended: rec.recommended,
        reason: rec.reason,
        basis: rec.basis,
        pinned: state.pinned,
        dir: state.dir,
        variants: Object.values(VARIANTS).map((v) => ({
            id: v.id,
            label: v.label,
            describe: v.describe,
            approxMB: Math.round(v.approxBytes / 1_000_000),
            recommended: v.id === rec.recommended,
            installed: state.variants[v.id]?.complete === true,
            partial: state.variants[v.id]?.present > 0 && !state.variants[v.id]?.complete,
            missing: state.variants[v.id]?.missing || [],
        })),
    };
}
