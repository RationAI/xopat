/**
 * Regions of interest: which annotations are ROIs (own flag or class role),
 * what counts inside one (centroid), how much area (clipped), and the
 * "draw only inside ROIs" guard. Driven headless (no WebGL context).
 */
import { test, expect, stubDocument } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("roi");
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
});
const m = await buildFrom("roi-entry", `
    export {GLAnnotationLayer, ROI_STYLE} from "./layer";
    export {PresetRegistry} from "./presets";
    export {LabelProviders} from "./labels";
    export {PillSlots} from "./pill";
    export {ToolRegistry} from "./tool-registry";
    export {BUILTIN_TOOLS} from "./tools";
    export {StyleRegistry} from "./styles";
    export {GuardRegistry} from "./guards";
    export {encodeNative, decodeNative} from "./formats/native";
    export {encodeGeoJSON, decodeGeoJSON} from "./formats/geojson";
    export {roiConstraintGuard, ROI_GUARD_OWNER} from "./roi";
    export {clipRings, normalizePaths} from "./clip";
    export {areaEvenOdd, ringCentroid} from "./geometry";
`);
test.afterAll(cleanup);

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, POINT: 5, MULTIPOLYGON: 10 };
const rect = (x, y, w = 10, h = 10, extra = {}) => ({ type: S.RECT, rings: [], params: { x, y, w, h, angle: 0 }, ...extra });
const point = (x, y, extra = {}) => ({ type: S.POINT, rings: [], params: { x, y }, ...extra });
const poly = (pts, extra = {}) => ({ type: S.POLYGON, rings: [pts], ...extra });

function makeLayer({ ppm } = {}) {
    const doc = stubDocument({ width: 800, height: 600 });
    const viewer = {
        canvas: doc.createElement("div"),
        addHandler() {}, removeHandler() {},
        world: { getItemAt: () => null },
        scalebar: ppm ? { pixelsPerMeter: ppm } : undefined,
    };
    const events = [], notices = [];
    const presets = new m.PresetRegistry();
    const cell = presets.create("#ff0000", "Cell");
    const roiClass = presets.create("#0000ff", "Region");
    const tools = new m.ToolRegistry();
    for (const desc of m.BUILTIN_TOOLS) tools.register(desc, true);
    const styles = new m.StyleRegistry();
    styles.define(m.ROI_STYLE, { fillOpacity: 0, dash: [10, 6] });
    const host = {
        presets, tools, styles,
        guards: new m.GuardRegistry(),
        settings: { fillOpacity: 0.25, strokeOpacity: 1, strokePx: 1.5, dotPx: 1.6, pointPx: 5, dashPx: 8, lodPx: 3,
            buildBudgetMs: 10, gpuBudgetBytes: 1 << 20, brushPx: 20, textPx: 16, hitTolerancePx: 5, snapEnabled: false, snapPx: 10,
            labelMaxCount: 300, labelMinPx: 24, showLabels: true, commentsEnabled: true },
        chunkCapacity: 2048,
        labelProviders: new m.LabelProviders(),
        pillSlots: new m.PillSlots(),
        emit: (name, payload) => events.push({ name, ...payload }),
        notify: (_viewer, text) => notices.push(text),
        activePresetId: () => cell.presetID,
        editingEnabled: true,
        interactive: true,
        t: key => key,
        onLayerChanged() {},
        markDirty() {},
        log() {},
    };
    const layer = new m.GLAnnotationLayer(host, viewer);
    const constrain = () => host.guards.register(m.ROI_GUARD_OWNER, m.roiConstraintGuard(() => "outside"));
    return { layer, host, events, notices, presets, cell, roiClass, constrain };
}

test("an annotation is an ROI by its own flag or by its class; ROIs get the ROI style", () => {
    const { layer, presets, cell, roiClass, events } = makeLayer();
    const [flagged, plain, byClass] = layer.add([
        rect(0, 0, 100, 100, { roi: true, presetId: cell.presetID }),
        rect(200, 0, 10, 10, { presetId: cell.presetID }),
        rect(300, 0, 50, 50, { presetId: roiClass.presetID }),
    ]);
    expect(layer.rois()).toEqual([flagged]);
    expect(layer.isRoi(plain)).toBe(false);
    expect(layer.styleOf(flagged)).toBe(m.ROI_STYLE);

    presets.setRoi(roiClass.presetID, true);
    expect(layer.rois().sort()).toEqual([flagged, byClass].sort());
    expect(layer.isRoiByClass(byClass)).toBe(true);
    expect(layer.isRoiByClass(flagged)).toBe(false);
    expect(events.some(e => e.name === "roi-changed" && e.added.includes(byClass))).toBe(true);

    // The record's own flag cannot take back the class role.
    layer.setRoi([byClass], false);
    expect(layer.isRoi(byClass)).toBe(true);

    presets.setRoi(roiClass.presetID, false);
    expect(layer.rois()).toEqual([flagged]);
    expect(layer.styleOf(byClass)).toBeNull();
});

test("setRoi is one undoable edit, and the flag round-trips through native and GeoJSON", () => {
    const { layer } = makeLayer();
    const [a, b] = layer.add([rect(0, 0, 10, 10), rect(20, 0, 10, 10)]);
    expect(layer.setRoi([a, b], true).sort()).toEqual([a, b].sort());
    expect(layer.get(a).roi).toBe(true);
    // Already marked: nothing to change.
    expect(layer.setRoi([a], true)).toEqual([]);
    expect(layer.setRoi([b], false)).toEqual([b]);
    expect(layer.get(b).roi).toBeUndefined();

    const native = m.encodeNative(layer.exportModel());
    const back = m.decodeNative(JSON.parse(JSON.stringify(native)));
    expect(back.objects.filter(o => o.roi).length).toBe(1);
    const geo = m.decodeGeoJSON(m.encodeGeoJSON(layer.exportModel()));
    expect(geo.objects.filter(o => o.roi).length).toBe(1);
});

test("members are counted by centroid, holes and planes respected, ROIs never counted", () => {
    const { layer, cell } = makeLayer();
    // A 100×100 ROI with a 20×20 hole in its middle.
    const [roi] = layer.add([{ type: S.MULTIPOLYGON, presetId: cell.presetID, roi: true,
        rings: [[0, 0, 100, 0, 100, 100, 0, 100], [40, 40, 60, 40, 60, 60, 40, 60]] }]);
    const [inside, border, outside, inHole, nested, offPlane] = layer.add([
        point(10, 10),
        // Crosses the border (95..103), centroid at x=99: inside.
        rect(95, 10, 8, 10),
        point(150, 150),
        point(50, 50),
        rect(70, 70, 10, 10, { roi: true }),
        point(20, 80, { zRange: [3, 3] }),
    ]);
    layer.setZRange([roi], [0, 0]);
    const members = Array.from(layer.inRoi(roi)).sort();
    expect(members).toEqual([inside, border].sort());
    expect(members).not.toContain(outside);
    expect(members).not.toContain(inHole);
    expect(members).not.toContain(nested);
    expect(members).not.toContain(offPlane);
    expect(layer.roiOf(inside)).toEqual([roi]);
    expect(layer.roiOf(outside)).toEqual([]);
});

test("statistics: per-class counts, clipped area, calibrated density", () => {
    const { layer, presets, cell } = makeLayer({ ppm: 4e6 }); // 0.25 µm per pixel
    const other = presets.create("#00ff00", "Other");
    const [roi] = layer.add([rect(0, 0, 100, 100, { roi: true, presetId: cell.presetID })]);
    layer.add([
        rect(10, 10, 10, 10, { presetId: cell.presetID }),
        rect(30, 10, 10, 10, { presetId: cell.presetID }),
        rect(90, 50, 8, 10, { presetId: other.presetID }),
        // Centroid inside (x=98), but 2 of its 8 px width stick out: 6×10 = 60 px² inside.
        rect(94, 70, 8, 10, { presetId: other.presetID }),
        point(5, 95, { presetId: other.presetID }),
    ]);
    const [s] = layer.roiStats(roi);
    expect(s.roiId).toBe(roi);
    expect(s.areaPx).toBeCloseTo(10000, 3);
    expect(s.total).toBe(5);
    const byId = Object.fromEntries(s.byPreset.map(l => [l.presetId, l]));
    expect(byId[cell.presetID]).toMatchObject({ count: 2 });
    expect(byId[cell.presetID].areaPx).toBeCloseTo(200, 3);
    expect(byId[other.presetID].count).toBe(3);
    // 80 (wholly inside) + 60 (clipped) + 0 (point)
    expect(byId[other.presetID].areaPx).toBeCloseTo(80 + 60, 1);
    // 100 px = 25 µm: 625 µm² = 0.000625 mm²
    expect(s.areaUm2).toBeCloseTo(625, 3);
    expect(s.densityPerMm2).toBeCloseTo(5 / 0.000625, 0);
    expect(byId[cell.presetID].fraction).toBeCloseTo(0.02, 5);
});

test("roiSummary answers from cache and refreshes after an edit", async () => {
    const { layer, events } = makeLayer();
    const [roi] = layer.add([rect(0, 0, 100, 100, { roi: true })]);
    expect(layer.roiSummary(roi).total).toBe(0);
    layer.add([point(10, 10)]);
    // Stale at once (no recomputation in a render path)…
    expect(layer.roiSummary(roi).total).toBe(0);
    await new Promise(r => setTimeout(r, 300));
    expect(events.some(e => e.name === "roi-stats")).toBe(true);
    expect(layer.roiSummary(roi).total).toBe(1);
});

test("constraint: area shapes are clipped to ROIs, other kinds must lie inside", () => {
    const { layer, notices, constrain } = makeLayer();
    // Without ROIs nothing is constrained.
    constrain();
    const [free] = layer.add([rect(500, 500, 10, 10)]);
    expect(free).toBeGreaterThan(0);

    const [roi] = layer.add([rect(0, 0, 100, 100, { roi: true })]);
    // Wholly inside: unchanged, still a rectangle.
    const [inner] = layer.add([rect(10, 10, 10, 10)]);
    expect(layer.get(inner).type).toBe(S.RECT);
    // Crossing the border: cut to the ROI, becomes a polygon.
    const [cut] = layer.add([rect(80, 80, 40, 40)]);
    const rec = layer.get(cut);
    expect(rec.type).toBe(S.POLYGON);
    expect(m.areaEvenOdd(rec.rings)).toBeCloseTo(400, 0);
    // Wholly outside: refused.
    expect(layer.add([rect(200, 200, 10, 10)])).toEqual([]);
    // Points and lines are not cut.
    expect(layer.add([point(50, 50)]).length).toBe(1);
    expect(layer.add([point(150, 50)])).toEqual([]);
    expect(layer.add([{ type: S.POLYLINE, rings: [[10, 10, 50, 50, 150, 50]] }])).toEqual([]);
    // An ROI itself is never constrained.
    expect(layer.add([rect(300, 300, 10, 10, { roi: true })]).length).toBe(1);
    // A change that does not touch the shape is let through, even outside every ROI.
    expect(layer.update(free, { label: "kept" })).toBe(true);
    // A user gesture is told why.
    layer.create(rect(400, 400, 10, 10));
    expect(notices).toContain("outside");
    void roi;
});

test("clip helpers: a ring cut by a region, centroid of a ring", () => {
    const region = m.normalizePaths([[0, 0, 10, 0, 10, 10, 0, 10]]);
    const cut = m.clipRings([[5, 5, 15, 5, 15, 15, 5, 15]], region);
    expect(cut.length).toBe(1);
    expect(m.areaEvenOdd(cut)).toBeCloseTo(25, 3);
    expect(m.clipRings([[20, 20, 30, 20, 30, 30]], region)).toEqual([]);
    expect(m.ringCentroid([0, 0, 4, 0, 4, 2, 0, 2])).toEqual({ x: 2, y: 1 });
});
