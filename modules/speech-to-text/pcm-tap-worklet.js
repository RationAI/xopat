/**
 * PCM tap AudioWorkletProcessor for the live transcription preview.
 *
 * Copies the first input channel and posts it to the main thread in ~100 ms
 * batches (transferred, not cloned). It does nothing else: resampling and
 * encoding happen on the main thread (`pcmResample.ts`), where they can be
 * unit-tested.
 *
 * Loaded as a static module asset (never bundled) via
 * `audioWorklet.addModule(<MODULE_ROOT>/pcm-tap-worklet.js)`. When loading fails
 * there is simply no live preview; dictation does not depend on it.
 */
class XOpatPcmTapProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this._size = Math.max(128, Math.round(sampleRate * 0.1));
        this._buffer = new Float32Array(this._size);
        this._filled = 0;
    }

    process(inputs) {
        const channel = inputs[0] && inputs[0][0];
        if (channel) {
            let offset = 0;
            while (offset < channel.length) {
                const take = Math.min(channel.length - offset, this._size - this._filled);
                this._buffer.set(channel.subarray(offset, offset + take), this._filled);
                this._filled += take;
                offset += take;
                if (this._filled === this._size) {
                    const full = this._buffer;
                    this.port.postMessage(full, [full.buffer]);
                    this._buffer = new Float32Array(this._size);
                    this._filled = 0;
                }
            }
        }
        return true;
    }
}

registerProcessor("xopat-pcm-tap", XOpatPcmTapProcessor);
