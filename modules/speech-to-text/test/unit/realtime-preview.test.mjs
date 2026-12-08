/**
 * The live transcription preview: its resampler (`pcmResample.ts`) and the
 * session logic of `RealtimePreview`.
 *
 * Pinned: resampling is chunk-size independent and emits PCM16 LE at 24 kHz;
 * the preview is off unless the deployment enabled it; upstream text becomes
 * provisional `{text, settled}`; and a server refusal ends the preview quietly —
 * it never throws into the dictation that started it.
 */
import { test, expect } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const moduleDir = path.join(fromRoot(), "modules", "speech-to-text");
const tmp = mkdtempSync(path.join(tmpdir(), "xopat-live-preview-"));
test.afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const outfile = path.join(tmp, "realtimePreview.mjs");
await esbuild.build({
    stdin: {
        contents: 'export * from "./realtimePreview"; export * from "./pcmResample";',
        resolveDir: moduleDir, loader: "ts", sourcefile: "entry.ts",
    },
    outfile, bundle: true, platform: "neutral", format: "esm", logLevel: "silent",
});
const { RealtimePreview, createPcm16Resampler, LIVE_SAMPLE_RATE } = await import(pathToFileURL(outfile).href);

const int16 = (bytes) => Array.from(new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
const sine = (n, rate, hz = 440) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / rate));

test("48 kHz halves to 24 kHz PCM16, the same whatever the chunking", { tag: ["@unit"] }, () => {
    const input = sine(4800, 48000);
    const whole = int16(createPcm16Resampler(48000, 24000)(input));
    expect(whole).toHaveLength(2400);
    // Each output sample is the mean of the two inputs it covers.
    expect(whole[10]).toBe(Math.round(((input[20] + input[21]) / 2) * 32767));

    const chunked = createPcm16Resampler(48000, 24000);
    const pieces = [];
    for (const size of [1, 127, 128, 333, 1000, 3211]) {
        const start = pieces.reduce((n, p) => n + p.size, 0);
        pieces.push({ size, out: int16(chunked(input.subarray(start, start + size))) });
    }
    expect(pieces.reduce((n, p) => n + p.size, 0)).toBe(4800);
    expect(pieces.flatMap((p) => p.out)).toEqual(whole);
});

test("non-integer ratios keep the duration; upsampling interpolates; samples are clamped", { tag: ["@unit"] }, () => {
    // 44.1 kHz → 24 kHz: one second in, one second out (within one sample).
    const down = createPcm16Resampler(44100, 24000);
    let produced = 0;
    for (let i = 0; i < 10; i++) produced += down(sine(4410, 44100)).byteLength / 2;
    expect(Math.abs(produced - 24000)).toBeLessThanOrEqual(1);

    // 16 kHz → 24 kHz: a ramp stays a ramp.
    const ramp = Float32Array.from({ length: 160 }, (_, i) => i / 320);
    const up = int16(createPcm16Resampler(16000, 24000)(ramp));
    expect(Math.abs(up.length - 240)).toBeLessThanOrEqual(2);
    for (let i = 1; i < up.length; i++) expect(up[i]).toBeGreaterThanOrEqual(up[i - 1]);

    expect(int16(createPcm16Resampler(24000, 24000)(Float32Array.from([2, -2, 0, 0])))).toEqual([32767, -32767, 0, 0]);
    expect(() => createPcm16Resampler(0, 24000)).toThrow();
    expect(LIVE_SAMPLE_RATE).toBe(24000);
});

/** A scripted socket channel: records what the preview sends, replays server events. */
function fakeChannel(events) {
    const sent = [];
    let closeResolve;
    const channel = {
        state: "open", bufferedAmount: 0, sent,
        send(data) { sent.push(data); },
        sendJson(value) { sent.push(value); },
        close() { if (channel.state !== "closed") { channel.state = "closed"; closeResolve?.(); } },
        async *json() {
            for (const event of events) {
                if (typeof event === "function") { await event(channel); continue; }
                if (channel.state !== "open") return;
                yield event;
            }
            await new Promise((resolve) => { closeResolve = resolve; if (channel.state === "closed") resolve(); });
        },
    };
    return channel;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("off by default; on, it streams PCM after ready and reports provisional text", { tag: ["@unit"] }, async () => {
    const neverConnect = async () => { throw new Error("must not connect"); };
    const off = new RealtimePreview({ providerId: "x" }, { workletUrl: "w.js", connect: neverConnect });
    expect(off.enabled).toBe(false);
    off.start({}, { onText() {} });
    expect(off.active).toBe(false);
    // Enabled in config but without the worklet asset there is nothing to tap.
    expect(new RealtimePreview({ enabled: true }, {}).enabled).toBe(false);

    let feed;
    let untapped = 0;
    const channel = fakeChannel([
        { type: "ready" },
        async () => { feed(sine(4800, 48000), 48000); },
        { type: "delta", text: "hel" },
        { type: "delta", text: "lo" },
        { type: "partial", text: "hello there" },
        { type: "final", text: "Hello there." },
        { type: "delta", text: "Next" },
    ]);
    const connected = [];
    const preview = new RealtimePreview({ enabled: true, providerId: "op-live", model: "m-live" }, {
        workletUrl: "w.js",
        connect: async (moduleId) => { connected.push(moduleId); return channel; },
        tap: async (_stream, url, onSamples) => { expect(url).toBe("w.js"); feed = onSamples; return () => { untapped += 1; }; },
    });
    const seen = [];
    preview.start({}, { language: "cs", onText: (live) => seen.push(live) });
    expect(preview.active).toBe(true);
    await settle();

    expect(connected).toEqual(["vercel-ai-chat-sdk"]);
    expect(channel.sent[0]).toEqual({ type: "start", providerId: "op-live", model: "m-live", language: "cs" });
    expect(channel.sent[1]).toBeInstanceOf(Uint8Array);
    expect(channel.sent[1].byteLength).toBe(2400 * 2);
    expect(seen).toEqual([
        { text: "hel", provisional: true, settled: false },
        { text: "hello", provisional: true, settled: false },
        { text: "hello there", provisional: true, settled: false },
        { text: "Hello there.", provisional: true, settled: true },
        { text: "Next", provisional: true, settled: false },
    ]);

    // A backlog drops audio instead of queueing it behind the speaker.
    channel.bufferedAmount = LIVE_SAMPLE_RATE * 2 + 1;
    feed(sine(4800, 48000), 48000);
    expect(channel.sent).toHaveLength(2);

    preview.stop();
    expect(preview.active).toBe(false);
    expect(untapped).toBe(1);
    expect(channel.sent[channel.sent.length - 1]).toEqual({ type: "stop" });
    expect(channel.state).toBe("closed");
});

test("a refusal or a failed connect ends in no preview: warned once, never thrown", { tag: ["@unit"] }, async () => {
    const warnings = [];
    const warn = (detail, message) => warnings.push([detail, message]);
    let connects = 0;
    const preview = new RealtimePreview({ enabled: true }, {
        workletUrl: "w.js", warn,
        connect: async () => { connects += 1; return fakeChannel([{ type: "error", code: "LIVE_UNAVAILABLE", message: "none" }]); },
        tap: async () => () => {},
    });
    preview.start({}, { onText() { throw new Error("no text expected"); } });
    await settle();
    expect(preview.active).toBe(false);
    // The server has no streaming provider: not asked again this session.
    expect(preview.enabled).toBe(false);
    preview.start({}, { onText() {} });
    await settle();
    expect(connects).toBe(1);
    expect(warnings).toHaveLength(1);

    const broken = new RealtimePreview({ enabled: true }, {
        workletUrl: "w.js", warn,
        connect: async () => { throw new Error("socket refused"); },
    });
    broken.start({}, { onText() {} });
    broken.start({}, { onText() {} });
    await settle();
    expect(broken.active).toBe(false);
    // Transient: still enabled, but the log is not spammed per dictation.
    expect(broken.enabled).toBe(true);
    expect(warnings).toHaveLength(2);

    // No microphone stream (capture already ended): nothing happens.
    broken.start(null, { onText() {} });
    expect(broken.active).toBe(false);
});
