/**
 * Live transcription PREVIEW — text while the user is still speaking.
 *
 * Not a driver. The committed transcript still comes from the per-segment
 * drivers; this taps the same microphone stream, sends it as PCM16 to the chat
 * module's `transcribe-live` socket route, and reports what comes back as
 * provisional text. Nothing here can lose dictation: every failure ends in
 * "no preview", logged once.
 *
 * Off unless the DEPLOYMENT enables it (`realtime.enabled`, static meta — never
 * a session option, AGENTS.md §7): while it runs the audio is transcribed twice,
 * and the second time is billed.
 */
import {createPcm16Resampler} from "./pcmResample";

/** Sample rate the `transcribe-live` route expects. */
export const LIVE_SAMPLE_RATE = 24000;
/** Unsent audio beyond this is dropped: a preview that lags is worse than one with a gap. */
const MAX_BUFFERED_BYTES = LIVE_SAMPLE_RATE * 2;

export interface RealtimePreviewConfig {
    /** @default false */
    enabled?: boolean;
    /** Provider reference with streaming transcription; omit to let the server pick. */
    providerId?: string;
    /** Streaming transcription model id; omit for the provider's default. */
    model?: string;
    /** Module owning the socket route. @default "vercel-ai-chat-sdk" */
    moduleId?: string;
}

export interface LiveText {
    /** The utterance currently being spoken, as heard so far. */
    text: string;
    /** Always true: live text is never the committed transcript. */
    provisional: true;
    /** True once the upstream closed this utterance; the next text starts a new one. */
    settled: boolean;
}

interface PreviewDeps {
    workletUrl?: string;
    /** Opens the route; injected by tests. Default: the chat module's `$socket` scope. */
    connect?: (moduleId: string, signal: AbortSignal) => Promise<any>;
    /** Builds the audio graph; injected by tests. */
    tap?: (stream: MediaStream, workletUrl: string, onSamples: (samples: Float32Array, sampleRate: number) => void) => Promise<() => void>;
    warn?: (detail: unknown, message: string) => void;
}

async function defaultConnect(moduleId: string, signal: AbortSignal): Promise<any> {
    const open = (window as any).xserver?.module?.[moduleId]?.$socket?.["transcribe-live"];
    if (typeof open !== "function" || !(window as any).APPLICATION_CONTEXT?.socketClient) {
        throw new Error("socket routes are not available");
    }
    return open({signal});
}

async function defaultTap(stream: MediaStream, workletUrl: string,
                          onSamples: (samples: Float32Array, sampleRate: number) => void): Promise<() => void> {
    const Ctx: typeof AudioContext = (window as any).AudioContext || (window as any).webkitAudioContext;
    const ctx = new Ctx();
    try {
        await ctx.audioWorklet.addModule(workletUrl);
        const source = ctx.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(ctx, "xopat-pcm-tap");
        // Muted route to the destination: a processor whose output goes nowhere is
        // not guaranteed to be pulled (same arrangement as the VAD meter).
        const sink = ctx.createGain();
        sink.gain.value = 0;
        source.connect(node);
        node.connect(sink);
        sink.connect(ctx.destination);
        node.port.onmessage = (ev: MessageEvent) => {
            if (ev.data instanceof Float32Array) onSamples(ev.data, ctx.sampleRate);
        };
        return () => {
            node.port.onmessage = null;
            try { source.disconnect(); node.disconnect(); sink.disconnect(); } catch (_e) { /* already torn down */ }
            ctx.close().catch(() => { /* already closed */ });
        };
    } catch (e) {
        ctx.close().catch(() => { /* already closed */ });
        throw e;
    }
}

export class RealtimePreview {
    private readonly _cfg: RealtimePreviewConfig;
    private readonly _deps: PreviewDeps;
    /** The server said this deployment has no streaming provider: do not ask again this session. */
    private _unavailable = false;
    private _warned = false;
    private _session: AbortController | null = null;

    constructor(cfg: RealtimePreviewConfig | null | undefined, deps: PreviewDeps = {}) {
        this._cfg = cfg && typeof cfg === "object" ? cfg : {};
        this._deps = deps;
    }

    get enabled(): boolean {
        return this._cfg.enabled === true && !this._unavailable && !!this._deps.workletUrl;
    }

    get active(): boolean {
        return !!this._session;
    }

    /**
     * Start previewing `stream`. Returns at once; text arrives through `onText`.
     * A running preview is replaced.
     */
    start(stream: MediaStream | null, opts: { language?: string; onText: (live: LiveText) => void }): void {
        this.stop();
        if (!this.enabled || !stream) return;
        const session = new AbortController();
        this._session = session;
        this._run(stream, opts, session).catch((error) => {
            if (!session.signal.aborted) this._warnOnce(error, "live transcription preview unavailable");
        }).finally(() => {
            if (this._session === session) this._session = null;
            session.abort();
        });
    }

    stop(): void {
        const session = this._session;
        this._session = null;
        session?.abort();
    }

    private _warnOnce(detail: unknown, message: string): void {
        if (this._warned) return;
        this._warned = true;
        this._deps.warn?.(detail, message);
    }

    private async _run(stream: MediaStream, opts: { language?: string; onText: (live: LiveText) => void },
                       session: AbortController): Promise<void> {
        const signal = session.signal;
        const connect = this._deps.connect || defaultConnect;
        const channel = await connect(this._cfg.moduleId || "vercel-ai-chat-sdk", signal);
        let untap: (() => void) | null = null;
        const release = () => {
            untap?.();
            untap = null;
            if (channel.state === "open") {
                try { channel.sendJson({type: "stop"}); } catch (_e) { /* closing */ }
            }
            channel.close();
        };
        signal.addEventListener("abort", release, {once: true});

        try {
            if (signal.aborted) return;
            channel.sendJson({
                type: "start",
                ...(this._cfg.providerId ? {providerId: String(this._cfg.providerId)} : {}),
                ...(this._cfg.model ? {model: String(this._cfg.model)} : {}),
                ...(opts.language ? {language: opts.language} : {}),
            });

            let text = "";
            let settled = false;
            const emit = () => {
                try { opts.onText({text, provisional: true, settled}); } catch (_e) { /* consumer error is theirs */ }
            };

            for await (const event of channel.json()) {
                if (signal.aborted) return;
                switch (event?.type) {
                    case "ready": {
                        let resample: ((samples: Float32Array) => Uint8Array) | null = null;
                        let rate = 0;
                        const tap = this._deps.tap || defaultTap;
                        const stopTap = await tap(stream, this._deps.workletUrl as string, (samples, sampleRate) => {
                            if (channel.state !== "open" || channel.bufferedAmount > MAX_BUFFERED_BYTES) return;
                            if (!resample || rate !== sampleRate) {
                                rate = sampleRate;
                                resample = createPcm16Resampler(sampleRate, LIVE_SAMPLE_RATE);
                            }
                            const pcm = resample(samples);
                            if (!pcm.byteLength) return;
                            try { channel.send(pcm); } catch (_e) { /* closed between the check and the send */ }
                        });
                        if (signal.aborted) stopTap(); else untap = stopTap;
                        break;
                    }
                    case "delta":
                    case "partial":
                    case "final": {
                        const piece = typeof event.text === "string" ? event.text : "";
                        if (settled) { text = ""; settled = false; }
                        text = event.type === "delta" ? text + piece : piece;
                        settled = event.type === "final";
                        emit();
                        break;
                    }
                    case "error":
                        if (event.code === "LIVE_UNAVAILABLE") this._unavailable = true;
                        this._warnOnce({code: event.code}, "live transcription preview refused by the server");
                        return;
                    default:
                        break;
                }
            }
        } finally {
            signal.removeEventListener("abort", release);
            release();
        }
    }
}
