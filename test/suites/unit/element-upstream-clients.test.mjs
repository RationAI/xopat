/**
 * `this.httpClient(name)` / `this.socketClient(name)` on an element: one
 * `upstreams` entry in static meta becomes a client bound to the element's auth
 * context, for either transport.
 *
 * Pinned: the entry is read from static meta only; the auth context and
 * `required` default from `authContext` / `authMode`; the context is declared to
 * the auth broker exactly once per context; static meta cannot set the credential
 * shape; and a call-site override reaches destination and limits, never auth.
 */
import { test, expect } from "@xopat/test-harness";

// Test files share a worker process: put back every global this file replaces,
// or a later file inherits the stubs.
const STUBBED_GLOBALS = ["XOpatUser", "APPLICATION_CONTEXT", "location", "HttpClient", "SocketClient"];
const savedGlobals = STUBBED_GLOBALS.map((key) => [key, globalThis[key]]);
test.afterAll(() => {
    for (const [key, value] of savedGlobals) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
    }
});

globalThis.window = globalThis.window ?? globalThis;
globalThis.XOpatUser = globalThis.window.XOpatUser = {
    instance: () => ({ getSecret: () => undefined, setSecret() {}, reportSecretRejected() {}, reportSecretAccepted() {} }),
};

const required = [];
const warnings = [];
globalThis.APPLICATION_CONTEXT = globalThis.window.APPLICATION_CONTEXT = {
    url: "https://viewer.example/app/",
    auth: { requireContext: (req) => required.push(req) },
    log: (channel) => ({ warn: (message) => warnings.push([channel, message]) }),
};
globalThis.window.location = globalThis.window.location ?? { href: "https://viewer.example/app/" };

const { HttpClient } = await import("../../../src/classes/http-client.ts");
const { SocketClient } = await import("../../../src/classes/socket-client.ts");
const { elementUpstreamClient, resolveElementUpstream } = await import("../../../src/classes/app/element-upstreams.ts");
globalThis.HttpClient = HttpClient;
globalThis.SocketClient = SocketClient;

/** An element as the resolver sees it: static meta plus the auth accessors of `XOpatElement`. */
function element(meta) {
    const host = {
        uid: "plugin.sample",
        ownDeclarations: 0,
        getStaticMeta: (key, fallback) => (meta[key] === undefined ? fallback : meta[key]),
        get authContextId() { return meta.authContext || "core"; },
        get authRequiresLogin() { return (meta.authMode || "none") !== "none"; },
        requireAuthContext() { host.ownDeclarations += 1; return true; },
    };
    return host;
}

test.beforeEach(() => { required.length = 0; warnings.length = 0; });

test("one entry serves both transports, cached per transport and name @unit", () => {
    const host = element({
        authMode: "oidc", authContext: "svc",
        upstreams: {
            default: { proxy: "alias", baseURL: "/api/v1", timeoutMs: 1234, maxRetries: 1, maxMessageBytes: 4096 },
            artifacts: { proxy: "alias", baseURL: "/artifacts" },
        },
    });
    const http = elementUpstreamClient(host, "http");
    expect(http).toBeInstanceOf(HttpClient);
    expect(http.baseURL).toBe("https://viewer.example/app/proxy/alias/api/v1");
    expect(http.usingProxy).toBe(true);
    expect([http.timeoutMs, http.maxRetries]).toEqual([1234, 1]);
    expect(elementUpstreamClient(host, "http", "default")).toBe(http);

    const socket = elementUpstreamClient(host, "socket");
    expect(socket).toBeInstanceOf(SocketClient);
    expect(socket.baseURL).toBe(http.baseURL);
    expect([socket.timeoutMs, socket.maxRetries, socket.maxMessageBytes]).toEqual([1234, 1, 4096]);
    expect(elementUpstreamClient(host, "socket")).toBe(socket);
    // The socket-only field means nothing to the HTTP client.
    expect(http.maxMessageBytes).toBeUndefined();

    const artifacts = elementUpstreamClient(host, "http", "artifacts");
    expect(artifacts).not.toBe(http);
    expect(artifacts.baseURL).toBe("https://viewer.example/app/proxy/alias/artifacts");
});

test("context and required default from authContext / authMode; own context declared once @unit @security", () => {
    const host = element({ authMode: "oidc", authContext: "svc", upstreams: { default: { proxy: "a" }, other: { proxy: "b" } } });
    const client = elementUpstreamClient(host, "http");
    expect([client.auth.contextId, client.auth.required]).toEqual(["svc", true]);
    elementUpstreamClient(host, "http", "other");
    elementUpstreamClient(host, "socket");
    // Through the element's own requireAuthContext (it carries the inline fallback), once.
    expect(host.ownDeclarations).toBe(1);
    expect(required).toEqual([]);

    const open = element({ upstreams: { default: { proxy: "a" } } });
    const anonymous = elementUpstreamClient(open, "http");
    expect([anonymous.auth.contextId, anonymous.auth.required]).toEqual(["core", false]);
    expect(open.ownDeclarations).toBe(0);
    expect(required).toEqual([]);
});

test("a per-entry context is honoured and declared through forContext @unit @security", () => {
    const host = element({
        name: "Sample", authMode: "oidc", authContext: "svc",
        upstreams: {
            foreign: { proxy: "a", auth: { contextId: "other", refreshOnStatuses: [401, 403] } },
            optional: { proxy: "a", auth: { contextId: "other", required: false } },
            again: { proxy: "b", auth: { contextId: "other" } },
        },
    });
    const foreign = elementUpstreamClient(host, "socket", "foreign");
    expect([foreign.auth.contextId, foreign.auth.required]).toEqual(["other", true]);
    expect(foreign.auth.refreshOnStatuses).toEqual([401, 403]);
    expect(required).toEqual([{ contextId: "other", serviceName: "Sample", requiresLogin: true }]);
    expect(host.ownDeclarations).toBe(0);
    // A second entry on the same context does not declare it again.
    elementUpstreamClient(host, "http", "again");
    expect(required).toHaveLength(1);

    const optional = elementUpstreamClient(host, "http", "optional");
    expect([optional.auth.contextId, optional.auth.required]).toEqual(["other", false]);
    expect(required).toHaveLength(1);
});

test("static meta cannot set the credential shape; unknown fields are dropped with one warning @unit @security", () => {
    const host = element({
        authMode: "oidc",
        upstreams: { default: { proxy: "a", headers: { X: "1" }, auth: { types: [], handlers: { jwt: "x" }, awaitContext: false } } },
    });
    const { options } = resolveElementUpstream(host, "default");
    expect(options).toEqual({ proxy: "a", auth: { contextId: "core", required: true } });
    resolveElementUpstream(host, "default");
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toBe("plugin.sample");
    expect(warnings[0][1]).toMatch(/headers, auth\.types, auth\.handlers, auth\.awaitContext/);
    // `types` left unset = resolved per request from the module owning the context.
    expect(elementUpstreamClient(host, "http").auth.types).toBeUndefined();
});

test("an override builds an uncached client and cannot touch auth @unit @security", () => {
    const strict = element({ authMode: "oidc", upstreams: { default: { proxy: "a", baseURL: "/v1" } } });
    const base = elementUpstreamClient(strict, "http");
    const other = elementUpstreamClient(strict, "http", "default", {
        baseURL: "/v2", timeoutMs: 5, auth: { required: false, types: [], contextId: "elsewhere" },
    });
    expect(other).not.toBe(base);
    expect(other.baseURL).toBe("https://viewer.example/app/proxy/a/v2");
    expect(other.timeoutMs).toBe(5);
    expect([other.auth.contextId, other.auth.required, other.auth.types]).toEqual(["core", true, undefined]);
    expect(elementUpstreamClient(strict, "http")).toBe(base);

    const open = element({ upstreams: { default: { proxy: "a" } } });
    expect(elementUpstreamClient(open, "socket", "default", { auth: { required: true } }).auth.required).toBe(false);
    expect(required).toEqual([]);
});

test("an undeclared entry throws naming the element, whatever the call supplies @unit", () => {
    const host = element({ upstreams: { default: { proxy: "a" } } });
    expect(() => elementUpstreamClient(host, "http", "nope")).toThrow(/plugin\.sample: no upstream 'nope'/);
    expect(() => elementUpstreamClient(element({}), "socket")).toThrow(/no upstream 'default'/);
    expect(() => elementUpstreamClient(element({ upstreams: { default: "alias" } }), "http")).toThrow(/no upstream/);
    expect(() => elementUpstreamClient(element({}), "http", "adhoc", { proxy: "b", baseURL: "/x" })).toThrow(/no upstream 'adhoc'/);
});

test("forContext is one construction path for both transports @unit @security", () => {
    const http = HttpClient.forContext("ctx-a", { proxy: "a", serviceName: "A" });
    expect(http).toBeInstanceOf(HttpClient);
    expect([http.auth.contextId, http.auth.required]).toEqual(["ctx-a", true]);
    const socket = SocketClient.forContext("ctx-b", { proxy: "a", auth: { required: false, contextId: "ignored" } });
    expect(socket).toBeInstanceOf(SocketClient);
    expect([socket.auth.contextId, socket.auth.required]).toEqual(["ctx-b", false]);
    expect(required).toEqual([
        { contextId: "ctx-a", serviceName: "A", requiresLogin: true },
        { contextId: "ctx-b", serviceName: undefined, requiresLogin: false },
    ]);
    expect(() => HttpClient.forContext("")).toThrow(/contextId is required/);
});
