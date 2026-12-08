"use strict";

/**
 * `ServerHttpClient` — the server-side sibling of the browser `HttpClient`.
 *
 * Reached as `XOPAT_SERVER.http(options)`. It speaks the same vocabulary
 * (`request` / `fetchRaw` / `stream`, `HTTPError`, `baseURL`, `proxy`, `query`,
 * `expect`, `timeoutMs`, `maxRetries`) so a feature author learns one API, and it
 * is built on `safeRequest`, so every call is SSRF-checked at connect time and
 * never follows a redirect. `safeFetch` / `safeRequest` remain the primitives;
 * this is what new code should use. Contract: `src/TRANSPORT.md`.
 *
 * What differs from the browser, deliberately:
 *   - no `priority` (a connection-pool concept; server admission is the RPC policy),
 *   - `auth.headers` instead of `auth.contextId` — the server holds credentials,
 *     not a user secret store,
 *   - `proxy: "<alias>"` resolves the alias's `baseUrl` and operator `headers`
 *     from `core.server.secure.proxies`, so server code names an upstream exactly
 *     as browser code does, and the credential gate applies the same way.
 */

const { safeRequest, SsrfBlockedError, UpstreamRequestError } = require("../ssrf-guard");
const { transportCore } = require("./core");

/** How much of a failed response body is kept on the error. Same as the browser client. */
const ERROR_BODY_LIMIT = 16 * 1024;
const HTML_CONTENT_TYPE = /\b(?:text\/html|application\/xhtml\+xml)\b/;
const HTML_DOCUMENT_SNIFF = /^\s*(?:<!doctype\s+html|<html[\s>])/i;

/** Same shape as the browser's `HTTPError`: `statusCode`, `textData`, `response`. */
class HTTPError extends Error {
    constructor(message, response, textData) {
        super(message);
        this.name = "HTTPError";
        this.response = response;
        this.textData = textData;
        this.statusCode = response?.status || 500;
    }
}

function isRetriableStatus(status) {
    return status === 429 || (status >= 500 && status < 600);
}

function isRetriableTransport(err) {
    if (err instanceof SsrfBlockedError) return false;
    if (typeof err?.retriable === "boolean") return err.retriable;
    return err instanceof UpstreamRequestError;
}

function hasHeader(headers, name) {
    return Object.keys(headers || {}).some(k => k.toLowerCase() === name);
}

/**
 * Turn a caller's body into bytes + the content type that goes with it. Mirrors
 * the browser `encodeBody`: strings keep `application/json`, binary passes through
 * untyped, `FormData` / `Blob` / `URLSearchParams` are serialized by the platform
 * (only it knows a multipart boundary), everything else is JSON.
 */
async function encodeBody(body) {
    if (typeof body === "string") return { body, contentType: "application/json" };
    if (Buffer.isBuffer(body)) return { body };
    if (body instanceof ArrayBuffer) return { body: Buffer.from(body) };
    if (ArrayBuffer.isView(body)) return { body: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
    if ((typeof FormData !== "undefined" && body instanceof FormData)
        || (typeof Blob !== "undefined" && body instanceof Blob)
        || (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams)) {
        const carrier = new Response(body);
        return {
            body: Buffer.from(await carrier.arrayBuffer()),
            contentType: carrier.headers.get("content-type") || undefined,
        };
    }
    return { body: JSON.stringify(body), contentType: "application/json" };
}

class ServerHttpClient {
    /**
     * @param {{
     *   baseURL?: string, proxy?: string,
     *   auth?: { headers?: Record<string,string> | (() => Record<string,string> | Promise<Record<string,string>>) },
     *   timeoutMs?: number, maxRetries?: number, log?: string,
     *   allowHosts?: string[], maxResponseBytes?: number,
     * }} options
     * @param {{ resolveProxy?: (alias: string) => {baseUrl: string, headers: object, timeoutMs?: number},
     *           log?: (channel: string) => any, request?: typeof safeRequest, lookup?: Function }} [deps]
     */
    constructor(options = {}, deps = {}) {
        const { baseURL, proxy, auth = {}, timeoutMs = 30000, maxRetries = 3, log, allowHosts, maxResponseBytes } = options;
        if (!baseURL && !proxy) throw new Error("ServerHttpClient: baseURL or proxy alias is required");
        if (proxy && baseURL && /^[a-z][a-z0-9+.-]*:\/\//i.test(baseURL)) {
            throw new Error("ServerHttpClient: with a proxy alias, baseURL is a path under the alias, not an absolute URL");
        }
        this.proxy = typeof proxy === "string" && proxy ? proxy : null;
        this._basePath = baseURL || "";
        this._authHeaders = auth.headers;
        this.timeoutMs = timeoutMs;
        this.maxRetries = Math.max(0, maxRetries);
        this.allowHosts = Array.isArray(allowHosts) && allowHosts.length ? allowHosts : undefined;
        this.maxResponseBytes = maxResponseBytes;
        this._deps = deps;
        this._log = log && typeof deps.log === "function" ? deps.log(log) : null;
    }

    get usingProxy() { return !!this.proxy; }
    get isProxied() { return !!this.proxy; }

    /**
     * The upstream this client talks to, resolved per call: a proxy alias reads
     * the CURRENT deployment's config, so one client instance stays correct
     * across named deployments and config reloads.
     */
    _endpoint() {
        if (!this.proxy) return { baseURL: this._basePath.replace(/\/+$/, ""), headers: {} };
        if (typeof this._deps.resolveProxy !== "function") {
            throw new Error("ServerHttpClient: proxy aliases are not resolvable in this context");
        }
        const alias = this._deps.resolveProxy(this.proxy);
        const root = String(alias.baseUrl).replace(/\/+$/, "");
        const sub = this._basePath ? `/${this._basePath.replace(/^\/+|\/+$/g, "")}` : "";
        return { baseURL: root + sub, headers: alias.headers || {}, timeoutMs: alias.timeoutMs };
    }

    get baseURL() { return this._endpoint().baseURL; }

    /** Join a path onto `baseURL`; refuses a relative path that escapes it. */
    resolveUrl(path) {
        return transportCore().joinUnderBase(this._endpoint().baseURL, String(path ?? ""));
    }

    /** True when `url` is absolute and on another origin than `baseURL`. */
    isCrossOriginUrl(url) {
        if (!url || !/^https?:\/\//i.test(url)) return false;
        try { return new URL(url).origin !== new URL(this._endpoint().baseURL).origin; } catch (_) { return false; }
    }

    async _headersFor(url, endpoint, callerHeaders, contentType) {
        // Credentials belong to the configured upstream. An absolute URL that
        // points elsewhere is sent bare, as the browser client does.
        const foreign = this.isCrossOriginUrl(url);
        let auth = {};
        if (!foreign) {
            auth = typeof this._authHeaders === "function" ? await this._authHeaders() : (this._authHeaders || {});
        }
        return {
            ...(contentType && !hasHeader(callerHeaders, "content-type") ? { "content-type": contentType } : {}),
            ...(foreign ? {} : endpoint.headers),
            ...(auth || {}),
            ...(callerHeaders || {}),
        };
    }

    /**
     * One exchange with retries. Resolves with the `safeRequest` response when
     * `res.ok`; throws `HTTPError` on a definitive non-2xx, the guard's own
     * error on a blocked destination, and the caller's abort untouched.
     */
    async _exchange(path, { method = "GET", query, body, headers, signal, timeoutMs, maxRetries, maxResponseBytes, stream = false } = {}) {
        const core = transportCore();
        const endpoint = this._endpoint();
        const url = core.appendQuery(core.joinUnderBase(endpoint.baseURL, String(path ?? "")), query);
        const shownUrl = core.urlForMessage(url);
        const verb = String(method).toUpperCase();
        const hasBody = body !== undefined && body !== null && !/^(GET|HEAD)$/.test(verb);
        const encoded = hasBody ? await encodeBody(body) : null;
        const retries = typeof maxRetries === "number" ? Math.max(0, maxRetries) : this.maxRetries;
        const deadline = timeoutMs ?? endpoint.timeoutMs ?? this.timeoutMs;
        const request = this._deps.request || safeRequest;
        const startedAt = Date.now();

        let attempt = 0;
        while (true) {
            // The deadline bounds connect + headers. Our own controller, so a
            // caller signal narrows the lifetime without removing the backstop.
            const controller = new AbortController();
            let timedOut = false;
            const timer = deadline > 0
                ? setTimeout(() => { timedOut = true; controller.abort(new Error(`timeout after ${deadline} ms`)); }, deadline)
                : null;
            const onAbort = () => controller.abort(signal.reason);
            if (signal) {
                if (signal.aborted) controller.abort(signal.reason);
                else signal.addEventListener("abort", onAbort, { once: true });
            }
            // A stream outlives this call: the caller's abort must keep reaching
            // the socket, so its listener stays attached; a buffered exchange is
            // over when it returns.
            const settle = (keepCallerLink) => {
                if (timer) clearTimeout(timer);
                if (signal && !keepCallerLink) signal.removeEventListener("abort", onAbort);
            };

            try {
                const res = await request(url, {
                    method: verb,
                    headers: await this._headersFor(url, endpoint, headers, encoded?.contentType),
                    body: encoded ? encoded.body : null,
                    // Node's `timeout` is an idle timer on the socket; ours above is the deadline.
                    timeoutMs: 0,
                    signal: controller.signal,
                    allowHosts: this.allowHosts,
                    maxResponseBytes: maxResponseBytes ?? this.maxResponseBytes,
                    stream,
                    ...(this._deps.lookup ? { _lookup: this._deps.lookup } : {}),
                });

                if (!res.ok) {
                    const text = stream ? await readPrefix(res.body) : (await res.text()).slice(0, ERROR_BODY_LIMIT);
                    settle(false);
                    if (isRetriableStatus(res.status) && attempt < retries) {
                        attempt += 1;
                        await delay(backoff(attempt, this._deps.backoffMs), signal);
                        continue;
                    }
                    throw new HTTPError(`HTTP ${verb} ${shownUrl} failed: ${res.status}`, res, text);
                }
                settle(stream);
                this._log?.debug?.({ method: verb, url: shownUrl, status: res.status, durationMs: Date.now() - startedAt, attempt },
                    "upstream request");
                return { res, url, shownUrl, verb, abort: (reason) => controller.abort(reason) };
            } catch (err) {
                settle(false);
                if (err instanceof HTTPError) throw err;
                if (signal?.aborted) throw new HTTPError(`HTTP ${verb} ${shownUrl} aborted`);
                if (timedOut) {
                    if (attempt < retries) { attempt += 1; await delay(backoff(attempt, this._deps.backoffMs), signal); continue; }
                    throw new HTTPError(`HTTP ${verb} ${shownUrl} aborted after ${deadline} ms`);
                }
                if (isRetriableTransport(err) && attempt < retries) {
                    attempt += 1;
                    await delay(backoff(attempt, this._deps.backoffMs), signal);
                    continue;
                }
                this._log?.warn?.({ method: verb, url: shownUrl, code: err?.code, attempt }, "upstream request failed");
                throw err;
            }
        }
    }

    /**
     * Core request helper — same options and result parsing as the browser
     * `HttpClient.request` (`expect`: `"auto"` | `"json"` | `"text"` | `"bytes"`).
     */
    async request(path, options = {}) {
        const { expect = "auto" } = options;
        const { res, shownUrl, verb } = await this._exchange(path, options);
        const ct = String(res.headers["content-type"] || "").toLowerCase();

        if (expect === "bytes") return await res.arrayBuffer();
        const text = await res.text();
        if (expect === "text") return text;
        if (expect === "json") {
            try { return JSON.parse(text || "{}"); } catch (_) {
                throw new HTTPError(`HTTP ${verb} ${shownUrl} returned ${ct || "an unparseable body"} where JSON was expected`, res);
            }
        }
        if (!text) return {};
        if (ct.includes("application/json")) return JSON.parse(text);
        // An HTML document is an intermediary's page, never this endpoint's data.
        if (HTML_CONTENT_TYPE.test(ct) || HTML_DOCUMENT_SNIFF.test(text)) {
            throw new HTTPError(`HTTP ${verb} ${shownUrl} returned an HTML document where a data response was expected`,
                res, text.slice(0, ERROR_BODY_LIMIT));
        }
        try { return JSON.parse(text); } catch (_) { return text; }
    }

    /**
     * One exchange, body unparsed: resolves with `{status, ok, headers,
     * arrayBuffer(), text(), json()}` when `ok`, throws `HTTPError` otherwise.
     */
    async fetchRaw(path, init = {}) {
        return (await this._exchange(path, init)).res;
    }

    /**
     * Open an NDJSON stream: `{status, ok, headers, lines(), cancel()}`. Retries
     * happen only before an ok response, so a stream never replays partial data.
     * The lifetime is the caller's — finish or `break` `lines()`, abort `signal`,
     * or call `cancel()`. `timeoutMs` bounds connect + headers only.
     */
    async stream(path, { method = "POST", ...rest } = {}) {
        const { res, shownUrl, verb, abort } = await this._exchange(path, { ...rest, method, stream: true });
        const body = res.body;
        return {
            status: res.status,
            ok: res.ok,
            headers: res.headers,
            cancel(reason) {
                try { abort(reason); } catch (_) { /* already settled */ }
                try { body.destroy(); } catch (_) { /* already closed */ }
            },
            lines: async function* () {
                const decoder = new TextDecoder("utf-8");
                let buffer = "";
                try {
                    for await (const chunk of body) {
                        buffer += decoder.decode(chunk, { stream: true });
                        let idx;
                        while ((idx = buffer.indexOf("\n")) >= 0) {
                            let line = buffer.slice(0, idx);
                            buffer = buffer.slice(idx + 1);
                            if (line.endsWith("\r")) line = line.slice(0, -1);
                            if (!line.trim()) continue;
                            // A malformed complete line is a protocol error — throw, never skip.
                            yield JSON.parse(line);
                        }
                    }
                    buffer += decoder.decode();
                    const residual = buffer.trim();
                    if (residual) {
                        try { yield JSON.parse(residual); } catch (_) {
                            throw new HTTPError(`HTTP ${verb} ${shownUrl}: NDJSON stream truncated mid-record`, res);
                        }
                    }
                } finally {
                    try { body.destroy(); } catch (_) { /* already closed */ }
                }
            },
        };
    }
}

async function readPrefix(body) {
    let out = "";
    try {
        const decoder = new TextDecoder("utf-8");
        for await (const chunk of body) {
            out += decoder.decode(chunk, { stream: true });
            if (out.length >= ERROR_BODY_LIMIT) break;
        }
    } catch (_) { /* a failed error-body read changes nothing */ }
    try { body.destroy(); } catch (_) { /* already closed */ }
    return out.slice(0, ERROR_BODY_LIMIT);
}

/** Same curve as the browser client; `baseMs` is a test seam. */
function backoff(attempt, baseMs = 1000) {
    return Math.min(baseMs * 2 ** (attempt - 1), baseMs * 8);
}

/** Backoff sleep that a caller abort cuts short. */
function delay(ms, signal) {
    return new Promise((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
        }
        signal?.addEventListener("abort", done, { once: true });
    });
}

module.exports = { ServerHttpClient, HTTPError, _internals: { encodeBody, backoff } };
