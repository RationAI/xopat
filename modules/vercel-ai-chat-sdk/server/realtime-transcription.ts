/**
 * Live transcription PREVIEW — the socket route `transcribe-live`.
 *
 * Partials only. What the user dictates is still transcribed by the checked,
 * per-segment `runTranscription` upload; this route exists so text can appear
 * while they are still speaking. Nothing it emits is ever committed, so every
 * failure here degrades to "no preview" and never to lost dictation.
 *
 * WIRE (after the core hello handshake, see src/TRANSPORT.md):
 *   client → text   {type:"start", providerId?, model?, language?}   exactly once, first
 *   client → binary PCM16 mono little-endian at REALTIME_SAMPLE_RATE
 *   client → text   {type:"stop"}                                    end of audio
 *   server → text   {type:"ready", providerId, model}
 *   server → text   {type:"delta"|"partial"|"final", text, id?}
 *   server → text   {type:"error", message}                          then the socket closes
 *
 * Streaming transcription is an OPTIONAL adapter capability
 * (`resolveStreamingTranscriptionModel`); a deployment whose providers lack it
 * simply has no preview. The adapter owns egress: the model it returns must dial
 * through `XOPAT_SERVER.socket.webSocketConstructor()`, never Node's global
 * `WebSocket` (AGENTS.md §4).
 */
import { experimental_streamTranscribe as streamTranscribe } from 'ai';
import {
    ChatServerRegistry, resolveUserScope, normalizeContexts, isProviderAccessError,
    CHAT_ERR_UNKNOWN_PROVIDER, type ResolvedTranscriptionModel,
} from './chatRegistry.server';
import { compareProviderCandidates, isOperatorRecord } from '../shared/providerRef';
import { chatLog, getInferenceBudget } from './tuning';

/** Sample rate of the PCM16 the route accepts — what realtime transcription models take natively. */
export const REALTIME_SAMPLE_RATE = 24000;
/** 250 ms of PCM16 at 24 kHz is 12 kB; a frame far beyond that is not audio from our client. */
const MAX_AUDIO_FRAME_BYTES = 256 * 1024;
/** Time the client has to send its `start` frame once the socket is authorized. */
const START_TIMEOUT_MS = 5000;
const MAX_TEXT_FIELD = 200;

/**
 * Declared with getters for the same reason the RPC budgets are: the core reads
 * a route's policy per connection, inside that connection's deployment. The cap
 * is deployment-wide — the runtime divides it by the worker count.
 */
export const transcribeLivePolicy = {
    auth: { public: false, requireSession: true },
    runtime: {
        get maxConcurrency() { return getInferenceBudget('realtime').maxConcurrency; },
        // Audio flows continuously while a preview is on, so silence on the wire
        // means the tab is gone.
        idleTimeoutMs: 30_000,
        maxMessageBytes: MAX_AUDIO_FRAME_BYTES,
        // One upstream realtime session per socket: bound it, the client reopens.
        maxLifetimeMs: 30 * 60_000,
    },
};

function shortString(value: unknown): string {
    return typeof value === 'string' ? value.trim().slice(0, MAX_TEXT_FIELD) : '';
}

function safeUserScope(ctx: any): string | null {
    try { return resolveUserScope(ctx); } catch { return null; }
}

/**
 * Operator-registered providers whose adapter can stream transcription and whose
 * auth context admits the caller — the streaming twin of `pickTranscriptionProvider`
 * in inference.server.ts, ranked by the same comparator so "no provider named"
 * means the same provider on both paths whenever one provider offers both.
 */
async function pickStreamingProvider(registry: any, ctx: any): Promise<string | null> {
    const all = await registry.listProviderInstances({ ownerPrincipal: safeUserScope(ctx) });
    const ctxContextId = typeof ctx?.contextId === 'string' && ctx.contextId ? ctx.contextId : null;
    const candidates = all.filter((p: any) => {
        if (!isOperatorRecord(p)) return false;
        const type = registry.getProviderType(p.typeId);
        const adapter = type ? registry.getAdapter(type.adapter) : undefined;
        if (typeof adapter?.resolveStreamingTranscriptionModel !== 'function') return false;
        const allowed = normalizeContexts(p?.metadata?.contexts ?? type?.metadata?.contexts);
        return !allowed.length || !ctxContextId || allowed.includes(ctxContextId);
    });
    if (!candidates.length) return null;
    return String([...candidates].sort(compareProviderCandidates)[0].id);
}

/** A refusal the client is told about. Never carries upstream detail. */
class LiveRefusal extends Error {
    constructor(message: string, public code: string) { super(message); }
}

interface LiveStart { providerId: string; model: string; language: string }

function parseStart(message: any): LiveStart {
    let value: any = null;
    if (message?.type === 'text') { try { value = JSON.parse(message.data); } catch { value = null; } }
    if (!value || value.type !== 'start') throw new LiveRefusal('Expected a start frame.', 'LIVE_BAD_START');
    return {
        providerId: shortString(value.providerId),
        model: shortString(value.model),
        language: shortString(value.language),
    };
}

async function resolveStreamingModel(ctx: any, start: LiveStart) {
    const registry = ChatServerRegistry.instance();
    const providerId = start.providerId || await pickStreamingProvider(registry, ctx);
    if (!providerId) {
        throw new LiveRefusal('No provider with streaming transcription is registered.', 'LIVE_UNAVAILABLE');
    }
    let runtime: any;
    try {
        runtime = await registry.resolveProviderRuntime(providerId, { ctx, userScope: safeUserScope(ctx) });
    } catch (e: any) {
        if (isProviderAccessError(e)) throw new LiveRefusal('Access to the transcription provider was denied.', 'LIVE_DENIED');
        if (e?.code === CHAT_ERR_UNKNOWN_PROVIDER) throw new LiveRefusal('Unknown transcription provider.', 'LIVE_UNAVAILABLE');
        throw e;
    }
    const adapter = registry.getAdapter(runtime.type.adapter);
    if (typeof adapter?.resolveStreamingTranscriptionModel !== 'function') {
        throw new LiveRefusal('The provider does not support streaming transcription.', 'LIVE_UNAVAILABLE');
    }
    const modelId = start.model
        || shortString(runtime.config?.defaultStreamingTranscriptionModelId)
        || shortString(runtime.instance.metadata?.streamingTranscriptionModelId);

    // Same backstop as runTranscription: a config-supplied endpoint is vetted
    // before the adapter builds a model over it.
    const server: any = (globalThis as any).XOPAT_SERVER;
    const cfgBaseUrl = String(runtime.config?.baseUrl || runtime.config?.baseURL || '').trim();
    if (cfgBaseUrl && typeof server?.validateUpstreamUrl === 'function') await server.validateUpstreamUrl(cfgBaseUrl);

    const resolved = await adapter.resolveStreamingTranscriptionModel({
        ctx,
        providerId: runtime.instance.id,
        providerTypeId: runtime.type.id,
        modelId,
        contextId: runtime.instance.contextId || null,
        type: runtime.type,
        instance: runtime.instance,
        config: runtime.config,
        secrets: runtime.secrets,
    });
    const { model, providerOptionsName } = (resolved && typeof resolved === 'object' && 'model' in resolved)
        ? resolved as ResolvedTranscriptionModel
        : { model: resolved as any, providerOptionsName: undefined };
    if (!model || typeof (model as any).doStream !== 'function') {
        throw new LiveRefusal('The provider returned a model that cannot stream transcription.', 'LIVE_UNAVAILABLE');
    }
    return { model, providerOptionsName, providerId: String(runtime.instance.id), modelId: String((model as any).modelId || modelId || '') };
}

const PART_TYPES: Record<string, string> = {
    'transcript-delta': 'delta',
    'transcript-partial': 'partial',
    'transcript-final': 'final',
};

/**
 * The route handler. `deps` is a test seam only — the registered route always
 * runs with the defaults.
 */
export async function transcribeLive(ctx: any, channel: any, deps: {
    resolve?: typeof resolveStreamingModel;
    stream?: typeof streamTranscribe;
    startTimeoutMs?: number;
} = {}): Promise<void> {
    const log = ctx?.log || chatLog('realtime');
    // Spends a provider credential — require an identified caller at the call
    // site, exactly as runTranscription does.
    resolveUserScope(ctx);

    const incoming = channel.messages();
    const fail = (error: any) => {
        const refusal = error instanceof LiveRefusal;
        // Upstream detail stays in the log: the message may quote the provider.
        if (refusal) log.debug({ code: error.code }, 'live transcription refused');
        else log.warn({ error: String(error?.message || error) }, 'live transcription failed');
        try {
            channel.sendJson({
                type: 'error',
                code: refusal ? error.code : 'LIVE_FAILED',
                message: refusal ? error.message : 'Live transcription failed.',
            });
        } catch { /* already closed */ }
    };

    let timer: any = null;
    let resolvedModel: Awaited<ReturnType<typeof resolveStreamingModel>>;
    let start: LiveStart;
    try {
        const first: any = await Promise.race([
            incoming.next(),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new LiveRefusal('No start frame arrived.', 'LIVE_BAD_START')),
                    deps.startTimeoutMs ?? START_TIMEOUT_MS);
            }),
        ]);
        if (first.done) return;
        start = parseStart(first.value);
        resolvedModel = await (deps.resolve || resolveStreamingModel)(ctx, start);
    } catch (error) {
        fail(error);
        return;
    } finally {
        if (timer) clearTimeout(timer);
    }

    const { model, providerOptionsName, providerId, modelId } = resolvedModel;
    channel.sendJson({ type: 'ready', providerId, model: modelId });
    const stop = log.time ? log.time('live transcription') : null;

    const abort = new AbortController();
    const onAbort = () => abort.abort();
    ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });

    // Pull-based: one socket message per pull, so the transport's backpressure
    // (it pauses the peer while nobody reads) reaches the browser.
    let audioBytes = 0;
    const audio = new ReadableStream<Uint8Array>({
        async pull(controller) {
            while (true) {
                const next = await incoming.next();
                if (next.done) { controller.close(); return; }
                const message: any = next.value;
                if (message.type === 'binary') {
                    if (!message.data.byteLength) continue;
                    audioBytes += message.data.byteLength;
                    controller.enqueue(message.data);
                    return;
                }
                let control: any = null;
                try { control = JSON.parse(message.data); } catch { control = null; }
                if (control?.type === 'stop') { controller.close(); return; }
                // Anything else is ignored: a newer client may send hints we do not know.
            }
        },
        cancel() { abort.abort(); },
    });

    try {
        const result = (deps.stream || streamTranscribe)({
            model: model as any,
            audio,
            inputAudioFormat: { type: 'audio/pcm', rate: REALTIME_SAMPLE_RATE },
            providerOptions: start.language
                ? { [providerOptionsName || (model as any).provider]: { language: start.language } } as any
                : undefined,
            abortSignal: abort.signal,
        });
        for await (const part of result.fullStream as AsyncIterable<any>) {
            if (channel.state !== 'open') break;
            if (part.type === 'error') throw part.error;
            const type = PART_TYPES[part.type];
            if (!type) continue;
            const text = type === 'delta' ? part.delta : part.text;
            if (typeof text !== 'string' || !text) continue;
            channel.sendJson({ type, text, ...(part.id ? { id: String(part.id) } : {}) });
        }
    } catch (error: any) {
        if (!abort.signal.aborted) fail(error);
    } finally {
        ctx?.signal?.removeEventListener?.('abort', onAbort);
        abort.abort();
        stop?.({ providerId, model: modelId, audioSeconds: Math.round(audioBytes / (REALTIME_SAMPLE_RATE * 2)) });
    }
}
