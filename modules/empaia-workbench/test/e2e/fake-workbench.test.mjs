/**
 * The workbench integration end to end, against the fake Workbench of
 * `fake-workbench.mjs`: the viewer runs framed on an opaque origin, gets its
 * scope / service URL / token over VACI from the top window, opens the scope's
 * slide from the (fake) service, and mirrors annotation edits to it through the
 * WebGL annotation engine's per-item persistence.
 *
 * Pinned here:
 *  - boot: scope + EAD, slide list, slide info, tiles — the slide opens;
 *  - a drawn region of interest is posted to the service and gets its id back;
 *  - a class change of a stored annotation takes the class-only path — no
 *    delete and re-post (that would turn over the server id);
 *  - a 401 makes the viewer ask the top window for a new token and retry.
 */
import { test, expect } from "@xopat/test-harness";
import { installFakeWorkbench, viewerFrame, WORKBENCH_ORIGIN } from "./fake-workbench.mjs";

test.use({ xopatEnv: "modules/empaia-workbench/test/env/fake-workbench.json" });
test.describe.configure({ timeout: 180_000 });

async function boot({ page, xopatServer }, setup = () => {}) {
    const viewerUrl = `${xopatServer.baseURL}/`;
    const wbs = await installFakeWorkbench(page, { viewerUrl });
    setup(wbs);
    await page.goto(`${WORKBENCH_ORIGIN}/`, { waitUntil: "domcontentloaded" });
    const frame = await viewerFrame(page, viewerUrl);
    await frame.waitForFunction(() => (window.VIEWER?.world?.getItemCount?.() ?? 0) > 0, null, { timeout: 90_000 });
    await frame.waitForFunction(() => !!window.singletonModule?.("annotations")?.layerFor?.(window.VIEWER), null, { timeout: 30_000 });
    return { wbs, frame };
}

test("boots from the workbench handshake and opens the scope's slide", { tag: ["@integration"] }, async ({ page, xopatServer }) => {
    const { wbs } = await boot({ page, xopatServer });
    expect(wbs.callsTo("GET", "/slides").length).toBeGreaterThan(0);
    expect(wbs.callsTo("GET", "/info").length).toBeGreaterThan(0);
    expect(wbs.callsTo("GET", "/tile/").length).toBeGreaterThan(0);
    // Every service call carries the token the top window handed over.
    expect(wbs.calls.every(c => /^Bearer fake-token-/.test(c.auth ?? ""))).toBe(true);
    const vaci = await page.evaluate(() => window.__vaci);
    expect(vaci).toEqual(expect.arrayContaining(["scopeReady", "wbsUrlReady", "tokenReady"]));
});

test("a drawn region is stored upstream; a class change is not a re-post", { tag: ["@integration"] }, async ({ page, xopatServer }) => {
    const { wbs, frame } = await boot({ page, xopatServer });

    const id = await frame.evaluate(async () => {
        const gl = window.singletonModule("annotations-gl");
        const layer = gl.layerFor(window.VIEWER);
        const roi = gl.presets.byId("empaia:roi") ? "empaia:roi" : gl.activePresetId();
        const [created] = layer.add([{ type: gl.constructor.Shape.RECT, rings: [], presetId: roi,
            params: { x: 500, y: 500, w: 800, h: 600, angle: 0 } }]);
        await layer.whenSettled();
        return created;
    });
    await expect.poll(() => wbs.callsTo("POST", "/annotations").length, { timeout: 30_000 }).toBe(1);
    const posted = wbs.callsTo("POST", "/annotations")[0].body;
    expect(posted.type).toBe("rectangle");
    // The service's id becomes the annotation's uid.
    await expect.poll(() => frame.evaluate((i) => window.singletonModule("annotations-gl").locate(i)?.layer.get(i)?.uid, id), { timeout: 30_000 })
        .toMatch(/^srv-a-/);

    const deletesBefore = wbs.callsTo("DELETE", "/annotations/").length;
    const postsBefore = wbs.callsTo("POST", "/annotations").length;
    await frame.evaluate(async (i) => {
        const gl = window.singletonModule("annotations-gl");
        const layer = gl.locate(i).layer;
        const other = gl.presets.all().find(p => p.presetID !== layer.get(i).presetId && p.presetID !== "empaia:roi")
            ?? gl.presets.byId(gl.presets.create("#123456", "Fake class").presetID);
        layer.update(i, { presetId: other.presetID });
        await layer.whenSettled();
    }, id);
    await page.waitForTimeout(1500);
    expect(wbs.callsTo("DELETE", "/annotations/").length).toBe(deletesBefore);
    expect(wbs.callsTo("POST", "/annotations").length).toBe(postsBefore);
});

test("a 401 asks the workbench for a new token and retries", { tag: ["@integration"] }, async ({ page, xopatServer }) => {
    // The first slide listing is refused: the viewer must recover on its own.
    const { wbs } = await boot({ page, xopatServer }, w => { w.failOnce["GET /slides"] = 401; });
    const vaci = await page.evaluate(() => window.__vaci);
    expect(vaci.filter(t => t === "tokenRequest").length).toBeGreaterThan(0);
    const slides = wbs.callsTo("GET", "/slides");
    expect(slides.length).toBeGreaterThanOrEqual(2);
    // The retry went out with the new token.
    expect(slides.at(-1).auth).not.toBe(slides[0].auth);
});
