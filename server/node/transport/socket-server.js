"use strict";

/**
 * Inbound WebSocket surface of the server (`src/TRANSPORT.md`).
 *
 * One `WebSocketServer({ noServer: true })`; `index.js` hands it every HTTP
 * `upgrade`. Two things answer an upgrade and nothing else does:
 *
 *   /__socket/<kind>/<id>/<route>   an element's socket route (`registerSocketRoute`)
 *   /proxy/<alias>/…                forwarding to an alias that opted in (`websocket`)
 *
 * WHY THE HANDSHAKE HAS TWO HALVES. A browser cannot set a header on a WebSocket,
 * so the two things every other viewer request proves with headers — the CSRF
 * token and the caller's credentials — cannot arrive with the upgrade. They
 * arrive in the first frame instead (`xopat.hello`), and nothing secret is ever
 * put in the URL or the subprotocol, both of which are logged by every
 * intermediary. So:
 *
 *   1. BEFORE accepting (refusal = a plain HTTP status, no socket opened):
 *      Origin (cross-site WebSocket hijacking defence — a cookie rides along on a
 *      cross-site upgrade, exactly like a form post), session cookie, deployment
 *      binding, route/alias existence and enablement, capacity.
 *   2. AFTER accepting, within `handshakeMs`: the hello frame — CSRF, then the
 *      same verifier/capability gate an RPC method gets. Refusal = close code
 *      `4000 + HTTP status` with the error code as the reason. Only then does the
 *      server answer `xopat.ready` and run the handler.
 *
 * A frame with no cookie jar (third-party cookies blocked, or an opaque-origin
 * sandbox) has no session at step 1; with `security.cookielessSessions` it names
 * its session in the hello, and everything that needs the session moves to step 2.
 */

const http = require("node:http");
const { WebSocketServer } = require("ws");
const { transportCore } = require("./core");
const { ServerSocketClient, rawSocketFromWs } = require("./socket-client");
const { perProcessBudget, upgradeHeadersWithHello } = require("../server-runtime");
const { runInDeployment } = require("../deployment-scope");
const {
    csrfTokenMatches, proxyAliasAllowedForSession, checkProxyCredentialGate, verifyProxyAuth,
} = require("../auth");

/** Frame ceiling of the socket server itself; a route's own `maxMessageBytes` is at most this. */
const ABSOLUTE_MAX_MESSAGE_BYTES = Math.max(64 * 1024,
    Number(process.env.XOPAT_SOCKET_MAX_MESSAGE_BYTES) || 16 * 1024 * 1024);
/** Sockets accepted and not yet past their hello, per process. Bounds an unauthenticated flood. */
const MAX_PENDING_HANDSHAKES = Math.max(8, Number(process.env.XOPAT_SOCKET_MAX_PENDING) || 256);
const HEARTBEAT_MS = 30_000;
const SESSION_ID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PROXY_DEFAULTS = Object.freeze({ maxConnections: 32, idleTimeoutMs: 120_000, maxMessageBytes: 1024 * 1024 });
/** Unread inbound bytes at which a socket's peer is paused until the handler catches up. */
const UNREAD_HIGH_WATER_BYTES = 4 * 1024 * 1024;
/** Forwarding pauses reading one side while the other holds this much unsent. */
const PIPE_HIGH_WATER_BYTES = 1024 * 1024;

/**
 * Hello header names the deployment does not allow, lowercased.
 *
 * A hello header is laid over the upgrade request a verifier reads, and the
 * upgrade is the only part a fronting proxy ever sees. So a hello may carry only
 * a credential a verifier proves for itself: `authorization` by default, plus
 * what the operator lists in `core.server.secure.socketHelloHeaders`. An
 * identity assertion a proxy injects (`x-auth-request-user`, `x-remote-user`, …)
 * can never be one of them.
 */
function refusedHelloHeaders(hello, coreView) {
    const names = Object.keys(hello?.auth?.headers || {});
    if (!names.length) return [];
    const declared = coreView?.CORE?.server?.secure?.socketHelloHeaders;
    const allowed = new Set(["authorization"]);
    for (const name of Array.isArray(declared) ? declared : []) {
        if (typeof name === "string" && name) allowed.add(name.toLowerCase());
    }
    return names.filter((name) => !allowed.has(name));
}

/** Answer an upgrade with a plain HTTP error and drop the connection. */
function refuseUpgrade(socket, status, code) {
    if (socket.destroyed) return;
    const body = JSON.stringify({ error: http.STATUS_CODES[status] || "Refused", code });
    socket.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || "Error"}\r\n`
        + "Content-Type: application/json; charset=utf-8\r\n"
        + `Content-Length: ${Buffer.byteLength(body)}\r\n`
        + "Connection: close\r\n\r\n" + body
    );
}

class Refusal extends Error {
    constructor(status, code) {
        super(code);
        this.status = status;
        this.code = code;
    }
}

/** A close code that may legally be sent, for a code received from the other leg. */
function forwardableCloseCode(code) {
    if (code === 1000 || code === 1001) return code;
    if (code >= 3000 && code <= 4999) return code;
    if (code === 1006) return 4502;      // the other leg died without a close frame
    return 1011;
}

/**
 * @param {{
 *   runtime: import("../server-runtime").XopatServerRuntime,
 *   logger: any,
 *   hooks: {
 *     accepting(): boolean,
 *     originVerdict(req): "same" | "embedder" | "opaque" | null,
 *     cookielessSessions(): boolean,
 *     readSession(req, explicitId?: string): Promise<object|null>,
 *     selectDeployment(req, urlObj: URL, session): { ok: boolean, requested: string|null },
 *     buildCore(req, requested: string|null, withPlugins: boolean): object|null,
 *     resolveDeploymentId(requested: string|null): string,
 *   },
 * }} deps
 */
function createSocketServer({ runtime, logger, hooks }) {
    const core = transportCore();
    const { SocketError } = core;
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: ABSOLUTE_MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
    });
    let pendingHandshakes = 0;
    /** alias key -> open forwarded sockets, for the per-alias cap. */
    const proxyCounts = new Map();
    /** Every forwarded pair's downstream channel, for shutdown. */
    const proxyChannels = new Set();

    /**
     * Supervise an accepted socket: heartbeat (a peer that stops answering pings
     * is terminated), an idle timer over real traffic in either direction, an
     * optional lifetime cap, and the route's inbound frame ceiling.
     */
    function supervise({ ws, raw, channel, gate }, { idleTimeoutMs, maxLifetimeMs, maxMessageBytes }) {
        gate.open = true;
        let alive = true;
        let lastActivity = Date.now();
        ws.on("pong", () => { alive = true; });

        // A paused socket (backpressure: the handler is behind) reads nothing,
        // pongs included, and its queued frames are traffic. Neither verdict
        // may run against it, or a healthy peer is cut for our own slowness.
        let paused = false;
        const pause = raw.pause, resume = raw.resume;
        raw.pause = () => { paused = true; pause(); };
        raw.resume = () => { paused = false; alive = true; lastActivity = Date.now(); resume(); };

        const inbound = raw.onmessage;
        raw.onmessage = (data, binary) => {
            lastActivity = Date.now();
            const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
            if (size > maxMessageBytes) {
                channel.close(core.closeCodeForStatus(413), "SOCKET_MESSAGE_TOO_LARGE");
                return;
            }
            inbound(data, binary);
        };
        const outbound = raw.send;
        raw.send = (data) => { lastActivity = Date.now(); outbound(data); };

        const heartbeat = setInterval(() => {
            if (paused) return;
            if (!alive) { ws.terminate(); return; }
            alive = false;
            try { ws.ping(); } catch (_) { /* closing */ }
            if (idleTimeoutMs > 0 && Date.now() - lastActivity > idleTimeoutMs) {
                channel.close(core.closeCodeForStatus(408), "SOCKET_IDLE");
            }
        }, Math.min(HEARTBEAT_MS, Math.max(1000, idleTimeoutMs > 0 ? idleTimeoutMs / 2 : HEARTBEAT_MS)));
        heartbeat.unref?.();
        const lifetime = maxLifetimeMs > 0
            ? setTimeout(() => channel.close(core.SOCKET_CLOSE.GOING_AWAY, "SOCKET_LIFETIME"), maxLifetimeMs)
            : null;
        lifetime?.unref?.();

        channel.closed.then(() => {
            clearInterval(heartbeat);
            if (lifetime) clearTimeout(lifetime);
            // A peer that never completes the closing handshake must not hold the fd.
            const reap = setTimeout(() => ws.terminate(), 5000);
            reap.unref?.();
            ws.once("close", () => clearTimeout(reap));
            if (ws.readyState === ws.CLOSED) clearTimeout(reap);
        });
    }

    /**
     * Accept the upgrade and return the opened socket with its channel.
     *
     * Until `supervise` takes over (i.e. until the peer is authorized) the socket
     * may deliver exactly ONE frame no larger than a hello. Anything else is not
     * a client of this protocol, and is cut before it can be buffered.
     *
     * Resolves `null` when no socket came of it: `ws` answers a malformed upgrade
     * (non-GET, bad key/version/subprotocol) or a peer that already hung up by
     * destroying the TCP socket WITHOUT calling back. Waiting on the callback alone
     * would leak the handshake and capacity slots forever.
     */
    function accept(req, socket, head) {
        return new Promise((resolve) => {
            if (socket.destroyed) { resolve(null); return; }
            const onClose = () => resolve(null);
            socket.once("close", onClose);
            wss.handleUpgrade(req, socket, head, (ws) => {
                socket.removeListener("close", onClose);
                const raw = rawSocketFromWs(ws);
                const { channel, control } = core.createSocketChannel(raw, {
                    maxMessageBytes: ABSOLUTE_MAX_MESSAGE_BYTES,
                    maxQueuedBytes: UNREAD_HIGH_WATER_BYTES,
                });
                const gate = { open: false, seen: false };
                const deliver = raw.onmessage;
                raw.onmessage = (data, binary) => {
                    if (!gate.open) {
                        const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
                        if (gate.seen || binary || size > core.SOCKET_HELLO_MAX_BYTES) { ws.terminate(); return; }
                        gate.seen = true;
                    }
                    deliver(data, binary);
                };
                resolve({ ws, raw, channel, control, gate });
            });
        });
    }

    /** Close an accepted socket for a refusal: `4000 + status`, the code as reason. */
    function closeRefused(channel, error) {
        const status = Number(error?.status ?? error?.statusCode);
        const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(error.code) ? error.code : "SOCKET_REFUSED";
        if (Number.isInteger(status) && status >= 400 && status <= 599) channel.close(core.closeCodeForStatus(status), code);
        else channel.close(core.SOCKET_CLOSE.INTERNAL, "SOCKET_INTERNAL_ERROR");
    }

    /**
     * The part common to both upgrade kinds.
     *
     * `admit(session)` performs everything that needs the session (deployment,
     * enablement, capacity) and returns the state `serve` needs; it throws a
     * {@link Refusal}. It runs before accepting when a cookie session exists and
     * after the hello otherwise. `release(state)` undoes its capacity claim.
     */
    async function upgrade(req, socket, head, { label, admit, release, handshakeMs, serve }) {
        if (!hooks.accepting()) return refuseUpgrade(socket, 503, "SERVER_NOT_READY");
        const origin = hooks.originVerdict(req);
        if (!origin) {
            logger.warn?.(`[socket] ${label} refused: Origin ${JSON.stringify(req.headers.origin ?? null)} is not this viewer`);
            return refuseUpgrade(socket, 403, "SOCKET_BAD_ORIGIN");
        }

        // An opaque-origin frame has no cookie jar of its own; a cookie on its
        // upgrade is not evidence of anything, so it is not read at all.
        let session = origin === "opaque" ? null : await hooks.readSession(req);
        // No session and no way to name one in the hello. Refused AFTER accepting,
        // as `4401 RPC_NO_SESSION`: a browser cannot read an HTTP status off a
        // failed upgrade, and this verdict is the one the client must act on
        // (session recovery), not retry as an unreachable upstream.
        const noSession = !session && !hooks.cookielessSessions();

        let state = null;
        if (session) {
            try { state = await admit(session); } catch (e) {
                if (e instanceof Refusal) return refuseUpgrade(socket, e.status, e.code);
                throw e;
            }
        }
        if (pendingHandshakes >= MAX_PENDING_HANDSHAKES) {
            if (state) release(state);
            return refuseUpgrade(socket, 503, "SOCKET_HANDSHAKE_BUSY");
        }

        pendingHandshakes += 1;
        let pending = true;
        const settlePending = () => { if (pending) { pending = false; pendingHandshakes -= 1; } };
        let accepted = null;
        try {
            accepted = await accept(req, socket, head);
            if (!accepted) return;
            const { channel, control } = accepted;
            if (noSession) { closeRefused(channel, new Refusal(401, "RPC_NO_SESSION")); return; }
            let hello;
            try {
                hello = core.parseSocketHello(await control.takeFirst(handshakeMs(state)));
                if (!session) {
                    if (!hello.session || !SESSION_ID_PATTERN.test(hello.session)) throw new Refusal(401, "RPC_NO_SESSION");
                    session = await hooks.readSession(req, hello.session);
                    if (!session) throw new Refusal(401, "RPC_NO_SESSION");
                    state = await admit(session);
                }
                const refused = refusedHelloHeaders(hello, state.coreView);
                if (refused.length) {
                    // Loud on purpose: a silently dropped credential header would
                    // surface as an unexplained 401 from a verifier.
                    logger.warn?.(`[socket] ${label} refused: hello header(s) ${refused.join(", ")} not allowed. `
                        + "A hello may carry only `authorization` plus the names an operator lists in "
                        + "core.server.secure.socketHelloHeaders. List a header there only if a verifier "
                        + "checks it cryptographically; never an identity header a fronting proxy sets.");
                    throw new Refusal(403, "SOCKET_HELLO_HEADER_NOT_ALLOWED");
                }
            } catch (e) {
                closeRefused(channel, e);
                return;
            } finally {
                settlePending();
            }
            await serve({ ...accepted, hello, session, state, req });
        } catch (e) {
            logger.error?.(`[socket] ${label} failed`, e);
            if (accepted) accepted.channel.close(core.SOCKET_CLOSE.INTERNAL, "SOCKET_INTERNAL_ERROR");
            else refuseUpgrade(socket, 500, "SOCKET_INTERNAL_ERROR");
        } finally {
            settlePending();
            if (state) release(state);
        }
    }

    // ── element socket routes ───────────────────────────────────────────────

    function routeUpgrade(req, socket, head, urlObj, parts) {
        const kind = parts[1];
        let id, name;
        try { id = decodeURIComponent(parts[2]); name = decodeURIComponent(parts[3]); } catch (_) { id = null; }
        const entry = (kind === "plugin" || kind === "module") && id ? runtime.matchSocketRoute(kind, id, name) : null;
        if (!entry) return refuseUpgrade(socket, 404, "SOCKET_UNKNOWN_ROUTE");

        return upgrade(req, socket, head, {
            label: entry.key,
            // TODO: a cookieless socket has no session (so no deployment) until its
            // hello, so its hello deadline is the DEFAULT deployment's policy.
            // Could be taken from the `?deployment=` query (still bound-checked
            // later in admit). Only `handshakeMs` is affected: Origin and cookieless
            // mode are process-wide (EMBEDDING), and everything else runs in admit.
            handshakeMs: (state) => (state ? state.policy.handshakeMs : runtime.socketPolicyOf(entry).handshakeMs),
            admit(session) {
                const bound = hooks.selectDeployment(req, urlObj, session);
                if (!bound.ok) throw new Refusal(403, "DEPLOYMENT_NOT_BOUND");
                const coreView = hooks.buildCore(req, bound.requested, true);
                if (!coreView) throw new Refusal(500, "SOCKET_INTERNAL_ERROR");
                if (runtime.socketRouteDisabledIn(coreView, entry)) throw new Refusal(404, "RPC_ITEM_DISABLED");
                // Policies may be getters over deployment-scoped config (budgets);
                // an 'upgrade' event carries no deployment, so name it.
                const policy = runInDeployment(coreView.DEPLOYMENT?.id, () => runtime.socketPolicyOf(entry));
                const deployment = coreView.DEPLOYMENT?.id || "base";
                if (!runtime.acquireSocketSlot(entry, policy, deployment)) throw new Refusal(429, "SOCKET_OVER_CAPACITY");
                return { coreView, policy, requested: bound.requested, deployment };
            },
            release: (state) => runtime.releaseSocketSlot(entry, state.deployment),
            async serve(accepted) {
                const { channel, hello, session, state, req } = accepted;
                if (hello.deployment && state.requested && hello.deployment !== state.requested) {
                    return closeRefused(channel, new Refusal(403, "DEPLOYMENT_NOT_BOUND"));
                }
                const auth = await runtime.authorizeSocket(req, hello, state.coreView, session, entry, state.policy);
                if (!auth.ok) return closeRefused(channel, auth);
                // The client may have left during verification: not a failure.
                if (channel.state !== "open") return;
                supervise(accepted, state.policy);
                channel.sendJson({ type: core.SOCKET_READY, id: channel.id });
                await runtime.runSocketRoute({ entry, channel, core: state.coreView, session, auth, req, hello });
                await channel.closed;
            },
        });
    }

    // ── proxy alias forwarding ──────────────────────────────────────────────

    function proxyUpgrade(req, socket, head, urlObj, parts) {
        const alias = parts[1];
        const rest = parts.slice(2).join("/");
        const trailing = rest && urlObj.pathname.endsWith("/") ? "/" : "";
        // `deployment` is addressed to this server (the bound check), not the upstream.
        const search = new URLSearchParams(urlObj.search);
        search.delete("deployment");
        const targetPath = `/${rest}${trailing}${search.toString() ? `?${search}` : ""}`;

        return upgrade(req, socket, head, {
            label: `proxy/${alias}`,
            handshakeMs: () => core.SOCKET_HANDSHAKE_MS,
            admit(session) {
                const bound = hooks.selectDeployment(req, urlObj, session);
                if (!bound.ok) throw new Refusal(403, "DEPLOYMENT_NOT_BOUND");
                const coreView = hooks.buildCore(req, bound.requested, false);
                if (!coreView) throw new Refusal(500, "SOCKET_INTERNAL_ERROR");
                const serverConf = coreView.CORE.server || {};
                const proxies = serverConf.secure?.proxies;
                // Own-property lookup: `alias` is request input.
                const proxyConfig = proxies && Object.prototype.hasOwnProperty.call(proxies, alias) ? proxies[alias] : undefined;
                // One answer for unknown, not-allowed and not-opted-in: which
                // aliases exist, and which forward sockets, is not the caller's business.
                if (!proxyConfig || typeof proxyConfig.baseUrl !== "string" || !proxyConfig.websocket
                    || !proxyAliasAllowedForSession(session, alias, coreView.DEPLOYMENT?.id)) {
                    throw new Refusal(403, "PROXY_SOCKET_NOT_ALLOWED");
                }
                if (!checkProxyCredentialGate(alias, proxyConfig, serverConf.secure).ok) {
                    throw new Refusal(500, "PROXY_MISCONFIGURED");
                }
                const declared = proxyConfig.websocket && typeof proxyConfig.websocket === "object" ? proxyConfig.websocket : {};
                const positive = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
                const limits = {
                    maxConnections: perProcessBudget(positive(declared.maxConnections, PROXY_DEFAULTS.maxConnections)),
                    idleTimeoutMs: positive(declared.idleTimeoutMs, PROXY_DEFAULTS.idleTimeoutMs),
                    maxMessageBytes: Math.min(positive(declared.maxMessageBytes, PROXY_DEFAULTS.maxMessageBytes), ABSOLUTE_MAX_MESSAGE_BYTES),
                    maxLifetimeMs: positive(declared.maxLifetimeMs, 0),
                };
                const countKey = `${coreView.DEPLOYMENT?.id || "base"}|${alias}`;
                const open = proxyCounts.get(countKey) || 0;
                if (open >= limits.maxConnections) throw new Refusal(429, "SOCKET_OVER_CAPACITY");
                proxyCounts.set(countKey, open + 1);
                return { coreView, proxyConfig, limits, countKey, requested: bound.requested };
            },
            release(state) {
                const open = (proxyCounts.get(state.countKey) || 1) - 1;
                if (open > 0) proxyCounts.set(state.countKey, open); else proxyCounts.delete(state.countKey);
            },
            async serve(accepted) {
                const { channel, hello, session, state, req } = accepted;
                if (!csrfTokenMatches(hello.csrf, session.csrfToken)) {
                    return closeRefused(channel, new Refusal(403, "RPC_BAD_CSRF"));
                }
                const { coreView, proxyConfig, limits } = state;
                const deploymentId = hooks.resolveDeploymentId(state.requested);

                // Verifiers see the upgrade request with the hello's credentials
                // laid over it, and may add upstream headers — as on the HTTP proxy.
                const upstreamState = { headers: {}, targetPath };
                const verifierReq = {
                    headers: upgradeHeadersWithHello(req.headers, hello),
                    method: "GET", url: req.url, socket: req.socket,
                };
                const verdict = { statusCode: 0 };
                const verifierRes = {
                    writeHead(status) { verdict.statusCode = status; return verifierRes; },
                    end() {}, setHeader() {}, getHeader() { return undefined; },
                };
                const authOk = await runInDeployment(deploymentId,
                    () => verifyProxyAuth(verifierReq, verifierRes, coreView, alias, proxyConfig, upstreamState));
                if (!authOk) return closeRefused(channel, new Refusal(verdict.statusCode || 401, "PROXY_AUTH_FAILED"));

                // The alias's baseUrl is the operator's own statement of where
                // this goes — trusted exactly as the HTTP proxy trusts it. What it
                // may never do is redirect: the client refuses every 3xx.
                const client = new ServerSocketClient(
                    { baseURL: proxyConfig.baseUrl, maxMessageBytes: limits.maxMessageBytes, maxRetries: 0 },
                    { unguarded: true },
                );
                const offered = String(req.headers["sec-websocket-protocol"] || "")
                    .split(",").map(p => p.trim()).filter(Boolean);
                let upstream;
                try {
                    upstream = await client.connect(upstreamState.targetPath, {
                        headers: { ...upstreamState.headers, ...(proxyConfig.headers || {}) },
                        protocols: offered,
                    });
                } catch (e) {
                    logger.warn?.(`[proxy] socket upstream of '${alias}' refused: ${e?.message || e}`);
                    const status = SocketError.isInstance(e) && e.statusCode >= 400 && e.statusCode <= 499 ? e.statusCode : 503;
                    return closeRefused(channel, new Refusal(status, "PROXY_UPSTREAM_UNAVAILABLE"));
                }

                // From here the upstream holds the operator's credentials and has
                // no heartbeat or idle timer of its own: every exit closes it.
                try {
                    // The browser may have left while the upstream was answering.
                    if (channel.state !== "open") return;
                    supervise(accepted, limits);
                    proxyChannels.add(channel);
                    channel.sendJson({ type: core.SOCKET_READY, id: channel.id });
                    await forward(channel, upstream);
                } finally {
                    proxyChannels.delete(channel);
                    if (upstream.state === "open") upstream.close(core.SOCKET_CLOSE.GOING_AWAY, "downstream closed");
                }
            },
        });
    }

    /** Pump both directions until either side closes, carrying its close over. */
    async function forward(channel, upstream) {
        const pipe = async (from, to) => {
            try {
                for await (const message of from.messages()) {
                    to.send(message.data);
                    // Backpressure: stop pulling (which pauses the source
                    // socket) while the destination is behind.
                    while (to.state === "open" && to.bufferedAmount > PIPE_HIGH_WATER_BYTES) {
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                }
            } catch (_) { /* the close below carries the verdict */ }
            const info = await from.closed;
            to.close(forwardableCloseCode(info.code), info.reason);
        };
        await Promise.all([pipe(channel, upstream), pipe(upstream, channel)]);
    }

    return {
        /** Entry point for the HTTP server's `upgrade` event. Never throws. */
        handleUpgrade(req, socket, head) {
            socket.on("error", () => {});
            Promise.resolve().then(() => {
                if (!/^websocket$/i.test(String(req.headers.upgrade || ""))) {
                    return refuseUpgrade(socket, 400, "SOCKET_BAD_UPGRADE");
                }
                let urlObj;
                try {
                    urlObj = new URL("/" + String(req.url || "/").replace(/^\/+/, ""), `http://${req.headers.host || "localhost"}`);
                } catch (_) {
                    return refuseUpgrade(socket, 400, "SOCKET_BAD_UPGRADE");
                }
                const parts = urlObj.pathname.split("/").filter(Boolean);
                if (parts[0] === "__socket" && parts.length === 4) return routeUpgrade(req, socket, head, urlObj, parts);
                if (parts[0] === "proxy" && parts.length >= 2) return proxyUpgrade(req, socket, head, urlObj, parts);
                return refuseUpgrade(socket, 400, "SOCKET_UNKNOWN_PATH");
            }).catch((e) => {
                logger.error?.("[socket] upgrade failed", e);
                refuseUpgrade(socket, 500, "SOCKET_INTERNAL_ERROR");
            });
        },

        /** Close every open socket (shutdown). Returns how many were open. */
        closeAll(reason = "SERVER_SHUTDOWN") {
            // 1012, not 1001: 1001 reads as a clean end, so a `reconnect: true`
            // client would stop — while in a cluster another worker is still up.
            let closed = runtime.closeSocketRoutes(core.SOCKET_CLOSE.SERVICE_RESTART, reason);
            for (const channel of [...proxyChannels]) {
                try { channel.close(core.SOCKET_CLOSE.SERVICE_RESTART, reason); closed += 1; } catch (_) { /* gone */ }
            }
            // Whatever is left has not finished its handshake: nothing to say to it.
            for (const ws of wss.clients) {
                if (ws.readyState === ws.OPEN) ws.terminate();
            }
            return closed;
        },

        stats() {
            return { pendingHandshakes, proxySockets: proxyChannels.size, clients: wss.clients.size };
        },
    };
}

module.exports = { createSocketServer, ABSOLUTE_MAX_MESSAGE_BYTES, _internals: { forwardableCloseCode, refuseUpgrade, refusedHelloHeaders } };
