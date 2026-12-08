/**
 * `SocketClient` — the WebSocket sibling of `HttpClient`.
 *
 * Same endpoint options (`baseURL`, `proxy`, `auth`), same vocabulary, and the
 * same base class: proxy URL composition, the auth-handler stack, secret
 * binding and refresh-on-reject all come from `XOpatRemoteEndpoint`. What it
 * hands back is a `SocketChannel` — identical to the one server code gets from
 * `XOPAT_SERVER.socket()` and from an inbound socket route, because all three
 * are built by `transport-core.ts`. Contract: `src/TRANSPORT.md`.
 *
 * AUTHENTICATION. A browser cannot set a header on a WebSocket. Against
 * xOpat's own server (an element route under `/__socket/…`, or a proxy alias)
 * the credentials therefore travel in the FIRST FRAME — `xopat.hello` carrying
 * the CSRF token, the cookieless session id, and whatever the auth handlers
 * produced — and the channel is handed to the caller only after the server
 * answered `xopat.ready`. Nothing secret is ever placed in the URL or the
 * subprotocol. Against any OTHER origin there is no such channel: a direct
 * cross-origin socket is opened bare. Route it through a proxy alias
 * (`secure.proxies.<alias>.websocket`) when it needs credentials.
 *
 * Never call `new WebSocket(...)` for an upstream yourself — it bypasses all of
 * the above, exactly as a native `fetch` bypasses `HttpClient`.
 */

import { XOpatRemoteEndpoint } from "./remote-endpoint";
import type { RemoteEndpointOptions } from "./remote-endpoint";
import {
    SocketError, SOCKET_CLOSE, SOCKET_HANDSHAKE_MS,
    appendQuery, clientHello, createReconnectingChannel, createSocketChannel,
    normalizeReconnect, toHttpUrl, toSocketUrl, urlForMessage,
} from "./transport-core";
import type { RawSocket, SocketChannel } from "./transport-core";

export { SocketError } from "./transport-core";
export type { SocketChannel, SocketMessage, SocketState, SocketCloseInfo } from "./transport-core";

export interface SocketClientOptions extends RemoteEndpointOptions {
    /** Bound on connect + handshake, in ms. @default 10000 */
    timeoutMs?: number;
    /** Reconnect attempts, when a `connect` call opts into `reconnect`. @default 3 */
    maxRetries?: number;
    /** Largest single message `send` accepts, in bytes. @default 1 MiB */
    maxMessageBytes?: number;
}

export interface SocketConnectOptions {
    query?: Record<string, any>;
    protocols?: string | string[];
    /** Owns the channel's lifetime: aborting it closes the channel. */
    signal?: AbortSignal;
    /** Override the client's `timeoutMs` for this connect. */
    timeoutMs?: number;
    /**
     * Survive drops. Off by default: a drop ends `messages()` with a
     * `SocketError`. When set, a retriable drop puts the channel in
     * `"reconnecting"`, and the same iteration resumes once it is back.
     * Messages the peer sent in between are lost.
     */
    reconnect?: boolean | { maxRetries?: number; backoffMs?: number };
    /** Auth context named in the hello, when it differs from the client's own. A claim, as on RPC. */
    contextId?: string;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** Adapt an OPEN browser `WebSocket` to the transport core's `RawSocket`. */
function rawSocketFromBrowser(ws: WebSocket): RawSocket {
    const raw: RawSocket = {
        send: (data) => ws.send(data as any),
        close: (code, reason) => ws.close(code, reason),
        bufferedAmount: () => ws.bufferedAmount,
        // No pause(): the platform cannot stop reading. The core bounds the
        // unread queue instead and closes 4413 when nobody consumes it.
    };
    ws.onmessage = (event: MessageEvent) => {
        const data = event.data;
        if (typeof data === "string") raw.onmessage?.(data, false);
        else if (data instanceof ArrayBuffer) raw.onmessage?.(new Uint8Array(data), true);
    };
    ws.onclose = (event: CloseEvent) => raw.onclose?.(event.code || SOCKET_CLOSE.ABNORMAL, event.reason || "");
    return raw;
}

export class SocketClient extends XOpatRemoteEndpoint {
    public timeoutMs: number;
    public maxRetries: number;
    public maxMessageBytes: number | undefined;
    private _warnedBareCredentials = false;

    constructor(opts: SocketClientOptions = {}) {
        const { timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, maxRetries = 3, maxMessageBytes, ...endpointOpts } = opts;
        // The endpoint reasons in http(s) (origin checks, credential scoping); a
        // `ws(s)://` base would compare as a foreign origin and go out bare.
        if (typeof endpointOpts.baseURL === "string") endpointOpts.baseURL = toHttpUrl(endpointOpts.baseURL);
        super(endpointOpts);
        this.timeoutMs = timeoutMs;
        this.maxRetries = Math.max(0, maxRetries);
        this.maxMessageBytes = maxMessageBytes;
    }

    /**
     * True when `url` is served by the viewer's own origin — the only place the
     * hello handshake exists, and the only place our session headers may go.
     * Same rule as `HttpClient._isAppOriginUrl`.
     */
    private _isAppOriginUrl(url: string): boolean {
        if (this.usingProxy && !this.isCrossOriginUrl(url)) return true;
        try {
            const appUrl = (globalThis as any).APPLICATION_CONTEXT?.url;
            if (typeof appUrl !== "string" || !appUrl) return false;
            return new URL(url, appUrl).origin === new URL(appUrl, window.location.href).origin;
        } catch (_) {
            return false;
        }
    }

    /**
     * Open a channel.
     * @param path relative to `baseURL` (or an absolute `http(s)://` / `ws(s)://` URL)
     */
    async connect(path: string, options: SocketConnectOptions = {}): Promise<SocketChannel> {
        const { signal, reconnect } = options;
        const policy = normalizeReconnect(reconnect, this.maxRetries);
        const channel = policy
            ? await createReconnectingChannel(() => this._connectOnce(path, options), policy,
                { signal, waitUntilOnline: () => this._whenOnline(signal) },
                { maxMessageBytes: this.maxMessageBytes })
            : await this._connectOnce(path, options);
        if (signal) {
            const onAbort = () => channel.close(SOCKET_CLOSE.NORMAL, "aborted");
            if (signal.aborted) onAbort();
            else {
                signal.addEventListener("abort", onAbort, { once: true });
                channel.closed.then(() => signal.removeEventListener("abort", onAbort));
            }
        }
        return channel;
    }

    /** Resolve once the browser is online (immediately when it already is, or on abort). */
    private _whenOnline(signal?: AbortSignal): Promise<void> {
        const status = (globalThis as any).APPLICATION_CONTEXT?.networkStatus;
        if (!status || status.isOnline !== false || signal?.aborted) return Promise.resolve();
        return new Promise<void>((resolve) => {
            const done = () => {
                status.removeHandler("network-status-changed", onChange);
                signal?.removeEventListener("abort", done);
                resolve();
            };
            const onChange = (e: { online: boolean }) => { if (e.online) done(); };
            status.addHandler("network-status-changed", onChange);
            signal?.addEventListener("abort", done, { once: true });
        });
    }

    private async _connectOnce(path: string, options: SocketConnectOptions): Promise<SocketChannel> {
        const { query, protocols, signal, timeoutMs, contextId } = options;
        const deadline = timeoutMs ?? this.timeoutMs;
        let refreshed = false;

        while (true) {
            // Resolved as http(s) so the endpoint's origin and dot-segment rules
            // apply unchanged; only the scheme differs on the wire.
            const httpUrl = new URL(this.resolveUrl(toHttpUrl(path)), window.location.href).href;
            const appOrigin = this._isAppOriginUrl(httpUrl);
            const shownUrl = urlForMessage(httpUrl);

            const sent: Record<string, any> = {};
            const headers = await this._authHeaders(httpUrl, "GET", signal, sent);
            if (!appOrigin && Object.keys(headers).length && !this._warnedBareCredentials) {
                this._warnedBareCredentials = true;
                console.warn(`SocketClient: ${shownUrl} is not served by this viewer, and a browser WebSocket cannot ` +
                    `carry credentials — connecting without them. Route it through a proxy alias with websocket enabled.`);
            }

            // The named deployment rides in the query for the server's pre-accept
            // bound check. It is a name, not a secret.
            const deploymentId = appOrigin ? (globalThis as any).APPLICATION_CONTEXT?.env?.deployment?.id : undefined;
            const url = toSocketUrl(appendQuery(httpUrl, {
                ...(query || {}),
                ...(typeof deploymentId === "string" && deploymentId ? { deployment: deploymentId } : {}),
            }));

            const ws = await this._open(url, shownUrl, protocols, signal, deadline);
            const { channel, control } = createSocketChannel(rawSocketFromBrowser(ws), { maxMessageBytes: this.maxMessageBytes });
            if (!appOrigin) return channel;

            try {
                await clientHello(channel, control, {
                    csrf: window.XOPAT_CSRF_TOKEN || undefined,
                    session: window.XOPAT_SESSION_ID || undefined,
                    deployment: typeof deploymentId === "string" && deploymentId ? deploymentId : undefined,
                    contextId: contextId ?? this.auth.contextId,
                    auth: Object.keys(headers).length ? { headers } : undefined,
                }, deadline > 0 ? Math.min(deadline, SOCKET_HANDSHAKE_MS * 2) : SOCKET_HANDSHAKE_MS);
                this._reportAuthAccepted();
                return channel;
            } catch (error) {
                channel.close();
                if (!SocketError.isInstance(error)) throw error;
                if (error.code === "SOCKET_HELLO_HEADER_NOT_ALLOWED") {
                    // A deployment problem, not a user one: say what to change.
                    console.error(`SocketClient: the server refused a credential header produced by the auth ` +
                        `handlers of context '${contextId ?? this.auth.contextId}' (${Object.keys(headers).join(", ")}). ` +
                        `A socket hello may carry only 'authorization' plus the names listed in ` +
                        `core.server.secure.socketHelloHeaders; the server log names the refused header.`);
                }
                // A dead xOpat session is not a credential problem: refreshing a
                // token cannot revive it. Same split as HttpClient.
                if (this._handleSessionExpiry(error)) throw error;
                if (this.refreshesOnStatus(error.statusCode) && !refreshed) {
                    refreshed = await this._maybeRefreshSecrets(sent);
                    if (refreshed) continue;
                }
                throw error;
            }
        }
    }

    private _handleSessionExpiry(error: SocketError): boolean {
        if (error.code !== "RPC_NO_SESSION" && error.code !== "RPC_BAD_CSRF") return false;
        try {
            return !!(window as any).XOpatSessionRecovery?.handle?.({
                status: error.statusCode, code: error.code, message: error.message, source: "socket",
            });
        } catch (e) {
            console.warn("SocketClient: session recovery handler failed.", e);
            return false;
        }
    }

    /** Open the platform socket; resolves once OPEN. A browser reports no reason for a failed upgrade. */
    private _open(url: string, shownUrl: string, protocols: string | string[] | undefined,
                  signal: AbortSignal | undefined, deadline: number): Promise<WebSocket> {
        return new Promise<WebSocket>((resolve, reject) => {
            if (signal?.aborted) {
                reject(new SocketError(`socket ${shownUrl} aborted`, { statusCode: 499, retriable: false, code: "SOCKET_ABORTED" }));
                return;
            }
            let ws: WebSocket;
            try {
                ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
            } catch (cause) {
                reject(new SocketError(`socket ${shownUrl} could not be opened`, { statusCode: 400, retriable: false, cause }));
                return;
            }
            ws.binaryType = "arraybuffer";
            let timer: any = null;
            const settle = (fn: () => void) => {
                if (timer) clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                ws.onopen = null; ws.onerror = null; ws.onclose = null;
                fn();
            };
            const onAbort = () => settle(() => {
                try { ws.close(); } catch (_) { /* never opened */ }
                reject(new SocketError(`socket ${shownUrl} aborted`, { statusCode: 499, retriable: false, code: "SOCKET_ABORTED" }));
            });
            signal?.addEventListener("abort", onAbort, { once: true });
            if (deadline > 0) {
                timer = setTimeout(() => settle(() => {
                    try { ws.close(); } catch (_) { /* never opened */ }
                    reject(new SocketError(`socket ${shownUrl} timed out after ${deadline} ms`,
                        { statusCode: 504, retriable: true, code: "UPSTREAM_TIMEOUT" }));
                }), deadline);
            }
            ws.onopen = () => settle(() => resolve(ws));
            // The browser deliberately hides WHY an upgrade failed (status, CORS,
            // network) — all of them arrive as this one event.
            ws.onclose = ws.onerror = () => settle(() => reject(new SocketError(
                `socket ${shownUrl} could not be opened`,
                { statusCode: 502, retriable: true, code: "UPSTREAM_UNREACHABLE" })));
        });
    }
}

// Global assignment, as for HttpClient / HTTPError.
(window as any).SocketClient = SocketClient;
(window as any).SocketError = SocketError;
