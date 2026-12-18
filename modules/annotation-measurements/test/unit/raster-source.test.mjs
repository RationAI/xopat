/**
 * What the intensity metrics actually sample, and when sampling is refused.
 *
 * The sampler no longer renders anything itself: it asks core for the region
 * (`visualization.renderRegionPixels`) and this file pins the question it asks.
 * Three properties of that request decide whether a measurement is right, and
 * each was wrong while the module carried its own drawer:
 *
 *   - **`transparent: true`.** On the opaque backdrop every pixel reads alpha
 *     255, so an annotation hanging over the slide edge was measured with the
 *     backdrop's white as data.
 *   - **A named layer stack, never a hand-built one.** `active` / `background`
 *     are resolved by core, by role — the private copy looked layers up by
 *     config id and found none on an overlaid split.
 *   - **Completeness is believed, once.** An incomplete render is refused, and a
 *     stalled one is not retried.
 *
 * The annotation being measured lives on its own overlay, not in the renderer's
 * layer stack, so it cannot enter either stack: asking for a named stack is what
 * keeps a red-filled polygon from contributing its own colour to its own mean.
 *
 * The render itself is core's and is covered by the integration lane; no unit
 * test in this repo drives a WebGL context.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;
await import("../../raster-sampler.js");

const sampler = globalThis.AnnotationMeasurements.sampler;

let previousContext;
test.beforeEach(() => { previousContext = globalThis.APPLICATION_CONTEXT; });
test.afterEach(() => { globalThis.APPLICATION_CONTEXT = previousContext; });

/**
 * Install a visualization API that records what it is asked and answers with
 * `answer(request)`. Returns the recorded requests and bound contexts.
 */
function installApi(answer) {
    const requests = [], contexts = [];
    globalThis.APPLICATION_CONTEXT = {
        Scripting: {
            getApi: (name) => (name !== "visualization" ? null : {
                bindInvocationContext: (ctx) => {
                    contexts.push(ctx.scriptingContext);
                    return {
                        renderRegionPixels: async (request) => {
                            requests.push(request);
                            return answer(request);
                        },
                    };
                },
            }),
        },
    };
    return { requests, contexts };
}

/** A complete render of exactly the size that was asked for. */
const complete = (request) => ({
    width: request.size.width, height: request.size.height,
    data: new Uint8ClampedArray(request.size.width * request.size.height * 4),
    isComplete: true, stalled: false,
});

/** A viewer with two world items; the scalebar references the second. */
function viewer() {
    const items = [{ name: "overview" }, { name: "slide" }];
    return {
        uniqueId: "viewer-1",
        world: { getItemCount: () => items.length, getItemAt: (i) => items[i] },
        scalebar: { getReferencedTiledImage: () => items[1] },
    };
}

const BOX = { x: 1000, y: 2000, width: 400, height: 200 };

// ─── the request ──────────────────────────────────────────────────────────────

test("the region is asked for with a real alpha channel @unit", async () => {
    const { requests } = installApi(complete);
    await sampler.sampleRegion(viewer(), BOX, { source: "rendered", downscale: 2 });

    expect(requests.length).toBe(1);
    expect(requests[0].transparent).toBe(true);
    expect(requests[0].pixelFormat).toBe("typed");
});

test("the source names a layer stack core resolves — nothing is hand-picked @unit", async () => {
    const { requests } = installApi(complete);
    await sampler.sampleRegion(viewer(), BOX, { source: "rendered" });
    await sampler.sampleRegion(viewer(), BOX, { source: "background-raw" });
    await sampler.sampleRegion(viewer(), BOX, {});

    expect(requests.map((r) => r.layers)).toEqual(["active", "background", "background"]);
    // Only a stack name travels: no shader ids, no configuration object an
    // annotation overlay (or anything newly added) could be slipped into.
    for (const r of requests) {
        expect(Object.keys(r).sort()).toEqual(
            ["label", "layers", "maxPixels", "pixelFormat", "refIndex", "region", "size", "transparent"]);
    }
});

test("a reference-space box is rendered from the referenced image, at the asked resolution @unit", async () => {
    const { requests, contexts } = installApi(complete);
    const out = await sampler.sampleRegion(viewer(), BOX, { downscale: 2 });

    expect(requests[0].refIndex).toBe(1);
    expect(requests[0].region).toEqual(BOX);
    expect(requests[0].size).toEqual({ width: 200, height: 100 });
    expect(out.width).toBe(200);
    expect(out.downscale).toBe(2);
    // Bound to the viewer the annotation is on — never "the active one".
    expect(contexts[0].getActiveViewerContextId()).toBe("viewer-1");
    expect(contexts[0].pixelReadPreapproved).toBe(true);
});

test("the downscale reported is the one of the grid that came back @unit", async () => {
    // Core keeps the region's aspect ratio and may round differently.
    installApi(() => ({ width: 160, height: 80, data: new Uint8ClampedArray(160 * 80 * 4), isComplete: true }));
    const out = await sampler.sampleRegion(viewer(), BOX, { downscale: 2 });
    expect(out.width).toBe(160);
    expect(out.downscale).toBeCloseTo(2.5, 12);
});

test("a region over the pixel cap is shrunk isotropically @unit", () => {
    const size = sampler.outputSize({ width: 4000, height: 2000 }, 1, 2_000_000);
    expect(size.width * size.height).toBeLessThanOrEqual(2_000_000 * 1.01);
    expect(size.width / size.height).toBeCloseTo(2, 2);
    expect(sampler.outputSize({ width: 400, height: 200 }, 2, 2_000_000)).toEqual({ width: 200, height: 100 });
    expect(sampler.outputSize({ width: 3, height: 0.2 }, 4, 100)).toEqual({ width: 1, height: 1 });
});

// ─── refusals ─────────────────────────────────────────────────────────────────

test("an incomplete render is refused, and a stalled one is not retried @unit", async () => {
    let api = installApi((r) => ({ ...complete(r), isComplete: false, stalled: false }));
    expect(await sampler.sampleRegion(viewer(), BOX, {})).toEqual({ rgba: null, reason: "not-fully-loaded" });
    expect(api.requests.length).toBe(1);

    api = installApi((r) => ({ ...complete(r), isComplete: false, stalled: true }));
    expect(await sampler.sampleRegion(viewer(), BOX, {})).toEqual({ rgba: null, reason: "render-stalled" });
    // `stalled` means no further tile can arrive: asking again only costs time.
    expect(api.requests.length).toBe(1);
});

test("a region too small to measure is refused before anything is rendered @unit", async () => {
    const { requests } = installApi(complete);
    const out = await sampler.sampleRegion(viewer(), { x: 0, y: 0, width: 40, height: 20 }, { downscale: 4, minSide: 16 });
    expect(out.reason).toBe("too-small");
    expect(requests.length).toBe(0);
});

test("a failed render is a reason with its detail, never an exception @unit", async () => {
    installApi(() => { throw new Error("No background layers are available."); });
    const out = await sampler.sampleRegion(viewer(), BOX, {});
    expect(out.reason).toBe("render-failed");
    expect(out.detail).toBe("No background layers are available.");
});

test("no visualization API, no image, an empty box: each has its own reason @unit", async () => {
    globalThis.APPLICATION_CONTEXT = {};
    expect((await sampler.sampleRegion(viewer(), BOX, {})).reason).toBe("no-api");
    expect((await sampler.sampleRegion({ world: { getItemAt: () => null } }, BOX, {})).reason).toBe("no-image");
    expect((await sampler.sampleRegion(viewer(), { x: 0, y: 0, width: 0, height: 5 }, {})).reason).toBe("empty-bbox");
    expect((await sampler.sampleRegion(null, BOX, {})).reason).toBe("bad-args");
});

test("a cancelled run renders nothing and reports that it was cancelled @unit", async () => {
    const { requests } = installApi(complete);
    const controller = new AbortController();
    controller.abort();
    expect((await sampler.sampleRegion(viewer(), BOX, { signal: controller.signal })).reason).toBe("aborted");
    expect(requests.length).toBe(0);
});

test("a config reports the channel it actually measured @unit", async () => {
    // The three call sites disagreed: the projection fell back to 'L', the
    // result was labelled 'V' and the cache slot keyed on 'L' again. From the
    // panel a channel is always passed so it never showed; `measurements.measure()`
    // from scripting passes none, and got luminance labelled as Value.
    await import("../../statistics.js");
    await import("../../polygon-rasterizer.js");
    await import("../../connected-components.js");
    await import("../../geometry-metrics.js");
    await import("../../measurement-engine.js");

    const NS = globalThis.AnnotationMeasurements;
    const engine = new NS.MeasurementEngine({ annotations: {} });

    // Two configs differing only in the channel must not collide in the cache,
    // and a config with no channel must key the same as its resolved default.
    const withDefault = NS.slotKey({ source: "rendered" });
    const withValue = NS.slotKey({ source: "rendered", channel: "V" });
    const withLuminance = NS.slotKey({ source: "rendered", channel: "L" });

    expect(withDefault).toBe(withValue);
    expect(withDefault).not.toBe(withLuminance);
    expect(engine.lastConfig.channel).toBe("V");
});

// ---------------------------------------------------------------- where it samples

const { RegionFrames } = await import("../../../../src/classes/app/viewer-region-frames.ts");

/**
 * A split viewer: region items of "slide" (px / 1000 = viewport, optionally rotated 90°), viewport × 500 = screen.
 * `view.flip` mirrors the 1000-px-wide canvas; `view.rotated` turns the viewport 90° (screen only).
 */
function splitViewer(regions, view = {}) {
    globalThis.OpenSeadragon = globalThis.OpenSeadragon ?? {};
    globalThis.OpenSeadragon.Point = globalThis.OpenSeadragon.Point ?? function (x, y) { this.x = x; this.y = y; };
    const items = regions.map(({ rect, dx = 0, rotated = false }) => ({
        source: { dimensions: { x: rect.w, y: rect.h }, getParentId: () => "slide", getRegionPx: () => rect },
        imageToViewportCoordinates: p => rotated ? { x: -p.y / 1000 + dx, y: p.x / 1000 } : { x: p.x / 1000 + dx, y: p.y / 1000 },
        getRotation: () => rotated ? 90 : 0,
    }));
    const viewer = {
        world: { getItemCount: () => items.length, getItemAt: i => items[i] },
        viewport: {
            pixelFromPoint: p => view.rotated ? { x: -p.y * 500, y: p.x * 500 } : { x: p.x * 500, y: p.y * 500 },
            pointFromPixel: p => new globalThis.OpenSeadragon.Point(view.rotated ? p.y / 500 : p.x / 500, view.rotated ? -p.x / 500 : p.y / 500),
            getFlip: () => view.flip === true,
            getContainerSize: () => ({ x: 1000, y: 1000 }),
        },
    };
    viewer.regionFrames = new RegionFrames(viewer);
    return viewer;
}

const TWO_REGIONS = [{ rect: { x: 0, y: 0, w: 1000, h: 1000 } }, { rect: { x: 4000, y: 0, w: 1000, h: 1000 }, dx: 2 }];

test("a global bbox is rendered from the region that holds it, in that region's own pixels @unit", () => {
    const viewer = splitViewer(TWO_REGIONS);
    const target = sampler.renderTargetOf(viewer, null, { x: 4100, y: 200, width: 300, height: 100 }, "global");
    // The second region starts at global x = 4000: the box is 100 px into it.
    expect(target.refIndex).toBe(1);
    expect(target.region).toEqual({ x: 100, y: 200, width: 300, height: 100 });
    expect(sampler.renderTargetOf(viewer, null, { x: 2000, y: 0, width: 10, height: 10 }, "global")).toEqual({ reason: "not-on-region" });
});

test("the viewport's own flip or rotation neither refuses nor moves the target @unit", () => {
    for (const view of [{ flip: true }, { rotated: true }, { flip: true, rotated: true }]) {
        const viewer = splitViewer(TWO_REGIONS, view);
        const target = sampler.renderTargetOf(viewer, null, { x: 4100, y: 200, width: 300, height: 100 }, "global");
        expect(target.refIndex).toBe(1);
        expect(target.region).toEqual({ x: 100, y: 200, width: 300, height: 100 });
    }
});

test("a rotated region is refused, not measured against a turned mask @unit", () => {
    const viewer = splitViewer([{ rect: { x: 0, y: 0, w: 1000, h: 1000 }, rotated: true, dx: 1 }]);
    expect(sampler.renderTargetOf(viewer, null, { x: 100, y: 100, width: 50, height: 50 }, "global")).toEqual({ reason: "rotated-region" });
});

test("a reference-space box on an image the viewer does not hold is refused @unit", () => {
    const v = viewer();
    expect(sampler.renderTargetOf(v, { name: "stranger" }, BOX, "reference")).toEqual({ reason: "no-image" });
    expect(sampler.renderTargetOf(v, v.world.getItemAt(0), BOX, "reference").refIndex).toBe(0);
});
