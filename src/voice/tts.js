/**
 * Voice Subsystem Stub
 * Server-side Kokoro-82M ONNX TTS engine disabled for enterprise compliance & fast offline boot.
 */

export async function initTTS() {
    return null;
}

export async function generateSpeechBuffer(text, voice = 'af_heart') {
    throw new Error('Server-side TTS disabled for enterprise build.');
}
