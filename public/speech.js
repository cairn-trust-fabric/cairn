/**
 * public/speech.js
 * ----------------
 * Spoken output for CAIRN, as an accessibility feature.
 *
 * TWO ENGINES, ONE RULE
 *   system  — the browser speechSynthesis API. Always available, nothing to
 *             download, and it uses the voice and rate the user already configured
 *             system-wide, most likely for their screen reader. This is the default
 *             precisely because overriding those choices would be presumptuous.
 *   kokoro  — Kokoro-82M running locally via kokoro-js on WebGPU or WebAssembly.
 *             Higher quality, fully offline, ~45-92MB downloaded on request.
 *
 * The rule both obey: an engine is only ever offered once it has actually produced
 * audio on this machine. Not "the files are present", not "the library imported" —
 * a real utterance, verified.
 *
 * WHY THAT RULE, HERE ESPECIALLY
 * A sighted user who flips a broken switch sees no change and moves on. Someone who
 * enables spoken output and hears nothing cannot distinguish "the feature is broken"
 * from "the assistant had nothing to say" — silence is both the failure and the
 * symptom. This is the one place in the product where an unverified claim leaves the
 * user with no way at all to notice it was wrong, so verification is not defensive
 * padding here; it is the feature.
 *
 * The same reasoning drives the fallback: if Kokoro fails at runtime — a driver
 * change, weights removed, WebGPU withdrawn — speech falls back to the system voice
 * rather than going quiet. Degraded output is recoverable. Silence is not noticeable.
 */

(function () {
    'use strict';

    const STORAGE_KEY = 'cairn.speech.enabled';
    const RATE_KEY = 'cairn.speech.rate';

    const api = typeof window !== 'undefined' ? window.speechSynthesis : null;

    /**
     * Whether speech is possible at all on this machine.
     * Reported honestly rather than assumed: some Linux builds ship the API with
     * no installed voices, which behaves as a silent no-op.
     */
    function support() {
        if (!api || typeof window.SpeechSynthesisUtterance !== 'function') {
            return { available: false, reason: 'This browser engine does not provide speech synthesis.' };
        }
        const voices = api.getVoices();
        // An empty list immediately after load is normal — voices populate
        // asynchronously — so absence is only conclusive once they have loaded.
        if (voices.length === 0 && _voicesLoaded) {
            return {
                available: false,
                reason: 'No system voices are installed. Add a voice in your operating system speech settings.',
            };
        }
        return { available: true, reason: null };
    }

    let _voicesLoaded = false;
    if (api) {
        const mark = () => {
            _voicesLoaded = true;
        };
        if (api.getVoices().length) mark();
        api.addEventListener?.('voiceschanged', mark);
        setTimeout(mark, 2000); // some engines never fire the event
    }

    function isEnabled() {
        try {
            return localStorage.getItem(STORAGE_KEY) === 'true';
        } catch {
            return false;
        }
    }

    function setEnabled(on) {
        try {
            localStorage.setItem(STORAGE_KEY, on ? 'true' : 'false');
        } catch {}
        if (!on) stop();
        return isEnabled();
    }

    function getRate() {
        const n = Number(localStorage.getItem(RATE_KEY));
        return Number.isFinite(n) && n >= 0.5 && n <= 2 ? n : 1;
    }

    function setRate(r) {
        try {
            localStorage.setItem(RATE_KEY, String(r));
        } catch {}
    }

    /**
     * Strip what should not be read aloud.
     *
     * Code blocks are removed rather than spoken: reading punctuation and syntax
     * character by character is actively unhelpful, and a listener cannot skim past
     * it the way a reader can. The same reasoning applies to URLs.
     */
    function clean(text) {
        if (typeof text !== 'string') return '';
        return text
            .replace(/```[\s\S]*?```/g, ' Code block omitted. ')
            .replace(/`[^`\n]+`/g, ' ')
            .replace(/https?:\/\/\S+/g, ' link ')
            .replace(/[*_~#|]/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .trim();
    }

    let _activeAudio = null;

    /**
     * Stop whatever is currently speaking, from either engine.
     *
     * Both are cancelled unconditionally rather than only the active one. Engine
     * selection can change mid-utterance, and a stop control that leaves the other
     * engine talking is the kind of half-working control this feature cannot afford.
     */
    function stop() {
        try {
            api?.cancel();
        } catch {}
        try {
            if (_activeAudio) {
                _activeAudio.pause();
                // Release the blob: without this, every utterance leaks its audio
                // for the lifetime of the window.
                if (_activeAudio.src?.startsWith('blob:')) URL.revokeObjectURL(_activeAudio.src);
                _activeAudio = null;
            }
        } catch {}
    }

    /**
     * Speak a block of text. No-op when disabled — deliberately silent rather than
     * throwing, because every caller is on the chat hot path.
     *
     * `interrupt` controls whether this replaces what is currently being spoken.
     * It must be false for streamed sentences: replies arrive a sentence at a time,
     * and cancelling on each arrival would cut off the previous sentence mid-word,
     * leaving the listener with only the last fragment of every answer. It should
     * be true when starting a genuinely new utterance, such as a new reply or the
     * settings preview.
     */
    function speak(text, { force = false, interrupt = false } = {}) {
        if (!force && !isEnabled()) return false;

        const body = clean(text);
        if (!body) return false;

        // Kokoro is async and may fail at runtime (driver change, weights removed).
        // On any failure it falls back to the system voice rather than going quiet,
        // because losing speech entirely is the outcome that matters to the user.
        if (getEngine() === 'kokoro') {
            if (interrupt) stop();
            // Both failure shapes must fall back. speakKokoro RETURNS false when the
            // engine cannot load and THROWS when synthesis fails part-way; catching
            // only the throw left the returned-false path silent, which is precisely
            // the outcome this feature cannot have.
            speakKokoro(body)
                .then((ok) => {
                    if (!ok) {
                        console.warn('[SPEECH] Offline voice unavailable; using the system voice.');
                        speakSystem(body, { interrupt: false });
                    }
                })
                .catch((e) => {
                    console.warn(
                        '[SPEECH] Offline voice failed mid-synthesis; using the system voice:',
                        e.message,
                    );
                    speakSystem(body, { interrupt: false });
                });
            return true;
        }
        return speakSystem(body, { interrupt });
    }

    function speakSystem(body, { interrupt = false } = {}) {
        const s = support();
        if (!s.available) return false;
        if (interrupt) stop();
        // Long strings are truncated by some engines mid-sentence, so split on
        // sentence boundaries and queue the parts.
        const parts = body.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g) || [body];
        const Utterance = window.SpeechSynthesisUtterance;
        for (const part of parts) {
            const u = new Utterance(part.trim());
            u.rate = getRate();
            api.speak(u);
        }
        return true;
    }

    // ── ENGINE SELECTION ─────────────────────────────────────────────────────
    // 'system' is the browser speechSynthesis engine: always available, zero
    // download, uses the voices the user already configured. 'kokoro' is the
    // offline neural voice, which only becomes selectable once its weights are
    // installed and it has actually produced audio once.
    const ENGINE_KEY = 'cairn.speech.engine';

    function getEngine() {
        try {
            return localStorage.getItem(ENGINE_KEY) === 'kokoro' ? 'kokoro' : 'system';
        } catch {
            return 'system';
        }
    }

    function setEngine(name) {
        try {
            localStorage.setItem(ENGINE_KEY, name === 'kokoro' ? 'kokoro' : 'system');
        } catch {}
        return getEngine();
    }

    let _kokoro = null;
    let _kokoroBackend = null;

    /**
     * Load Kokoro, preferring WebGPU and falling back to WASM.
     *
     * The fallback is not defensive padding. WebGPU in Electron depends on the GPU,
     * the driver and the platform, and it fails in ways that look like success right
     * up until inference — so the only trustworthy signal is whether it actually
     * initialised. Which backend won is returned rather than assumed, because
     * "accelerated" is a claim that should be measured before it is displayed.
     */
    async function loadKokoro({ onStatus = () => {} } = {}) {
        if (_kokoro) return { ok: true, backend: _kokoroBackend };

        let KokoroTTS;
        try {
            // A URL, not a bare specifier. `import('kokoro-js')` is Node resolution
            // and cannot work in a renderer, which has no node_modules to search —
            // it would have failed on every machine regardless of what was installed.
            // The server serves the pre-bundled web build from our own origin, which
            // also keeps it off a CDN and so keeps air-gapped installs working.
            ({ KokoroTTS } = await import('/vendor/kokoro.web.js'));
        } catch (e) {
            return {
                ok: false,
                reason: `The offline voice engine could not be loaded (${e.message}).`,
            };
        }

        const modelPath = '/api/voice/kokoro';
        const attempts = [
            { device: 'webgpu', label: 'WebGPU' },
            { device: 'wasm', label: 'WebAssembly' },
        ];

        const failures = [];
        for (const attempt of attempts) {
            try {
                onStatus(`Starting the offline voice on ${attempt.label}…`);
                _kokoro = await KokoroTTS.from_pretrained(modelPath, { device: attempt.device });
                _kokoroBackend = attempt.label;
                return { ok: true, backend: attempt.label };
            } catch (e) {
                failures.push(`${attempt.label}: ${e.message}`);
            }
        }
        return {
            ok: false,
            reason: `The offline voice could not start. ${failures.join('; ')}.`,
        };
    }

    /**
     * Prove the engine works before anything claims it does.
     *
     * Synthesises one short utterance and checks that real audio came back. Files
     * being present on disk is not evidence that speech works, and this is the
     * feature where an unverified claim fails as silence to the person least able
     * to notice it.
     */
    async function verifyKokoro({ onStatus = () => {} } = {}) {
        const load = await loadKokoro({ onStatus });
        if (!load.ok) return load;
        try {
            onStatus('Testing the offline voice…');
            const audio = await _kokoro.generate('Voice check.', { voice: 'af_heart' });
            const samples = audio?.audio?.length ?? audio?.length ?? 0;
            if (!samples) {
                return { ok: false, reason: 'The offline voice loaded but produced no audio.' };
            }
            return { ok: true, backend: _kokoroBackend, samples };
        } catch (e) {
            return { ok: false, reason: `The offline voice failed while synthesising: ${e.message}` };
        }
    }

    async function speakKokoro(text) {
        const load = await loadKokoro();
        if (!load.ok) return false;
        const audio = await _kokoro.generate(text, { voice: 'af_heart' });
        const blob = audio.toBlob ? audio.toBlob() : new Blob([audio.audio], { type: 'audio/wav' });
        const url = URL.createObjectURL(blob);
        const el = new Audio(url);
        el.playbackRate = getRate();
        // Revoke on completion as well as on stop, so ordinary playback does not
        // accumulate blobs across a long session.
        el.addEventListener('ended', () => {
            URL.revokeObjectURL(url);
            if (_activeAudio === el) _activeAudio = null;
        });
        _activeAudio = el;
        await el.play();
        return true;
    }

    window.cairnSpeech = {
        support,
        isEnabled,
        setEnabled,
        getRate,
        setRate,
        speak,
        stop,
        clean,
        getEngine,
        setEngine,
        loadKokoro,
        verifyKokoro,
        speakKokoro,
        kokoroBackend: () => _kokoroBackend,
    };
})();
