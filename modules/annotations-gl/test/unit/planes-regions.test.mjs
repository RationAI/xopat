/**
 * Focal planes (z-stack) and split slides (core virtual regions).
 *
 * Planes: an annotation carries a `[first, last]` plane range, absent = every
 * plane; data without one (every file written before) shows on all planes.
 * Regions: annotations stay in the parent slide's global pixels; a region is a
 * view whose matrix translates by its crop origin, and side-by-side viewers
 * share one bundle that is merged on export and split by centre on import.
 */
import { test, expect, stubDocument } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("planes-regions");
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
});
const { AnnotationStore, Z_ALL } = await build("store");
const native = await build("formats/native");
const geo = await build("formats/geojson");
const qupath = await build("formats/qupath");
const { compileFilters, normalizeFilters } = await build("filters");
const { SplitDemux, mergeModels } = await build("split-io");
const { GLAnnotationLayer } = await build("layer");
const { PresetRegistry } = await build("presets");
const { LabelProviders } = await build("labels");
const { PillSlots } = await build("pill");
const { ToolRegistry } = await build("tool-registry");
const { BUILTIN_TOOLS } = await build("tools");
const { StyleRegistry } = await build("styles");
const { GuardRegistry } = await build("guards");
test.afterAll(cleanup);

const POLY = 1, RECT = 3;
const square = (x, y, s = 10) => ({ type: POLY, rings: [[x, y, x + s, y, x + s, y + s, x, y + s]] });
const model = objects => ({ objects, presets: [{ presetID: "p", color: "#ff0000", factoryID: "polygon", meta: {} }], layers: [] });

// ------------------------------------------------------------ store + formats

test("store: every slot starts on all planes, also slots added after the columns grew", () => {
    const st = new AnnotationStore(2);
    const slots = [];
    for (let i = 0; i < 1500; i++) slots.push(st.add(square(i, 0), 0, 0, 0));
    expect(slots.every(s => st.zRange(s) === null)).toBe(true);
    st.setZ(slots[3], [2, 4]);
    expect(st.zRange(slots[3])).toEqual([2, 4]);
    expect(st.zMin[slots[1499]]).toBe(Z_ALL);
    st.setZ(slots[3], null);
    expect(st.zRange(slots[3])).toBeNull();
});

test("native: a plane range round-trips; files without one, or with a bad one, mean every plane", () => {
    const back = native.decodeNative(native.encodeNative(model([
        { ...square(0, 0), presetId: "p", zRange: [1, 3] },
        { ...square(20, 0), presetId: "p" },
    ]), "test"));
    expect(back.objects[0].zRange).toEqual([1, 3]);
    expect(back.objects[1].zRange).toBeUndefined();
    const bad = native.decodeNative({ objects: [
        { type: "rect", factoryID: "rect", left: 0, top: 0, width: 5, height: 5, zRange: [3, 1] },
        { type: "rect", factoryID: "rect", left: 0, top: 0, width: 5, height: 5, zRange: [-1, 2] },
        { type: "rect", factoryID: "rect", left: 0, top: 0, width: 5, height: 5, zRange: ["1", 2] },
    ] });
    expect(bad.objects.map(o => o.zRange)).toEqual([undefined, undefined, undefined]);
    // A plane range is a field of the engine, never an opaque carried property.
    expect(back.objects[0].carry?.zRange).toBeUndefined();
});

test("GeoJSON keeps the range; QuPath maps a single plane both ways", () => {
    const g = geo.decodeGeoJSON(geo.encodeGeoJSON(model([{ ...square(0, 0), presetId: "p", zRange: [2, 2] }])));
    expect(g.objects[0].zRange).toEqual([2, 2]);
    const q = JSON.parse(qupath.encodeQuPath(model([{ ...square(0, 0), presetId: "p", zRange: [4, 6] }])));
    expect(q.features[0].geometry.plane).toEqual({ c: -1, z: 4, t: 0 });
    const back = qupath.decodeQuPath(q);
    expect(back.objects[0].zRange).toEqual([4, 4]);
});

test("plane filter: a range passes when it holds any listed plane; an all-planes annotation always passes", () => {
    const f = compileFilters(normalizeFilters([{ id: "z", type: "plane", values: [3] }]));
    const subject = zRange => ({ presetId: "", kind: "polygon", id: 1, bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, zRange });
    expect(f.passes(subject([1, 2]))).toBe(false);
    expect(f.passes(subject([2, 5]))).toBe(true);
    expect(f.passes(subject(undefined))).toBe(true);
});

// Region math (matrices, flip, attribution, hit) is the core's: test/suites/unit/region-frames.test.mjs.

// ------------------------------------------------------------ side-by-side IO

test("split IO: each region claims what is centred in it once; the rest is kept for export", () => {
    const demux = new SplitDemux();
    demux.stash("slide", model([square(10, 10), square(500, 10), square(900, 900)]), "native");
    const left = demux.claim("slide", "a", { minX: 0, minY: 0, maxX: 300, maxY: 300 });
    expect(left.model.objects).toHaveLength(1);
    expect(left.format).toBe("native");
    expect(demux.claim("slide", "a", { minX: 0, minY: 0, maxX: 300, maxY: 300 })).toBeNull();
    const right = demux.claim("slide", "b", { minX: 400, minY: 0, maxX: 700, maxY: 300 });
    expect(right.model.objects[0].rings[0][0]).toBe(500);
    expect(demux.leftovers("slide")).toHaveLength(1);
    const merged = mergeModels([left.model, right.model], demux.leftovers("slide"));
    expect(merged.objects).toHaveLength(3);
    expect(merged.presets).toHaveLength(1);
});

// ------------------------------------------------------------ layer: planes

function makeLayer(range) {
    const doc = stubDocument({ width: 800, height: 600 });
    const handlers = new Map();
    const viewer = {
        canvas: doc.createElement("div"),
        addHandler(name, fn) { handlers.set(name, fn); }, removeHandler() {},
        world: { getItemAt: () => null },
        __depthController: { getRange: () => range },
    };
    const presets = new PresetRegistry();
    const a = presets.create("#ff0000", "Tumor");
    const tools = new ToolRegistry();
    for (const desc of BUILTIN_TOOLS) tools.register(desc, true);
    const host = {
        presets,
        settings: { fillOpacity: 0.25, strokeOpacity: 1, strokePx: 1.5, dotPx: 1.6, pointPx: 5, dashPx: 8, lodPx: 3,
            buildBudgetMs: 10, gpuBudgetBytes: 1 << 20, brushPx: 20, textPx: 16, hitTolerancePx: 5,
            labelMaxCount: 300, labelMinPx: 24, showLabels: true, commentsEnabled: true },
        chunkCapacity: 2048,
        labelProviders: new LabelProviders(), pillSlots: new PillSlots(), tools,
        styles: new StyleRegistry(), guards: new GuardRegistry(),
        emit() {}, activePresetId: () => a.presetID,
        editingEnabled: true, interactive: true, t: key => key,
        onLayerChanged() {}, markDirty() {}, log() {},
    };
    const layer = new GLAnnotationLayer(host, viewer);
    return { layer, fire: (name, e = {}) => handlers.get(name)?.(e) };
}

test("drawn on a plane, an annotation is on that plane: hidden and unpickable on another, back with `null`", async () => {
    const range = { count: 5, index: 2 };
    const { layer, fire } = makeLayer(range);
    fire("open");
    const id = layer.create({ type: RECT, rings: [], params: { x: 0, y: 0, w: 50, h: 50, angle: 0 } }, false);
    await layer.whenSettled();
    expect(layer.get(id).zRange).toEqual([2, 2]);
    expect(layer.hitAll(25, 25).length).toBe(1);

    range.index = 3;
    fire("z-depth-changed", { index: 3, count: 5 });
    expect(layer.currentPlane()).toBe(3);
    expect(layer.hitAll(25, 25)).toEqual([]);

    expect(layer.setZRange([id], null)).toBe(true);
    await layer.whenSettled();
    expect(layer.get(id).zRange).toBeUndefined();
    expect(layer.hitAll(25, 25).length).toBe(1);

    // Clamped to the stack; an inverted range is refused.
    expect(layer.setZRange([id], [1, 9])).toBe(true);
    await layer.whenSettled();
    expect(layer.get(id).zRange).toEqual([1, 4]);
    expect(layer.setZRange([id], [3, 1])).toBe(false);
});

test("without a z-stack nothing is pinned and everything is pickable", async () => {
    const { layer } = makeLayer(null);
    const id = layer.create({ type: RECT, rings: [], params: { x: 0, y: 0, w: 50, h: 50, angle: 0 } }, false);
    await layer.whenSettled();
    expect(layer.get(id).zRange).toBeUndefined();
    const [other] = layer.add([{ type: RECT, presetId: "", rings: [], params: { x: 100, y: 0, w: 50, h: 50, angle: 0 }, zRange: [7, 7] }]);
    await layer.whenSettled();
    expect(layer.get(other).zRange).toEqual([7, 7]);
    expect(layer.hitAll(125, 25).length).toBe(1);
});
