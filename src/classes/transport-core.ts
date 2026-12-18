/**
 * Transport core — the part of the socket/HTTP transport family that is the same
 * in the browser and on the server.
 *
 * DEPENDENCY-FREE AND ISOMORPHIC ON PURPOSE. The browser bundles this file with
 * `SocketClient` (`src/classes/socket-client.ts`); the Node server loads the very
 * same source through `server/node/transport/core.js` (prebuilt to
 * `src/dist/transport-core.cjs` by `grunt serverBuild`, exactly like
 * `user-roles-core.ts`). Close codes, the hello handshake, the channel's
 * iteration/backpressure semantics and the reconnect policy therefore cannot
 * drift between the two sides — there is only one copy to drift from.
 *
 * Do not import anything here, and do not reach for `window`, `process`,
 * `Buffer` or the DOM `WebSocket`: each side hands in a {@link RawSocket}
 * adapter over whatever socket implementation it has.
 *
 * Contract and rationale: `src/TRANSPORT.md`.
 */

/** First client message on a socket to xOpat's own server. */
export const SOCKET_HELLO = "xopat.hello";
/** The server's answer; only after it does a route handler run. */
export const SOCKET_READY = "xopat.ready";

/** Close codes this transport gives a meaning to. */
export const SOCKET_CLOSE = Object.freeze({
    NORMAL: 1000,
    GOING_AWAY: 1001,
    /** Never sent on the wire: what a socket reports when it died without a close frame. */
    ABNORMAL: 1006,
    POLICY: 1008,
    TOO_BIG: 1009,
    INTERNAL: 1011,
    SERVICE_RESTART: 1012,
    TRY_AGAIN_LATER: 1013,
    /** Application refusals are `APP_BASE + HTTP status`. */
    APP_BASE: 4000,
});

/**
 * The close code for an application refusal that would have been HTTP `status`.
 * One rule, both directions: `4000 + status` for a 4xx/5xx; anything else is an
 * internal error, because a non-error status has no business closing a socket
 * with an application code.
 */
export function closeCodeForStatus(status: number): number {
    const s = Math.floor(Number(status));
    if (Number.isFinite(s) && s >= 400 && s <= 599) return SOCKET_CLOSE.APP_BASE + s;
    return SOCKET_CLOSE.INTERNAL;
}

/**
 * The HTTP status a close code maps to, `0` for a clean close. Callers branch on
 * it exactly as they branch on `HTTPError.statusCode`.
 */
export function statusForCloseCode(code: number): number {
    const c = Math.floor(Number(code));
    if (c === SOCKET_CLOSE.NORMAL || c === SOCKET_CLOSE.GOING_AWAY) return 0;
    if (c >= SOCKET_CLOSE.APP_BASE + 400 && c <= SOCKET_CLOSE.APP_BASE + 599) return c - SOCKET_CLOSE.APP_BASE;
    switch (c) {
        case SOCKET_CLOSE.POLICY: return 403;
        case SOCKET_CLOSE.TOO_BIG: return 413;
        case SOCKET_CLOSE.SERVICE_RESTART:
        case SOCKET_CLOSE.TRY_AGAIN_LATER: return 503;
        case SOCKET_CLOSE.ABNORMAL: return 502;
        default: return 500;
    }
}

/** Whether a failure with this HTTP status may succeed if simply tried again. */
export function isRetriableStatus(status: number): boolean {
    return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

/** A close reason is at most 123 UTF-8 bytes on the wire; keep ASCII and cut. */
export function closeReason(reason: unknown): string {
    return String(reason ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
}

export interface SocketErrorInit {
    statusCode?: number;
    closeCode?: number;
    retriable?: boolean;
    /** Stable enum-shaped identifier, as on RPC errors (`SOCKET_HANDSHAKE_TIMEOUT`, …). */
    code?: string;
    cause?: unknown;
}

/**
 * Error of the socket transport. `statusCode` is the mapped HTTP status, so a
 * caller handles a refused socket the way it handles a refused request.
 */
export class SocketError extends Error {
    public statusCode: number;
    public closeCode?: number;
    public retriable: boolean;
    public code?: string;

    constructor(message: string, init: SocketErrorInit = {}) {
        super(message);
        this.name = "SocketError";
        const fromClose = init.closeCode !== undefined ? statusForCloseCode(init.closeCode) : 0;
        this.statusCode = init.statusCode ?? (fromClose || 500);
        if (init.closeCode !== undefined) this.closeCode = init.closeCode;
        this.retriable = typeof init.retriable === "boolean" ? init.retriable : isRetriableStatus(this.statusCode);
        if (init.code) this.code = init.code;
        if (init.cause !== undefined) (this as any).cause = init.cause;
        Object.setPrototypeOf(this, SocketError.prototype);
    }

    /** Works across bundles/realms, where `instanceof` does not. */
    static isInstance(value: unknown): value is SocketError {
        return !!value && typeof value === "object" && (value as any).name === "SocketError"
            && typeof (value as any).statusCode === "number";
    }
}

export type SocketData = string | ArrayBuffer | Uint8Array;
export type SocketMessage =
    | { type: "text"; data: string }
    | { type: "binary"; data: Uint8Array };
export type SocketState = "open" | "reconnecting" | "closing" | "closed";
export interface SocketCloseInfo { code: number; reason: string }

/**
 * What each side adapts its socket implementation to. The channel installs
 * `onmessage` / `onclose`; the adapter calls them. `onclose` must be called
 * exactly once, also when the socket dies without a close frame (code 1006).
 */
export interface RawSocket {
    send(data: string | Uint8Array): void;
    close(code: number, reason: string): void;
    bufferedAmount(): number;
    /** Stop reading from the peer (server sockets). Absent where the platform cannot. */
    pause?(): void;
    resume?(): void;
    onmessage?: (data: string | Uint8Array, binary: boolean) => void;
    onclose?: (code: number, reason: string) => void;
}

export interface SocketChannel {
    readonly id: string;
    readonly state: SocketState;
    /** Throws {@link SocketError} when not open or over `maxMessageBytes`. */
    send(data: SocketData): void;
    sendJson(value: unknown): void;
    /** Every message, in order. Finishing or `break`ing the loop closes the channel. */
    messages(): AsyncGenerator<SocketMessage, void, unknown>;
    /** Text frames parsed as JSON. A malformed or binary frame throws — never skipped. */
    json(): AsyncGenerator<any, void, unknown>;
    /** Idempotent. */
    close(code?: number, reason?: string): void;
    /** Resolves on close, however it happened. Never rejects. */
    readonly closed: Promise<SocketCloseInfo>;
    /** Bytes queued for sending and not yet on the wire. */
    readonly bufferedAmount: number;
}

export interface ChannelOptions {
    id?: string;
    /** Largest single message accepted by `send`, in bytes. @default 1 MiB */
    maxMessageBytes?: number;
    /**
     * Unread inbound bytes above which the peer is paused (where the socket can)
     * or the channel is closed 4413 (where it cannot). @default 8 × maxMessageBytes
     */
    maxQueuedBytes?: number;
}

/** Handle for the code that owns a channel; never handed to the channel's consumer. */
export interface ChannelControl {
    /** Take the first queued message, waiting up to `timeoutMs`. For handshakes. */
    takeFirst(timeoutMs: number): Promise<SocketMessage>;
    setId(id: string): void;
    setState(state: "open" | "reconnecting"): void;
    /** Feed a message as if the socket delivered it (reconnect wrapper). */
    push(message: SocketMessage): void;
    /** End the channel as if the socket closed. */
    end(code: number, reason: string): void;
    /** Resolves once the inbound queue is below its high-water mark. */
    whenReadable(): Promise<void>;
}

const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;

let _utf8: { encode(s: string): Uint8Array } | null = null;
/** UTF-8 byte length without allocating for the common, clearly-small case. */
export function byteLengthOf(data: SocketData): number {
    if (typeof data !== "string") return data.byteLength;
    if (data.length === 0) return 0;
    if (!_utf8) _utf8 = new (globalThis as any).TextEncoder();
    return _utf8!.encode(data).byteLength;
}

function randomId(): string {
    const c = (globalThis as any).crypto;
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
    return `ch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Why a close ended an iteration with an error, or `null` for a clean end. */
function errorForClose(info: SocketCloseInfo): SocketError | null {
    if (statusForCloseCode(info.code) === 0) return null;
    return new SocketError(
        `socket closed (${info.code}${info.reason ? `: ${info.reason}` : ""})`,
        { closeCode: info.code, code: info.reason && /^[A-Z][A-Z0-9_]*$/.test(info.reason) ? info.reason : undefined },
    );
}

/**
 * Build a {@link SocketChannel} over a raw socket that is already OPEN.
 * Messages are queued from this call on, so nothing sent by the peer between
 * "open" and the consumer's first `messages()` pull is lost.
 */
export function createSocketChannel(raw: RawSocket, options: ChannelOptions = {}): { channel: SocketChannel; control: ChannelControl } {
    const maxMessageBytes = options.maxMessageBytes && options.maxMessageBytes > 0
        ? options.maxMessageBytes : DEFAULT_MAX_MESSAGE_BYTES;
    const maxQueuedBytes = options.maxQueuedBytes && options.maxQueuedBytes > 0
        ? options.maxQueuedBytes : maxMessageBytes * 8;

    let id = options.id || randomId();
    let state: SocketState = "open";
    let closeInfo: SocketCloseInfo | null = null;

    const queue: SocketMessage[] = [];
    let queuedBytes = 0;
    let paused = false;
    let wake: (() => void) | null = null;
    let readableWaiters: Array<() => void> = [];
    let iterating = false;

    let resolveClosed!: (info: SocketCloseInfo) => void;
    const closed = new Promise<SocketCloseInfo>((resolve) => { resolveClosed = resolve; });

    const notify = () => { if (wake) { const w = wake; wake = null; w(); } };

    const relieve = () => {
        if (queuedBytes >= maxQueuedBytes / 2) return;
        if (paused) { paused = false; try { raw.resume?.(); } catch (_) { /* socket gone */ } }
        if (readableWaiters.length) {
            const waiters = readableWaiters; readableWaiters = [];
            for (const w of waiters) w();
        }
    };

    const finish = (code: number, reason: string) => {
        if (closeInfo) return;
        closeInfo = { code, reason: String(reason || "") };
        state = "closed";
        notify();
        relieve();
        const waiters = readableWaiters; readableWaiters = [];
        for (const w of waiters) w();
        resolveClosed(closeInfo);
    };

    const push = (message: SocketMessage) => {
        if (closeInfo) return;
        queue.push(message);
        queuedBytes += typeof message.data === "string" ? message.data.length : message.data.byteLength;
        if (queuedBytes > maxQueuedBytes) {
            if (typeof raw.pause === "function") {
                if (!paused) { paused = true; try { raw.pause(); } catch (_) { /* socket gone */ } }
            } else if (queuedBytes > maxQueuedBytes * 2) {
                // No way to stop the peer and nobody is reading: refuse rather
                // than buffer without bound.
                channel.close(closeCodeForStatus(413), "SOCKET_QUEUE_OVERFLOW");
                finish(closeCodeForStatus(413), "SOCKET_QUEUE_OVERFLOW");
                return;
            }
        }
        notify();
    };

    raw.onmessage = (data, binary) => {
        if (binary || typeof data !== "string") {
            push({ type: "binary", data: typeof data === "string" ? new (globalThis as any).TextEncoder().encode(data) : data });
        } else {
            push({ type: "text", data });
        }
    };
    raw.onclose = (code, reason) => finish(code || SOCKET_CLOSE.ABNORMAL, reason);

    const shift = (): SocketMessage | undefined => {
        const message = queue.shift();
        if (message) {
            queuedBytes -= typeof message.data === "string" ? message.data.length : message.data.byteLength;
            relieve();
        }
        return message;
    };

    const channel: SocketChannel = {
        get id() { return id; },
        get state() { return state; },
        get closed() { return closed; },
        get bufferedAmount() {
            try { return state === "closed" ? 0 : raw.bufferedAmount(); } catch (_) { return 0; }
        },
        send(data: SocketData) {
            if (state !== "open") {
                throw new SocketError(`socket is ${state}`, state === "reconnecting"
                    ? { statusCode: 503, retriable: true, code: "SOCKET_RECONNECTING" }
                    : { statusCode: (closeInfo && statusForCloseCode(closeInfo.code)) || 410,
                        closeCode: closeInfo?.code, retriable: false, code: "SOCKET_CLOSED" });
            }
            const size = byteLengthOf(data);
            if (size > maxMessageBytes) {
                throw new SocketError(`message of ${size} bytes exceeds the ${maxMessageBytes} byte limit`,
                    { statusCode: 413, retriable: false, code: "SOCKET_MESSAGE_TOO_LARGE" });
            }
            raw.send(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
        },
        sendJson(value: unknown) {
            channel.send(JSON.stringify(value));
        },
        close(code: number = SOCKET_CLOSE.NORMAL, reason: string = "") {
            if (state === "closed" || state === "closing") return;
            state = "closing";
            try { raw.close(code, closeReason(reason)); } catch (_) { finish(code, reason); }
        },
        async *messages(): AsyncGenerator<SocketMessage, void, unknown> {
            if (iterating) {
                throw new SocketError("a channel has a single message consumer",
                    { statusCode: 409, retriable: false, code: "SOCKET_SINGLE_CONSUMER" });
            }
            iterating = true;
            try {
                while (true) {
                    const message = shift();
                    if (message) { yield message; continue; }
                    if (closeInfo) {
                        const error = errorForClose(closeInfo);
                        if (error) throw error;
                        return;
                    }
                    await new Promise<void>((resolve) => { wake = resolve; });
                }
            } finally {
                iterating = false;
                // Leaving the loop — done, `break`, or a throw in the consumer —
                // releases the socket, as leaving `HttpStream.lines()` does.
                channel.close();
            }
        },
        async *json(): AsyncGenerator<any, void, unknown> {
            for await (const message of channel.messages()) {
                if (message.type !== "text") {
                    throw new SocketError("binary frame where JSON was expected",
                        { statusCode: 400, retriable: false, code: "SOCKET_BAD_FRAME" });
                }
                let value: any;
                try {
                    value = JSON.parse(message.data);
                } catch (cause) {
                    throw new SocketError("malformed JSON frame",
                        { statusCode: 400, retriable: false, code: "SOCKET_BAD_FRAME", cause });
                }
                yield value;
            }
        },
    };

    const control: ChannelControl = {
        takeFirst(timeoutMs: number): Promise<SocketMessage> {
            return new Promise<SocketMessage>((resolve, reject) => {
                let timer: any = null;
                const attempt = () => {
                    const message = shift();
                    if (message) { if (timer) clearTimeout(timer); resolve(message); return; }
                    if (closeInfo) {
                        if (timer) clearTimeout(timer);
                        reject(errorForClose(closeInfo) || new SocketError("socket closed during the handshake",
                            { closeCode: closeInfo.code, statusCode: 502, code: "SOCKET_HANDSHAKE_CLOSED" }));
                        return;
                    }
                    wake = attempt;
                };
                if (timeoutMs > 0) {
                    timer = setTimeout(() => {
                        if (wake === attempt) wake = null;
                        reject(new SocketError(`socket handshake timed out after ${timeoutMs} ms`,
                            { statusCode: 408, retriable: true, code: "SOCKET_HANDSHAKE_TIMEOUT" }));
                    }, timeoutMs);
                }
                attempt();
            });
        },
        setId(next: string) { if (next) id = next; },
        setState(next: "open" | "reconnecting") { if (state !== "closed" && state !== "closing") state = next; },
        push,
        end: finish,
        whenReadable(): Promise<void> {
            if (closeInfo || queuedBytes < maxQueuedBytes) return Promise.resolve();
            return new Promise<void>((resolve) => { readableWaiters.push(resolve); });
        },
    };

    return { channel, control };
}

// ───────────────────────────── hello handshake ─────────────────────────────

/** The client's first frame to xOpat's own server. Nothing here ever travels in a URL. */
export interface SocketHello {
    type: typeof SOCKET_HELLO;
    /** `window.XOPAT_CSRF_TOKEN`. */
    csrf?: string;
    /** Cookieless-session fallback (`window.XOPAT_SESSION_ID`). */
    session?: string;
    /** Named deployment the page was served under. */
    deployment?: string;
    /** Auth context the credentials belong to — a claim, as on RPC. */
    contextId?: string;
    /** Output of the browser auth handlers (e.g. `Authorization: Bearer …`). */
    auth?: { headers?: Record<string, string> };
}

/** Largest hello frame a server reads, in bytes. */
export const SOCKET_HELLO_MAX_BYTES = 16 * 1024;
/** Default time a client has to send hello / a server has to answer ready. */
export const SOCKET_HANDSHAKE_MS = 5000;

/** Header names a hello may never supply: they are the server's own evidence. */
const HELLO_FORBIDDEN_HEADER = /^(cookie|host|origin|referer|connection|upgrade|content-length|transfer-encoding|forwarded|via|te|trailer|x-forwarded-.*|x-real-ip|x-xopat-.*|sec-.*|proxy-.*)$/i;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

/**
 * Validate a hello frame. Returns the normalized hello, or throws a
 * {@link SocketError} (401) naming what was wrong. Unknown fields are dropped;
 * header names the server derives its own facts from are refused.
 */
export function parseSocketHello(message: SocketMessage): SocketHello {
    const bad = (why: string) => new SocketError(`invalid hello: ${why}`,
        { statusCode: 401, retriable: false, code: "SOCKET_BAD_HELLO" });
    if (message.type !== "text") throw bad("not a text frame");
    if (message.data.length > SOCKET_HELLO_MAX_BYTES) throw bad("too large");
    let raw: any;
    try { raw = JSON.parse(message.data); } catch (_) { throw bad("not JSON"); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.type !== SOCKET_HELLO) throw bad("wrong type");

    const hello: SocketHello = { type: SOCKET_HELLO };
    for (const key of ["csrf", "session", "deployment", "contextId"] as const) {
        const value = raw[key];
        if (value === undefined || value === null) continue;
        if (typeof value !== "string" || value.length > 512) throw bad(`'${key}' must be a short string`);
        hello[key] = value;
    }
    const headers = raw.auth && typeof raw.auth === "object" ? raw.auth.headers : undefined;
    if (headers !== undefined && headers !== null) {
        if (typeof headers !== "object" || Array.isArray(headers)) throw bad("'auth.headers' must be an object");
        const out: Record<string, string> = {};
        for (const name of Object.keys(headers)) {
            const value = headers[name];
            if (value === undefined || value === null) continue;
            if (!HEADER_NAME.test(name) || HELLO_FORBIDDEN_HEADER.test(name)) throw bad(`header '${name.slice(0, 64)}' is not allowed`);
            if (typeof value !== "string" || /[\r\n\0]/.test(value)) throw bad(`header '${name}' has an invalid value`);
            out[name.toLowerCase()] = value;
        }
        hello.auth = { headers: out };
    }
    return hello;
}

/**
 * Client half of the handshake: send hello, wait for ready, adopt the server's
 * channel id. A close in between rejects with the mapped {@link SocketError}.
 */
export async function clientHello(channel: SocketChannel, control: ChannelControl,
                                  hello: Omit<SocketHello, "type">, timeoutMs: number = SOCKET_HANDSHAKE_MS): Promise<void> {
    channel.send(JSON.stringify({ ...hello, type: SOCKET_HELLO }));
    const first = await control.takeFirst(timeoutMs);
    let ready: any = null;
    if (first.type === "text") { try { ready = JSON.parse(first.data); } catch (_) { ready = null; } }
    if (!ready || ready.type !== SOCKET_READY) {
        channel.close(closeCodeForStatus(400), "SOCKET_BAD_READY");
        throw new SocketError("server did not answer the socket handshake",
            { statusCode: 502, retriable: false, code: "SOCKET_BAD_READY" });
    }
    if (typeof ready.id === "string") control.setId(ready.id);
}

// ───────────────────────────────── reconnect ─────────────────────────────────

export interface ReconnectPolicy { maxRetries: number; backoffMs: number }

/** Normalize the public `reconnect` option; `null` means "a drop ends the channel". */
export function normalizeReconnect(value: unknown, defaultRetries = 3): ReconnectPolicy | null {
    if (!value) return null;
    const raw = value === true ? {} : (value as any);
    const maxRetries = Number.isFinite(Number(raw.maxRetries)) ? Math.max(0, Math.floor(Number(raw.maxRetries))) : defaultRetries;
    const backoffMs = Number.isFinite(Number(raw.backoffMs)) && Number(raw.backoffMs) > 0 ? Number(raw.backoffMs) : 1000;
    return { maxRetries, backoffMs };
}

/** Same curve as `HttpClient`: base × 2^(attempt−1), capped at 8× base. */
export function backoffDelay(attempt: number, backoffMs: number): number {
    return Math.min(backoffMs * 2 ** Math.max(0, attempt - 1), backoffMs * 8);
}

export interface ReconnectHooks {
    signal?: { aborted: boolean; addEventListener(type: "abort", fn: () => void, opts?: any): void; removeEventListener(type: "abort", fn: () => void): void };
    /** Resolve when it makes sense to try (e.g. the browser is back online). */
    waitUntilOnline?(): Promise<void>;
    delay?(ms: number): Promise<void>;
}

const defaultDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A channel that survives drops. `connectOnce` opens (and handshakes) one
 * underlying channel; this wrapper pumps it, and on a RETRIABLE abnormal close
 * goes `"reconnecting"`, retries with backoff, and resumes the same
 * `messages()` iteration. A clean close, a non-retriable refusal, or an
 * exhausted budget ends it like any other channel. Messages sent by the peer
 * while disconnected are lost — the transport reconnects, it does not replay.
 */
export async function createReconnectingChannel(
    connectOnce: () => Promise<SocketChannel>,
    policy: ReconnectPolicy,
    hooks: ReconnectHooks = {},
    options: ChannelOptions = {},
): Promise<SocketChannel> {
    const delay = hooks.delay || defaultDelay;
    const aborted = () => !!hooks.signal?.aborted;

    // The consumer's close() must end a channel that is between sockets now,
    // not after the network returns and a redial authenticates for nothing.
    let closedByUs = false;
    let wakeOnClose: () => void = () => {};
    const closing = new Promise<void>((resolve) => { wakeOnClose = resolve; });
    const unlessClosed = (wait: Promise<void>) => Promise.race([wait, closing]);
    const stopped = () => new SocketError("socket closed while reconnecting",
        { statusCode: 499, retriable: false, code: "SOCKET_ABORTED" });

    const connectWithRetry = async (): Promise<SocketChannel> => {
        let attempt = 0;
        while (true) {
            if (closedByUs) throw stopped();
            try {
                if (hooks.waitUntilOnline) await unlessClosed(hooks.waitUntilOnline());
                if (closedByUs) throw stopped();
                return await connectOnce();
            } catch (error) {
                const retriable = SocketError.isInstance(error) ? error.retriable : true;
                if (!retriable || aborted() || closedByUs || attempt >= policy.maxRetries) throw error;
                attempt += 1;
                await unlessClosed(delay(backoffDelay(attempt, policy.backoffMs)));
            }
        }
    };

    let inner = await connectWithRetry();

    const raw: RawSocket = {
        send: (data) => inner.send(data),
        close: (code, reason) => {
            closedByUs = true;
            wakeOnClose();
            // Between sockets there is no peer to finish a closing handshake with.
            if (inner.state === "closed") control.end(code ?? SOCKET_CLOSE.NORMAL, reason ?? "");
            else inner.close(code, reason);
        },
        bufferedAmount: () => inner.bufferedAmount,
    };
    const { channel, control } = createSocketChannel(raw, { ...options, id: options.id || inner.id });

    (async () => {
        while (true) {
            let failure: SocketError | null = null;
            try {
                for await (const message of inner.messages()) {
                    control.push(message);
                    await control.whenReadable();
                }
            } catch (error) {
                failure = SocketError.isInstance(error) ? error
                    : new SocketError(String((error as any)?.message || error), { statusCode: 500, retriable: false, cause: error });
            }
            const info = await inner.closed;
            if (closedByUs || !failure || !failure.retriable || aborted()) {
                control.end(info.code, info.reason);
                return;
            }
            control.setState("reconnecting");
            try {
                inner = await connectWithRetry();
            } catch (_) {
                control.end(info.code, info.reason);
                return;
            }
            if (closedByUs) { inner.close(); control.end(SOCKET_CLOSE.NORMAL, ""); return; }
            control.setId(inner.id);
            control.setState("open");
        }
    })();

    return channel;
}

// ─────────────────────────────── URL helpers ───────────────────────────────

/**
 * Join `path` onto `baseURL`, refusing a relative path that escapes it through
 * dot segments — the same rule as `XOpatRemoteEndpoint.resolveUrl`, for callers
 * that have no endpoint instance (the server clients). `baseURL` must be absolute.
 */
export function joinUnderBase(baseURL: string, path: string): string {
    const base = String(baseURL || "").replace(/\/+$/, "");
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return path;
    const joined = `${base}${path.startsWith("/") || path === "" ? "" : "/"}${path}`;
    if (!/(^|[\/\\])(\.|%2e)/i.test(path)) return joined;
    let basePath: string, pathname: string;
    try {
        basePath = new URL(base).pathname.replace(/\/+$/, "");
        pathname = new URL(joined).pathname;
    } catch (_) {
        throw new Error(`transport: refusing unparseable path '${path}'.`);
    }
    if (pathname === basePath || pathname.startsWith(`${basePath}/`)) return joined;
    throw new Error(`transport: refusing path '${path}' that resolves outside baseURL.`);
}

/** Append a query object; `undefined`/`null` are skipped, arrays repeat the key. */
export function appendQuery(url: string, query?: Record<string, any> | null): string {
    if (!query || typeof query !== "object") return url;
    const parts: string[] = [];
    for (const key of Object.keys(query)) {
        const value = query[key];
        if (value === undefined || value === null) continue;
        for (const item of Array.isArray(value) ? value : [value]) {
            parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`);
        }
    }
    if (!parts.length) return url;
    return url + (url.includes("?") ? "&" : "?") + parts.join("&");
}

/** `http(s)://` → `ws(s)://`; a `ws(s)://` URL passes through. */
export function toSocketUrl(url: string): string {
    if (/^wss?:\/\//i.test(url)) return url;
    return url.replace(/^http(s?):\/\//i, (_m, s) => `ws${s}://`);
}

/** `ws(s)://` → `http(s)://`, for code that vets or compares origins. */
export function toHttpUrl(url: string): string {
    return url.replace(/^ws(s?):\/\//i, (_m, s) => `http${s}://`);
}

/** URL without query, fragment or userinfo — the only form fit for a message or a log. */
export function urlForMessage(url: string): string {
    const cut = url.search(/[?#]/);
    const head = cut < 0 ? url : url.slice(0, cut);
    return head.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\/@]*@/i, "$1");
}
