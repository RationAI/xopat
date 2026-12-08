/**
 * Streaming Float32 → PCM16 (little-endian, mono) resampler for the live
 * transcription preview.
 *
 * Stateful: audio arrives in arbitrary chunk sizes and the output must be the
 * same as if it had been resampled in one piece, so the fractional read position
 * and the unread input tail carry over between calls.
 *
 * Downsampling averages each output sample over the input span it covers — a
 * box filter, which is crude but removes most of the aliasing a bare decimation
 * of 48 kHz speech to 24 kHz would fold into the band a recognizer listens to.
 * Upsampling interpolates linearly. This feeds a PREVIEW (the committed
 * transcript comes from the untouched segment audio), so quality is traded for
 * having no dependency and no latency.
 */
export function createPcm16Resampler(inputRate: number, outputRate: number): (samples: Float32Array) => Uint8Array {
    if (!(inputRate > 0) || !(outputRate > 0)) throw new Error("createPcm16Resampler: sample rates must be positive");
    const ratio = inputRate / outputRate;
    let tail = new Float32Array(0);
    let pos = 0;

    return (samples: Float32Array): Uint8Array => {
        let data = samples;
        if (tail.length) {
            data = new Float32Array(tail.length + samples.length);
            data.set(tail, 0);
            data.set(samples, tail.length);
        }
        // Input samples one output sample needs to exist: its whole span when
        // downsampling, itself and its right neighbour when interpolating.
        const reach = ratio >= 1 ? ratio : 1;
        const count = Math.max(0, Math.floor((data.length - pos - reach) / ratio) + 1);
        const out = new Uint8Array(count * 2);
        const view = new DataView(out.buffer);
        let written = 0;
        while (written < count) {
            const start = Math.floor(pos);
            let value: number;
            if (ratio >= 1) {
                const end = Math.max(start + 1, Math.floor(pos + ratio));
                if (end > data.length) break;
                let sum = 0;
                for (let i = start; i < end; i++) sum += data[i];
                value = sum / (end - start);
            } else {
                if (start + 1 >= data.length) break;
                const t = pos - start;
                value = data[start] * (1 - t) + data[start + 1] * t;
            }
            const clamped = value > 1 ? 1 : value < -1 ? -1 : value;
            view.setInt16(written * 2, Math.round(clamped * 32767), true);
            written += 1;
            pos += ratio;
        }
        const consumed = Math.min(Math.floor(pos), data.length);
        tail = data.slice(consumed);
        pos -= consumed;
        return written === count ? out : out.subarray(0, written * 2);
    };
}
