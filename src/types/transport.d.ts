/**
 * The transport contract — ambient, so plugins and modules (which may not import
 * from `src/`) can type what they get from `APPLICATION_CONTEXT.socketClient`,
 * `new SocketClient(...)`, `this.openServerSocket(...)`, and server-side from
 * `XOPAT_SERVER.http(...)` / `XOPAT_SERVER.socket(...)` / a socket route handler.
 *
 * One vocabulary for four clients and one inbound surface. A capability a side
 * cannot have is ABSENT there, never renamed. Prose, rationale and the
 * close-code table: `src/TRANSPORT.md`. The implementation these describe is
 * `src/classes/transport-core.ts`, shared verbatim by browser and server.
 */

// ───────────────────────────── endpoint options ─────────────────────────────

/** Options every client takes. */
interface XOpatTransportEndpointOptions {
    /** Absolute URL, or a path joined onto the proxy alias when `proxy` is set. */
    baseURL?: string;
    /**
     * Proxy alias from `core.server.secure.proxies`. Browser: routes through
     * `/proxy/<alias>`. Server: resolves the alias's `baseUrl` and operator
     * headers directly (the server IS the proxy).
     */
    proxy?: string;
    /** HTTP: per-request deadline. Socket: connect + handshake. */
    timeoutMs?: number;
    /** HTTP: retries of a retriable failure. Socket: reconnect attempts. */
    maxRetries?: number;
}

/** Browser `SocketClient` options — `auth` is the same block `HttpClient` takes. */
interface XOpatSocketClientOptions extends XOpatTransportEndpointOptions {
    auth?: {
        contextId?: string;
        types?: string[];
        required?: boolean;
        refreshOn401?: boolean;
        refreshOnStatuses?: number[];
        awaitContext?: boolean;
        awaitContextTimeoutMs?: number;
    };
    /** Largest single message `send` accepts, in bytes. @default 1 MiB */
    maxMessageBytes?: number;
}

/** Browser `HttpClient` options. */
interface XOpatHttpClientOptions extends XOpatTransportEndpointOptions {
    auth?: XOpatSocketClientOptions["auth"];
}

/**
 * One entry of an element's `upstreams` static meta (`include.json`, overridable
 * in `ENV.plugins.<id>` / `ENV.modules.<id>`). Transport-neutral: the same entry
 * backs `this.httpClient(name)` and `this.socketClient(name)`.
 * Credential shape (`auth.types`, handlers) is deliberately not configurable here.
 */
interface ElementUpstreamEntry extends XOpatTransportEndpointOptions {
    /** Socket only; ignored by `httpClient()`. */
    maxMessageBytes?: number;
    auth?: {
        /** @default the element's `authContext` */
        contextId?: string;
        /** @default whether the element's `authMode` demands a login */
        required?: boolean;
        refreshOnStatuses?: number[];
    };
}

/** Call-site overrides of an upstream entry. Destination and limits only — never auth. */
interface ElementUpstreamOverrides extends XOpatTransportEndpointOptions {
    maxMessageBytes?: number;
}

/** The browser `HttpClient` surface (`classes/http-client.ts`). */
interface XOpatHttpClientLike {
    readonly baseURL: string;
    readonly usingProxy: boolean;
    timeoutMs: number;
    maxRetries: number;
    resolveUrl(path: string): string;
    /** Parsed response; throws `HTTPError` on a non-2xx. */
    request(path: string, options?: any): Promise<any>;
    /** The raw `Response`; never throws on status. */
    fetchRaw(path: string, options?: any): Promise<Response>;
    [member: string]: any;
}

/** Statics shared by `HttpClient` and `SocketClient` (from `XOpatRemoteEndpoint`). */
interface XOpatRemoteEndpointStatics<O, T> {
    new (options?: O): T;
    /** Build a client bound to an auth context and declare that context to the auth broker. */
    forContext(contextId: string, options?: O & { serviceName?: string }): T;
}

/** Server client options (`XOPAT_SERVER.http` / `XOPAT_SERVER.socket`). */
interface XOpatServerTransportOptions extends XOpatTransportEndpointOptions {
    /** Credentials for the upstream. Never sent to an absolute URL on another origin. */
    auth?: { headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>) };
    /** Logging channel (`XOPAT_SERVER.log(<name>)`) for request timing. */
    log?: string;
    /** SSRF `allowHosts` passthrough: only these hostnames may be reached. */
    allowHosts?: string[];
    /** HTTP only: ceiling on a materialized response body. */
    maxResponseBytes?: number;
    /** Socket only: largest single message, either direction. */
    maxMessageBytes?: number;
}

// ─────────────────────────────────── HTTP ───────────────────────────────────

interface XOpatHttpRequestOptions {
    /** @default "GET" */
    method?: string;
    query?: Record<string, any>;
    body?: any;
    headers?: Record<string, string>;
    /** @default "auto" */
    expect?: "json" | "text" | "bytes" | "auto";
    signal?: AbortSignal;
    timeoutMs?: number;
}

/** Live NDJSON response. Finish or `break` `lines()`, or `cancel()`, to release it. */
interface XOpatHttpStream {
    status: number;
    ok: boolean;
    headers: any;
    lines(): AsyncGenerator<any, void, unknown>;
    cancel(reason?: any): void;
}

/** `XOPAT_SERVER.http(options)`. Mirrors the browser `HttpClient`; throws `HTTPError`. */
interface XOpatServerHttpClient {
    readonly baseURL: string;
    readonly isProxied: boolean;
    resolveUrl(path: string): string;
    request(path: string, options?: XOpatHttpRequestOptions & { maxRetries?: number; maxResponseBytes?: number }): Promise<any>;
    fetchRaw(path: string, init?: XOpatHttpRequestOptions & { maxRetries?: number }): Promise<{
        status: number; ok: boolean; headers: Record<string, any>;
        arrayBuffer(): Promise<Uint8Array>; text(): Promise<string>; json(): Promise<any>;
    }>;
    stream(path: string, options?: XOpatHttpRequestOptions): Promise<XOpatHttpStream>;
}

// ────────────────────────────────── socket ──────────────────────────────────

type XOpatSocketMessage =
    | { type: "text"; data: string }
    | { type: "binary"; data: Uint8Array };

/** The same object in the browser, on the server, and inside a socket route handler. */
interface XOpatSocketChannel {
    readonly id: string;
    readonly state: "open" | "reconnecting" | "closing" | "closed";
    /** Throws `SocketError` when the channel is not open or the message is over the size limit. */
    send(data: string | ArrayBuffer | Uint8Array): void;
    sendJson(value: unknown): void;
    /** Every message in order; finishing or `break`ing closes the channel. One consumer. */
    messages(): AsyncGenerator<XOpatSocketMessage, void, unknown>;
    /** Text frames parsed as JSON. A malformed or binary frame throws `SocketError` — never skipped. */
    json(): AsyncGenerator<any, void, unknown>;
    /** Idempotent. */
    close(code?: number, reason?: string): void;
    /** Resolves on close, however it happened. Never rejects. */
    readonly closed: Promise<{ code: number; reason: string }>;
    /** Bytes queued for sending and not yet on the wire. */
    readonly bufferedAmount: number;
}

interface XOpatSocketConnectOptions {
    query?: Record<string, any>;
    protocols?: string | string[];
    /** Owns the channel's lifetime: aborting it closes the channel. */
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Survive drops (off by default — a drop ends `messages()` with a `SocketError`). */
    reconnect?: boolean | { maxRetries?: number; backoffMs?: number };
    /** Browser: auth context named in the hello. Server: extra upgrade headers go in `headers`. */
    contextId?: string;
    /** Server only: extra headers on the upgrade request. */
    headers?: Record<string, string>;
}

/** Browser `SocketClient` and `XOPAT_SERVER.socket(options)`. */
interface XOpatSocketClientLike {
    readonly baseURL: string;
    readonly isProxied: boolean;
    resolveUrl(path: string): string;
    connect(path: string, options?: XOpatSocketConnectOptions): Promise<XOpatSocketChannel>;
}

/**
 * Socket failure. `statusCode` is the HTTP status the close code maps to
 * (`4000 + status` on the wire), so it is handled like `HTTPError.statusCode`.
 */
interface XOpatSocketError extends Error {
    statusCode: number;
    closeCode?: number;
    retriable: boolean;
    code?: string;
}
interface XOpatSocketErrorConstructor {
    new (message: string, init?: { statusCode?: number; closeCode?: number; retriable?: boolean; code?: string; cause?: unknown }): XOpatSocketError;
    isInstance(value: unknown): value is XOpatSocketError;
}

// ───────────────────────── server inbound: socket routes ─────────────────────────

/** Declared as the third argument of `serverApi.registerSocketRoute(name, handler, policy)`. */
interface XOpatSocketRoutePolicy {
    /** As on an RPC method policy. Default: session + CSRF, then the context's verifiers. */
    auth?: false | { public?: boolean | ((ctx: any) => boolean); requireSession?: boolean };
    capabilities?: string[];
    capabilitiesMode?: "all" | "any";
    runtime?: {
        /** Open sockets, deployment-wide (divided by the worker count). @default 64 */
        maxConcurrency?: number;
        /** No traffic in either direction for this long closes 4408. @default 120000 */
        idleTimeoutMs?: number;
        /** Largest inbound message; larger closes 4413. @default 1 MiB */
        maxMessageBytes?: number;
        /** Hard cap on a socket's life (closes 1001). @default none */
        maxLifetimeMs?: number;
        /** Time the client has to send its hello. @default 5000 */
        handshakeMs?: number;
    };
}

/**
 * `handler(ctx, channel)`. The handler's lifetime is the socket's: returning
 * closes it 1000, throwing closes it 1011 (or `4000 + status` for an error
 * declaring a 4xx `status`). `ctx` is RPC-shaped but has no `res`.
 */
type XOpatSocketRouteHandler = (ctx: {
    req: any; core: any; secure: any; deployment: string; session: any;
    user: any; principal: string | null; principalKind: "user" | "session" | null;
    contextId?: string; kind: "plugin" | "module"; itemId: string; route: string;
    signal: AbortSignal; requestId: string; log: any;
}, channel: XOpatSocketChannel) => void | Promise<void>;
