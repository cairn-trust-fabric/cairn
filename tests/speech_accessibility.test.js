/**
 * tests/speech_accessibility.test.js
 * -----------------------------------
 * Acceptance suite for spoken output.
 *
 * WHY THIS ONE MATTERS MORE THAN ITS SIZE SUGGESTS
 * Every other feature in CAIRN fails visibly. This one fails as silence, to a user
 * who may have no other channel to notice. Someone who enables "read replies aloud"
 * and hears nothing cannot tell a broken feature from an assistant that had nothing
 * to say — the failure mode and the symptom are identical.
 *
 * So the tests below are less about speech and more about honesty: that the control
 * is off until asked for, that it genuinely speaks once enabled, and above all that
 * when it CANNOT work it says so with a reason rather than accepting the click and
 * doing nothing.
 *
 * Two engines are covered. The system voice (browser speechSynthesis) is the default
 * because it always works and inherits the user's own settings. Kokoro is the offline
 * neural voice, fetched on request — so its tests are about ACQUISITION rather than
 * audio: that nothing installs without a verifiable pin, that a tampered artefact is
 * rejected and leaves nothing behind, and that a failure to load degrades to the
 * system voice rather than to silence.
 *
 * Runs against a stubbed speechSynthesis and local fixtures. No browser, no audio
 * device, and no network: the integrity tests deliberately sideload from a temp
 * folder so a CI run can never depend on Hugging Face being reachable.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'public/speech.js'), 'utf8');

// Point the installer at a throwaway vault BEFORE kokoroInstaller.js is imported —
// it reads VAULT_DIR from config at module load, so setting this later has no
// effect. Without it MODEL_DIR() resolves to the operator's real vault and this
// suite stages files into the product's live data directory: it left a
// `.staging-*` directory behind on 2026-08-08, which then failed the very
// assertion below on the NEXT run, blaming the run that found the debris rather
// than the one that made it. A test that mutates shared state fails in the wrong
// place, at the wrong time, for the wrong reason.
process.env.CAIRN_VAULT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-speech-vault-'));

afterAll(() => {
    fs.rmSync(process.env.CAIRN_VAULT_DIR, { recursive: true, force: true });
});

/** Load speech.js against a fake browser, as the renderer would. */
function makeEnv({ voices = [{ name: 'Zira' }], hasApi = true } = {}) {
    const spoken = [];
    let cancels = 0;
    const store = {};
    const win = {
        localStorage: {
            getItem: (k) => (k in store ? store[k] : null),
            setItem: (k, v) => {
                store[k] = String(v);
            },
        },
        SpeechSynthesisUtterance: hasApi
            ? function (t) {
                  this.text = t;
                  this.rate = 1;
              }
            : undefined,
        URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
        Audio: function (u) {
            this.src = u;
            this.pause = () => {};
            this.play = () => Promise.resolve();
            this.addEventListener = () => {};
        },
        Blob: function () {},
        speechSynthesis: hasApi
            ? {
                  getVoices: () => voices,
                  speak: (u) => spoken.push(u),
                  cancel: () => {
                      cancels++;
                  },
                  addEventListener: () => {},
              }
            : undefined,
    };
    win.window = win;
    // eslint-disable-next-line no-new-func
    new Function('window', 'localStorage', 'setTimeout', SRC)(win, win.localStorage, (f) => f());
    return { api: win.cairnSpeech, spoken, cancels: () => cancels };
}

describe('spoken output is opt-in', () => {
    test('is off until the user asks for it', () => {
        const { api, spoken } = makeEnv();
        expect(api.isEnabled()).toBe(false);
        // Audio that starts by itself is an accessibility problem of its own —
        // it talks over a screen reader the user is already listening to.
        expect(api.speak('hello')).toBe(false);
        expect(spoken).toHaveLength(0);
    });

    test('speaks once enabled, and the preference persists', () => {
        const { api, spoken } = makeEnv();
        api.setEnabled(true);
        expect(api.isEnabled()).toBe(true);
        expect(api.speak('Hello there.')).toBe(true);
        expect(spoken[0].text).toMatch(/Hello there/);
    });

    test('the preview works before enabling, so you can hear it and then decide', () => {
        const { api, spoken } = makeEnv();
        expect(api.isEnabled()).toBe(false);
        expect(api.speak('preview', { force: true })).toBe(true);
        expect(spoken).toHaveLength(1);
    });

    test('turning it off stops speech already in progress', () => {
        const { api, cancels } = makeEnv();
        api.setEnabled(true);
        api.speak('a long reply');
        const before = cancels();
        api.setEnabled(false);
        expect(cancels()).toBeGreaterThan(before);
    });
});

describe('unavailability is reported, never swallowed', () => {
    test('missing engine is named', () => {
        const { api } = makeEnv({ hasApi: false });
        const s = api.support();
        expect(s.available).toBe(false);
        expect(s.reason).toMatch(/does not provide speech/i);
    });

    test('no installed voices tells the user where to fix it', () => {
        const { api } = makeEnv({ voices: [] });
        const s = api.support();
        expect(s.available).toBe(false);
        // Pointing at OS speech settings matters: the user cannot fix this in CAIRN,
        // and "unavailable" without a next step is a dead end.
        expect(s.reason).toMatch(/operating system speech settings/i);
    });

    test('speak() refuses rather than silently pretending to work', () => {
        const { api, spoken } = makeEnv({ voices: [] });
        api.setEnabled(true);
        expect(api.speak('anything', { force: true })).toBe(false);
        expect(spoken).toHaveLength(0);
    });
});

describe('what gets spoken is worth listening to', () => {
    test('streamed sentences do not cut each other off', () => {
        const { api, spoken, cancels } = makeEnv();
        api.setEnabled(true);
        const before = cancels();
        // Replies arrive one sentence at a time. Cancelling on each arrival would
        // leave the listener with only the final fragment of every answer.
        api.speak('First sentence.');
        api.speak('Second sentence.');
        expect(cancels()).toBe(before);
        expect(spoken).toHaveLength(2);
    });

    test('a genuinely new utterance does interrupt', () => {
        const { api, cancels } = makeEnv();
        api.setEnabled(true);
        const before = cancels();
        api.speak('New reply.', { interrupt: true });
        expect(cancels()).toBe(before + 1);
    });

    test('code and links are summarised, not spelled out', () => {
        const { api } = makeEnv();
        const out = api.clean('Run ```const x = 1;\nfoo()``` then see https://example.com/a for **more**');
        // Reading syntax character by character is unusable, and a listener cannot
        // skim past it the way a reader can.
        expect(out).toMatch(/Code block omitted/);
        expect(out).not.toMatch(/const x/);
        expect(out).toMatch(/link/);
        expect(out).not.toMatch(/example\.com/);
        expect(out).not.toMatch(/\*\*/);
    });

    test('speaking rate is clamped to a usable range', () => {
        const { api } = makeEnv();
        expect(api.getRate()).toBe(1);
        api.setRate(1.5);
        expect(api.getRate()).toBe(1.5);
        api.setRate(9);
        expect(api.getRate()).toBe(1);
    });
});

describe('engine selection degrades rather than going quiet', () => {
    test('defaults to the engine that always works', () => {
        const { api } = makeEnv();
        expect(api.getEngine()).toBe('system');
        expect(api.setEngine('nonsense')).toBe('system');
    });

    test('selecting Kokoro when it cannot load fails with a reason', async () => {
        const { api } = makeEnv();
        const load = await api.loadKokoro();
        expect(load.ok).toBe(false);
        expect(load.reason).toMatch(/offline voice engine could not be loaded/);
        // verifyKokoro must resolve, not throw — the settings UI awaits it.
        await expect(api.verifyKokoro()).resolves.toMatchObject({ ok: false });
    });

    test('a Kokoro failure falls back to the system voice instead of silence', async () => {
        const { api, spoken } = makeEnv();
        api.setEnabled(true);
        api.setEngine('kokoro');
        api.speak('this must still be heard');

        // Poll rather than sleep for a fixed period.
        //
        // The fallback happens after a dynamic import rejects, and how long that
        // takes depends on the module resolver — fast in a bare script, slower
        // under Jest's VM. A fixed `setTimeout(20)` therefore passed locally and
        // failed in the suite: a race in the TEST, reported as a failure of the
        // code. Waiting for the condition makes the outcome deterministic and
        // still fails, within a bound, if the fallback genuinely never happens.
        const spokeWithin = async (ms) => {
            const deadline = Date.now() + ms;
            while (Date.now() < deadline) {
                if (spoken.length > 0) return true;
                await new Promise((r) => setImmediate(r));
            }
            return spoken.length > 0;
        };

        // speakKokoro RETURNS false when the engine cannot load and THROWS when
        // synthesis fails part-way. Catching only the throw left the returned-false
        // path silent — which is the one outcome this feature cannot have.
        expect(await spokeWithin(5000)).toBe(true);
    });

    test('WebGPU is attempted before WASM, and the winner is reported not assumed', () => {
        const gpu = SRC.indexOf("device: 'webgpu'");
        const wasm = SRC.indexOf("device: 'wasm'");
        expect(gpu).toBeGreaterThan(-1);
        expect(wasm).toBeGreaterThan(gpu);
        // "Accelerated" is a claim; it should be measured before it is displayed.
        expect(SRC).toMatch(/backend: attempt\.label/);
    });

    test('verification requires real audio, not a successful load', () => {
        expect(SRC).toMatch(/produced no audio/);
    });
});

describe('the offline voice is acquired safely', () => {
    test('recommends the larger build only where there is real headroom', async () => {
        const { recommendVariant } = await import('../src/voice/kokoroInstaller.js');
        // Speech competes with the local model fleet for the same memory. A voice
        // that stutters is worse than one that is slightly less natural.
        expect(recommendVariant({ effectiveMemoryGB: 31, tier: 'A' }).recommended).toBe('q8');
        expect(recommendVariant({ effectiveMemoryGB: 8, tier: 'C' }).recommended).toBe('q4');
        expect(recommendVariant({}).recommended).toBe('q4');
    });

    test('the recommendation shows its reasoning, not just its verdict', async () => {
        const { recommendVariant } = await import('../src/voice/kokoroInstaller.js');
        const r = recommendVariant({ effectiveMemoryGB: 31, tier: 'A' });
        // A recommendation you cannot interrogate is a default wearing a friendlier
        // label. It must cite the measurement it came from.
        expect(r.reason).toMatch(/31GB/);
        expect(r.reason).toMatch(/tier A/);
        expect(recommendVariant({ effectiveMemoryGB: 8, tier: 'C' }).reason).toMatch(/remains selectable/);
    });

    test('every artefact carries a pin, and the pins are well-formed and distinct', async () => {
        const { VARIANTS, COMMON_FILES, isPinned, unpinnedFiles } =
            await import('../src/voice/kokoroInstaller.js');
        expect(isPinned()).toBe(true);
        expect(unpinnedFiles()).toEqual([]);

        const hashes = [VARIANTS.q8.sha256, VARIANTS.q4.sha256, ...COMMON_FILES.map((f) => f.sha256)];
        expect(hashes).toHaveLength(6);
        expect(hashes.every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
        // Identical hashes across different artefacts would mean a copy-paste error
        // in the pin table, which would silently accept the wrong file.
        expect(new Set(hashes).size).toBe(6);
    });

    test('removing any single pin blocks installation — partial pinning is unpinned', async () => {
        const { VARIANTS, isPinned, installVariant } = await import('../src/voice/kokoroInstaller.js');
        const original = VARIANTS.q4.sha256;
        VARIANTS.q4.sha256 = null;
        try {
            // Verifying four of five files and installing the fifth unchecked gives
            // the reassurance of an integrity check without the property.
            expect(isPinned('q4')).toBe(false);
            // Refuses BEFORE any network access, so this test never downloads.
            const r = await installVariant({ variantId: 'q4' });
            expect(r.installed).toBe(false);
            expect(r.needsPinning).toBe(true);
            expect(r.unpinned).toContain('q4:onnx/model_q4.onnx');
        } finally {
            VARIANTS.q4.sha256 = original;
        }
    });

    test('a corrupted download is rejected and nothing is left behind', async () => {
        const os = await import('os');
        const fsp = await import('fs/promises');
        const { VARIANTS, COMMON_FILES, installVariant, MODEL_DIR } =
            await import('../src/voice/kokoroInstaller.js');

        // Sideload from a local folder so no network is touched, with contents that
        // deliberately do not match the pinned hashes.
        const media = await fsp.mkdtemp(path.join(os.tmpdir(), 'kokoro-bad-'));
        for (const rel of [`onnx/${VARIANTS.q4.quant}`, ...COMMON_FILES.map((f) => f.rel)]) {
            await fsp.mkdir(path.dirname(path.join(media, rel)), { recursive: true });
            await fsp.writeFile(path.join(media, rel), 'tampered');
        }

        const before = new Set(await fsp.readdir(MODEL_DIR()).catch(() => []));

        const r = await installVariant({ variantId: 'q4', sourceDir: media });
        expect(r.installed).toBe(false);
        expect(r.reason).toMatch(/Integrity check failed/);
        expect(r.reason).toMatch(/Nothing has been installed/);

        // Staging is discarded rather than left for a later run to pick up, and
        // the installer says so from a check rather than from having called rm.
        expect(r.stagingRemoved).toBe(true);

        // Asserted as a DELTA. The previous version asserted that MODEL_DIR held
        // no `.staging-*` at all, which is a property of the whole directory
        // rather than of this call — so any debris from an earlier run failed
        // this test and the message pointed at the wrong install.
        const after = await fsp.readdir(MODEL_DIR()).catch(() => []);
        expect(after.filter((n) => n.startsWith('.staging') && !before.has(n))).toEqual([]);
        await fsp.rm(media, { recursive: true, force: true });
    });

    test('a staging directory that cannot be removed is reported, not swallowed', async () => {
        // `fs.rm(...).catch(() => {})` returned the same shape whether the
        // directory went or not, so a locked or read-only vault left unverified
        // files in the live model directory under a message reading "Nothing has
        // been installed". The claim and the state disagreed, and only the claim
        // was visible.
        const fsp = await import('fs/promises');
        const src = await fsp.readFile(path.join(ROOT, 'src/voice/kokoroInstaller.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/fs\.rm\(staging[^)]*\)\.catch\(\(\) => \{\}\)/);
        expect(code).toContain('stagingRemoved');
        // Absence is confirmed after the removal: fs.rm with force resolves for a
        // path that was never there, so "rm did not throw" is a weaker claim than
        // "the directory is gone".
        expect(code).toMatch(/fs\.access\(staging\)/);
    });

    test('the staging name carries a random component, not just a timestamp', async () => {
        // A millisecond-only name collides between concurrent installs and the
        // loser's files are deleted mid-verify by the winner's cleanup. Same rule
        // as tempFileId() in src/forge/verifier.js.
        const fsp = await import('fs/promises');
        const src = await fsp.readFile(path.join(ROOT, 'src/voice/kokoroInstaller.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(code).not.toMatch(/`\.staging-\$\{Date\.now\(\)\}`/);
        expect(code).toMatch(/\.staging-\$\{Date\.now\(\)\}_\$\{crypto\.randomBytes/);
    });

    test('weights are fetched on request, and the native runtime is not shipped', () => {
        const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron-builder.json'), 'utf8'));
        // Nothing model-shaped is bundled: the vault fetches on request instead.
        expect(cfg.extraResources).toBeUndefined();
        // onnxruntime-node is 208MB of native binaries for every platform, pulled in
        // by @huggingface/transformers for the Node path. The renderer uses the WASM
        // build, so shipping it would be pure weight.
        expect(cfg.files).toContain('!**/node_modules/onnxruntime-node/**');
        expect(cfg.files).toContain('!assets/models/**/*');
    });

    test('electron-builder.json contains no keys its schema would reject', () => {
        // A parked config block renamed with an underscore looks harmless and fails
        // the entire build — electron-builder rejects unknown top-level keys before
        // packaging starts. `npm run verify:deps` enforces the full list; this
        // asserts the specific mistake that caused it does not come back.
        const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron-builder.json'), 'utf8'));
        const underscored = Object.keys(cfg).filter((k) => k.startsWith('_'));
        expect(underscored).toEqual([]);
    });

    test('the chat path no longer calls the 501 endpoint', () => {
        const ui = fs.readFileSync(path.join(ROOT, 'public/components/index.js'), 'utf8');
        // playVoice and enqueueVoiceChunk previously hit /api/tts on every welcome
        // message and every streamed sentence, producing a failed request each time.
        const playVoice = ui.slice(
            ui.indexOf('async function playVoice'),
            ui.indexOf('async function playVoice') + 400,
        );
        expect(playVoice).toMatch(/cairnSpeech/);
        expect(playVoice).not.toMatch(/api\/tts/);
    });
});
