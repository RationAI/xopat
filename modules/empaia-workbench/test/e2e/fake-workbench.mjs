/**
 * A fake EMPAIA Workbench for browser tests: the embedding page and the
 * Workbench Service v3 behind it, both answered from inside Playwright.
 *
 *  - The **embedding page** (`http://workbench.test/`) frames the viewer in a
 *    `sandbox` iframe without `allow-same-origin` — the opaque origin the real
 *    Workbench Client gives an app UI — and speaks the VACI handshake from the
 *    TOP window (so `vaci-sender-guard.ts`, which drops anything not from
 *    `window.top`, is exercised for real): `scopeReady` → `{type: "scope", id}`,
 *    `wbsUrlReady` → `{type: "wbsUrl", url}`, `tokenReady` / `tokenRequest` →
 *    `{type: "token", value}` (a fresh value each time).
 *  - The **service** is an in-memory WBS v3 served with `page.route` on the
 *    deployment's proxy alias. It covers the endpoints `wbs3-client.ts` calls,
 *    records every call, and can be told to fail one.
 *
 * Nothing here talks to a network: the proxy alias of the test ENV points at an
 * address that is never reached, because the browser requests are fulfilled
 * before they leave the page.
 */
import { readFileSync } from "node:fs";
import { fromRoot } from "@xopat/test-harness";

export const WORKBENCH_ORIGIN = "http://workbench.test";
export const SCOPE_ID = "scope-fake-1";
export const SLIDE_ID = "slide-fake-1";
export const PROXY_ALIAS = "empaia-fake";

/** A 1×1 grey PNG: every tile. Only the pyramid's geometry matters to these tests. */
const TILE_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGO4BwAA2QDYdZhdUAAAAABJRU5ErkJggg==", "base64");

function slideInfo() {
    const levels = [];
    for (let i = 0, s = 4096; i < 5; i++, s /= 2) {
        levels.push({ extent: { x: s, y: s, z: 1 }, downsample_factor: 2 ** i, generated: false });
    }
    return {
        id: SLIDE_ID, channel_depth: 8, channels: [], format: "fake", raw_download: false,
        extent: { x: 4096, y: 4096, z: 1 }, tile_extent: { x: 256, y: 256, z: 1 },
        levels, num_levels: levels.length, pixel_size_nm: { x: 250, y: 250, z: null },
    };
}

/**
 * Install the fake Workbench on a page.
 * @param {import("@playwright/test").Page} page
 * @param {{viewerUrl: string, ead?: string}} options `ead`: fixture name under `test/fixtures/ead`
 */
export async function installFakeWorkbench(page, { viewerUrl, ead = "ta01" }) {
    const EAD = JSON.parse(readFileSync(fromRoot(`modules/empaia-workbench/test/fixtures/ead/${ead}.json`), "utf8"));
    const state = {
        calls: [],
        annotations: new Map(),
        classes: new Map(),
        storage: {},
        /** `{method, path}` → status to answer once (e.g. `{"GET /slides": 401}`). */
        failOnce: {},
        tokensIssued: 0,
        serial: 0,
    };

    await page.route(`${WORKBENCH_ORIGIN}/**`, (route) => route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!doctype html><html><head><meta charset="utf-8"><title>Fake Workbench</title></head>
<body style="margin:0">
<iframe id="app" src="${viewerUrl}" sandbox="allow-scripts allow-popups allow-downloads allow-forms"
        style="border:0;width:100vw;height:100vh"></iframe>
<script>
  let tokens = 0;
  window.__vaci = [];
  window.addEventListener("message", (e) => {
    const type = e.data && e.data.type;
    if (!type) return;
    window.__vaci.push(type);
    const reply = (msg) => e.source.postMessage(msg, "*");
    if (type === "scopeReady") reply({ type: "scope", id: ${JSON.stringify(SCOPE_ID)} });
    else if (type === "wbsUrlReady") reply({ type: "wbsUrl", url: "http://wbs.test" });
    else if (type === "tokenReady" || type === "tokenRequest") reply({ type: "token", value: "fake-token-" + (++tokens) });
  });
</script></body></html>`,
    }));

    const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

    await page.route(`**/proxy/${PROXY_ALIAS}/**`, async (route, request) => {
        const url = new URL(request.url());
        const prefix = `/proxy/${PROXY_ALIAS}/v3/scopes/${SCOPE_ID}`;
        const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) || "/" : url.pathname;
        const method = request.method();
        let body;
        try { body = request.postDataJSON(); } catch { body = undefined; }
        state.calls.push({ method, path, body, auth: request.headers()["authorization"] });

        const key = `${method} ${path}`;
        if (state.failOnce[key]) {
            const status = state.failOnce[key];
            delete state.failOnce[key];
            return json(route, { detail: "fake failure" }, status);
        }

        if (method === "GET" && path === "/") return json(route, { id: SCOPE_ID, app_id: "app-fake", case_id: "case-1", examination_id: "ex-1", examination_state: "OPEN", user_id: "u-1", ead: EAD });
        if (method === "GET" && path === "/slides") return json(route, { item_count: 1, items: [{ id: SLIDE_ID, case_id: "case-1", local_id: "fake", deleted: false }] });
        if (method === "GET" && path === `/slides/${SLIDE_ID}/info`) return json(route, slideInfo());
        if (method === "GET" && path.startsWith(`/slides/${SLIDE_ID}/tile/`)) return route.fulfill({ status: 200, contentType: "image/png", body: TILE_PNG });

        if (method === "POST" && path === "/annotations") {
            const id = `srv-a-${++state.serial}`;
            const record = { ...body, id };
            state.annotations.set(id, record);
            return json(route, record);
        }
        if (method === "DELETE" && path.startsWith("/annotations/")) {
            const id = decodeURIComponent(path.slice("/annotations/".length));
            state.annotations.delete(id);
            for (const [cid, c] of state.classes) if (c.reference_id === id) state.classes.delete(cid);
            return json(route, { id });
        }
        if (method === "PUT" && path === "/annotations/query") {
            const items = [...state.annotations.values()];
            return json(route, { item_count: items.length, items });
        }
        if (method === "PUT" && path === "/annotations/query/count") return json(route, { item_count: state.annotations.size });
        if (method === "POST" && path === "/classes") {
            const id = `srv-c-${++state.serial}`;
            const record = { ...body, id };
            state.classes.set(id, record);
            return json(route, record);
        }
        if (method === "GET" && path === "/class-namespaces") return json(route, {});
        if (method === "PUT" && path === "/classes/query") return json(route, { item_count: state.classes.size, items: [...state.classes.values()] });
        if (path === "/jobs" || path.startsWith("/jobs/") || path.endsWith("/query")) {
            return json(route, method === "GET" || method === "PUT" ? { item_count: 0, items: [] } : {});
        }
        if (path.startsWith("/app-ui-storage/")) {
            if (method === "PUT") { state.storage[path] = body; return json(route, body ?? {}); }
            return json(route, state.storage[path] ?? { content: {} });
        }
        return json(route, { detail: `fake workbench: no route for ${key}` }, 404);
    });

    /** Calls the fake service received matching a method and a path predicate. */
    state.callsTo = (method, pathPart) => state.calls.filter(c => c.method === method && c.path.includes(pathPart));
    return state;
}

/** The viewer's frame inside the fake Workbench page. */
export async function viewerFrame(page, viewerUrl, { timeout = 60_000 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
        const frame = page.frames().find(f => f.url().startsWith(viewerUrl));
        if (frame) return frame;
        if (Date.now() > deadline) throw new Error("fake workbench: the viewer frame never appeared");
        await page.waitForTimeout(100);
    }
}
