/**
 * The detector behind `npm run net-audit`: what counts as native networking
 * that bypasses the brokers, and — as important — what does not. A false
 * positive in a fatal audit is how audits get switched off.
 */
import { test, expect } from "@xopat/test-harness";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { scanSource, ruleSetFor, stripComments } = require("../../../server/utils/grunt/tasks/net-audit-detector.js");

const apis = (source, side) => scanSource(source, side).map((f) => f.api);

test("every native client network API is caught, with its line @unit @security", () => {
    const source = [
        "const a = await fetch(url);",
        "window.fetch(url)",
        "const f = globalThis.fetch;",
        "const x = new XMLHttpRequest();",
        "const ws = new WebSocket(url, protocols);",
        "new window.WebSocket (url)",
        "const es = new EventSource('/events');",
        "navigator.sendBeacon('/log', data);",
        "axios.get(url); axios(url);",
        "return cond ? client.fetchRaw(u) : fetch(u);",
    ].join("\n");
    const found = scanSource(source, "client");
    expect(found.map((f) => [f.line, f.api])).toEqual([
        [1, "fetch()"], [2, "window.fetch"], [3, "window.fetch"], [4, "XMLHttpRequest"],
        [5, "new WebSocket"], [6, "new WebSocket"], [7, "new EventSource"],
        [8, "navigator.sendBeacon"], [9, "axios"], [10, "fetch()"],
    ]);
    expect(found[0].text).toBe("const a = await fetch(url);");
});

test("look-alikes are not findings @unit", () => {
    const clean = [
        "client.fetch(url); this.fetch(url); adapter.fetch(u);",
        "await XOPAT_SERVER.safeFetch(url); safeFetch(url); prefetch(url); $fetch(u);",
        "const e = new OpenSeadragon.EventSource();",
        "class Loader {",
        "    async fetch(url, init) {",
        "    static fetch(url): Promise<Response> {",
        "}",
        "// fetch(url) in a comment",
        "/* new WebSocket(url)",
        "   new XMLHttpRequest() */",
        "const WebSocketCtor = deps.webSocket; new WebSocketCtor(url);",
        "const docs = 'see https://example.org/fetch';",
        "opts.fetch = adapter; const { fetch: f } = deps;",
    ].join("\n");
    expect(scanSource(clean, "client")).toEqual([]);
});

test("a file with its own fetch helper is not flagged for calling it, but still is for the real thing @unit", () => {
    const helper = "function fetch(tagName, where) { return where[tagName]; }\nconst d = fetch('summary', children);";
    expect(apis(helper, "client")).toEqual([]);
    expect(apis(`const fetch = pick;\nfetch(x);`, "client")).toEqual([]);
    // Shadowing does not launder the platform API.
    expect(apis(`${helper}\nwindow.fetch(url);\nnew WebSocket(url);`, "client")).toEqual(["window.fetch", "new WebSocket"]);
});

test("the server rule set guards the two globals that skip the SSRF guard @unit @security", () => {
    const source = [
        "const res = await fetch(url);",
        "const ws = new WebSocket(url);",
        "await globalThis.fetch(url);",
        "await safeFetch(url); await XS.safeRequest(url); XOPAT_SERVER.http({baseURL}).request('x');",
        "const Guarded = XOPAT_SERVER.socket.webSocketConstructor(); new Guarded(url);",
        "navigator.sendBeacon(u); new XMLHttpRequest();",
    ].join("\n");
    expect(scanSource(source, "server").map((f) => [f.line, f.api])).toEqual([
        [1, "fetch()"], [2, "new WebSocket"], [3, "window.fetch"],
    ]);
    expect(() => scanSource("", "nope")).toThrow(/unknown rule set/);
});

test("a file is judged by the side it runs on @unit", () => {
    expect(ruleSetFor("server/node/index.js")).toBe("server");
    expect(ruleSetFor("plugins/chat-openai/chat-openai-host.server.ts")).toBe("server");
    expect(ruleSetFor("modules/oidc-client-ts/register.server.ts")).toBe("server");
    expect(ruleSetFor("modules/vercel-ai-chat-sdk/server/asset-download.ts")).toBe("server");
    // Windows separators, as grunt reports them before normalization.
    expect(ruleSetFor(["modules", "vercel-ai-chat-sdk", "server", "tuning.ts"].join(String.fromCharCode(92)))).toBe("server");
    expect(ruleSetFor("modules/vercel-ai-chat-sdk/chat.ts")).toBe("client");
    expect(ruleSetFor("src/classes/http-client.ts")).toBe("client");
    expect(ruleSetFor("plugins/dicom/tile-source.mjs")).toBe("client");
});

test("comment stripping keeps line numbers and URLs @unit", () => {
    const out = stripComments("a /* x\ny */ b\nconst u = 'http://h/p'; // tail");
    expect(out.split("\n")).toHaveLength(3);
    expect(out).toContain("'http://h/p';");
    expect(out).not.toContain("tail");
});
