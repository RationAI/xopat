/**
 * The record-level API other modules and the scripting namespaces build on:
 * lookup, paging, labels, comments and the events a layer raises. Driven
 * headless — no WebGL context, a stub document — so only CPU behaviour is pinned.
 */
import { test, expect, stubDocument } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("layer-api");
// Assigned, not defaulted: a suite earlier in this worker may have left a manually
// pumped rAF behind (`installBrowserGlobals`), and a frame that never fires hangs the layer.
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
});
const { GLAnnotationLayer, EVENT_IDS_LIMIT } = await build("layer");
const { PresetRegistry } = await build("presets");
const { LabelProviders } = await build("labels");
const { PillSlots } = await build("pill");
const { ToolRegistry } = await build("tool-registry");
const { BUILTIN_TOOLS } = await build("tools");
const { StyleRegistry } = await build("styles");
const { GuardRegistry } = await build("guards");
test.afterAll(cleanup);

const S = { POLYGON: 1, RECT: 3, POINT: 5, LINE: 6 };

function makeLayer() {
    const doc = stubDocument({ width: 800, height: 600 });
    const viewer = {
        canvas: doc.createElement("div"),
        addHandler() {}, removeHandler() {},
        world: { getItemAt: () => null },
    };
    const events = [];
    const presets = new PresetRegistry();
    const a = presets.create("#ff0000", "Tumor");
    const b = presets.create("#00ff00", "Stroma");
    const tools = new ToolRegistry();
    for (const desc of BUILTIN_TOOLS) tools.register(desc, true);
    const host = {
        presets,
        settings: { fillOpacity: 0.25, strokeOpacity: 1, strokePx: 1.5, dotPx: 1.6, pointPx: 5, dashPx: 8, lodPx: 3,
            buildBudgetMs: 10, gpuBudgetBytes: 1 << 20, brushPx: 20, textPx: 16, hitTolerancePx: 5,
            labelMaxCount: 300, labelMinPx: 24, showLabels: true, commentsEnabled: true },
        chunkCapacity: 2048,
        labelProviders: new LabelProviders(),
        pillSlots: new PillSlots(),
        tools,
        styles: new StyleRegistry(),
        guards: new GuardRegistry(),
        emit: (name, payload) => events.push({ name, ...payload }),
        activePresetId: () => a.presetID,
        canEdit: () => true,
        interactive: () => true,
        t: key => key,
        onLayerChanged() {},
        markDirty() {},
        log() {},
    };
    const layer = new GLAnnotationLayer(host, viewer);
    return { layer, host, events, presets, a, b };
}

const rect = (x, y, w = 10, h = 10, extra = {}) => ({ type: S.RECT, rings: [], params: { x, y, w, h, angle: 0 }, ...extra });

test("ids are unique across viewers: two layers never hand out the same id", async () => {
    const one = makeLayer(), two = makeLayer();
    const a = one.layer.add([rect(0, 0), rect(10, 10)]);
    const b = two.layer.add([rect(0, 0), rect(10, 10)]);
    await one.layer.whenSettled(); await two.layer.whenSettled();
    expect(new Set([...a, ...b]).size).toBe(4);
    for (const id of b) expect(one.layer.store.slotOf(id)).toBe(-1);
});

test("update and delete events say what they replaced; load keeps no prior state", async () => {
    const { layer, events, b } = makeLayer();
    const [id] = layer.add([rect(0, 0)]);
    await layer.whenSettled();
    const presetBefore = layer.get(id).presetId;
    layer.update(id, { presetId: b.presetID });
    await layer.whenSettled();
    const upd = events.find(e => e.name === "annotation-update");
    expect(upd.previous(id).presetId).toBe(presetBefore);
    layer.remove([id]);
    await layer.whenSettled();
    const del = events.find(e => e.name === "annotation-delete");
    expect(del.previous(id).presetId).toBe(b.presetID);
    const [loaded] = layer.load([rect(5, 5)]);
    layer.evict([loaded]);
    const evicted = events.filter(e => e.name === "annotation-delete").at(-1);
    expect(evicted.previous).toBeUndefined();
});

test("add / update / remove raise one event each, carrying ids", () => {
    const { layer, events } = makeLayer();
    const ids = layer.add([rect(0, 0), rect(100, 100)]);
    expect(events.map(e => e.name)).toEqual(["annotation-create"]);
    expect(events[0]).toMatchObject({ ids, count: 2, layer });

    events.length = 0;
    layer.update(ids[0], { params: { x: 5, y: 5, w: 10, h: 10, angle: 0 } });
    expect(events.filter(e => e.name === "annotation-update").map(e => e.kind)).toContain("geometry");
    expect(events.every(e => e.ids.includes(ids[0]))).toBe(true);

    events.length = 0;
    layer.remove([ids[1]]);
    expect(events).toMatchObject([{ name: "annotation-delete", ids: [ids[1]], count: 1 }]);
});

test("large batches report a count instead of an id list", () => {
    const { layer, events } = makeLayer();
    const many = Array.from({ length: EVENT_IDS_LIMIT + 1 }, (_, i) => rect(i * 20, 0));
    layer.add(many, { history: false });
    expect(events[0]).toMatchObject({ name: "annotation-create", ids: null, count: EVENT_IDS_LIMIT + 1 });
});

test("selection: says whether it came from the canvas, and follows removals", () => {
    const { layer, events } = makeLayer();
    const ids = layer.add([rect(0, 0), rect(100, 100)]);
    events.length = 0;
    layer.selectIds(ids);
    expect(events).toMatchObject([{ name: "annotation-selection-changed", ids, fromCanvas: false }]);
    layer.select([layer.store.slotOf(ids[0])], "replace");
    expect(events[1]).toMatchObject({ ids: [ids[0]], fromCanvas: true });
    layer.remove([ids[0]]);
    expect(events.at(-1)).toMatchObject({ name: "annotation-selection-changed", ids: [], fromCanvas: false });
});

test("find: filters combine, pages are bounded, total counts every match", () => {
    const { layer, a, b } = makeLayer();
    const recs = [];
    for (let i = 0; i < 30; i++) recs.push(rect(i * 100, 0, 10, 10, { presetId: i % 3 === 0 ? b.presetID : a.presetID }));
    recs.push({ type: S.POINT, rings: [[5000, 5000]], params: { x: 5000, y: 5000 }, presetId: a.presetID });
    const ids = layer.add(recs);

    expect(layer.find().total).toBe(31);
    expect(layer.find({ limit: 0 })).toEqual({ ids: [], total: 31 });
    expect(layer.find({ presetId: b.presetID }).total).toBe(10);
    expect(layer.find({ type: S.POINT }).ids).toEqual([ids[30]]);
    expect(layer.find({ presetId: "no-such-preset" }).total).toBe(0);
    expect(layer.find({ layerId: "no-such-layer" }).total).toBe(0);

    // box intersection, not centre containment: the box clips rect #2 (x 200..210)
    const inBox = layer.find({ bounds: { minX: 95, minY: -5, maxX: 205, maxY: 5 } });
    expect(inBox.ids.sort((p, q) => p - q)).toEqual([ids[1], ids[2]]);
    expect(layer.find({ bounds: { minX: 95, minY: -5, maxX: 205, maxY: 5 }, presetId: b.presetID }).total).toBe(0);

    const page = layer.find({ presetId: a.presetID, limit: 5, offset: 18 });
    expect(page.total).toBe(21);
    expect(page.ids.length).toBe(3);
    expect(layer.find({ ids: [ids[0], 999999, ids[3]] }).ids).toEqual([ids[0], ids[3]]);

    const seen = [];
    for (const r of layer.records({ presetId: b.presetID })) seen.push(r.id);
    expect(seen.length).toBe(10);
});

test("lookup by persisted uid; geometry and metrics without building a record", () => {
    const { layer } = makeLayer();
    const [id] = layer.add([rect(0, 0, 10, 20, { uid: "case-7/roi-1" })]);
    expect(layer.idOfUid("case-7/roi-1")).toBe(id);
    expect(layer.getByUid("case-7/roi-1").id).toBe(id);
    expect(layer.getByUid("nope")).toBeNull();
    expect(layer.ringsOf(id)).toEqual([[0, 0, 10, 0, 10, 20, 0, 20]]);
    expect(layer.metrics(id)).toEqual({ areaPx: 200, perimeterPx: 60 });
    expect(layer.metrics(12345)).toBeNull();
    layer.remove([id]);
    expect(layer.idOfUid("case-7/roi-1")).toBeUndefined();
});

test("label: measurement by default, then every way of overriding it — and it never goes stale", () => {
    const { layer, host, presets, a } = makeLayer();
    const [id] = layer.add([rect(0, 0, 10, 20)]);
    expect(layer.labelOf(id)).toEqual({ text: "200 px²", source: "area" });

    // geometry change
    layer.update(id, { params: { x: 0, y: 0, w: 10, h: 30, angle: 0 } });
    expect(layer.labelOf(id).text).toBe("300 px²");

    // class-configured meta key
    presets.update(a.presetID, { meta: { ...a.meta, labelSource: { value: "score" } } });
    expect(layer.labelOf(id).source).toBe("area");
    layer.update(id, { meta: { score: { value: 0.5 } } });
    expect(layer.labelOf(id)).toEqual({ text: "0.5", source: "value" });

    // provider outranks the preset route
    const off = host.labelProviders.register("t", r => `#${r.id}`);
    expect(layer.labelOf(id).text).toBe(`#${id}`);

    // attached display value outranks everything, and is taken back by null
    layer.setDisplayValue(id, "Tumor ratio 0.5");
    expect(layer.labelOf(id).text).toBe("Tumor ratio 0.5");
    expect(layer.displayValueOf(id)).toBe("Tumor ratio 0.5");
    layer.setDisplayValue([id], null);
    expect(layer.labelOf(id).text).toBe(`#${id}`);
    off();
    expect(layer.labelOf(id).text).toBe("0.5");
    expect(layer.labelOf(424242)).toEqual({ text: "", source: "" });
});

test("a display value is transient: not in the record, not in the export, gone with the annotation", () => {
    const { layer } = makeLayer();
    const [id] = layer.add([rect(0, 0)]);
    layer.setDisplayValue(id, "0.62");
    expect(JSON.stringify(layer.get(id))).not.toContain("0.62");
    expect(JSON.stringify(layer.exportModel())).not.toContain("0.62");
    layer.remove([id]);
    expect(layer.displayValueOf(id)).toBeUndefined();
});

test("a provider depending on outside state needs invalidateLabels", () => {
    const { layer, host } = makeLayer();
    const [id] = layer.add([rect(0, 0)]);
    let outside = "one";
    host.labelProviders.register("t", () => outside);
    expect(layer.labelOf(id).text).toBe("one");
    outside = "two";
    expect(layer.labelOf(id).text).toBe("one");
    layer.invalidateLabels([id]);
    expect(layer.labelOf(id).text).toBe("two");
});

test("comments: add, remove (soft), refusals", () => {
    const { layer, events } = makeLayer();
    const [id] = layer.add([rect(0, 0)]);
    events.length = 0;
    const c = layer.addComment(id, { content: "  check the margin  ", author: { id: "u1", name: "Ann" } });
    expect(c).toMatchObject({ content: "check the margin", author: { id: "u1", name: "Ann" } });
    expect(layer.get(id).comments).toMatchObject([{ id: c.id, content: "check the margin" }]);
    expect(events.some(e => e.name === "annotation-update" && e.kind === "meta")).toBe(true);

    expect(layer.addComment(id, { content: "   " })).toBeNull();
    expect(layer.addComment(9999, { content: "x" })).toBeNull();

    expect(layer.removeComment(id, c.id)).toBe(true);
    expect(layer.get(id).comments).toMatchObject([{ id: c.id, removed: true }]);
    expect(layer.removeComment(id, c.id)).toBe(false);
    expect(layer.removeComment(id, "nope")).toBe(false);
});
