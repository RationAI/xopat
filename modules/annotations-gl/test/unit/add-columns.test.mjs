/**
 * `layer.addColumns`: typed-array ingest for bulk reference data (DICOM
 * Microscopy Bulk Simple Annotations — ~500k nucleus polygons per slide). It
 * must write the same store blocks `add` writes, behave like `load` (not an
 * edit), and — the part that matters for a DICOM archive — stay out of every
 * export, or the next save would stow the archive's nuclei back as the user's.
 * Driven headless (no WebGL context).
 */
import { test, expect, stubDocument } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("add-columns");
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
const stack = [];
globalThis.APPLICATION_CONTEXT = {
    history: {
        isRecordingEnabled: true,
        push(forward, backward) { forward(); stack.push({ forward, backward }); return Promise.resolve(); },
    },
};
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
    cleanup();
    delete globalThis.APPLICATION_CONTEXT;
});

const m = await buildFrom("cols-entry", `
    export {GLAnnotationLayer} from "./layer";
    export {AnnotationStore} from "./store";
    export {PresetRegistry} from "./presets";
    export {LabelProviders} from "./labels";
    export {PillSlots} from "./pill";
    export {ToolRegistry} from "./tool-registry";
    export {BUILTIN_TOOLS} from "./tools";
    export {StyleRegistry} from "./styles";
    export {GuardRegistry} from "./guards";
    export {Flag} from "./types";
`);

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, POINT: 5 };

function makeLayer() {
    const doc = stubDocument({ width: 800, height: 600 });
    const viewer = { canvas: doc.createElement("div"), addHandler() {}, removeHandler() {}, world: { getItemAt: () => null } };
    const events = [], state = { dirty: 0 };
    const presets = new m.PresetRegistry();
    const a = presets.create("#ff0000", "Tumor");
    const tools = new m.ToolRegistry();
    for (const desc of m.BUILTIN_TOOLS) tools.register(desc, true);
    let layer;
    const host = {
        presets, tools,
        styles: new m.StyleRegistry(),
        guards: new m.GuardRegistry(),
        settings: { fillOpacity: 0.25, strokeOpacity: 1, strokePx: 1.5, dotPx: 1.6, pointPx: 5, dashPx: 8, lodPx: 3,
            buildBudgetMs: 10, gpuBudgetBytes: 1 << 20, brushPx: 20, textPx: 16, hitTolerancePx: 5, snapEnabled: false, snapPx: 10,
            labelMaxCount: 300, labelMinPx: 24, showLabels: true, commentsEnabled: true },
        chunkCapacity: 2048,
        labelProviders: new m.LabelProviders(),
        pillSlots: new m.PillSlots(),
        emit: (name, payload) => events.push({ name, ...payload }),
        notify() {},
        requestTool: id => layer.setTool(id),
        activePresetId: () => a.presetID,
        editingEnabled: true,
        interactive: true,
        t: key => key,
        onLayerChanged() {},
        markDirty() { state.dirty++; },
        log() {},
    };
    layer = new m.GLAnnotationLayer(host, viewer);
    return { layer, events, state, presets, a };
}
const settle = () => new Promise(r => setTimeout(r, 5));

// Two triangles and a square, one flat array; offsets in vertices.
const coords = new Float32Array([0, 0, 10, 0, 0, 10, 100, 100, 110, 100, 100, 110, 50, 50, 60, 50, 60, 60, 50, 60]);
const offsets = new Uint32Array([0, 3, 6]);

test("store.addColumns writes the blocks ringView reads, with bboxes", () => {
    const st = new m.AnnotationStore(4);
    const slots = st.addColumns(S.POLYGON, new Float64Array(coords), offsets, 1, 0, 0, 0, 3);
    expect(slots).toEqual([0, 1, 2]);
    expect(st.live).toBe(3);
    expect(st.ringCount(2)).toBe(1);
    expect(Array.from(st.ringView(1, 0))).toEqual([100, 100, 110, 100, 100, 110]);
    expect(st.bounds(2)).toEqual({ minX: 50, minY: 50, maxX: 60, maxY: 60 });
    expect(st.idOf(0)).not.toBe(st.idOf(1));
});

test("store.addColumns skips too-short and non-finite annotations and returns unused pool", () => {
    const st = new m.AnnotationStore(4);
    const bad = new Float32Array([0, 0, 1, 1, /* 2-vertex polygon */ 5, 5, NaN, 6, 7, 7, /* NaN */ 9, 9, 10, 9, 9, 10]);
    const slots = st.addColumns(S.POLYGON, bad, new Uint32Array([0, 2, 5]), 1, 0, 0, 0, 3);
    expect(slots).toHaveLength(1);
    expect(Array.from(st.ringView(slots[0], 0))).toEqual([9, 9, 10, 9, 9, 10]);
    expect(st.poolUsed).toBe(2 + 6);
});

test("addColumns is data management: no guard, no undo, not unsaved, origin 'load', read-only", async () => {
    const { layer, events, state, a } = makeLayer();
    const before = stack.length;
    const ids = layer.addColumns({ type: "polygon", coords, offsets, presetId: a.presetID, group: "dicom-ann:1" });
    await settle();
    expect(ids).toHaveLength(3);
    expect(layer.count).toBe(3);
    expect(stack.length).toBe(before);
    expect(state.dirty).toBe(0);
    expect(events.find(e => e.name === "annotation-create")).toMatchObject({ origin: "load", count: 3 });
    const rec = layer.get(ids[1]);
    expect(rec).toMatchObject({ type: S.POLYGON, presetId: a.presetID, readOnly: true, group: "dicom-ann:1" });
    expect(rec.rings[0]).toEqual([100, 100, 110, 100, 100, 110]);
});

test("a non-persisted group is left out of exports; user annotations still go", async () => {
    const { layer, a } = makeLayer();
    layer.addColumns({ type: "polygon", coords, offsets, presetId: a.presetID, group: "dicom-ann:1" });
    const [mine] = layer.add([{ type: S.RECT, rings: [], params: { x: 1, y: 1, w: 5, h: 5, angle: 0 } }]);
    await settle();
    const model = layer.exportModel();
    expect(model.objects).toHaveLength(1);
    expect(model.objects[0].type).toBe(S.RECT);
    expect(layer.get(mine)).toBeTruthy();
    // `load` keeps its old default (exported) unless told otherwise.
    layer.load([{ type: S.POINT, rings: [[3, 3]] }], { group: "job" });
    expect(layer.exportModel().objects).toHaveLength(2);
    layer.load([{ type: S.POINT, rings: [[4, 4]] }], { group: "ref", persist: false });
    expect(layer.exportModel().objects).toHaveLength(2);
});

test("points need no offsets; groups hide and evict as a whole", async () => {
    const { layer, a } = makeLayer();
    const ids = layer.addColumns({ type: "point", coords: new Float32Array([1, 2, 3, 4, 5, 6]), presetId: a.presetID, group: "pts" });
    expect(ids).toHaveLength(3);
    expect(layer.get(ids[2]).rings[0]).toEqual([5, 6]);
    layer.setGroupVisible("pts", false);
    expect(layer.isGroupVisible("pts")).toBe(false);
    expect(layer.evict({ group: "pts" })).toBe(3);
    expect(layer.count).toBe(0);
});

test("importModel ingests a model's column batches after its objects", async () => {
    const { layer, a } = makeLayer();
    const n = layer.importModel({
        objects: [{ type: S.RECT, presetId: a.presetID, rings: [], params: { x: 0, y: 0, w: 2, h: 2, angle: 0 } }],
        presets: [], layers: [],
        columns: [{ type: "polygon", coords, offsets, presetId: a.presetID, group: "dicom-ann:x" }],
    }, true, { source: "restore" });
    expect(n).toBe(4);
    expect(layer.exportModel().objects).toHaveLength(1);
});

test("malformed batches are refused, not half-ingested", () => {
    const { layer, a } = makeLayer();
    expect(layer.addColumns({ type: "polygon", coords, presetId: a.presetID })).toEqual([]);       // no offsets
    expect(layer.addColumns({ type: "ellipse", coords, offsets, presetId: a.presetID })).toEqual([]);
    expect(layer.addColumns({ type: "polygon", coords: [0, 0, 1, 1, 2, 0], offsets: [0], presetId: a.presetID })).toEqual([]);
    expect(layer.count).toBe(0);
});
