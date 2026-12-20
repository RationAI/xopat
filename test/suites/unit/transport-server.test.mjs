/**
 * The server half of the transport family (src/TRANSPORT.md): the inbound socket
 * server, the SSRF-guarded outbound socket client, proxy-alias forwarding and
 * `ServerHttpClient`.
 *
 * Everything here runs against REAL sockets on loopback — the properties worth
 * pinning are the ones a mock would simply agree with: that an upgrade is
 * refused before a socket exists, that nothing reaches a handler ahead of the
 * hello, and that the outbound client cannot be pointed at the internal network.
 */
import { test, expect } from "@xopat/test-harness";
import { createRequire } from "node:module";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const NODE = "../../../server/node";

const { WebSocketServer, WebSocket } = require("ws");
const { transportCore } = require(`${NODE}/transport/core.js`);
const { ServerSocketClient, guardedWebSocketConstructor } = require(`${NODE}/transport/socket-client.js`);
const { ServerHttpClient } = require(`${NODE}/transport/http-client.js`);
const { createSocketServer } = require(`${NODE}/transport/socket-server.js`);
const { XopatServerRuntime, upgradeHeadersWithHello } = require(`${NODE}/server-runtime.js`);
const { SsrfBlockedError } = require(`${NODE}/ssrf-guard.js`);

const core = transportCore();
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const CSRF = "csrf-token-of-the-session";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const closeServer = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });

/** A viewer server: real runtime, real socket server, faked session/deployment hooks. */
async function startViewer({ secure = {}, cookieless = false, bound = true, modules = { demo: { enabled: true } }, onWarn, auth = {} } = {}) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "xo-transport-"));
    const quiet = { info() {}, warn(...args) { onWarn?.(args.join(" ")); }, error() {}, debug() {}, log() {} };
    const runtime = new XopatServerRuntime({
        root: scratch, pluginsDir: path.join(scratch, "plugins"), modulesDir: path.join(scratch, "modules"),
        cacheDir: path.join(scratch, "cache"), logger: quiet, auth,
    });
    const session = { id: SESSION_ID, csrfToken: CSRF, allowedProxies: "ALL" };
    const coreView = {
        ELEMENTS_LOADED: true, MODULES: modules, PLUGINS: {},
        CORE: { server: { secure } }, DEPLOYMENT: { id: "base" },
    };
    const sockets = createSocketServer({
        runtime, logger: quiet,
        hooks: {
            accepting: () => true,
            originVerdict(req) {
                const origin = req.headers.origin;
                if (origin === "null") return cookieless ? "opaque" : null;
                return origin === `http://${req.headers.host}` ? "same" : null;
            },
            cookielessSessions: () => cookieless,
            async readSession(req, explicitId) {
                if (explicitId) return explicitId === SESSION_ID ? session : null;
                return /xopat_session=11111111/.test(String(req.headers.cookie || "")) ? session : null;
            },
            selectDeployment: () => ({ ok: bound, requested: null }),
            buildCore: () => coreView,
            resolveDeploymentId: () => "base",
        },
    });
    const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    server.on("upgrade", (req, socket, head) => sockets.handleUpgrade(req, socket, head));
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;
    return {
        runtime, sockets, server, port, origin,
        owner: { kind: "module", id: "demo" },
        url: (route) => `ws://127.0.0.1:${port}/__socket/module/demo/${route}`,
        headers: (over = {}) => ({ Origin: origin, Cookie: `xopat_session=${SESSION_ID}`, ...over }),
        async close() { sockets.closeAll(); await closeServer(server); fs.rmSync(scratch, { recursive: true, force: true }); },
    };
}

/** Open a raw `ws` client and resolve with how the upgrade went. */
function rawUpgrade(url, headers) {
    return new Promise((resolve) => {
        const ws = new WebSocket(url, [], { headers });
        ws.once("open", () => resolve({ ws, status: 101 }));
        ws.once("unexpected-response", (_req, res) => {
            let body = "";
            res.on("data", (c) => { body += c; });
            res.on("end", () => { let code = null; try { code = JSON.parse(body).code; } catch (_) {} resolve({ status: res.statusCode, code }); });
        });
        ws.once("error", () => {});
    });
}

const closeOf = (ws) => new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));

/** A loopback client the way core itself builds one for an operator-vouched upstream. */
const loopbackClient = (options = {}) => new ServerSocketClient(options, { unguarded: true });

/** Connect + hello, as the browser SocketClient does. */
async function connectWithHello(viewer, route, hello = { csrf: CSRF }, headers = viewer.headers()) {
    const { ws, status, code } = await rawUpgrade(viewer.url(route), headers);
    if (status !== 101) throw Object.assign(new Error(`upgrade refused ${status}`), { status, code });
    const { rawSocketFromWs } = require(`${NODE}/transport/socket-client.js`);
    const { channel, control } = core.createSocketChannel(rawSocketFromWs(ws));
    await core.clientHello(channel, control, hello, 2000);
    return channel;
}

// ───────────────────────────── socket routes ─────────────────────────────

test("a route runs only after a valid hello, and its return closes the socket 1000 @unit @security", async () => {
    const viewer = await startViewer();
    try {
        const seen = [];
        viewer.runtime.registerSocketRoute("echo", async (ctx, channel) => {
            seen.push({ principal: ctx.principal, route: ctx.route, method: ctx.method });
            for await (const value of channel.json()) {
                if (value.bye) return;
                channel.sendJson({ echo: value });
            }
        }, {}, viewer.owner);

        const channel = await connectWithHello(viewer, "echo");
        expect(channel.id).toMatch(/[0-9a-f-]{36}/);
        channel.sendJson({ n: 1 });
        const replies = channel.json();
        expect((await replies.next()).value).toEqual({ echo: { n: 1 } });
        channel.sendJson({ bye: true });
        expect((await channel.closed).code).toBe(1000);
        expect(seen).toEqual([{ principal: `sess:${SESSION_ID}`, route: "echo", method: "socket:echo" }]);
    } finally { await viewer.close(); }
});

test("an upgrade is refused with an HTTP status before any socket exists @unit @security", async () => {
    const viewer = await startViewer();
    const unbound = await startViewer({ bound: false });
    const disabled = await startViewer({ modules: { demo: { enabled: false } } });
    try {
        let handled = 0;
        for (const v of [viewer, unbound, disabled]) {
            v.runtime.registerSocketRoute("r", async () => { handled += 1; }, {}, v.owner);
        }
        const refusal = async (v, url, headers) => { const r = await rawUpgrade(url, headers); return [r.status, r.code]; };

        // Cross-site WebSocket hijacking: the cookie is present, the Origin is not ours.
        expect(await refusal(viewer, viewer.url("r"), viewer.headers({ Origin: "https://evil.example" }))).toEqual([403, "SOCKET_BAD_ORIGIN"]);
        // No Origin at all is not "probably fine".
        expect(await refusal(viewer, viewer.url("r"), { Cookie: `xopat_session=${SESSION_ID}` })).toEqual([403, "SOCKET_BAD_ORIGIN"]);
        // No session: accepted only to be closed 4401 — the one refusal a browser
        // must be able to read (it drives session recovery, not a retry).
        const sessionless = await rawUpgrade(viewer.url("r"), { Origin: viewer.origin });
        expect(sessionless.status).toBe(101);
        expect(await closeOf(sessionless.ws)).toEqual({ code: 4401, reason: "RPC_NO_SESSION" });
        expect(await refusal(viewer, viewer.url("nope"), viewer.headers())).toEqual([404, "SOCKET_UNKNOWN_ROUTE"]);
        expect(await refusal(viewer, `ws://127.0.0.1:${viewer.port}/somewhere/else`, viewer.headers())).toEqual([400, "SOCKET_UNKNOWN_PATH"]);
        expect(await refusal(unbound, unbound.url("r"), unbound.headers())).toEqual([403, "DEPLOYMENT_NOT_BOUND"]);
        expect(await refusal(disabled, disabled.url("r"), disabled.headers())).toEqual([404, "RPC_ITEM_DISABLED"]);
        expect(handled).toBe(0);
    } finally { await viewer.close(); await unbound.close(); await disabled.close(); }
});

test("a bad, late or missing hello closes with 4000 + status and never reaches the handler @unit @security", async () => {
    const viewer = await startViewer();
    try {
        let handled = 0;
        viewer.runtime.registerSocketRoute("r", async () => { handled += 1; }, { runtime: { handshakeMs: 150 } }, viewer.owner);

        // Wrong CSRF token.
        let { ws } = await rawUpgrade(viewer.url("r"), viewer.headers());
        ws.send(JSON.stringify({ type: core.SOCKET_HELLO, csrf: "forged" }));
        expect(await closeOf(ws)).toEqual({ code: 4403, reason: "RPC_BAD_CSRF" });

        // Not a hello.
        ({ ws } = await rawUpgrade(viewer.url("r"), viewer.headers()));
        ws.send(JSON.stringify({ type: "something.else" }));
        expect(await closeOf(ws)).toEqual({ code: 4401, reason: "SOCKET_BAD_HELLO" });

        // A hello trying to supply the server's own evidence.
        ({ ws } = await rawUpgrade(viewer.url("r"), viewer.headers()));
        ws.send(JSON.stringify({ type: core.SOCKET_HELLO, csrf: CSRF, auth: { headers: { Cookie: "xopat_session=other" } } }));
        expect((await closeOf(ws)).code).toBe(4401);

        // Silence.
        ({ ws } = await rawUpgrade(viewer.url("r"), viewer.headers()));
        expect(await closeOf(ws)).toEqual({ code: 4408, reason: "SOCKET_HANDSHAKE_TIMEOUT" });

        // Anything but one small text frame before authorization is cut, not buffered.
        ({ ws } = await rawUpgrade(viewer.url("r"), viewer.headers()));
        ws.send(Buffer.alloc(64));
        expect((await closeOf(ws)).code).toBe(1006);

        expect(handled).toBe(0);
    } finally { await viewer.close(); }
});

test("capacity, frame size and handler errors map to close codes @unit", async () => {
    const viewer = await startViewer();
    try {
        viewer.runtime.registerSocketRoute("one", async (_ctx, channel) => { await channel.closed; },
            { runtime: { maxConcurrency: 1 } }, viewer.owner);
        const first = await connectWithHello(viewer, "one");
        const second = await rawUpgrade(viewer.url("one"), viewer.headers());
        expect([second.status, second.code]).toEqual([429, "SOCKET_OVER_CAPACITY"]);
        first.close();
        await first.closed;
        // The slot comes back when the socket is gone.
        await expect.poll(async () => (await rawUpgrade(viewer.url("one"), viewer.headers())).status).toBe(101);

        viewer.runtime.registerSocketRoute("small", async (_ctx, channel) => { for await (const _m of channel.messages()) { /* drain */ } },
            { runtime: { maxMessageBytes: 32 } }, viewer.owner);
        const small = await connectWithHello(viewer, "small");
        small.send("x".repeat(64));
        expect(await small.closed).toEqual({ code: 4413, reason: "SOCKET_MESSAGE_TOO_LARGE" });

        viewer.runtime.registerSocketRoute("picky", async () => {
            throw Object.assign(new Error("no"), { status: 422, code: "BAD_INPUT" });
        }, {}, viewer.owner);
        const picky = await connectWithHello(viewer, "picky");
        expect(await picky.closed).toEqual({ code: 4422, reason: "BAD_INPUT" });

        viewer.runtime.registerSocketRoute("broken", async () => { throw new Error("secret internals"); }, {}, viewer.owner);
        const broken = await connectWithHello(viewer, "broken");
        expect(await broken.closed).toEqual({ code: 1011, reason: "SOCKET_ROUTE_ERROR" });
    } finally { await viewer.close(); }
});

/** Send a hand-written upgrade request and resolve once the server has hung up. */
function rawHttpUpgrade(port, lines) {
    return new Promise((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () => socket.write(lines.join("\r\n") + "\r\n\r\n"));
        socket.on("error", () => {});
        socket.on("close", () => resolve());
        socket.resume();
    });
}

test("an upgrade ws refuses without calling back releases its handshake and capacity slots @unit @security", async () => {
    const viewer = await startViewer();
    try {
        viewer.runtime.registerSocketRoute("one", async (_ctx, channel) => { await channel.closed; },
            { runtime: { maxConcurrency: 1 } }, viewer.owner);
        const head = (method, extra = []) => [
            `${method} /__socket/module/demo/one HTTP/1.1`, `Host: 127.0.0.1:${viewer.port}`,
            "Upgrade: websocket", "Connection: Upgrade", `Origin: ${viewer.origin}`,
            `Cookie: xopat_session=${SESSION_ID}`, ...extra,
        ];
        // Each passes Origin, session and capacity, then `ws` rejects it itself.
        await rawHttpUpgrade(viewer.port, head("POST", ["Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="]));
        await rawHttpUpgrade(viewer.port, head("GET", ["Sec-WebSocket-Version: 13"]));
        await rawHttpUpgrade(viewer.port, head("GET", ["Sec-WebSocket-Version: 8", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="]));

        await expect.poll(() => viewer.sockets.stats().pendingHandshakes).toBe(0);
        // The single route slot came back: a real client gets in.
        const channel = await connectWithHello(viewer, "one");
        expect(channel.state).toBe("open");
        channel.close();
    } finally { await viewer.close(); }
});

test("a hello carries only allowed credential headers; anything else is refused loudly @unit @security", async () => {
    const warnings = [];
    const viewer = await startViewer({ secure: { socketHelloHeaders: ["X-Api-Token"] }, onWarn: (m) => warnings.push(m) });
    try {
        viewer.runtime.registerSocketRoute("r", async (_ctx, channel) => { channel.sendJson({ ok: true }); await channel.closed; },
            {}, viewer.owner);
        const helloWith = async (headers) => {
            const { ws } = await rawUpgrade(viewer.url("r"), viewer.headers());
            ws.send(JSON.stringify({ type: core.SOCKET_HELLO, csrf: CSRF, auth: { headers } }));
            const first = await new Promise((resolve) => {
                ws.once("message", (data) => resolve({ message: JSON.parse(data.toString()).type }));
                ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
            });
            ws.terminate();
            return first;
        };
        // An identity header a fronting proxy would assert: never from a frame.
        expect(await helloWith({ "X-Auth-Request-User": "admin" }))
            .toEqual({ code: 4403, reason: "SOCKET_HELLO_HEADER_NOT_ALLOWED" });
        // Default credential, and the one this deployment declared.
        expect(await helloWith({ Authorization: "Bearer t" })).toEqual({ message: "xopat.ready" });
        expect(await helloWith({ "x-api-token": "k" })).toEqual({ message: "xopat.ready" });
        // Loud: the operator is told which header and which knob.
        expect(warnings.filter((m) => m.includes("hello header"))).toHaveLength(1);
        expect(warnings.join(" ")).toMatch(/x-auth-request-user.*socketHelloHeaders/);
    } finally { await viewer.close(); }
});

test("allowed hello credentials override the upgrade's (a cached Basic must not shadow the Bearer) @unit @security", () => {
    expect(upgradeHeadersWithHello(
        { host: "viewer", authorization: "Basic dXNlcjpwdw==" },
        { auth: { headers: { authorization: "Bearer t" } } },
    )).toEqual({ host: "viewer", authorization: "Bearer t" });
    expect(upgradeHeadersWithHello({ host: "viewer" }, {})).toEqual({ host: "viewer" });
});

test("a route's socket capacity is counted per deployment @unit", async () => {
    const viewer = await startViewer();
    try {
        viewer.runtime.registerSocketRoute("r", async () => {}, {}, viewer.owner);
        const entry = viewer.runtime.matchSocketRoute("module", "demo", "r");
        const policy = { maxConcurrency: 1 };
        expect(viewer.runtime.acquireSocketSlot(entry, policy, "clinic")).toBe(true);
        expect(viewer.runtime.acquireSocketSlot(entry, policy, "clinic")).toBe(false);
        // Another deployment's sockets do not use up this one's budget.
        expect(viewer.runtime.acquireSocketSlot(entry, policy, "base")).toBe(true);
        viewer.runtime.releaseSocketSlot(entry, "clinic");
        expect(viewer.runtime.acquireSocketSlot(entry, policy, "clinic")).toBe(true);
    } finally { await viewer.close(); }
});

test("capabilities gate a route like an RPC method: fail closed without a verified identity @unit @security", async () => {
    const viewer = await startViewer();
    try {
        viewer.runtime.registerSocketRoute("gated", async () => {}, { capabilities: ["demo.use"] }, viewer.owner);
        const { ws } = await rawUpgrade(viewer.url("gated"), viewer.headers());
        ws.send(JSON.stringify({ type: core.SOCKET_HELLO, csrf: CSRF }));
        expect(await closeOf(ws)).toEqual({ code: 4403, reason: "RPC_CAP_DENIED" });
    } finally { await viewer.close(); }
});

test("a verifier with no verdict closes 4503 (retriable), not 4401 @unit @security", async () => {
    // Same gate as RPC: an identity backend that timed out is "try again", not "logged out".
    const authJs = require(`${NODE}/auth.js`);
    authJs.registerRpcAuthVerifier("test-socket-down", async () => {
        throw new authJs.RpcAuthUnavailableError("backend timed out");
    });
    const viewer = await startViewer({
        auth: { verifyRpcAuth: authJs.verifyRpcAuth },
        secure: { rpcVerifiers: { default: { verifiers: ["test-socket-down"] } } },
    });
    try {
        let ran = false;
        viewer.runtime.registerSocketRoute("verified", async () => { ran = true; }, {}, viewer.owner);
        const { ws } = await rawUpgrade(viewer.url("verified"), viewer.headers());
        ws.send(JSON.stringify({ type: core.SOCKET_HELLO, csrf: CSRF }));
        const closed = await closeOf(ws);
        expect(closed).toEqual({ code: 4503, reason: "RPC_VERIFIER_UNAVAILABLE" });
        expect(core.isRetriableStatus(core.statusForCloseCode(closed.code))).toBe(true);
        expect(ran).toBe(false);
    } finally { await viewer.close(); }
});

test("re-registering a route closes the sockets of the old handler with 1012 @unit", async () => {
    const viewer = await startViewer();
    try {
        viewer.runtime.registerSocketRoute("live", async (_ctx, channel) => { await channel.closed; }, {}, viewer.owner);
        const channel = await connectWithHello(viewer, "live");
        viewer.runtime.registerSocketRoute("live", async (_ctx, ch) => { await ch.closed; }, {}, viewer.owner);
        expect(await channel.closed).toEqual({ code: 1012, reason: "SOCKET_ROUTE_RELOADED" });
    } finally { await viewer.close(); }
});

test("a frame with no cookie jar names its session in the hello; a cookie on an opaque origin is ignored @unit @security", async () => {
    const viewer = await startViewer({ cookieless: true });
    const strict = await startViewer({ cookieless: false });
    try {
        for (const v of [viewer, strict]) v.runtime.registerSocketRoute("r", async (ctx, channel) => {
            channel.sendJson({ principal: ctx.principal });
            await channel.closed;
        }, {}, v.owner);

        const channel = await connectWithHello(viewer, "r", { csrf: CSRF, session: SESSION_ID }, { Origin: "null" });
        expect((await channel.json().next()).value).toEqual({ principal: `sess:${SESSION_ID}` });

        // Opaque origin + a valid cookie but no session in the hello: the cookie proves nothing.
        const { ws } = await rawUpgrade(viewer.url("r"), { Origin: "null", Cookie: `xopat_session=${SESSION_ID}` });
        ws.send(JSON.stringify({ type: core.SOCKET_HELLO, csrf: CSRF }));
        expect(await closeOf(ws)).toEqual({ code: 4401, reason: "RPC_NO_SESSION" });

        // Outside cookieless mode an opaque origin is not accepted at all.
        expect((await rawUpgrade(strict.url("r"), { Origin: "null" })).status).toBe(403);
    } finally { await viewer.close(); await strict.close(); }
});

// ───────────────────────── outbound socket client ─────────────────────────

test("the outbound client refuses the internal network: literal, loopback name and DNS rebinding @unit @security", async () => {
    const upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => upstream.once("listening", resolve));
    const port = upstream.address().port;
    let connections = 0;
    upstream.on("connection", () => { connections += 1; });
    try {
        await expect(new ServerSocketClient({ baseURL: `ws://127.0.0.1:${port}` }).connect("/"))
            .rejects.toBeInstanceOf(SsrfBlockedError);
        await expect(new ServerSocketClient({ baseURL: `ws://localhost:${port}` }).connect("/"))
            .rejects.toBeInstanceOf(SsrfBlockedError);
        // A public-looking name that resolves inward at CONNECT time.
        const rebinding = new ServerSocketClient({ baseURL: `ws://rebind.example:${port}`, maxRetries: 0 },
            { lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
        await expect(rebinding.connect("/")).rejects.toBeInstanceOf(SsrfBlockedError);

        // The constructor handed to SDKs is guarded the same way.
        const Guarded = guardedWebSocketConstructor();
        expect(() => new Guarded(`ws://127.0.0.1:${port}/`)).toThrow(SsrfBlockedError);
        expect(() => new Guarded("ws://169.254.169.254/latest")).toThrow(SsrfBlockedError);

        // `new WebSocket(url, options)` — the second-argument call style SDKs use —
        // must keep the validating lookup, and cannot route around it with an agent.
        const Rebinding = guardedWebSocketConstructor({ lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
        for (const options of [{ headers: { "X-Sdk": "1" } }, { headers: {}, agent: new http.Agent() }]) {
            const ws = new Rebinding(`ws://rebind.example:${port}/`, options);
            const error = await new Promise((resolve) => { ws.once("error", resolve); ws.once("open", () => resolve(null)); });
            expect(error).toBeInstanceOf(SsrfBlockedError);
        }

        expect(connections).toBe(0);
    } finally { await new Promise((resolve) => upstream.close(resolve)); }
});

test("the outbound client maps an upgrade refusal to SocketError and never follows a redirect @unit", async () => {
    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
        const status = req.url.startsWith("/busy") ? "429 Too Many Requests" : "302 Found\r\nLocation: ws://169.254.169.254/";
        socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    const port = await listen(server);
    try {
        const client = loopbackClient({ baseURL: `ws://127.0.0.1:${port}/api`, maxRetries: 0 });
        const busy = await client.connect(`ws://127.0.0.1:${port}/busy`).catch((e) => e);
        expect(core.SocketError.isInstance(busy)).toBe(true);
        expect([busy.statusCode, busy.retriable]).toEqual([429, true]);
        const moved = await client.connect(`ws://127.0.0.1:${port}/moved`).catch((e) => e);
        expect([moved.statusCode, moved.code, moved.retriable]).toEqual([502, "SOCKET_REDIRECT", false]);
        expect(() => client.resolveUrl("../escape")).toThrow(/outside baseURL/);
    } finally { await closeServer(server); }
});

test("the outbound client keeps a greeting the upstream sends together with the 101 @unit", async () => {
    const upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => upstream.once("listening", resolve));
    upstream.on("connection", (ws) => ws.send(JSON.stringify({ type: "session.created" })));
    try {
        for (let i = 0; i < 5; i += 1) {
            const channel = await loopbackClient({ baseURL: `ws://127.0.0.1:${upstream.address().port}`, maxRetries: 0 }).connect("/");
            const first = await Promise.race([channel.json().next(),
                new Promise((resolve) => setTimeout(() => resolve({ value: "lost" }), 1000))]);
            expect(first.value).toEqual({ type: "session.created" });
            channel.close();
        }
    } finally { await new Promise((resolve) => { for (const c of upstream.clients) c.terminate(); upstream.close(resolve); }); }
});

// ───────────────────────────── proxy forwarding ─────────────────────────────

test("a browser that leaves while the upstream is still answering does not orphan the upstream socket @unit @security", async () => {
    const opened = [];
    const upstream = new WebSocketServer({
        port: 0, host: "127.0.0.1",
        // A slow upstream: answer the upgrade only after the browser has gone.
        verifyClient: (_info, done) => setTimeout(() => done(true), 300),
    });
    await new Promise((resolve) => upstream.once("listening", resolve));
    upstream.on("connection", (ws) => {
        const entry = { closed: false };
        opened.push(entry);
        ws.on("close", () => { entry.closed = true; });
    });
    const viewer = await startViewer({ secure: { proxies: {
        slow: { baseUrl: `http://127.0.0.1:${upstream.address().port}`, websocket: true },
    } } });
    try {
        const { ws } = await rawUpgrade(`ws://127.0.0.1:${viewer.port}/proxy/slow/live`, viewer.headers());
        ws.send(JSON.stringify({ type: core.SOCKET_HELLO, csrf: CSRF }));
        await new Promise((resolve) => setTimeout(resolve, 50));
        ws.terminate();

        await expect.poll(() => opened.length, { timeout: 3000 }).toBe(1);
        await expect.poll(() => opened[0].closed, { timeout: 3000 }).toBe(true);
        expect(viewer.sockets.stats().proxySockets).toBe(0);
    } finally { await viewer.close(); await new Promise((resolve) => { for (const c of upstream.clients) c.terminate(); upstream.close(resolve); }); }
});

test("a proxy alias forwards sockets only when it opted in, and attaches operator credentials @unit @security", async () => {
    const upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => upstream.once("listening", resolve));
    const upstreamPort = upstream.address().port;
    const seenUpgrades = [];
    upstream.on("connection", (ws, req) => {
        seenUpgrades.push({ url: req.url, key: req.headers["x-api-key"], cookie: req.headers.cookie, auth: req.headers.authorization });
        ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
    });
    const baseUrl = `http://127.0.0.1:${upstreamPort}/v1`;
    const viewer = await startViewer({ secure: { proxies: {
        open: { baseUrl, websocket: true },
        httponly: { baseUrl },
        keyed: { baseUrl, websocket: { maxConnections: 4 }, headers: { "X-Api-Key": "operator-secret" }, auth: { enabled: false } },
        leaky: { baseUrl, websocket: true, headers: { "X-Api-Key": "operator-secret" } },
    } } });
    const proxyUrl = (alias, rest = "/stream?model=a&deployment=base") => `ws://127.0.0.1:${viewer.port}/proxy/${alias}${rest}`;
    const helloed = async (alias) => {
        const { ws, status, code } = await rawUpgrade(proxyUrl(alias), viewer.headers());
        if (status !== 101) return { status, code };
        const { rawSocketFromWs } = require(`${NODE}/transport/socket-client.js`);
        const { channel, control } = core.createSocketChannel(rawSocketFromWs(ws));
        await core.clientHello(channel, control, { csrf: CSRF, auth: { headers: { Authorization: "Bearer user-token" } } }, 2000);
        return { status, channel };
    };
    try {
        // An alias that never mentioned sockets does not forward them; neither does an unknown one.
        expect(await helloed("httponly")).toEqual({ status: 403, code: "PROXY_SOCKET_NOT_ALLOWED" });
        expect(await helloed("constructor")).toEqual({ status: 403, code: "PROXY_SOCKET_NOT_ALLOWED" });
        // Credentials + no authentication is the open-relay shape the HTTP proxy refuses too.
        expect(await helloed("leaky")).toEqual({ status: 500, code: "PROXY_MISCONFIGURED" });

        const { channel } = await helloed("keyed");
        channel.send("ping");
        channel.send(new Uint8Array([1, 2, 3]));
        const messages = channel.messages();
        expect((await messages.next()).value).toEqual({ type: "text", data: "ping" });
        const binary = (await messages.next()).value;
        expect([binary.type, [...binary.data]]).toEqual(["binary", [1, 2, 3]]);
        channel.close();
        await channel.closed;

        // The upstream saw the operator key and our path — not `deployment`, not the
        // session cookie, and not the browser's token (no verifier forwarded it).
        expect(seenUpgrades).toEqual([{ url: "/v1/stream?model=a", key: "operator-secret", cookie: undefined, auth: undefined }]);

        // CSRF is checked on the forwarding path as well.
        const { ws } = await rawUpgrade(proxyUrl("open"), viewer.headers());
        ws.send(JSON.stringify({ type: core.SOCKET_HELLO, csrf: "forged" }));
        expect(await closeOf(ws)).toEqual({ code: 4403, reason: "RPC_BAD_CSRF" });
    } finally { await viewer.close(); await new Promise((resolve) => { for (const c of upstream.clients) c.terminate(); upstream.close(resolve); }); }
});

// ───────────────────────────── ServerHttpClient ─────────────────────────────

/** `safeRequest`-shaped transport over plain node:http, for a loopback upstream the guard would refuse. */
function loopbackRequest(urlStr, init) {
    return new Promise((resolve, reject) => {
        const req = http.request(urlStr, { method: init.method, headers: init.headers }, (res) => {
            const base = { status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, headers: res.headers };
            if (init.stream) return resolve({ ...base, body: res });
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
                const buf = Buffer.concat(chunks);
                resolve({ ...base, arrayBuffer: async () => buf, text: async () => buf.toString("utf8"), json: async () => JSON.parse(buf.toString("utf8")) });
            });
        });
        req.on("error", reject);
        init.signal?.addEventListener("abort", () => req.destroy(new Error("Request aborted.")), { once: true });
        req.end(init.body ?? undefined);
    });
}

test("ServerHttpClient speaks HttpClient's vocabulary: parsing, query, retries, HTTPError, streams @unit", async () => {
    let flaky = 0;
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
            seen.push({ method: req.method, url: req.url, type: req.headers["content-type"], key: req.headers["x-key"], body });
            const url = new URL(req.url, "http://x");
            if (url.pathname === "/api/json") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ ok: true, q: url.searchParams.getAll("id") })); }
            if (url.pathname === "/api/flaky") { flaky += 1; res.writeHead(flaky < 3 ? 503 : 200, { "Content-Type": "text/plain" }); return res.end(flaky < 3 ? "busy" : "finally"); }
            if (url.pathname === "/api/missing") { res.writeHead(404); return res.end("x".repeat(40000)); }
            if (url.pathname === "/api/page") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<!doctype html><html></html>"); }
            if (url.pathname === "/api/lines") { res.writeHead(200, { "Content-Type": "application/x-ndjson" }); res.write('{"n":1}\n{"n"'); return setTimeout(() => res.end(':2}\n\n{"n":3}'), 20); }
            res.writeHead(200); res.end();
        });
    });
    const port = await listen(server);
    try {
        const client = new ServerHttpClient(
            { baseURL: `http://127.0.0.1:${port}/api`, auth: { headers: async () => ({ "X-Key": "k" }) }, maxRetries: 2 },
            { request: loopbackRequest, backoffMs: 1 });

        expect(await client.request("json", { query: { id: [1, 2], skip: undefined } })).toEqual({ ok: true, q: ["1", "2"] });
        await client.request("json", { method: "POST", body: { a: 1 } });
        expect(seen.at(-1)).toMatchObject({ method: "POST", type: "application/json", key: "k", body: '{"a":1}' });

        expect(await client.request("flaky")).toBe("finally");
        expect(flaky).toBe(3);

        const missing = await client.request("missing").catch((e) => e);
        expect([missing.name, missing.statusCode, missing.textData.length]).toEqual(["HTTPError", 404, 16 * 1024]);

        await expect(client.request("page")).rejects.toThrow(/HTML document/);
        expect(() => client.resolveUrl("../../etc/passwd")).toThrow(/outside baseURL/);

        const stream = await client.stream("lines", { body: { go: true } });
        const lines = [];
        for await (const line of stream.lines()) lines.push(line.n);
        expect(lines).toEqual([1, 2, 3]);

        // Credentials stay with the configured upstream.
        await client.request(`http://127.0.0.1:${port}/elsewhere`).catch(() => {});
        expect(seen.at(-1)).toMatchObject({ url: "/elsewhere", key: "k" });   // same origin: still ours
    } finally { await closeServer(server); }
});

test("ServerHttpClient is SSRF-guarded by default and resolves proxy aliases through the credential gate @unit @security", async () => {
    await expect(new ServerHttpClient({ baseURL: "http://127.0.0.1:1/x", maxRetries: 0 }).request("y"))
        .rejects.toBeInstanceOf(SsrfBlockedError);

    const calls = [];
    const viaAlias = new ServerHttpClient({ proxy: "wsi", baseURL: "v3" }, {
        resolveProxy: (alias) => ({ baseUrl: `https://${alias}.internal.example/`, headers: { "X-Api-Key": "s" } }),
        request: async (url, init) => { calls.push({ url, key: init.headers["X-Api-Key"] }); return { status: 200, ok: true, headers: {}, text: async () => "" , arrayBuffer: async () => Buffer.alloc(0) }; },
    });
    await viaAlias.request("slides", { query: { a: 1 } });
    expect(calls).toEqual([{ url: "https://wsi.internal.example/v3/slides?a=1", key: "s" }]);
    expect(() => new ServerHttpClient({ proxy: "wsi", baseURL: "https://other.example" })).toThrow(/path under the alias/);
});
