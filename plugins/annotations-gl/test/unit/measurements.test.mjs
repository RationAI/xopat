/**
 * Measurements: the statistics, the geometry between annotations, and the
 * engine that samples pixels under an annotation — against a stand-in layer
 * whose "slide" is a known pattern, so every number can be checked by hand.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("measurements");
// Assigned, not defaulted: a suite earlier in this worker may have left a manually
// pumped rAF behind (`installBrowserGlobals`), and a frame that never fires hangs the layer.
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
});
const m = await buildFrom("measure-entry", `
    export * as stats from "./measure/stats";
    export * as geometry from "./measure/geometry";
    export {MeasurementEngine, micronsPerPixel, slotKey, RUN_LIMIT} from "./measure/engine";
    export {statRows, samplingSummary, reasonText, tableRow, rowsToCsv, pct, num} from "./measure/format";
`);
test.afterAll(cleanup);

const square = (x, y, s = 10) => [x, y, x + s, y, x + s, y + s, x, y + s];

// ------------------------------------------------------------------ statistics

test("mean, median, % positive and the histogram of a handful of values", () => {
    const v = Float32Array.from([10, 20, 30, 40, 250]);
    expect(m.stats.mean(v)).toBe(70);
    expect(m.stats.median(v)).toBe(30);
    expect(m.stats.median(Float32Array.from([1, 2, 3, 4]))).toBe(2.5);
    expect(m.stats.percentPositive(v, 30)).toBeCloseTo(0.6, 6);
    expect(Number.isNaN(m.stats.mean([]))).toBe(true);
    expect(Number.isNaN(m.stats.median([]))).toBe(true);
    const h = m.stats.histogram(v, 4, [0, 256]);
    expect(Array.from(h.bins)).toEqual([4, 0, 0, 1]);
    // The input is not reordered by the median.
    expect(Array.from(v)).toEqual([10, 20, 30, 40, 250]);
});

test("Otsu puts the cut between two populations, and has no answer for one", () => {
    const two = Float32Array.from([...Array(50).fill(20), ...Array(50).fill(200)]);
    const cut = m.stats.otsuThreshold(two);
    expect(cut).toBeGreaterThan(20);
    expect(cut).toBeLessThanOrEqual(200);
    expect(m.stats.percentPositive(two, cut)).toBe(0.5);
    expect(Number.isNaN(m.stats.otsuThreshold(Float32Array.from(Array(10).fill(77))))).toBe(true);
});

test("a channel is one colour, luminance, or the brightest of the three", () => {
    const rgba = [10, 200, 30, 255, 0, 0, 0, 128];
    expect(Array.from(m.stats.projectChannel(rgba, "R"))).toEqual([10, 0]);
    expect(Array.from(m.stats.projectChannel(rgba, "A"))).toEqual([255, 128]);
    expect(Array.from(m.stats.projectChannel(rgba, "V"))).toEqual([200, 0]);
    expect(m.stats.projectChannel(rgba, "L")[0]).toBeCloseTo(0.2126 * 10 + 0.7152 * 200 + 0.0722 * 30, 3);
});

test("connected components: blobs are counted apart, diagonals do not join, sizes filter", () => {
    // 6×4: a 2×2 blob, a single cell touching it only diagonally, a 1×3 bar.
    const mask = [
        1, 1, 0, 0, 0, 0,
        1, 1, 0, 1, 1, 1,
        0, 0, 1, 0, 0, 0,
        0, 0, 0, 0, 0, 0,
    ];
    const c = m.stats.connectedComponents(mask, 6, 4);
    expect(c.count).toBe(3);
    expect(Array.from(c.sizes).sort()).toEqual([1, 3, 4]);
    expect(c.meanArea).toBeCloseTo(8 / 3, 6);
    expect(c.medianArea).toBe(3);
    expect(m.stats.filterBySize(c, 2).count).toBe(2);
    expect(m.stats.filterBySize(c, 2, 3).count).toBe(1);
    expect(m.stats.filterBySize(c, 0, 0)).toBe(c);
    expect(m.stats.connectedComponents(new Uint8Array(12), 4, 3).count).toBe(0);
    // A snake that only closes at the far end is still one component.
    const u = [1, 0, 1, 1, 0, 1, 1, 1, 1];
    expect(m.stats.connectedComponents(u, 3, 3).count).toBe(1);
});

// ------------------------------------------------------------------ geometry between annotations

const outline = (id, ring, presetId = "p", areaPx = undefined) => ({ id, presetId, rings: [ring], areaPx: areaPx ?? 100 });

test("centre, containment and distance between outlines", () => {
    expect(m.geometry.centroid(square(0, 0))).toEqual({ x: 5, y: 5 });
    expect(m.geometry.centroid([0, 0, 10, 0])).toEqual({ x: 5, y: 0 });
    expect(m.geometry.pointInRing(5, 5, square(0, 0))).toBe(true);
    expect(m.geometry.pointInRing(15, 5, square(0, 0))).toBe(false);
    // Two squares 5 apart; edge to edge, not centre to centre.
    expect(m.geometry.ringDistance(square(0, 0), square(15, 0))).toBe(5);
    expect(m.geometry.proximity(outline(1, square(2, 2, 2)), outline(2, square(0, 0)))).toBe(0);
    expect(m.geometry.proximity(outline(1, square(0, 0)), outline(2, []))).toBeNull();
});

test("candidates rank by how near they are; the one the subject sits in comes first", () => {
    const subject = outline(1, square(40, 40, 4));
    const ranked = m.geometry.rankByProximity(subject, [outline(2, square(100, 40)), outline(3, square(30, 30, 30)), outline(4, square(50, 40))]);
    expect(ranked.map(r => r.outline.id)).toEqual([3, 4, 2]);
    expect(ranked[0].distancePx).toBe(0);
    expect(ranked[1].distancePx).toBe(6);
});

test("area ratio sums both sides; nothing to divide by is NaN, not zero or infinity", () => {
    const r = m.geometry.areaRatio([outline(1, square(0, 0), "p", 50), outline(2, square(0, 0), "p", 25)], [outline(3, square(0, 0), "p", 300)]);
    expect(r).toEqual({ ratio: 0.25, numeratorAreaPx: 75, denominatorAreaPx: 300 });
    expect(Number.isNaN(m.geometry.areaRatio([outline(1, square(0, 0))], []).ratio)).toBe(true);
    expect(Number.isNaN(m.geometry.areaRatio([outline(1, square(0, 0))], [outline(2, [0, 0, 5, 5], "p", NaN)]).ratio)).toBe(true);
});

test("composition: what lies inside a region, per class, largest first", () => {
    const parent = outline(1, square(0, 0, 100), "roi", 10000);
    const res = m.geometry.composition(parent, [
        parent,
        outline(2, square(10, 10), "tumor", 100), outline(3, square(30, 10), "tumor", 100),
        outline(4, square(60, 60, 20), "stroma", 400),
        outline(5, square(500, 500), "tumor", 100),       // outside
        outline(6, [20, 20, 30, 30], "line", NaN),          // no area
    ]);
    expect(res.rows).toEqual([
        { presetId: "stroma", areaPx: 400, count: 1, fractionOfParent: 0.04 },
        { presetId: "tumor", areaPx: 200, count: 2, fractionOfParent: 0.02 },
    ]);
    expect(m.geometry.composition(outline(1, [0, 0, 5, 5], "x", NaN), [])).toBeNull();
});

test("nearest distance never measures an annotation to itself", () => {
    const a = outline(1, square(0, 0)), b = outline(2, square(30, 0)), c = outline(3, square(13, 0));
    const res = m.geometry.nearestDistance([a], [a, b, c]);
    expect(res.distancePx).toBe(3);
    expect(res.target.id).toBe(3);
    expect(m.geometry.nearestDistance([a], [a])).toBeNull();
});

test("the shape hash changes with the shape, and only with it", () => {
    const v = m.geometry.geometryVersion([square(0, 0)]);
    expect(m.geometry.geometryVersion([square(0, 0)])).toBe(v);
    expect(m.geometry.geometryVersion([square(0, 1)])).not.toBe(v);
    expect(m.geometry.geometryVersion([square(0, 0), square(2, 2, 2)])).not.toBe(v);
});

// ------------------------------------------------------------------ the engine

/** Fill an outline into a grid without a canvas (even-odd, cell centres). */
function rasterize(rings, bbox, w, h) {
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const px = bbox.x + (x + 0.5) * bbox.width / w, py = bbox.y + (y + 0.5) * bbox.height / h;
        let inside = false;
        for (const r of rings) if (m.geometry.pointInRing(px, py, r)) inside = !inside;
        mask[y * w + x] = inside ? 1 : 0;
    }
    return mask;
}

/** A layer whose slide is bright (200) left of x = 50 and dark (20) right of it; transparent below y = 0. */
function makeLayer({ mpp = 0.5 } = {}) {
    const shapes = new Map();
    let selected = [];
    const reads = [];
    const layer = {
        viewer: {
            scalebar: {
                micronsPerPixel: () => mpp,
                lengthMetric: () => (mpp ? "µm" : "px"),
                imageAreaToGivenUnits: px2 => `${px2} px²`,
                imageLengthToGivenUnits: px => `${px} px`,
            },
            viewport: { getBounds: () => ({ x: 0, y: 0, width: 60, height: 60 }) },
            world: { getItemAt: () => ({ viewportToImageCoordinates: (x, y) => ({ x, y }) }) },
        },
        add(id, ring, presetId = "p") { shapes.set(id, { ring, presetId }); return id; },
        setRing(id, ring) { shapes.get(id).ring = ring; },
        select(ids) { selected = ids; },
        rowOf: id => (shapes.has(id) ? { id, presetId: shapes.get(id).presetId } : null),
        ringsOf: id => (shapes.has(id) ? [shapes.get(id).ring] : null),
        bbox(id) {
            const r = shapes.get(id)?.ring;
            if (!r) return null;
            const xs = r.filter((_, i) => i % 2 === 0), ys = r.filter((_, i) => i % 2 === 1);
            return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
        },
        metrics(id) {
            const r = shapes.get(id)?.ring;
            if (!r) return null;
            if (r.length < 6) return { lengthPx: Math.hypot(r[2] - r[0], r[3] - r[1]) };
            let a = 0;
            for (let i = 0, n = r.length / 2, j = n - 1; i < n; j = i++) a += r[j * 2] * r[i * 2 + 1] - r[i * 2] * r[j * 2 + 1];
            return { areaPx: Math.abs(a / 2), perimeterPx: 4 * Math.sqrt(Math.abs(a / 2)) };
        },
        selectedIds: () => selected,
        find({ presetId, bounds, limit = Infinity } = {}) {
            let ids = Array.from(shapes.keys()).filter(id => !presetId || shapes.get(id).presetId === presetId);
            if (bounds) ids = ids.filter(id => { const b = layer.bbox(id); return !(b.maxX < bounds.minX || b.minX > bounds.maxX || b.maxY < bounds.minY || b.minY > bounds.maxY); });
            return { ids: ids.slice(0, limit), total: ids.length };
        },
        async readRegion(options) {
            reads.push(options);
            if (layer.fail) throw new Error("renderer lost");
            const { region, size } = options;
            const w = size.width, h = size.height;
            const data = new Uint8ClampedArray(w * h * 4);
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                const ix = region.x + (x + 0.5) * region.width / w, iy = region.y + (y + 0.5) * region.height / h;
                const v = ix < 50 ? 200 : 20;
                data.set([v, v, v, iy < 0 ? 0 : 255], (y * w + x) * 4);
            }
            return { width: w, height: h, data, isComplete: layer.incomplete !== true, stalled: false, scale: w / region.width };
        },
    };
    return { layer, reads };
}

test("geometry is exact and in slide units; an open shape has a length and no area", () => {
    const { layer } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    const a = layer.add(1, square(0, 0, 100)), line = layer.add(2, [0, 0, 30, 40]);
    const g = engine.geometric(layer, a);
    expect(g).toMatchObject({ areaPx: 10000, isClosed: true, areaLabel: "10000 px²", lengthLabel: "400 px" });
    // 0.5 µm per pixel: 10000 px² are 2500 µm².
    expect(g.areaUm2).toBe(2500);
    expect(g.lengthUm).toBe(200);
    const l = engine.geometric(layer, line);
    expect(l).toMatchObject({ isClosed: false, areaLabel: null, lengthLabel: "50 px" });
    expect(m.micronsPerPixel(makeLayer({ mpp: 0 }).layer.viewer)).toBeUndefined();
});

test("sampling: the pixels inside the shape, at the asked resolution, give mean, % positive and objects", async () => {
    const { layer, reads } = makeLayer();
    let updates = 0;
    const engine = new m.MeasurementEngine({ rasterize, onUpdated: () => updates++ });
    // Half bright, half dark.
    const id = layer.add(1, square(0, 0, 100));
    expect(engine.cached(layer, id)).toBeNull();
    const res = await engine.computeFor(layer, id, { source: "background-raw", channel: "V", targetMpp: 1, includeComponents: true });
    expect(res.reason).toBeNull();
    // 0.5 µm/px sampled at 1 µm/px: half the resolution, the raw slide.
    expect(reads[0]).toMatchObject({ region: { x: 0, y: 0, width: 100, height: 100 }, size: { width: 50, height: 50 }, layers: "background" });
    const s = engine.cached(layer, id, { source: "background-raw", channel: "V" });
    expect(s.pixelCount).toBe(2500);
    expect(s.mean).toBe(110);
    expect(s.percentPositive).toBe(0.5);
    expect(s.thresholdAuto).toBe(true);
    // The bright half is one object; density per mm² of the sampled region (2500 µm²).
    expect(s.components.count).toBe(1);
    expect(s.components.regionMm2).toBeCloseTo(0.0025, 9);
    expect(s.components.densityPerMm2).toBeCloseTo(400, 6);
    expect(updates).toBe(1);
    // Another source/channel is another slot.
    expect(engine.cached(layer, id, { source: "rendered", channel: "V" })).toBeNull();
});

test("a fixed threshold is used as given, and a changed shape drops what was cached", async () => {
    const { layer } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    const id = layer.add(1, square(0, 0, 100));
    await engine.computeFor(layer, id, { threshold: 10 });
    expect(engine.cached(layer, id)).toMatchObject({ threshold: 10, thresholdAuto: false, percentPositive: 1 });
    layer.setRing(id, square(0, 0, 40));
    expect(engine.cached(layer, id)).toBeNull();
});

test("sampling says why nothing was measured instead of reporting zeros", async () => {
    const { layer } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    const tiny = layer.add(1, square(0, 0, 8)), line = layer.add(2, [0, 0, 0, 40]), offSlide = layer.add(3, square(0, -200, 100));
    const ok = layer.add(4, square(0, 0, 100));
    expect((await engine.computeFor(layer, tiny)).reason).toBe("too-small");
    expect((await engine.computeFor(layer, line)).reason).toBe("empty-bbox");
    expect((await engine.computeFor(layer, offSlide)).reason).toBe("no-coverage");
    expect((await engine.computeFor(layer, 99)).reason).toBe("unsupported-shape");
    layer.incomplete = true;
    expect((await engine.computeFor(layer, ok)).reason).toBe("not-fully-loaded");
    layer.incomplete = false;
    layer.fail = true;
    expect((await engine.computeFor(layer, ok)).reason).toBe("render-failed");
    expect(engine.cached(layer, ok)).toBeNull();
    const aborted = new AbortController();
    aborted.abort();
    layer.fail = false;
    expect((await engine.computeFor(layer, ok, { signal: aborted.signal })).reason).toBe("aborted");
});

test("scopes: the selection, what is in view, a class, everything", () => {
    const { layer } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    layer.add(1, square(0, 0), "tumor"); layer.add(2, square(40, 40), "stroma"); layer.add(3, square(500, 500), "tumor");
    layer.select([2]);
    expect(engine.collect(layer, { kind: "selection" }).ids).toEqual([2]);
    expect(engine.collect(layer, { kind: "visible" }).ids).toEqual([1, 2]);
    expect(engine.collect(layer, { kind: "preset", presetId: "tumor" }).ids).toEqual([1, 3]);
    expect(engine.collect(layer, { kind: "all" }, 2)).toEqual({ ids: [1, 2], total: 3 });
    expect(engine.collect(layer, { kind: "list", ids: [3, 99] }).ids).toEqual([3]);
});

test("a batch run reports progress, counts what it skipped, and refuses a scope that is too large", async () => {
    const { layer, reads } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    layer.add(1, square(0, 0, 100)); layer.add(2, square(0, 0, 8)); layer.add(3, square(0, -200, 100));
    const progress = [];
    const res = await engine.run(layer, { scope: { kind: "all" }, onProgress: (done, total) => progress.push(`${done}/${total}`) });
    expect(res).toMatchObject({ done: 3, total: 3, aborted: false, tooMany: false });
    expect(Object.fromEntries(res.skipped)).toEqual({ "too-small": 1, "no-coverage": 1 });
    expect(progress).toEqual(["1/3", "2/3", "3/3"]);
    expect(engine.running).toBe(false);

    for (let i = 10; i < 10 + m.RUN_LIMIT; i++) layer.add(i, square(0, 0, 100));
    const before = reads.length;
    const big = await engine.run(layer, { scope: { kind: "all" } });
    expect(big.tooMany).toBe(true);
    expect(big.done).toBe(0);
    // Refused before a single off-screen render was asked for.
    expect(reads.length).toBe(before);
});

// ------------------------------------------------------------------ how it reads

test("rows of one annotation: geometry always, pixel statistics once sampled", async () => {
    const { layer } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    const id = layer.add(1, square(0, 0, 100));
    const t = (key, o) => (o ? `${key}${JSON.stringify(o)}` : key);
    let rows = m.statRows(engine, layer, id, engine.lastConfig, t);
    expect(rows.map(r => [r.key, r.value, r.computed])).toEqual([
        ["area", "10000 px²", true], ["length", "400 px", true],
        ["mean", "—", false], ["percentPositive", "—", false], ["components", "—", false], ["density", "—", false],
    ]);
    expect(rows[1].label).toBe("measure.metrics.perimeter");
    expect(m.samplingSummary(engine, layer, id, engine.lastConfig, t)).toBe("");
    await engine.computeFor(layer, id, { includeComponents: true });
    rows = m.statRows(engine, layer, id, engine.lastConfig, t);
    expect(rows.find(r => r.key === "mean")).toMatchObject({ value: "110.0", computed: true });
    expect(rows.find(r => r.key === "percentPositive").value).toBe("50.0 %");
    expect(rows.find(r => r.key === "components").value).toBe("1");
    expect(m.samplingSummary(engine, layer, id, engine.lastConfig, t)).toContain("measure.sampledWithAuto");
    expect(m.reasonText(t, "no-coverage", 3)).toBe('measure.reason.noCoverage{"count":3}');
});

test("the table as CSV quotes every cell and defuses cells a spreadsheet would run", async () => {
    const { layer } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    const id = layer.add(1, square(0, 0, 100));
    const row = m.tableRow(engine, layer, id, engine.lastConfig, '=HYPERLINK("http://x")');
    expect(row).toMatchObject({ id, area: "10000 px²", mean: "—", components: "—" });
    const csv = m.rowsToCsv([row, { ...row, label: 'Tumor "A", grade 2' }], key => key);
    const lines = csv.split("\n");
    expect(lines[0]).toBe('"measure.col.label","measure.col.area","measure.col.mean","measure.col.percentPositive","measure.col.components","measure.col.density"');
    expect(lines[1].startsWith('"\'=HYPERLINK(""http://x"")"')).toBe(true);
    expect(lines[2].startsWith('"Tumor ""A"", grade 2"')).toBe(true);
    expect(m.pct(0.1234)).toBe("12.3 %");
    expect(m.num(undefined)).toBe("—");
});

// ------------------------------------------------------------------ what a review found wrong

test("outlines that cross or touch are at distance 0; one inside another keeps its margin", () => {
    // (0,0)-(10,10) against (5,5)-(15,15): no vertex of either is nearer than 5 px
    // to an edge of the other, which is what vertex-to-edge alone reported.
    expect(m.geometry.ringDistance(square(0, 0), square(5, 5))).toBe(0);
    expect(m.geometry.ringDistance(square(0, 0), square(10, 0))).toBe(0);
    expect(m.geometry.ringDistance(square(40, 30), square(0, 0, 100))).toBe(30);
    expect(m.geometry.segmentsIntersect(0, 0, 10, 0, 5, 0, 15, 0)).toBe(true);
    expect(m.geometry.segmentsIntersect(0, 0, 10, 0, 11, 0, 15, 0)).toBe(false);
});

test("an open path has no closing edge to measure against", () => {
    // L-shaped path; closed it would gain a diagonal ~14 px from the dot.
    const path = outline(1, [0, 0, 100, 0, 100, 100], "p", NaN), dot = outline(2, square(40, 60, 2));
    expect(m.geometry.nearestDistance([dot], [path]).distancePx).toBe(58);
    expect(m.geometry.nearestDistance([dot], [{ ...path, areaPx: 5000 }]).distancePx).toBeLessThan(15);
});

test("the region is read with a real alpha channel, and partial coverage is reported", async () => {
    const { layer, reads } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    // Half of it above y = 0, where the stand-in slide holds nothing.
    const id = layer.add(1, square(0, -50, 100));
    const res = await engine.computeFor(layer, id, { targetMpp: 0.5 });
    expect(reads[0].transparent).toBe(true);
    expect(res.stats.coverage).toBeCloseTo(0.5, 6);
    expect(res.stats.pixelCount).toBe(5000);
});

test("cached numbers answer only for the settings they were measured with", async () => {
    const { layer } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    const id = layer.add(1, square(0, 0, 100));
    await engine.computeFor(layer, id, { threshold: 10, includeComponents: true });
    expect(engine.cached(layer, id)).not.toBeNull();
    expect(engine.cached(layer, id, { ...engine.lastConfig, threshold: 100 })).toBeNull();
    expect(engine.cached(layer, id, { ...engine.lastConfig, threshold: "auto" })).toBeNull();
    // Source and channel alone: whatever was measured last under them.
    expect(engine.cached(layer, id, { source: "rendered", channel: "V" })).not.toBeNull();
    // A later run without objects does not keep the earlier run's objects.
    await engine.computeFor(layer, id, { threshold: 10 });
    expect(engine.cached(layer, id).components).toBeUndefined();
});

test("a one-off configuration is not remembered, a bad channel is not accepted, a path is not filled", async () => {
    const { layer, reads } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    const id = layer.add(1, square(0, 0, 100));
    const before = { ...engine.lastConfig };
    const res = await engine.computeFor(layer, id, { channel: "R", threshold: 7, targetMpp: 2, persistConfig: false });
    expect(res.stats).toMatchObject({ channel: "R", threshold: 7 });
    expect(engine.lastConfig).toEqual(before);
    // "RGB" is a substring of "VLRGBA".
    expect(engine.mergeConfig({ channel: "RGB" }, false).channel).toBe("V");

    // An open path with three points: rasterizing would close and fill it.
    const metrics = layer.metrics;
    layer.metrics = pid => (pid === 2 ? { lengthPx: 200 } : metrics(pid));
    layer.add(2, [0, 0, 100, 0, 100, 100]);
    const n = reads.length;
    expect((await engine.computeFor(layer, 2)).reason).toBe("unsupported-shape");
    expect(reads.length).toBe(n);
});

test("what is in view under a rotated viewport is bounded by the view's corners", () => {
    const { layer } = makeLayer();
    const engine = new m.MeasurementEngine({ rasterize });
    layer.add(1, square(0, 0)); layer.add(2, square(80, 20));
    // A view turned 45° about (30, 30): x/y/width/height say (0,0)-(60,60), the corners reach x = 72.
    const r = 30 * Math.SQRT2;
    layer.viewer.viewport.getBounds = () => ({
        x: 0, y: 0, width: 60, height: 60,
        getTopLeft: () => ({ x: 30, y: 30 - r }), getTopRight: () => ({ x: 30 + r, y: 30 }),
        getBottomRight: () => ({ x: 30, y: 30 + r }), getBottomLeft: () => ({ x: 30 - r, y: 30 }),
    });
    layer.select([]);
    expect(engine.collect(layer, { kind: "visible" }).ids).toEqual([1]);
    layer.add(3, square(65, 25, 5));
    expect(engine.collect(layer, { kind: "visible" }).ids).toEqual([1, 3]);
});
