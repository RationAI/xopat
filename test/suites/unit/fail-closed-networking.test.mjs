/**
 * Fail-closed networking (AGENTS.md §4, `npm run net-audit`).
 *
 * A tile source with no per-source client used to fall back to the native
 * `fetch`, which works on a developer machine and ships without auth. Pinned:
 * the fallback is the application's client, and with no client at all the
 * request is refused — the native `fetch` is never reached on either path.
 */
import { test, expect } from "@xopat/test-harness";

// Test files share a worker process: put back every global this file replaces,
// or a later file inherits the stubs.
const STUBBED_GLOBALS = ["XOpatUser", "APPLICATION_CONTEXT", "SLIDE_PROTOCOLS", "OpenSeadragon"];
const savedGlobals = STUBBED_GLOBALS.map((key) => [key, globalThis[key]]);
test.afterAll(() => {
    for (const [key, value] of savedGlobals) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
    }
});

globalThis.window = globalThis.window ?? globalThis;
// Another file in this worker may have left an `OpenSeadragon` stub without a
// `TileSource`; the DICOM source extends it at import time, so lay ours over it.
globalThis.OpenSeadragon = { ...(globalThis.OpenSeadragon || {}), TileSource: globalThis.OpenSeadragon?.TileSource || class {} };
globalThis.HTTPError = globalThis.HTTPError || class HTTPError extends Error {};
globalThis.XOpatUser = globalThis.window.XOpatUser = globalThis.XOpatUser || {
    instance: () => ({ getSecret: () => undefined, setSecret() {}, reportSecretRejected() {}, reportSecretAccepted() {} }),
};

const { DICOMWebTileSource } = await import("../../../plugins/dicom/tile-source.mjs");

let nativeCalls;
let realFetch;
let savedApp;
test.beforeEach(() => {
    nativeCalls = [];
    realFetch = globalThis.fetch;
    savedApp = globalThis.APPLICATION_CONTEXT;
    globalThis.fetch = globalThis.window.fetch = async (url) => { nativeCalls.push(String(url)); throw new Error("native fetch reached"); };
});
test.afterEach(() => {
    globalThis.fetch = globalThis.window.fetch = realFetch;
    globalThis.APPLICATION_CONTEXT = globalThis.window.APPLICATION_CONTEXT = savedApp;
});

const setApp = (app) => { globalThis.APPLICATION_CONTEXT = globalThis.window.APPLICATION_CONTEXT = app; };
const recordingClient = (calls) => ({
    fetchRaw: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, headers: { get: () => "image/png" }, blob: async () => "blob" }; },
});

test("a DICOM source without its own client uses the application's, with its ajaxHeaders @unit @security", async () => {
    const calls = [];
    setApp({ httpClient: recordingClient(calls) });
    const source = Object.create(DICOMWebTileSource.prototype);
    source.client = null;
    source.ajaxHeaders = { "X-Source": "1" };

    await source._fetchRaw("https://store.example/frames/1", { headers: { Accept: "image/jpeg" }, maxRetries: 0 });
    expect(calls).toEqual([{
        url: "https://store.example/frames/1",
        init: { headers: { "X-Source": "1", Accept: "image/jpeg" }, maxRetries: 0 },
    }]);

    // Its own client wins, and is handed the request untouched.
    const own = [];
    source.client = recordingClient(own);
    await source._fetchRaw("/frames/2", { headers: { Accept: "x" } });
    expect(own).toEqual([{ url: "/frames/2", init: { headers: { Accept: "x" } } }]);
    expect(calls).toHaveLength(1);
    expect(nativeCalls).toEqual([]);
});

test("with no client at all a DICOM request is refused, never sent natively @unit @security", async () => {
    setApp({});
    const source = Object.create(DICOMWebTileSource.prototype);
    source.client = null;
    source.ajaxHeaders = {};
    await expect(source._fetchRaw("https://store.example/frames/1")).rejects.toThrow(/no HttpClient available/);
    source._acceptHeader = () => "image/png";
    await expect(source._downloadImage("https://store.example/rendered")).rejects.toThrow(/no HttpClient available/);
    expect(nativeCalls).toEqual([]);
});

test("the library adapter sends an unclaimed URL through the application's client @unit @security", async () => {
    const calls = [];
    const claimed = [];
    setApp({ url: "https://viewer.example/", httpClient: recordingClient(calls) });
    const { HttpClient } = await import("../../../src/classes/http-client.ts");
    const adapter = HttpClient.createAdapter();

    globalThis.window.SLIDE_PROTOCOLS = { getActiveClientForUrl: (url) => (url.includes("claimed") ? recordingClient(claimed) : undefined) };
    try {
        await adapter.fetch("https://data.example/claimed/a.tiff", { headers: { Range: "bytes=0-9" } });
        await adapter.fetch("https://public.example/b.tiff", { headers: { Range: "bytes=0-9" } });
        expect(claimed.map((c) => c.url)).toEqual(["https://data.example/claimed/a.tiff"]);
        expect(calls).toEqual([{ url: "https://public.example/b.tiff", init: { headers: { Range: "bytes=0-9" } } }]);

        setApp({ url: "https://viewer.example/" });
        await expect(adapter.fetch("https://public.example/c.tiff")).rejects.toThrow(/no client available/);
        expect(nativeCalls).toEqual([]);
    } finally {
        delete globalThis.window.SLIDE_PROTOCOLS;
    }
});
