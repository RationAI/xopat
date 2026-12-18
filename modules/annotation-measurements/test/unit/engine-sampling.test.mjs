/**
 * The engine's pixel path, end to end, on rasters whose every pixel is known.
 *
 * The renderer is the only thing replaced: `sampler.sampleRegion` hands back a
 * hand-built RGBA buffer and the rasterizer a hand-built mask. Everything after
 * that — the coverage gate, the channel projection, the threshold, the blobs,
 * the cache and what the surfaces read from it — is the real code. That is the
 * part where a wrong link yields a number that looks exactly like a right one,
 * and none of it was driven through the real engine before: the format tests
 * stubbed the cache, which is how a field the engine never wrote
 * (`thresholdAuto`) went unnoticed.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;
await import("../../statistics.js");
await import("../../connected-components.js");
await import("../../polygon-rasterizer.js");
await import("../../raster-sampler.js");
await import("../../geometry-metrics.js");
await import("../../measurement-engine.js");
await import("../../ui/format.js");
await import("../../ui/inspector.js");

const NS = globalThis.AnnotationMeasurements;
const fmt = NS.ui.format;

// Other suites share this process and the same namespace: every stub is put
// back, so they keep getting the real sampler and rasterizer.
const real = { sampleRegion: NS.sampler.sampleRegion, imageMppPerPx: NS.sampler.imageMppPerPx, rasterizer: { ...NS.rasterizer } };
test.afterEach(() => {
    NS.sampler.sampleRegion = real.sampleRegion;
    NS.sampler.imageMppPerPx = real.imageMppPerPx;
    Object.assign(NS.rasterizer, real.rasterizer);
});

const W = 16, H = 16;

/**
 * A 16×16 raster: `value(x, y)` is the grey level, `alpha(x, y)` its alpha.
 * Returned in the shape `sampleRegion` answers with.
 */
function raster(value, alpha = () => 255) {
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0, p = 0; y < H; y++) {
        for (let x = 0; x < W; x++, p += 4) {
            const v = value(x, y);
            rgba[p] = rgba[p + 1] = rgba[p + 2] = v;
            rgba[p + 3] = alpha(x, y);
        }
    }
    return { rgba, width: W, height: H, downscale: 1, source: "rendered", renderMs: 1 };
}

/** Install a sampler answering `result` (or calling it) and a mask from `inside(x, y)`. */
function stub(result, inside = () => true) {
    const calls = [];
    NS.sampler.sampleRegion = async (viewer, bbox, opts) => {
        calls.push({ bbox, opts });
        return typeof result === "function" ? result(calls.length) : result;
    };
    NS.sampler.imageMppPerPx = () => undefined;
    NS.rasterizer.annotationBboxImagePx = () => ({ x: 0, y: 0, width: W, height: H });
    NS.rasterizer.rasterizePolygonMaskAt = (object, bbox, w, h) => {
        const mask = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) mask[y * w + x] = inside(x, y) ? 1 : 0;
        return { mask, width: w, height: h, downscale: 1 };
    };
    return calls;
}

/** An engine whose every shape has `area` — a closed one unless told otherwise. */
function engineWith(area = 256) {
    return new NS.MeasurementEngine({
        annotations: { getAnnotationObjectFactory: () => ({ getArea: () => area }) },
    });
}

const shape = () => ({ incrementId: 1, factoryID: "polygon", points: [{ x: 0, y: 0 }, { x: 16, y: 0 }, { x: 16, y: 16 }, { x: 0, y: 16 }] });
const CFG = { source: "rendered", channel: "V", threshold: 100, targetMpp: 1 };
/** Left half dark (40), right half bright (200). */
const halves = (x) => (x < 8 ? 40 : 200);

// ─── the numbers ──────────────────────────────────────────────────────────────

test("a half-dark, half-bright region measures the mean, the split and one object @unit", async () => {
    stub(raster(halves));
    const engine = engineWith();
    const object = shape();

    const res = await engine.computeForObject(null, object, { ...CFG, includeComponents: true });

    expect(res.reason).toBe(null);
    expect(res.stats.pixelCount).toBe(256);
    expect(res.stats.mean).toBeCloseTo(120, 9);          // (40 + 200) / 2
    expect(res.stats.percentPositive).toBeCloseTo(0.5, 9);
    expect(res.stats.coverage).toBe(1);
    expect(res.stats.components.count).toBe(1);          // the bright half is one blob
    expect(res.stats.threshold).toBe(100);
    expect(res.stats.thresholdAuto).toBe(false);
});

test("an automatic threshold lands between the two populations and says it was automatic @unit", async () => {
    stub(raster(halves));
    const engine = engineWith();
    const object = shape();

    const res = await engine.computeForObject(null, object, { ...CFG, threshold: "auto" });

    expect(res.stats.thresholdAuto).toBe(true);
    expect(res.stats.threshold).toBeGreaterThan(40);
    expect(res.stats.threshold).toBeLessThanOrEqual(200);
    expect(res.stats.percentPositive).toBeCloseTo(0.5, 9);

    // …and the surfaces can tell: this is read through the REAL cache. The flag
    // used to be computed and then dropped on the way into it, so "auto threshold"
    // and the "rows are not comparable" warning could never be shown.
    const cfg = { ...CFG, threshold: "auto" };
    expect(engine.getCached(object, cfg).thresholdAuto).toBe(true);
    const t = (k) => k;
    expect(fmt.samplingSummary(engine, object, cfg, t)).toBe("sampledWithAuto");
    expect(fmt.samplingSummary(engine, object, CFG, t)).toBe("sampledStale");
});

// ─── pixels that hold no data ─────────────────────────────────────────────────

test("pixels the render did not paint are left out of every statistic @unit", async () => {
    // The right half is outside the slide: alpha 0, and whatever colour the
    // buffer happens to hold there (white, as an opaque backdrop would leave).
    stub(raster((x) => (x < 8 ? 40 : 255), (x) => (x < 8 ? 255 : 0)));
    const engine = engineWith();

    const res = await engine.computeForObject(null, shape(), { ...CFG, includeComponents: true });

    expect(res.stats.pixelCount).toBe(128);
    expect(res.stats.coverage).toBeCloseTo(0.5, 9);
    expect(res.stats.mean).toBeCloseTo(40, 9);           // not (40 + 255) / 2
    expect(res.stats.percentPositive).toBe(0);
    expect(res.stats.components.count).toBe(0);          // not one giant white "object"
});

test("a region with no data at all is refused, not reported as zeros @unit", async () => {
    stub(raster(() => 255, () => 0));
    const engine = engineWith();
    const object = shape();

    const res = await engine.computeForObject(null, object, CFG);

    expect(res.reason).toBe("no-coverage");
    expect(res.stats).toBe(null);
    expect(engine.getCached(object, CFG)).toBe(null);
});

test("pixels outside the shape never count, whatever they hold @unit", async () => {
    // Shape = left half only; the right half is bright but not ours.
    stub(raster(halves), (x) => x < 8);
    const res = await engineWith().computeForObject(null, shape(), CFG);

    expect(res.stats.pixelCount).toBe(128);
    expect(res.stats.mean).toBeCloseTo(40, 9);
    expect(res.stats.percentPositive).toBe(0);
});

// ─── what may be measured at all ──────────────────────────────────────────────

test("an open shape is refused before anything is rendered @unit", async () => {
    const calls = stub(raster(halves));
    // A polyline: the factory reports no area.
    const res = await engineWith(NaN).computeForObject(null, shape(), CFG);

    expect(res.reason).toBe("not-area");
    expect(calls.length).toBe(0);
});

test("one measurement is one render, components included @unit", async () => {
    const calls = stub(raster(halves));
    await engineWith().computeForObject(null, shape(), { ...CFG, includeComponents: true });
    expect(calls.length).toBe(1);
});

test("a small region is sampled finer than the target, down to native @unit", () => {
    const engine = engineWith();
    NS.sampler.imageMppPerPx = () => 0.25;
    // 1 µm/px on a 0.25 µm/px slide is 4 slide px per sample px…
    expect(engine._chooseDownscale(null, { width: 4000, height: 4000 }, 1)).toBe(4);
    // …but a 128 px region would then be 32 px across: eased to keep 64.
    expect(engine._chooseDownscale(null, { width: 128, height: 100 }, 1)).toBe(2);
    // Never finer than the slide itself.
    expect(engine._chooseDownscale(null, { width: 20, height: 20 }, 1)).toBe(1);
    // An uncalibrated slide has no target to honour.
    NS.sampler.imageMppPerPx = () => undefined;
    expect(engine._chooseDownscale(null, { width: 4000, height: 4000 }, 1)).toBe(1);
});

// ─── the cache ────────────────────────────────────────────────────────────────

test("a result is shown only for the settings it was measured with @unit", async () => {
    stub(raster(halves));
    const engine = engineWith();
    const object = shape();
    await engine.computeForObject(null, object, CFG);

    expect(engine.cacheState(object, CFG)).toBe("current");
    for (const other of [{ threshold: 200 }, { threshold: "auto" }, { targetMpp: 4 }, { minSize: 5 }]) {
        const cfg = { ...CFG, ...other };
        expect(engine.getCached(object, cfg)).toBe(null);
        expect(engine.cacheState(object, cfg)).toBe("stale");
    }
    // Another channel is another slot entirely: never measured, not out of date.
    expect(engine.cacheState(object, { ...CFG, channel: "R" })).toBe("none");
});

test("a result goes stale with the shape and with the rendering @unit", async () => {
    stub(raster(halves));
    const engine = engineWith();
    const object = shape();
    const layer = { type: "heatmap", visible: 1, params: { threshold: 10 } };
    const viewer = { drawer: { renderer: { getShaderLayerOrder: () => ["a"], getShaderLayerConfig: () => layer } } };
    await engine.computeForObject(viewer, object, CFG);
    expect(engine.cacheState(object, CFG, viewer)).toBe("current");

    // The user moves a slider of the visualization: the picture changed.
    layer.params.threshold = 60;
    engine._stamps = new WeakMap();   // skip the 200 ms memo
    expect(engine.cacheState(object, CFG, viewer)).toBe("stale");
    expect(engine.getCached(object, CFG, viewer)).toBe(null);

    layer.params.threshold = 10;
    engine._stamps = new WeakMap();
    expect(engine.cacheState(object, CFG, viewer)).toBe("current");

    object.points[2].x = 20;
    expect(engine.cacheState(object, CFG, viewer)).toBe("stale");
});

test("a run replaces the slot — nothing of an earlier run survives in it @unit", async () => {
    stub(raster(halves));
    const engine = engineWith();
    const object = shape();
    await engine.computeForObject(null, object, { ...CFG, includeComponents: true });
    expect(engine.getCached(object, CFG).components.count).toBe(1);

    // Same settings, intensity only: the objects of the earlier run must not sit
    // beside this run's numbers as if they had been counted together.
    await engine.computeForObject(null, object, CFG);
    expect(engine.getCached(object, CFG).components).toBe(undefined);
});

test("a refused measurement returns nothing and does not pass off the previous result @unit", async () => {
    const object = shape();
    const engine = engineWith();
    stub((n) => (n === 1 ? raster(halves) : { rgba: null, reason: "not-fully-loaded" }));

    const first = await engine.computeForObject(null, object, CFG);
    const second = await engine.computeForObject(null, object, CFG);

    expect(first.stats.mean).toBeCloseTo(120, 9);
    expect(second.reason).toBe("not-fully-loaded");
    expect(second.stats).toBe(null);
});

test("a one-off configuration does not become the remembered one @unit", async () => {
    stub(raster(halves));
    const engine = engineWith();
    const before = { ...engine.lastConfig };

    await engine.computeForObject(null, shape(), { source: "rendered", channel: "R", threshold: 7, targetMpp: 3, persistConfig: false });
    expect(engine.lastConfig).toEqual(before);

    await engine.computeForObject(null, shape(), { channel: "R" });
    expect(engine.lastConfig.channel).toBe("R");
});

test("a channel that is not one of the five is not accepted @unit", () => {
    const engine = engineWith();
    // "RGB" is a substring of "VLRGB"; a substring test let it through, and it
    // was then projected as luminance under a slot named `rendered:RGB`.
    expect(engine._mergeConfig({ channel: "RGB" }).channel).toBe("V");
    expect(engine._mergeConfig({ channel: "A" }).channel).toBe("V");
    expect(engine._mergeConfig({ channel: "G" }).channel).toBe("G");
});

// ─── batches ──────────────────────────────────────────────────────────────────

test("a batch says how many were refused, and why @unit", async () => {
    const answers = [raster(halves), { rgba: null, reason: "not-fully-loaded" }, raster(halves), { rgba: null, reason: "too-small" }, { rgba: null, reason: "not-fully-loaded" }];
    stub((n) => answers[n - 1]);
    const engine = engineWith();
    const list = answers.map((_, i) => ({ ...shape(), incrementId: i + 1 }));
    const progress = [];

    const res = await engine.runForScope(null, { scope: { kind: "list", list }, ...CFG, onProgress: (p) => progress.push(p) });

    expect(res.total).toBe(5);
    expect(res.measured).toBe(2);
    expect(res.skipped).toEqual({ "not-fully-loaded": 2, "too-small": 1 });
    expect(progress[progress.length - 1]).toEqual({ done: 5, total: 5, skipped: 3 });
    expect(engine.running).toBe(false);
});

// ─── tissue ratio ─────────────────────────────────────────────────────────────

test("the tissue ratio goes stale when its mask is edited @unit", () => {
    const engine = engineWith();
    const subject = shape();
    const island = { points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }] };
    engine.setTissueRatio(subject, { ratio: 0.25, islands: [island], clippedByView: false });

    expect(engine.getTissueRatio(subject).ratio).toBe(0.25);
    expect(engine.tissueIslandsOf(subject)).toEqual([island]);

    // Someone drags a vertex of the mask: the ratio was against the old outline.
    island.points[1].x = 300;
    expect(engine.getTissueRatio(subject)).toBe(null);
    // The islands are still known, so a re-derivation can replace them.
    expect(engine.tissueIslandsOf(subject)).toEqual([island]);
});

// ─── viewport bounds ──────────────────────────────────────────────────────────

test("a rotated viewport is bounded by its corners, not by its x/y/width/height @unit", () => {
    // A 2×2 view centred on (5, 5), turned 45°: its corners are the points of a
    // diamond. Read as an axis-aligned box, `x/y/width/height` would be (4,4)–(6,6).
    const r = Math.SQRT2;
    const bounds = {
        x: 4, y: 4, width: 2, height: 2,
        getTopLeft: () => ({ x: 5, y: 5 - r }), getTopRight: () => ({ x: 5 + r, y: 5 }),
        getBottomRight: () => ({ x: 5, y: 5 + r }), getBottomLeft: () => ({ x: 5 - r, y: 5 }),
    };
    const viewer = { viewport: { getBounds: () => bounds } };
    const image = { viewportToImageCoordinates: (x, y) => ({ x: x * 1000, y: y * 1000 }) };

    const box = NS.viewBoundsImagePx(viewer, image);
    expect(box.x).toBeCloseTo((5 - r) * 1000, 6);
    expect(box.width).toBeCloseTo(2 * r * 1000, 6);
    expect(box.height).toBeCloseTo(2 * r * 1000, 6);
});

// ─── the inspector's view of a measurement ────────────────────────────────────

test("a kept sample shows each stage, with uncounted pixels transparent @unit", async () => {
    // Left half inside the slide, right half not; bright stripe in column 2.
    stub(raster((x) => (x === 2 ? 200 : 40), (x) => (x < 8 ? 255 : 0)));
    const engine = engineWith();
    const object = shape();
    await engine.computeForObject(null, object, { ...CFG, includeComponents: true, keepDebug: true });

    const frame = engine.lastDebug;
    const { views, renderView, describe } = NS.ui.inspector;
    expect(views(frame)).toEqual(["sampled", "counted", "intensity", "positive", "objects"]);

    const facts = describe(frame);
    expect(facts.shapePixels).toBe(256);
    expect(facts.coveredPixels).toBe(128);
    expect(facts.coverage).toBeCloseTo(0.5, 9);
    expect(facts.componentCount).toBe(1);
    expect(facts.percentPositive).toBeCloseTo(16 / 128, 9);

    const positive = renderView(frame, "positive");
    const at = (x, y) => Array.from(positive.data.slice((y * W + x) * 4, (y * W + x) * 4 + 4));
    expect(at(2, 5)).toEqual([255, 0, 200, 255]);    // at or above the threshold
    expect(at(3, 5)).toEqual([40, 40, 40, 255]);     // counted, below it
    expect(at(12, 5)[3]).toBe(0);                    // no data → not counted → transparent

    // The rendered stage shows the raw buffer, alpha included.
    expect(renderView(frame, "sampled").data[(5 * W + 12) * 4 + 3]).toBe(0);
    // A large sample is subsampled for display, never blown up.
    const small = renderView(frame, "counted", 8);
    expect([small.width, small.height]).toEqual([8, 8]);
});

test("a refused measurement still leaves something to inspect @unit", async () => {
    stub(raster(() => 255, () => 0));
    const engine = engineWith();
    await engine.computeForObject(null, shape(), { ...CFG, keepDebug: true });

    const facts = NS.ui.inspector.describe(engine.lastDebug);
    expect(facts.reason).toBe("no-coverage");
    expect(facts.coveredPixels).toBe(0);
    // The render is there to look at — which is the point when it came back empty.
    expect(NS.ui.inspector.views(engine.lastDebug)).toEqual(["sampled"]);
});
