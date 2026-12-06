/**
 * What the intensity metrics actually sample.
 *
 * The annotation being measured is drawn with a translucent fill. It lives on a
 * fabric 2D overlay, not in the flex renderer, so `renderedConfig` — which builds
 * its layer set from `renderer.getShaderLayerOrder()` — cannot pick it up. That
 * is correct, and completely invisible.
 *
 * If it ever regressed, a red-filled polygon would contribute its own colour to
 * its own measurement: `V = max(RGB)` would run toward 255, mean would climb and
 * % positive would approach 100 — and every number would still look like a
 * plausible reading of a stained region. There is no downstream assertion that
 * would catch it, so it is pinned here.
 *
 * The GL sampling itself (`sampleRegion` → `gl.readPixels`) is not covered: no
 * test in this repo drives a WebGL context, and `test/harness/shims.mjs`
 * deliberately returns `null` from `getContext`.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;
await import("../../raster-sampler.js");

const sampler = globalThis.AnnotationMeasurements.sampler;

/** A viewer whose renderer exposes a known layer set. No GL involved. */
function viewerWith(layers, order = Object.keys(layers)) {
    return {
        drawer: {
            renderer: {
                getShaderLayerOrder: () => order,
                getShaderLayerConfig: (id) => layers[id],
            },
        },
    };
}

test("the rendered source is exactly the renderer's visible shader layers @unit", () => {
    const layers = {
        background: { id: "background", visible: 1 },
        overlay: { id: "overlay", visible: 1 },
    };
    const cfg = sampler.renderedConfig(viewerWith(layers));

    expect(Object.keys(cfg).sort()).toEqual(["background", "overlay"]);
});

test("an annotation overlay can never enter the sampled composite @unit", () => {
    // The fabric canvas is not a shader layer, so it is not in the order list.
    // Assert the set is bounded by that list rather than by a name blocklist:
    // a blocklist would pass while silently admitting anything newly added.
    const layers = { background: { id: "background", visible: 1 } };
    const order = ["background"];
    const cfg = sampler.renderedConfig(viewerWith(layers, order));

    for (const id of Object.keys(cfg)) expect(order).toContain(id);
    expect(Object.keys(cfg)).not.toContain("annotations");
});

test("hidden and failed layers are excluded — we sample what is shown @unit", () => {
    const layers = {
        background: { id: "background", visible: 1 },
        hiddenBool: { id: "hiddenBool", visible: false },
        hiddenZero: { id: "hiddenZero", visible: 0 },
        broken: { id: "broken", visible: 1, error: "shader failed" },
    };
    const cfg = sampler.renderedConfig(viewerWith(layers));

    expect(Object.keys(cfg)).toEqual(["background"]);
});

test("no usable layer yields null rather than an empty measurement @unit", () => {
    // null makes the sampler report `no-visualization`; an empty object would
    // render a black frame and be measured as a legitimate all-zero region.
    expect(sampler.renderedConfig(viewerWith({ a: { id: "a", visible: false } }))).toBe(null);
    expect(sampler.renderedConfig({})).toBe(null);
    expect(sampler.renderedConfig(viewerWith({}, []))).toBe(null);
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

test("the layer config is copied, not aliased into the renderer's state @unit", () => {
    // The sampler hands this config to a standalone drawer; mutating it must not
    // reach back into the live renderer and change what the user sees.
    const live = { id: "background", visible: 1 };
    const cfg = sampler.renderedConfig(viewerWith({ background: live }));

    cfg.background.visible = 0;
    expect(live.visible).toBe(1);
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

test("a global bbox is sampled from the region that holds it @unit", () => {
    const viewer = splitViewer([{ rect: { x: 0, y: 0, w: 1000, h: 1000 } }, { rect: { x: 4000, y: 0, w: 1000, h: 1000 }, dx: 2 }]);
    const box = sampler.viewportBoxOf(viewer, viewer.world.getItemAt(0), { x: 4100, y: 200, width: 300, height: 100 }, "global");
    expect(box.x).toBeCloseTo(2.1, 9);
    expect(box.y).toBeCloseTo(0.2, 9);
    expect(box.width).toBeCloseTo(0.3, 9);
    expect(box.height).toBeCloseTo(0.1, 9);
    expect(sampler.viewportBoxOf(viewer, null, { x: 2000, y: 0, width: 10, height: 10 }, "global")).toEqual({ reason: "not-on-region" });
});

test("the viewport's own flip or rotation neither refuses nor moves the box @unit", () => {
    for (const view of [{ flip: true }, { rotated: true }, { flip: true, rotated: true }]) {
        const viewer = splitViewer([{ rect: { x: 0, y: 0, w: 1000, h: 1000 } }, { rect: { x: 4000, y: 0, w: 1000, h: 1000 }, dx: 2 }], view);
        const box = sampler.viewportBoxOf(viewer, null, { x: 4100, y: 200, width: 300, height: 100 }, "global");
        expect(box.x).toBeCloseTo(2.1, 9);
        expect(box.y).toBeCloseTo(0.2, 9);
        expect(box.width).toBeCloseTo(0.3, 9);
        expect(box.height).toBeCloseTo(0.1, 9);
    }
});

test("a rotated region is refused, not measured against a turned mask @unit", () => {
    const viewer = splitViewer([{ rect: { x: 0, y: 0, w: 1000, h: 1000 }, rotated: true, dx: 1 }]);
    expect(sampler.viewportBoxOf(viewer, null, { x: 100, y: 100, width: 50, height: 50 }, "global")).toEqual({ reason: "rotated-region" });
});
