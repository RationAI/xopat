/**
 * Security properties of `HttpClient` / `XOpatRemoteEndpoint`:
 * - only the app origin may trigger xOpat session recovery (a page reload);
 * - only the app origin may declare a failure `retriable`;
 * - a relative path cannot escape `baseURL` through dot segments;
 * - error messages never carry a URL's query string, fragment or userinfo.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;
globalThis.window.OpenSeadragon = globalThis.window.OpenSeadragon ?? { TileSource: class TileSource {} };
const APP = { url: "https://viewer.example.org/", auth: undefined };
globalThis.APPLICATION_CONTEXT = globalThis.window.APPLICATION_CONTEXT = APP;
globalThis.XOpatUser = globalThis.window.XOpatUser = {
    instance: () => ({ getSecret: () => undefined, setSecret() {}, reportSecretRejected() {}, async requestSecretUpdate() {} }),
};
globalThis.window.XOPAT_CSRF_TOKEN = "csrf";

/** Every fetch answers `status` with `body`; returns the recorded calls and recovery hits. */
async function setup(status = 200, body = { ok: true }) {
    const calls = [];
    const recoveries = [];
    globalThis.window.XOpatSessionRecovery = { handle: (r) => { recoveries.push(r); return true; } };
    globalThis.fetch = async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    };
    const { HttpClient } = await import(`../../../src/classes/http-client.ts?t=${Math.random()}`);
    return { HttpClient, calls, recoveries };
}

test("a foreign upstream cannot trigger session recovery @unit", async () => {
    const { HttpClient, recoveries } = await setup(401, { code: "RPC_NO_SESSION" });
    const foreign = new HttpClient({ baseURL: "https://whisper.example.org", maxRetries: 0 });
    await expect(foreign.request("v1/x")).rejects.toThrow(/401/);
    expect(recoveries).toHaveLength(0);
});

test("the app origin still triggers session recovery @unit", async () => {
    const { HttpClient, recoveries } = await setup(401, { code: "RPC_NO_SESSION" });
    const own = new HttpClient({ baseURL: "https://viewer.example.org/__rpc", maxRetries: 0 });
    await expect(own.request("server/core/x")).rejects.toThrow(/401/);
    expect(recoveries).toHaveLength(1);
});

test("a foreign URL through a proxied client cannot declare itself retriable @unit", async () => {
    const { HttpClient, calls } = await setup(400, { retriable: true });
    const proxied = new HttpClient({ proxy: "alias", maxRetries: 1 });
    await expect(proxied.request("https://foreign.example.org/x")).rejects.toThrow(/400/);
    expect(calls).toHaveLength(1);
});

test("our own 503 RPC_VERIFIER_UNAVAILABLE is retried and succeeds on the next attempt @unit", async () => {
    // A verifier that could not reach its identity backend: refused for now, not logged out.
    const { HttpClient, calls } = await setup();
    const answers = [
        [503, { error: "Service unavailable: could not verify the caller", code: "RPC_VERIFIER_UNAVAILABLE", retriable: true }],
        [200, { ok: true }],
    ];
    globalThis.fetch = async (url, init) => {
        calls.push({ url, init });
        const [status, body] = answers.shift();
        return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    };
    const own = new HttpClient({ baseURL: "https://viewer.example.org/__rpc", maxRetries: 3 });
    own._delay = async () => {}; // backoff length is not the unit
    expect(await own.request("module/demo/m", { method: "POST", body: {} })).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
});

/** Answers in order: `[status, body, headers?]`; records every `_delay` wait. */
async function scripted(answers, clientOpts) {
    const { HttpClient, calls } = await setup();
    globalThis.fetch = async (url, init) => {
        calls.push({ url, init });
        const [status, body, headers = {}] = answers.shift();
        return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
    };
    const client = new HttpClient({ maxRetries: 3, ...clientOpts });
    const waits = [];
    client._delay = async (ms) => { waits.push(ms); };
    return { client, calls, waits };
}

const UNAVAILABLE = { error: "Service unavailable: could not verify the caller", code: "RPC_VERIFIER_UNAVAILABLE", retriable: true };

test("Retry-After parses delta-seconds and HTTP-dates; garbage is ignored @unit", async () => {
    const { parseRetryAfterMs } = await import("../../../src/classes/http-client.ts");
    const now = Date.parse("2026-12-20T10:00:00Z");
    expect(parseRetryAfterMs("3", now)).toBe(3000);
    expect(parseRetryAfterMs(" 0 ", now)).toBe(0);
    expect(parseRetryAfterMs("Sun, 20 Dec 2026 10:00:05 GMT", now)).toBe(5000);
    expect(parseRetryAfterMs("Sun, 20 Dec 2026 09:00:00 GMT", now), "a past date means now").toBe(0);
    for (const bad of [null, undefined, "", "soon", "-1", "1.5"]) expect(parseRetryAfterMs(bad, now), String(bad)).toBeNull();
});

test("our own 503 with Retry-After waits at least that long before retrying @unit", async () => {
    const { client, calls, waits } = await scripted([
        [503, UNAVAILABLE, { "Retry-After": "3" }],
        [200, { ok: true }],
    ], { baseURL: "https://viewer.example.org/__rpc" });
    expect(await client.request("module/demo/m", { method: "POST", body: {} })).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([3000]);
});

test("Retry-After never shortens the backoff @unit", async () => {
    const { client, waits } = await scripted([
        [503, UNAVAILABLE, { "Retry-After": "0" }],
        [503, UNAVAILABLE, { "Retry-After": "1" }],
        [503, UNAVAILABLE, { "Retry-After": "1" }],
        [200, { ok: true }],
    ], { baseURL: "https://viewer.example.org/__rpc" });
    await client.request("module/demo/m");
    expect(waits).toEqual([1000, 2000, 4000]);
});

test("a Retry-After beyond the ceiling is not retried early @unit", async () => {
    const { client, calls, waits } = await scripted([
        [503, UNAVAILABLE, { "Retry-After": "120" }],
        [200, { ok: true }],
    ], { baseURL: "https://viewer.example.org/__rpc" });
    await expect(client.request("module/demo/m")).rejects.toThrow(/503/);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
});

test("a foreign upstream's Retry-After does not set our retry timing @unit @security", async () => {
    // Same rule as `retriable`: honouring it would let any upstream stall every
    // request (long value) or cancel our retries (value past the ceiling).
    const { client, calls, waits } = await scripted([
        [503, {}, { "Retry-After": "25" }],
        [503, {}, { "Retry-After": "120" }],
        [200, { ok: true }],
    ], { baseURL: "https://whisper.example.org" });
    expect(await client.request("v1/x")).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([1000, 2000]);
});

test("fetchRaw honours Retry-After the same way @unit", async () => {
    const { client, waits } = await scripted([
        [429, {}, { "Retry-After": "2" }],
        [200, { ok: true }],
    ], { baseURL: "https://viewer.example.org/__rpc" });
    const res = await client.fetchRaw("module/demo/m");
    expect(res.status).toBe(200);
    expect(waits).toEqual([2000]);
});

test("dot segments cannot escape baseURL @unit", async () => {
    const { HttpClient, calls } = await setup();
    const proxied = new HttpClient({ proxy: "alias" });
    for (const path of ["../other/x", "a/../../other/x", "%2e%2e/other", "..\\other\\x", "/.."]) {
        await expect(proxied.request(path)).rejects.toThrow(/outside baseURL/);
        await expect(proxied.fetchRaw(path)).rejects.toThrow(/outside baseURL/);
    }
    expect(calls).toHaveLength(0);

    // Dot segments that stay inside the base are fine.
    await proxied.request("a/../b/./c.json");
    await proxied.request(".well-known/x");
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0].url).pathname).toBe("/proxy/alias/b/c.json");
});

test("error messages omit query, fragment and userinfo @unit", async () => {
    const { HttpClient } = await setup(404, { error: "nope" });
    const client = new HttpClient({ baseURL: "https://api.example.org", maxRetries: 0 });
    const err = await client.request("slides/x?token=SECRET#frag").catch(e => e);
    expect(err.message).toContain("https://api.example.org/slides/x");
    expect(err.message).not.toContain("SECRET");
    expect(err.message).not.toContain("frag");

    const raw = await client.fetchRaw("y?sig=SECRET").catch(e => e);
    expect(raw.message).not.toContain("SECRET");
});
