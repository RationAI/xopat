/**
 * The browser half of the transport family (src/TRANSPORT.md): `SocketClient`,
 * and the conformance of the protocol core as the browser bundles it against the
 * copy the server loads.
 *
 * The platform `WebSocket` is stood in for by the `ws` client (same event
 * surface), pointed at a real loopback server that speaks the hello handshake —
 * so what is pinned is what goes over the wire, not what a mock was told.
 */
import { test, expect } from "@xopat/test-harness";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { WebSocketServer, WebSocket: WsWebSocket } = require("ws");
const { transportCore } = require("../../../server/node/transport/core.js");

// Test files share a worker process: put back every global this file replaces,
// or a later file inherits the stubs.
const STUBBED_GLOBALS = ["XOpatUser", "APPLICATION_CONTEXT", "location", "XOPAT_CSRF_TOKEN", "XOPAT_SESSION_ID", "XOpatSessionRecovery", "WebSocket"];
const savedGlobals = STUBBED_GLOBALS.map((key) => [key, globalThis[key]]);
test.afterAll(() => {
    for (const [key, value] of savedGlobals) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
    }
});

globalThis.window = globalThis.window ?? globalThis;

const secrets = { jwt: "token-1" };
const refreshRequests = [];
globalThis.XOpatUser = globalThis.window.XOpatUser = {
    instance: () => ({
        getSecret: (type) => secrets[type],
        setSecret() {},
        reportSecretRejected() {},
        reportSecretAccepted() {},
        async requestSecretUpdate(type) { refreshRequests.push(type); secrets[type] = "token-2"; },
    }),
};

/** Online/offline source with the `NetworkStatus` surface. */
function networkStatus() {
    const handlers = new Set();
    return {
        isOnline: true,
        addHandler: (_name, fn) => handlers.add(fn),
        removeHandler: (_name, fn) => handlers.delete(fn),
        set(online) { this.isOnline = online; for (const fn of [...handlers]) fn({ online }); },
    };
}

/**
 * A loopback socket server that records every upgrade and every hello, and lets
 * a test script what happens after each.
 */
async function startServer(onHello) {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => wss.once("listening", resolve));
    const upgrades = [];
    const hellos = [];
    const sockets = [];
    wss.on("connection", (ws, req) => {
        upgrades.push({ url: req.url, headers: req.headers });
        sockets.push(ws);
        let greeted = false;
        ws.on("message", (data, isBinary) => {
            if (!greeted) {
                greeted = true;
                // A peer that skips the handshake shows up here as its raw first frame.
                let hello;
                try { hello = JSON.parse(data.toString()); } catch (_) { hello = { raw: data.toString() }; }
                hellos.push(hello);
                onHello(ws, hello, hellos.length);
                return;
            }
            ws.send(data, { binary: isBinary });
        });
    });
    const port = wss.address().port;
    return {
        port, upgrades, hellos, sockets, origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((resolve) => { for (const ws of wss.clients) ws.terminate(); wss.close(() => resolve()); }),
    };
}

const ready = (ws, id = "channel-1") => ws.send(JSON.stringify({ type: "xopat.ready", id }));

/** Point the page globals at `server` and load a fresh `SocketClient`. */
async function page(server, { deployment } = {}) {
    const status = networkStatus();
    const recoveries = [];
    const app = { url: `${server.origin}/`, auth: undefined, networkStatus: status, env: deployment ? { deployment: { id: deployment } } : {} };
    globalThis.APPLICATION_CONTEXT = globalThis.window.APPLICATION_CONTEXT = app;
    globalThis.window.location = { href: `${server.origin}/` };
    globalThis.window.XOPAT_CSRF_TOKEN = "csrf-1";
    globalThis.window.XOPAT_SESSION_ID = undefined;
    globalThis.window.XOpatSessionRecovery = { handle: (r) => { recoveries.push(r); return true; } };
    globalThis.WebSocket = globalThis.window.WebSocket = class extends WsWebSocket {
        constructor(url, protocols) { super(url, protocols || [], { headers: { Origin: server.origin } }); }
    };
    secrets.jwt = "token-1";
    refreshRequests.length = 0;
    const { SocketClient, SocketError } = await import(`../../../src/classes/socket-client.ts?t=${Math.random()}`);
    const auth = { types: ["jwt"], handlers: { jwt: ({ secret }) => ({ Authorization: `Bearer ${secret}` }) } };
    return { SocketClient, SocketError, status, recoveries, auth };
}

test("credentials travel in the hello frame, never in the URL @unit @security", async () => {
    const server = await startServer((ws) => ready(ws, "srv-7"));
    try {
        const { SocketClient, auth } = await page(server, { deployment: "clinic" });
        const client = new SocketClient({ baseURL: `${server.origin}/`, auth });
        const channel = await client.connect("/__socket/module/demo/echo", { query: { lang: "cs" } });

        expect(channel.id).toBe("srv-7");
        expect(server.hellos[0]).toEqual({
            type: "xopat.hello", csrf: "csrf-1", deployment: "clinic",
            auth: { headers: { Authorization: "Bearer token-1" } },
        });
        const upgrade = server.upgrades[0];
        expect(upgrade.url).toBe("/__socket/module/demo/echo?lang=cs&deployment=clinic");
        expect(upgrade.url).not.toMatch(/csrf|token/);
        expect(upgrade.headers.authorization).toBeUndefined();
        expect(upgrade.headers["sec-websocket-protocol"]).toBeUndefined();

        // Leaving the loop closes the channel — the contract's one-consumer rule.
        channel.sendJson({ n: 1 });
        channel.send(new Uint8Array([1, 2, 3]));
        const seen = [];
        for await (const message of channel.messages()) {
            seen.push(message.type === "text" ? message.data : [...message.data]);
            if (seen.length === 2) break;
        }
        expect(seen).toEqual(['{"n":1}', [1, 2, 3]]);
        expect((await channel.closed).code).toBe(1000);
        expect(channel.state).toBe("closed");
        expect(() => channel.send("late")).toThrow();
    } finally { await server.close(); }
});

test("a 4401 at the handshake refreshes the credential and reconnects exactly once @unit @security", async () => {
    const server = await startServer((ws, hello) => {
        if (hello.auth?.headers?.Authorization === "Bearer token-2") ready(ws);
        else ws.close(4401, "RPC_AUTH_FAILED");
    });
    try {
        const { SocketClient, SocketError, auth, recoveries } = await page(server);
        const client = new SocketClient({ baseURL: `${server.origin}/`, auth });
        const channel = await client.connect("/__socket/module/demo/echo");
        expect(server.hellos.map((h) => h.auth.headers.Authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);
        expect(refreshRequests).toEqual(["jwt"]);
        expect(recoveries).toHaveLength(0);
        channel.close();

        // A credential the provider cannot improve is not retried forever.
        const stubborn = await startServer((ws) => ws.close(4401, "RPC_AUTH_FAILED"));
        try {
            const again = await page(stubborn);
            const failing = new again.SocketClient({ baseURL: `${stubborn.origin}/`, auth: again.auth });
            const error = await failing.connect("/__socket/module/demo/echo").catch((e) => e);
            expect(again.SocketError.isInstance(error)).toBe(true);
            expect([error.statusCode, error.closeCode, error.retriable]).toEqual([401, 4401, false]);
            expect(stubborn.hellos).toHaveLength(2);
        } finally { await stubborn.close(); }
        expect(SocketError).toBeTruthy();
    } finally { await server.close(); }
});

test("a dead xOpat session goes to session recovery, not to a token refresh @unit", async () => {
    const server = await startServer((ws) => ws.close(4401, "RPC_NO_SESSION"));
    try {
        const { SocketClient, auth, recoveries } = await page(server);
        const client = new SocketClient({ baseURL: `${server.origin}/`, auth });
        const error = await client.connect("/__socket/module/demo/echo").catch((e) => e);
        expect(error.code).toBe("RPC_NO_SESSION");
        expect(recoveries).toEqual([expect.objectContaining({ status: 401, code: "RPC_NO_SESSION", source: "socket" })]);
        expect(refreshRequests).toEqual([]);
        expect(server.hellos).toHaveLength(1);
    } finally { await server.close(); }
});

test("a foreign origin gets a bare socket: no hello, no session, no credential @unit @security", async () => {
    const viewer = await startServer((ws) => ready(ws));
    const foreign = await startServer((ws, first) => ws.send(JSON.stringify({ got: first })));
    try {
        const { SocketClient, auth } = await page(viewer, { deployment: "clinic" });
        const warnings = [];
        const warn = console.warn;
        console.warn = (...args) => warnings.push(args.join(" "));
        try {
            const client = new SocketClient({ baseURL: `http://localhost:${foreign.port}/`, auth });
            const channel = await client.connect("/live?token=SECRET");
            channel.send("hi");
            const first = await channel.json().next();
            // The foreign server's FIRST frame is the caller's own — no hello preceded it.
            expect(first.value).toEqual({ got: { raw: "hi" } });
            channel.close();
        } finally { console.warn = warn; }
        expect(foreign.upgrades[0].url).toBe("/live?token=SECRET");
        expect(warnings.join("\n")).not.toContain("SECRET");
    } finally { await viewer.close(); await foreign.close(); }
});

test("reconnect resumes the same iteration, and waits while the browser is offline @unit", async () => {
    const server = await startServer((ws, _hello, n) => ready(ws, `conn-${n}`));
    try {
        const { SocketClient, auth, status } = await page(server);
        const client = new SocketClient({ baseURL: `${server.origin}/`, auth });
        const channel = await client.connect("/__socket/module/demo/echo", { reconnect: { maxRetries: 2, backoffMs: 1 } });
        const messages = channel.messages();

        channel.send("one");
        expect((await messages.next()).value).toEqual({ type: "text", data: "one" });

        // Drop while offline: the channel must sit in "reconnecting" without dialling.
        status.set(false);
        server.sockets[0].terminate();
        await expect.poll(() => channel.state).toBe("reconnecting");
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(server.upgrades).toHaveLength(1);

        status.set(true);
        await expect.poll(() => channel.state).toBe("open");
        expect(server.upgrades).toHaveLength(2);
        expect(channel.id).toBe("conn-2");

        channel.send("two");
        expect((await messages.next()).value).toEqual({ type: "text", data: "two" });
        channel.close();
        expect((await messages.next()).done).toBe(true);

        // Without `reconnect`, the same drop ends the iteration with a SocketError.
        const plain = await client.connect("/__socket/module/demo/echo");
        const iteration = plain.messages().next();
        server.sockets[server.sockets.length - 1].terminate();
        const error = await iteration.catch((e) => e);
        expect([error.statusCode, error.closeCode, error.retriable]).toEqual([502, 1006, true]);
    } finally { await server.close(); }
});

test("closing a channel that is reconnecting ends it now, without a redial @unit", async () => {
    const server = await startServer((ws, _hello, n) => ready(ws, `conn-${n}`));
    try {
        const { SocketClient, auth, status } = await page(server);
        const client = new SocketClient({ baseURL: `${server.origin}/`, auth });
        const channel = await client.connect("/__socket/module/demo/echo", { reconnect: { maxRetries: 3, backoffMs: 1 } });

        status.set(false);
        server.sockets[0].terminate();
        await expect.poll(() => channel.state).toBe("reconnecting");
        channel.close();
        // Still offline: `closed` must not wait for the network to come back.
        const settled = await Promise.race([channel.closed.then(() => "closed"),
            new Promise((resolve) => setTimeout(() => resolve("hung"), 500))]);
        expect(settled).toBe("closed");

        status.set(true);
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(server.upgrades).toHaveLength(1);
    } finally { await server.close(); }
});

test("a ws(s):// baseURL to the viewer still sends the hello with credentials @unit @security", async () => {
    const server = await startServer((ws) => ready(ws));
    try {
        const { SocketClient, auth } = await page(server);
        const client = new SocketClient({ baseURL: `ws://127.0.0.1:${server.port}/`, auth });
        const channel = await client.connect("/__socket/module/demo/echo");
        expect(server.hellos[0]).toMatchObject({ type: "xopat.hello", csrf: "csrf-1",
            auth: { headers: { Authorization: "Bearer token-1" } } });
        channel.close();
    } finally { await server.close(); }
});

test("an abort signal owns the channel; a relative path cannot escape baseURL @unit", async () => {
    const server = await startServer((ws) => ready(ws));
    try {
        const { SocketClient, auth } = await page(server);
        const client = new SocketClient({ baseURL: `${server.origin}/api`, auth });
        const controller = new AbortController();
        const channel = await client.connect("/live", { signal: controller.signal });
        controller.abort();
        expect((await channel.closed).code).toBe(1000);
        await expect(client.connect("../escape")).rejects.toThrow(/outside baseURL/);
        expect(server.upgrades).toHaveLength(1);
    } finally { await server.close(); }
});

// ─────────────────────────────── conformance ───────────────────────────────

test("browser and server run the same protocol core @unit", async () => {
    const browser = await import("../../../src/classes/transport-core.ts");
    const server = transportCore();

    const statuses = [400, 401, 403, 404, 408, 413, 429, 499, 500, 502, 503, 504];
    const closeCodes = [1000, 1001, 1005, 1006, 1008, 1009, 1011, 1012, 1013, 4400, 4401, 4403, 4408, 4413, 4429, 4503, 4999];
    for (const side of [browser, server]) {
        expect(side.closeCodeForStatus(401)).toBe(4401);
        expect(side.statusForCloseCode(4429)).toBe(429);
        expect(side.statusForCloseCode(1006)).toBe(502);
        expect(side.statusForCloseCode(1012)).toBe(503);
        expect(side.SOCKET_HELLO).toBe("xopat.hello");
        expect(side.SOCKET_READY).toBe("xopat.ready");
    }
    expect(statuses.map(browser.closeCodeForStatus)).toEqual(statuses.map(server.closeCodeForStatus));
    expect(closeCodes.map(browser.statusForCloseCode)).toEqual(closeCodes.map(server.statusForCloseCode));
    expect(statuses.map(browser.isRetriableStatus)).toEqual(statuses.map(server.isRetriableStatus));
    const names = (side) => Object.keys(side).filter((k) => !["__esModule", "default", "module.exports"].includes(k)).sort();
    expect(names(browser)).toEqual(names(server));

    // The hello parser is the trust boundary: both sides must refuse the same frames.
    const frames = [
        { type: "text", data: JSON.stringify({ type: "xopat.hello", csrf: "c" }) },
        { type: "text", data: JSON.stringify({ type: "xopat.hello", csrf: "c", auth: { headers: { Cookie: "x=1" } } }) },
        { type: "text", data: JSON.stringify({ type: "xopat.hello", csrf: "c", auth: { headers: { "X-XOPAT-Session": "s" } } }) },
        { type: "text", data: JSON.stringify({ type: "something.else" }) },
        { type: "text", data: "not json" },
        { type: "text", data: JSON.stringify({ type: "xopat.hello", pad: "x".repeat(20000) }) },
        { type: "binary", data: new Uint8Array([1]) },
    ];
    const verdict = (side) => frames.map((frame) => {
        try { return side.parseSocketHello(frame); } catch (e) { return `refused:${e.statusCode}:${e.code}`; }
    });
    expect(verdict(browser)).toEqual(verdict(server));
    expect(verdict(server).slice(3).every((v) => typeof v === "string")).toBe(true);

    // URL helpers: scheme mapping and message scrubbing.
    for (const side of [browser, server]) {
        expect(side.toSocketUrl("https://a.example/x?y=1")).toBe("wss://a.example/x?y=1");
        expect(side.toHttpUrl("ws://a.example/x")).toBe("http://a.example/x");
        expect(side.urlForMessage("https://user:pw@a.example/x?token=S#f")).not.toMatch(/pw|token|#f/);
        expect(() => side.joinUnderBase("https://a.example/api", "../x")).toThrow(/outside baseURL/);
    }
});
