/**
 * The live-transcription preview route (`server/realtime-transcription.ts`),
 * driven over a real `SocketChannel` pair against a fake streaming transcription
 * model run through the real `experimental_streamTranscribe`.
 *
 * Pinned: audio frames reach the model in order and as PCM at 24 kHz; transcript
 * parts come back as `{type, text, id}`; the provider is picked from operator
 * records whose adapter can stream; and every failure is an `error` frame that
 * never carries upstream detail.
 */
import { test, expect } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const { transportCore } = require(path.join(fromRoot(), "server", "node", "transport", "core.js"));
const core = transportCore();

const tmp = mkdtempSync(path.join(tmpdir(), "xopat-realtime-"));
test.afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const STUB_REGISTRY = path.join(tmp, "chatRegistry.stub.mjs");
writeFileSync(STUB_REGISTRY, `
export const CHAT_ERR_UNKNOWN_PROVIDER = "CHAT_ERR_UNKNOWN_PROVIDER";
export function resolveUserScope(ctx) { if (!ctx.principal) throw new Error("no identity"); return ctx.principal; }
export function normalizeContexts(v) { return Array.isArray(v) ? v : []; }
export function isProviderAccessError(e) { return e && e.access === true; }
export class ChatServerRegistry {
    static instance() { return globalThis.__realtimeStub.registry; }
}
`);

const outfile = path.join(tmp, "realtime.mjs");
await esbuild.build({
    entryPoints: [path.join(fromRoot(), "modules", "vercel-ai-chat-sdk", "server", "realtime-transcription.ts")],
    outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent",
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
    plugins: [{
        name: "stub-registry",
        setup(build) { build.onResolve({ filter: /chatRegistry\.server$/ }, () => ({ path: STUB_REGISTRY })); },
    }],
});
const { transcribeLive, transcribeLivePolicy, REALTIME_SAMPLE_RATE } = await import(pathToFileURL(outfile).href);

/** Two channels joined back to back — what a socket route and its browser see. */
function channelPair() {
    const make = () => ({ send: null, close: null, bufferedAmount: () => 0, onmessage: undefined, onclose: undefined });
    const a = make(), b = make();
    const wire = (from, to) => {
        from.send = (data) => queueMicrotask(() => to.onmessage?.(data, typeof data !== "string"));
        from.close = (code = 1000, reason = "") => queueMicrotask(() => { to.onclose?.(code, reason); from.onclose?.(code, reason); });
    };
    wire(a, b); wire(b, a);
    return { server: core.createSocketChannel(a).channel, client: core.createSocketChannel(b).channel };
}

/** A v4 transcription model whose `doStream` echoes how many bytes it heard. */
function fakeModel({ failWith } = {}) {
    const calls = [];
    return {
        calls,
        specificationVersion: "v4", provider: "fake.transcription", modelId: "fake-live",
        async doStream(options) {
            const call = { format: options.inputAudioFormat, providerOptions: options.providerOptions, chunks: [] };
            calls.push(call);
            const reader = options.audio.getReader();
            return {
                stream: new ReadableStream({
                    async start(controller) {
                        controller.enqueue({ type: "stream-start", warnings: [] });
                        if (failWith) { controller.enqueue({ type: "error", error: failWith }); controller.close(); return; }
                        let heard = 0;
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            call.chunks.push([...value]);
                            heard += value.byteLength;
                            controller.enqueue({ type: "transcript-delta", id: "seg-1", delta: `${heard} ` });
                            controller.enqueue({ type: "transcript-partial", id: "seg-1", text: `heard ${heard}` });
                        }
                        controller.enqueue({ type: "transcript-final", id: "seg-1", text: `total ${heard}` });
                        controller.enqueue({ type: "finish", text: `total ${heard}`, segments: [] });
                        controller.close();
                    },
                }),
            };
        },
    };
}

function installRegistry(model, { adapters, instances } = {}) {
    const adapterMap = adapters || {
        live: { resolveStreamingTranscriptionModel: async (args) => { installRegistry.resolved = args; return { model, providerOptionsName: "fake" }; } },
        batch: { resolveTranscriptionModel: async () => ({}) },
    };
    const list = instances || [
        { id: "user-made", typeId: "t-live", origin: "user" },
        { id: "batch-only", typeId: "t-batch", metadata: { managedBy: "plugin" } },
        { id: "op-live", typeId: "t-live", metadata: { managedBy: "plugin" } },
    ];
    const types = { "t-live": { id: "t-live", adapter: "live" }, "t-batch": { id: "t-batch", adapter: "batch" } };
    globalThis.__realtimeStub = {
        registry: {
            listProviderInstances: async () => list,
            getProviderType: (id) => types[id],
            getAdapter: (id) => adapterMap[id],
            async resolveProviderRuntime(providerId) {
                const instance = list.find((p) => p.id === providerId);
                if (!instance) throw Object.assign(new Error("unknown"), { code: "CHAT_ERR_UNKNOWN_PROVIDER" });
                if (instance.denied) throw Object.assign(new Error("secret upstream detail"), { access: true });
                return { instance, type: types[instance.typeId], config: instance.config || {}, secrets: {} };
            },
        },
    };
}

const quietLog = { debug() {}, warn() {}, info() {}, error() {}, time: () => () => {} };
const ctxFor = (over = {}) => ({ principal: "user:alice", log: quietLog, signal: new AbortController().signal, ...over });

async function collect(client, count) {
    const out = [];
    for await (const value of client.json()) { out.push(value); if (out.length === count) break; }
    return out;
}

test("the policy is session-gated and budgeted from operator config, default 4 @unit @security", async () => {
    expect(transcribeLivePolicy.auth).toEqual({ public: false, requireSession: true });
    expect(transcribeLivePolicy.runtime.maxConcurrency).toBe(4);
    globalThis.XOPAT_SERVER = { getStaticModuleConfig: () => ({ inference: { realtime: { maxConcurrency: 9 } } }) };
    try { expect(transcribeLivePolicy.runtime.maxConcurrency).toBe(9); }
    finally { delete globalThis.XOPAT_SERVER; }
    expect(REALTIME_SAMPLE_RATE).toBe(24000);
});

test("audio in, partials out: PCM frames reach the model in order and parts come back typed @unit", async () => {
    const model = fakeModel();
    installRegistry(model);
    const { server, client } = channelPair();
    const running = transcribeLive(ctxFor(), server);

    client.sendJson({ type: "start", language: "cs" });
    const events = client.json();
    expect((await events.next()).value).toEqual({ type: "ready", providerId: "op-live", model: "fake-live" });

    client.send(new Uint8Array([1, 2, 3, 4]));
    expect((await events.next()).value).toEqual({ type: "delta", text: "4 ", id: "seg-1" });
    expect((await events.next()).value).toEqual({ type: "partial", text: "heard 4", id: "seg-1" });
    client.sendJson({ type: "hint-from-a-newer-client" });
    client.send(new Uint8Array([5, 6]));
    expect((await events.next()).value).toEqual({ type: "delta", text: "6 ", id: "seg-1" });
    expect((await events.next()).value).toEqual({ type: "partial", text: "heard 6", id: "seg-1" });
    client.sendJson({ type: "stop" });
    expect((await events.next()).value).toEqual({ type: "final", text: "total 6", id: "seg-1" });
    await running;

    expect(model.calls).toHaveLength(1);
    expect(model.calls[0].format).toEqual({ type: "audio/pcm", rate: 24000 });
    expect(model.calls[0].providerOptions).toEqual({ fake: { language: "cs" } });
    expect(model.calls[0].chunks).toEqual([[1, 2, 3, 4], [5, 6]]);
    // Auto-pick: operator records only, and only adapters that can stream.
    expect(installRegistry.resolved.providerId).toBe("op-live");
    expect(installRegistry.resolved.modelId).toBe("");
});

test("failures are an error frame without upstream detail; an anonymous caller never starts @unit @security", async () => {
    const cases = [
        { name: "no streaming provider", setup: () => installRegistry(fakeModel(), { instances: [{ id: "batch-only", typeId: "t-batch", metadata: { managedBy: "plugin" } }] }),
          start: { type: "start" }, code: "LIVE_UNAVAILABLE" },
        { name: "named provider cannot stream", setup: () => installRegistry(fakeModel()),
          start: { type: "start", providerId: "batch-only" }, code: "LIVE_UNAVAILABLE" },
        { name: "unknown provider", setup: () => installRegistry(fakeModel()),
          start: { type: "start", providerId: "nope" }, code: "LIVE_UNAVAILABLE" },
        { name: "access denied", setup: () => installRegistry(fakeModel(), { instances: [{ id: "op-live", typeId: "t-live", denied: true, metadata: { managedBy: "plugin" } }] }),
          start: { type: "start", providerId: "op-live" }, code: "LIVE_DENIED" },
        { name: "not a start frame", setup: () => installRegistry(fakeModel()),
          start: { type: "audio" }, code: "LIVE_BAD_START" },
        { name: "upstream error", setup: () => installRegistry(fakeModel({ failWith: new Error("sk-secret-key rejected by api.internal") })),
          start: { type: "start" }, code: "LIVE_FAILED", afterReady: true },
    ];
    for (const item of cases) {
        item.setup();
        const { server, client } = channelPair();
        const running = transcribeLive(ctxFor(), server);
        client.sendJson(item.start);
        const frames = await collect(client, item.afterReady ? 2 : 1);
        const error = frames[frames.length - 1];
        expect([item.name, error.type, error.code]).toEqual([item.name, "error", item.code]);
        expect(JSON.stringify(error)).not.toMatch(/sk-secret|api\.internal|upstream detail/);
        await running;
    }

    // No start frame at all: bounded, not a socket held open by a silent peer.
    installRegistry(fakeModel());
    const silent = channelPair();
    const waiting = transcribeLive(ctxFor(), silent.server, { startTimeoutMs: 30 });
    expect((await collect(silent.client, 1))[0].code).toBe("LIVE_BAD_START");
    await waiting;

    const model = fakeModel();
    installRegistry(model);
    const { server } = channelPair();
    await expect(transcribeLive(ctxFor({ principal: null }), server)).rejects.toThrow(/no identity/);
    expect(model.calls).toHaveLength(0);
});

test("the client leaving ends the upstream stream @unit", async () => {
    const model = fakeModel();
    installRegistry(model);
    const { server, client } = channelPair();
    const running = transcribeLive(ctxFor(), server);
    client.sendJson({ type: "start" });
    const events = client.json();
    await events.next();
    client.send(new Uint8Array([9, 9]));
    await events.next();
    client.close();
    await running;
    expect(model.calls[0].chunks).toEqual([[9, 9]]);
});
