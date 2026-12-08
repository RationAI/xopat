"use strict";

/**
 * `ServerSocketClient` — outbound WebSocket from the server, SSRF-guarded.
 *
 * Reached as `XOPAT_SERVER.socket(options)`; returns the same `SocketChannel` the
 * browser `SocketClient` and an inbound socket route hand out (the channel is
 * built by the shared `src/classes/transport-core.ts`). Contract: `src/TRANSPORT.md`.
 *
 * NEVER use Node's global `WebSocket` server-side: it takes no DNS `lookup`, so a
 * hostname cannot be re-checked at connect time and DNS rebinding walks straight
 * into the internal network. The `ws` client used here accepts `lookup`, which is
 * wired to `createValidatingLookup` — the same connect-time verdict `safeRequest`
 * applies — plus a synchronous literal-IP check (Node never calls `lookup` for an
 * address). Redirects are not followed.
 *
 * For an SDK that wants a `WebSocket` constructor rather than a channel, use
 * {@link guardedWebSocketConstructor} (`XOPAT_SERVER.socket.webSocketConstructor()`).
 */

const { WebSocket } = require("ws");
const {
    createValidatingLookup, assertUpstreamLiteralAllowed, SsrfBlockedError,
} = require("../ssrf-guard");
const { transportCore } = require("./core");

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;

/**
 * Adapt a `ws` socket (client- or server-side) that is already OPEN to the
 * transport core's `RawSocket`. Shared by the outbound client and the inbound
 * socket server, so both ends of the family read frames the same way.
 */
function rawSocketFromWs(ws) {
    const raw = {
        send(data) {
            ws.send(data, { binary: typeof data !== "string" });
        },
        close(code, reason) {
            try {
                ws.close(code, reason);
            } catch (_) {
                // `ws` refuses codes that may not appear on the wire (1005/1006/…).
                ws.terminate();
            }
        },
        bufferedAmount: () => ws.bufferedAmount,
        pause: () => ws.pause(),
        resume: () => ws.resume(),
        onmessage: undefined,
        onclose: undefined,
    };
    ws.on("message", (data, isBinary) => {
        if (!raw.onmessage) return;
        const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (isBinary) raw.onmessage(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength), true);
        else raw.onmessage(buffer.toString("utf8"), false);
    });
    ws.on("close", (code, reason) => raw.onclose?.(code || 1006, reason ? reason.toString("utf8") : ""));
    // An 'error' is always followed by 'close'; unhandled it would crash the process.
    ws.on("error", () => {});
    return raw;
}

/** `ws` client options that make a connection SSRF-safe. Shared by both entry points. */
function guardedWsOptions({ headers, timeoutMs, maxMessageBytes, lookup, unguarded = false } = {}) {
    return {
        ...(headers && Object.keys(headers).length ? { headers } : {}),
        ...(unguarded ? {} : { lookup: createValidatingLookup(lookup ? { lookup } : {}) }),
        followRedirects: false,
        handshakeTimeout: timeoutMs > 0 ? timeoutMs : DEFAULT_CONNECT_TIMEOUT_MS,
        maxPayload: maxMessageBytes > 0 ? maxMessageBytes : DEFAULT_MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
    };
}

class ServerSocketClient {
    /**
     * @param {{
     *   baseURL?: string, proxy?: string,
     *   auth?: { headers?: Record<string,string> | (() => Record<string,string> | Promise<Record<string,string>>) },
     *   timeoutMs?: number, maxRetries?: number, log?: string,
     *   allowHosts?: string[], maxMessageBytes?: number,
     * }} options  `timeoutMs` bounds the connect + upgrade; `maxRetries` is the reconnect budget.
     * @param {{ resolveProxy?: Function, log?: Function, lookup?: Function, unguarded?: boolean }} [deps]
     *   `unguarded` is CORE-ONLY (never reachable from `XOPAT_SERVER.socket`): it drops the
     *   private-address verdict for a destination the operator configured themselves — a
     *   proxy alias's `baseUrl`, trusted exactly as the HTTP proxy trusts it. Redirects stay refused.
     */
    constructor(options = {}, deps = {}) {
        const { baseURL, proxy, auth = {}, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, maxRetries = 3, log, allowHosts, maxMessageBytes } = options;
        if (!baseURL && !proxy) throw new Error("ServerSocketClient: baseURL or proxy alias is required");
        if (proxy && baseURL && /^[a-z][a-z0-9+.-]*:\/\//i.test(baseURL)) {
            throw new Error("ServerSocketClient: with a proxy alias, baseURL is a path under the alias, not an absolute URL");
        }
        this.proxy = typeof proxy === "string" && proxy ? proxy : null;
        this._basePath = baseURL || "";
        this._authHeaders = auth.headers;
        this.timeoutMs = timeoutMs;
        this.maxRetries = Math.max(0, maxRetries);
        this.allowHosts = Array.isArray(allowHosts) && allowHosts.length ? allowHosts : undefined;
        this.maxMessageBytes = maxMessageBytes > 0 ? maxMessageBytes : DEFAULT_MAX_MESSAGE_BYTES;
        this._deps = deps;
        this._log = log && typeof deps.log === "function" ? deps.log(log) : null;
    }

    get usingProxy() { return !!this.proxy; }
    get isProxied() { return !!this.proxy; }

    _endpoint() {
        if (!this.proxy) return { baseURL: this._basePath.replace(/\/+$/, ""), headers: {} };
        if (typeof this._deps.resolveProxy !== "function") {
            throw new Error("ServerSocketClient: proxy aliases are not resolvable in this context");
        }
        const alias = this._deps.resolveProxy(this.proxy);
        const root = String(alias.baseUrl).replace(/\/+$/, "");
        const sub = this._basePath ? `/${this._basePath.replace(/^\/+|\/+$/g, "")}` : "";
        return { baseURL: root + sub, headers: alias.headers || {} };
    }

    get baseURL() { return this._endpoint().baseURL; }

    /** Join a path onto `baseURL` as a `ws(s)://` URL; refuses a path that escapes it. */
    resolveUrl(path) {
        const core = transportCore();
        return core.toSocketUrl(core.joinUnderBase(core.toHttpUrl(this._endpoint().baseURL), String(path ?? "")));
    }

    /**
     * Open a channel.
     *
     * @param {string} path relative to `baseURL` (or an absolute `ws(s)://` / `http(s)://` URL)
     * @param {{ query?: object, protocols?: string|string[], signal?: AbortSignal, timeoutMs?: number,
     *           headers?: Record<string,string>,
     *           reconnect?: boolean | { maxRetries?: number, backoffMs?: number } }} [options]
     *   `signal` owns the channel's lifetime: aborting it closes the channel.
     * @returns {Promise<import("../../../src/classes/transport-core").SocketChannel>}
     */
    async connect(path, options = {}) {
        const core = transportCore();
        const { signal, reconnect } = options;
        const policy = core.normalizeReconnect(reconnect, this.maxRetries);
        const channel = policy
            ? await core.createReconnectingChannel(() => this._connectOnce(path, options), policy, { signal },
                { maxMessageBytes: this.maxMessageBytes })
            : await this._connectOnce(path, options);
        if (signal) {
            const onAbort = () => channel.close(core.SOCKET_CLOSE.NORMAL, "aborted");
            if (signal.aborted) onAbort();
            else {
                signal.addEventListener("abort", onAbort, { once: true });
                channel.closed.then(() => signal.removeEventListener("abort", onAbort));
            }
        }
        return channel;
    }

    async _connectOnce(path, { query, protocols, signal, timeoutMs, headers } = {}) {
        const core = transportCore();
        const { SocketError } = core;
        const endpoint = this._endpoint();
        const httpBase = core.toHttpUrl(endpoint.baseURL);
        const url = core.toSocketUrl(core.appendQuery(
            core.joinUnderBase(httpBase, core.toHttpUrl(String(path ?? ""))), query));
        const shownUrl = core.urlForMessage(url);

        if (signal?.aborted) throw new SocketError(`socket ${shownUrl} aborted`, { statusCode: 499, retriable: false, code: "SOCKET_ABORTED" });
        if (!this._deps.unguarded) assertUpstreamLiteralAllowed(url, { allowHosts: this.allowHosts });

        let foreign = false;
        try { foreign = new URL(core.toHttpUrl(url)).origin !== new URL(httpBase).origin; } catch (_) { foreign = true; }
        const auth = foreign ? {}
            : (typeof this._authHeaders === "function" ? await this._authHeaders() : (this._authHeaders || {}));
        const allHeaders = { ...(foreign ? {} : endpoint.headers), ...(auth || {}), ...(headers || {}) };

        const startedAt = Date.now();
        const ws = new WebSocket(url, protocols || [], guardedWsOptions({
            headers: allHeaders,
            timeoutMs: timeoutMs ?? this.timeoutMs,
            maxMessageBytes: this.maxMessageBytes,
            lookup: this._deps.lookup,
            unguarded: this._deps.unguarded === true,
        }));
        // Listen BEFORE awaiting 'open': `ws` reads the bytes that came with the
        // 101 on the next tick, ahead of our continuation, and a frame emitted
        // with no listener is gone (an upstream greeting such as `session.created`).
        const channel = core.createSocketChannel(rawSocketFromWs(ws), { maxMessageBytes: this.maxMessageBytes }).channel;

        await new Promise((resolve, reject) => {
            let settled = false;
            const done = (fn, value) => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                fn(value);
            };
            const onAbort = () => {
                ws.terminate();
                done(reject, new SocketError(`socket ${shownUrl} aborted`, { statusCode: 499, retriable: false, code: "SOCKET_ABORTED" }));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            ws.once("open", () => done(resolve));
            // The upstream answered the upgrade with a plain HTTP response.
            ws.once("unexpected-response", (_req, res) => {
                const status = res.statusCode || 502;
                res.resume();
                ws.terminate();
                done(reject, new SocketError(`socket ${shownUrl} refused: ${status}`,
                    status >= 300 && status < 400
                        ? { statusCode: 502, retriable: false, code: "SOCKET_REDIRECT" }
                        : { statusCode: status }));
            });
            ws.once("error", (err) => {
                // A guard verdict is policy, not weather: pass it through untouched.
                if (err instanceof SsrfBlockedError) return done(reject, err);
                const timedOut = /handshake has timed out/i.test(String(err?.message));
                done(reject, new SocketError(
                    timedOut ? `socket ${shownUrl} timed out during the upgrade` : `socket ${shownUrl} unreachable`,
                    { statusCode: timedOut ? 504 : 502, retriable: true, cause: err,
                      code: timedOut ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNREACHABLE" }));
            });
        });

        this._log?.debug?.({ url: shownUrl, durationMs: Date.now() - startedAt }, "upstream socket open");
        return channel;
    }
}

/**
 * A WHATWG-shaped `WebSocket` class whose every connection is SSRF-guarded, for
 * SDKs that take a constructor instead of a channel. `headers` are attached to
 * every upgrade (an SDK passing its own third argument can add to, not replace,
 * the guard options).
 *
 * @param {{ headers?: Record<string,string>, timeoutMs?: number, maxMessageBytes?: number,
 *           allowHosts?: string[], lookup?: Function }} [opts]
 */
function guardedWebSocketConstructor(opts = {}) {
    return class GuardedWebSocket extends WebSocket {
        constructor(url, protocols, options) {
            // Throws SsrfBlockedError synchronously, like any invalid-URL `new WebSocket`.
            assertUpstreamLiteralAllowed(String(url), { allowHosts: opts.allowHosts });
            // `ws` also accepts `new WebSocket(url, options)`. Normalize it here:
            // passed through as `protocols`, ws would take that object as its
            // options and drop the guarded third argument — validating lookup included.
            if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
                options = protocols;
                protocols = undefined;
            }
            // SDKs pass `undefined` for headers they did not set; Node refuses those.
            const callerHeaders = {};
            for (const [name, value] of Object.entries((options && typeof options === "object" && options.headers) || {})) {
                if (value !== undefined && value !== null) callerHeaders[name] = String(value);
            }
            // Options that choose where the bytes actually go bypass the guarded
            // lookup altogether; this constructor exists to own that decision.
            const { agent: _a, createConnection: _c, socketPath: _s, ...callerOptions } =
                options && typeof options === "object" ? options : {};
            super(url, protocols || [], {
                ...callerOptions,
                ...guardedWsOptions({
                    headers: { ...(opts.headers || {}), ...callerHeaders },
                    timeoutMs: opts.timeoutMs,
                    // SDK payloads (audio, model events) are larger than control traffic.
                    maxMessageBytes: opts.maxMessageBytes || 16 * 1024 * 1024,
                    lookup: opts.lookup,
                }),
            });
        }
    };
}

module.exports = { ServerSocketClient, rawSocketFromWs, guardedWebSocketConstructor };
