/**
 * What integrations need beyond drawing: bringing data in and out without it
 * counting as an edit, groups, persisted ids, class visibility and vocabulary,
 * declarative filters, previews, masks, snapping and the wider tool surface.
 * Driven headless (no WebGL context).
 */
import { test, expect, stubDocument } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("integration-api");
// Assigned, not defaulted: a suite earlier in this worker may have left a manually
// pumped rAF behind (`installBrowserGlobals`), and a frame that never fires hangs the layer.
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
});

/** A history that applies at once and keeps the closures, so undo/redo can be driven. */
const stack = [];
globalThis.APPLICATION_CONTEXT = {
    history: {
        isRecordingEnabled: true,
        push(forward, backward) { forward(); stack.push({ forward, backward }); return Promise.resolve(); },
    },
};

const m = await buildFrom("int-entry", `
    export {GLAnnotationLayer} from "./layer";
    export {PresetRegistry} from "./presets";
    export {LabelProviders} from "./labels";
    export {PillSlots} from "./pill";
    export {ToolRegistry} from "./tool-registry";
    export {BUILTIN_TOOLS} from "./tools";
    export {StyleRegistry} from "./styles";
    export {GuardRegistry} from "./guards";
    export {Vocabulary} from "./vocabulary";
    export {normalizeFilters} from "./filters";
    export {encodeNative, encodeNativeObject, decodeNativeItem} from "./formats/native";
    export {encodeGeoJSONItem, decodeGeoJSONItem} from "./formats/geojson";
    export {AnnotationSync} from "./sync";
    export {PROPS} from "./props";
    export {Flag} from "./types";
`);
test.afterAll(() => { cleanup(); delete globalThis.APPLICATION_CONTEXT; });

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, POINT: 5 };
const rect = (x, y, w = 10, h = 10, extra = {}) => ({ type: S.RECT, rings: [], params: { x, y, w, h, angle: 0 }, ...extra });

function makeLayer(extraHost = {}) {
    const doc = stubDocument({ width: 800, height: 600 });
    const viewer = {
        canvas: doc.createElement("div"),
        addHandler() {}, removeHandler() {},
        world: { getItemAt: () => null },
    };
    const events = [], notices = [];
    const state = { dirty: 0, tool: "select" };
    const presets = new m.PresetRegistry();
    const a = presets.create("#ff0000", "Tumor");
    const b = presets.create("#00ff00", "Stroma");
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
        notify: (_viewer, text) => notices.push(text),
        requestTool: id => layer.setTool(id),
        activePresetId: () => a.presetID,
        editingEnabled: true,
        interactive: true,
        t: key => key,
        onLayerChanged() {},
        markDirty() { state.dirty++; },
        log() {},
        ...extraHost,
    };
    layer = new m.GLAnnotationLayer(host, viewer);
    return { layer, host, events, notices, presets, tools, a, b, state };
}

const settle = () => new Promise(r => setTimeout(r, 5));

// ------------------------------------------------------------------ load / evict / groups

test("load is not an edit: no unsaved mark, no guard, no undo entry, origin 'load'", async () => {
    const { layer, host, events, state } = makeLayer();
    let asked = 0;
    host.guards.register("nosy", () => { asked++; return false; });
    const before = stack.length;
    const ids = layer.load([rect(0, 0), rect(100, 100)], { group: "job-1" });
    await settle();
    expect(ids).toHaveLength(2);
    expect(asked).toBe(0);
    expect(stack.length).toBe(before);
    expect(state.dirty).toBe(0);
    expect(events.find(e => e.name === "annotation-create")).toMatchObject({ origin: "load", count: 2 });
    expect(layer.get(ids[0]).group).toBe("job-1");

    events.length = 0;
    expect(layer.evict({ group: "job-1" })).toBe(2);
    await settle();
    expect(layer.count).toBe(0);
    expect(asked).toBe(0);
    expect(stack.length).toBe(before);
    expect(state.dirty).toBe(0);
    expect(events.find(e => e.name === "annotation-delete")).toMatchObject({ origin: "load" });
});

test("an edit, by contrast, is marked unsaved and tells who made it — also across undo", async () => {
    const { layer, events, state } = makeLayer();
    const [id] = layer.add([rect(0, 0)]);
    await settle();
    expect(state.dirty).toBeGreaterThan(0);
    expect(events.find(e => e.name === "annotation-create").origin).toBe("api");

    events.length = 0;
    const entry = stack[stack.length - 1];
    entry.backward();
    expect(layer.get(id)).toBeNull();
    expect(events.find(e => e.name === "annotation-delete").origin).toBe("history");
    events.length = 0;
    entry.forward();
    expect(events.find(e => e.name === "annotation-create").origin).toBe("history");

    events.length = 0;
    layer.setTool("point");
    layer.tool.onClick({ x: 500, y: 500 }, {});
    expect(events.find(e => e.name === "annotation-create").origin).toBe("user");
});

test("load takes a decoded model: its classes arrive with it; an id another viewer may hold is not reused", () => {
    const { layer, presets } = makeLayer();
    const other = makeLayer();
    const [taken] = other.layer.load([rect(0, 0)]);
    const ids = layer.load({
        objects: [rect(0, 0, 10, 10, { presetId: "job-class" }), rect(50, 50, 10, 10, { presetId: "hinted", id: taken })],
        presets: [{ presetID: "job-class", color: "#123456", factoryID: "rect", meta: { category: { name: "Category", value: "Job" } } }],
        layers: [], colorHints: { hinted: "#abcdef" },
    }, { group: "job:1" });
    expect(ids).toHaveLength(2);
    expect(ids).not.toContain(taken);
    expect(presets.byId("job-class")?.color).toBe("#123456");
    expect(presets.byId("hinted")?.color).toBe("#abcdef");
    expect(layer.find({ group: "job:1" }).total).toBe(2);
});

test("groups: tagged at load, found, counted, hidden as one — and never written to a file", () => {
    const { layer } = makeLayer();
    const own = layer.add([rect(0, 0)]);
    const j1 = layer.load([rect(100, 0), rect(200, 0)], { group: "job-1" });
    layer.load([rect(300, 0)], { group: "job-2" });
    expect(layer.find({ group: "job-1" }).ids).toEqual(j1);
    expect(layer.find({ group: "nope" }).total).toBe(0);
    expect(layer.groupCounts()).toEqual([
        { group: "job-1", count: 2, visible: true }, { group: "job-2", count: 1, visible: true },
    ]);

    layer.setGroupVisible("job-1", false);
    expect(layer.hitTest(105, 5)).toEqual([]);
    expect(layer.isHidden(j1[0])).toBe(true);
    // Loaded later into a hidden group: hidden from the start.
    const late = layer.load([rect(400, 0)], { group: "job-1" });
    expect(layer.isHidden(late[0])).toBe(true);
    expect(layer.hitTest(5, 5)).toEqual(own);
    layer.setGroupVisible("job-1", true);
    expect(layer.hitTest(105, 5)).toEqual([j1[0]]);

    layer.setGroup([own[0]], "mine");
    expect(layer.get(own[0]).group).toBe("mine");
    const exported = layer.exportModel();
    expect(exported.objects.every(o => o.group === undefined)).toBe(true);
    expect(m.encodeNative(exported, "0.1.0")).not.toContain("job-1");

    expect(layer.evict({ group: "job-1" })).toBe(3);
    expect(layer.count).toBe(2);
    expect(layer.evict([own[0], 99999])).toBe(1);
});

// ------------------------------------------------------------------ persisted ids

test("uid: indexed lookup, rewritten without becoming an edit", async () => {
    const { layer, state } = makeLayer();
    const ids = layer.load(Array.from({ length: 500 }, (_, i) => rect(i * 20, 0, 10, 10, { uid: `srv-${i}` })));
    expect(layer.idOfUid("srv-321")).toBe(ids[321]);
    const [local] = layer.load([rect(0, 500)]);
    await settle();
    const before = stack.length;
    expect(layer.setUid(local, "srv-new")).toBe(true);
    await settle();
    expect(layer.idOfUid("srv-new")).toBe(local);
    expect(layer.get(local).uid).toBe("srv-new");
    expect(state.dirty).toBe(0);
    expect(stack.length).toBe(before);
    // Replaced on the server (immutable records): the old id no longer resolves.
    layer.setUid(local, "srv-newer");
    expect(layer.idOfUid("srv-new")).toBeUndefined();
    expect(layer.idOfUid("srv-newer")).toBe(local);
    layer.evict([local]);
    expect(layer.idOfUid("srv-newer")).toBeUndefined();
    expect(layer.setUid(424242, "x")).toBe(false);
});

// ------------------------------------------------------------------ classes

test("a hidden class is not drawn and not hit; its opacity is clamped", () => {
    const { layer, presets, a, b } = makeLayer();
    const [x] = layer.add([rect(0, 0, 10, 10, { presetId: a.presetID })]);
    const [y] = layer.add([rect(0, 0, 10, 10, { presetId: b.presetID })]);
    expect(layer.hitTest(5, 5).sort()).toEqual([x, y].sort());
    const rev = presets.revision;
    presets.setVisible(a.presetID, false);
    expect(presets.revision).toBeGreaterThan(rev);
    expect(presets.isVisible(a.presetID)).toBe(false);
    expect(layer.hitTest(5, 5)).toEqual([y]);
    presets.setVisible(a.presetID, true);
    expect(layer.hitTest(5, 5)).toHaveLength(2);
    presets.setOpacity(b.presetID, 7);
    expect(presets.byId(b.presetID).opacity).toBe(1);
    presets.setOpacity(b.presetID, NaN);
    expect(presets.byId(b.presetID).opacity).toBe(1);
    // Display state is not part of the saved preset.
    expect(Object.keys(presets.toRecords()[0])).toEqual(["presetID", "color", "factoryID", "meta"]);
});

test("vocabulary: a closed set refuses foreign classes, only when the class changes", () => {
    const { layer, host, presets, a, events } = makeLayer();
    const voc = new m.Vocabulary(presets);
    host.guards.register("vocabulary", voc.guard(() => "not allowed"));
    const off = voc.set({ ownerId: "platform", values: [{ value: "Tumor", color: "#aa0000" }, "Necrosis"] });
    expect(() => voc.set({ ownerId: "other", values: [] })).toThrow();
    expect(voc.classValueOf(a)).toBe("Tumor");
    expect(voc.unused().map(v => v.value)).toEqual(["Necrosis"]);

    const [ok] = layer.add([rect(0, 0, 10, 10, { presetId: a.presetID })]);
    expect(layer.get(ok)).not.toBeNull();
    // "Stroma" is not in the vocabulary.
    const stroma = presets.all().find(p => voc.classValueOf(p) === "Stroma");
    expect(layer.add([rect(50, 50, 10, 10, { presetId: stroma.presetID })])).toEqual([]);
    expect(events.find(e => e.name === "annotation-refused")).toMatchObject({ reason: "not allowed", kind: "create" });
    layer.update(ok, { presetId: stroma.presetID });
    expect(layer.get(ok).presetId).toBe(a.presetID);
    // Geometry of an annotation stays editable whatever its class.
    const foreign = layer.load([rect(200, 200, 10, 10, { presetId: stroma.presetID })])[0];
    layer.update(foreign, { params: { x: 210, y: 200, w: 10, h: 10, angle: 0 } });
    expect(layer.get(foreign).params.x).toBe(210);

    const necrosis = voc.presetFor("Necrosis");
    expect(voc.classValueOf(necrosis)).toBe("Necrosis");
    expect(voc.presetFor("Necrosis")).toBe(necrosis);
    expect(voc.presetFor("Unknown")).toBeNull();
    expect(voc.extend("other", ["x"])).toBe(false);
    expect(voc.extend("platform", ["Stroma"])).toBe(true);
    expect(layer.add([rect(60, 60, 10, 10, { presetId: stroma.presetID })])).toHaveLength(1);
    off();
    expect(voc.active).toBeNull();
});

// ------------------------------------------------------------------ filters

test("declarative filters: data in, same data out; every filter must pass; new annotations are judged too", () => {
    const { layer, a, b, events } = makeLayer();
    const [x] = layer.add([rect(0, 0, 10, 10, { presetId: a.presetID, author: { id: "u1", name: "Ann" } })]);
    const [y] = layer.add([rect(100, 0, 10, 10, { presetId: b.presetID, author: { id: "u2", name: "Bob" } })]);
    const specs = layer.setFilters([
        { id: "cls", type: "preset", values: [a.presetID] },
        { id: "bogus", type: "sql", values: ["x"] },
        { id: "where", type: "rect", rect: { x: -5, y: -5, width: 500, height: 50 } },
    ]);
    expect(specs.map(f => f.id)).toEqual(["cls", "where"]);
    expect(layer.getFilters()).toEqual(specs);
    expect(events.at(-1)).toMatchObject({ name: "annotation-filter-change" });
    expect(layer.isHidden(x)).toBe(false);
    expect(layer.isHidden(y)).toBe(true);
    // Changing the class changes the verdict; so does moving out of the rectangle.
    layer.update(y, { presetId: a.presetID });
    expect(layer.isHidden(y)).toBe(false);
    layer.update(y, { params: { x: 100, y: 900, w: 10, h: 10, angle: 0 } });
    expect(layer.isHidden(y)).toBe(true);
    const [z] = layer.add([rect(200, 0, 10, 10, { presetId: b.presetID })]);
    expect(layer.isHidden(z)).toBe(true);

    layer.setFilters([{ id: "who", type: "author", values: ["Bob"] }]);
    expect([x, y, z].map(id => layer.isHidden(id))).toEqual([true, false, true]);
    // Filters never un-hide what another owner hid.
    layer.hide([y], "recorder");
    layer.clearFilters();
    expect([x, y, z].map(id => layer.isHidden(id))).toEqual([false, true, false]);
    expect(layer.getFilters()).toEqual([]);
    expect(m.normalizeFilters("nope")).toEqual([]);
});

// ------------------------------------------------------------------ previews, masks

test("previews are not annotations until promoted", async () => {
    const { layer, events } = makeLayer();
    expect(layer.setPreview("seg", [rect(0, 0), rect(100, 0), { type: S.RECT, rings: [], params: { x: 0, y: 0, w: 0, h: 5 } }])).toBe(2);
    await settle();
    expect(layer.count).toBe(0);
    expect(layer.hitTest(5, 5)).toEqual([]);
    expect(events.filter(e => e.name === "annotation-create")).toEqual([]);
    expect(layer.exportModel().objects).toEqual([]);
    expect(layer.previewAt("seg", 105, 5)).toBe(1);
    expect(layer.previewAt("seg", 500, 500)).toBe(-1);
    expect(layer.previewAt("other", 5, 5)).toBe(-1);

    const ids = layer.promotePreview("seg", [1]);
    expect(ids).toHaveLength(1);
    expect(layer.get(ids[0]).params.x).toBe(100);
    expect(layer.previewAt("seg", 5, 5)).toBe(0);
    expect(layer.setPreview("seg", null)).toBe(0);
    expect(layer.previewAt("seg", 5, 5)).toBe(-1);
    expect(layer.promotePreview("seg")).toEqual([]);
});

test("applyMask: a mask becomes an outline — new, or replacing a target", async () => {
    const { layer } = makeLayer();
    const data = new Uint8Array(8 * 8);
    for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) data[y * 8 + x] = 1;
    const mask = { w: 8, h: 8, data, x0: 1000, y0: 2000, cell: 10 };
    const id = layer.applyMask(mask);
    await settle();
    expect(id).toBeGreaterThan(0);
    const b = layer.bbox(id);
    expect([b.minX, b.minY, b.maxX, b.maxY]).toEqual([1020, 2020, 1060, 2060]);
    expect(layer.metrics(id).areaPx).toBe(1600);

    const [target] = layer.add([rect(0, 0)]);
    expect(layer.applyMask(mask, { target })).toBe(target);
    await settle();
    expect(layer.get(target).type).toBe(S.POLYGON);
    expect(layer.bbox(target).minX).toBe(1020);

    expect(layer.applyMask({ w: 8, h: 8, data: new Uint8Array(64), x0: 0, y0: 0, cell: 1 })).toBe(-1);
    expect(layer.applyMask({ w: 8, h: 8, data: new Uint8Array(3), x0: 0, y0: 0, cell: 1 })).toBe(-1);
    layer.setFlags([target], { readOnly: true }, { history: false });
    expect(layer.applyMask(mask, { target })).toBe(-1);
});

// ------------------------------------------------------------------ tool surface

test("a drawing in progress has its own undo and redo steps", () => {
    const { layer } = makeLayer();
    layer.setTool("polygon");
    const tool = layer.tool;
    expect(tool.canUndo()).toBe(false);
    for (const [x, y] of [[0, 0], [100, 0], [100, 100], [0, 100]]) tool.onClick({ x, y }, {});
    expect(tool.canUndo()).toBe(true);
    expect(tool.undo()).toBe(true);
    expect(tool.undo()).toBe(true);
    expect(tool.canRedo()).toBe(true);
    expect(tool.redo()).toBe(true);
    // A new vertex forgets what was undone.
    tool.onClick({ x: 50, y: 150 }, {});
    expect(tool.canRedo()).toBe(false);
    tool.onKey("Enter");
    expect(tool.canUndo()).toBe(false);
    const id = layer.ids().next().value;
    expect(layer.get(id).rings[0]).toEqual([0, 0, 100, 0, 100, 100, 50, 150]);
});

test("snap finds the nearest vertex, a rect's corners, within the radius only", () => {
    const { layer, host } = makeLayer();
    const [r] = layer.add([rect(100, 100, 50, 50)]);
    const [p] = layer.add([{ type: S.POLYGON, rings: [[300, 300, 400, 300, 350, 400]] }]);
    expect(layer.snap(103, 98)).toEqual({ x: 100, y: 100, id: r });
    expect(layer.snap(398, 303)).toEqual({ x: 400, y: 300, id: p });
    expect(layer.snap(125, 125)).toBeNull();
    expect(layer.snap(125, 125, 100)).not.toBeNull();
    // A hidden annotation is not snapped to.
    layer.hide([r], "test");
    expect(layer.snap(103, 98)).toBeNull();
    // The polygon tool uses it when snapping is switched on.
    host.settings.snapEnabled = true;
    layer.setTool("polyline");
    layer.tool.onClick({ x: 398, y: 303 }, {});
    layer.tool.onClick({ x: 600, y: 600 }, {});
    layer.tool.onKey("Enter");
    const line = Array.from(layer.ids()).at(-1);
    expect(layer.get(line).rings[0].slice(0, 2)).toEqual([400, 300]);
});

test("wheel and secondary button reach the tool; alt+wheel resizes the brush", () => {
    const { layer, host } = makeLayer();
    layer.setTool("brush-add");
    expect(layer.tool.onWheel({ x: 0, y: 0 }, { scroll: 1, originalEvent: {} })).toBe(false);
    const before = host.settings.brushPx;
    expect(layer.tool.onWheel({ x: 0, y: 0 }, { scroll: 1, originalEvent: { altKey: true } })).toBe(true);
    expect(host.settings.brushPx).toBeGreaterThan(before);
    for (let i = 0; i < 100; i++) layer.tool.onWheel({ x: 0, y: 0 }, { scroll: -1, originalEvent: { altKey: true } });
    expect(host.settings.brushPx).toBe(2);
    expect(layer.tool.onSecondaryPress({ x: 0, y: 0 }, {})).toBe(false);
});

// ------------------------------------------------------------------ edit, order, events

test("edit(id) selects under the edit tool; locked annotations refuse", () => {
    const { layer } = makeLayer();
    const [x, y] = layer.add([rect(0, 0), rect(100, 100)]);
    layer.setTool("rect");
    expect(layer.edit(x)).toBe(true);
    expect(layer.tool.id).toBe("edit");
    expect(layer.selectedIds()).toEqual([x]);
    layer.setFlags([y], { locked: true });
    expect(layer.edit(y)).toBe(false);
    expect(layer.edit(31337)).toBe(false);
});

test("moveOrder decides which of two overlapping annotations is on top", () => {
    const { layer } = makeLayer();
    const [x, y] = layer.add([rect(0, 0, 50, 50), rect(10, 10, 50, 50)]);
    expect(layer.hitTest(20, 20)).toEqual([y, x]);
    layer.moveOrder([y], "back");
    expect(layer.hitTest(20, 20)).toEqual([x, y]);
    layer.moveOrder([y], "front");
    expect(layer.hitTest(20, 20)).toEqual([y, x]);
});

test("interactive edits and hover are announced", () => {
    const { layer, events } = makeLayer();
    const [x] = layer.add([rect(0, 0)]);
    const slot = layer.store.slotOf(x);
    events.length = 0;
    const work = layer.beginEdit([slot]);
    expect(layer.isEditing).toBe(true);
    work.set(slot, { ...work.get(slot), params: { x: 30, y: 0, w: 10, h: 10, angle: 0 } });
    layer.commitEdit();
    expect(events.filter(e => e.name.startsWith("annotation-edit")).map(e => [e.name, e.ids, e.committed]))
        .toEqual([["annotation-edit-start", [x], undefined], ["annotation-edit-end", [x], true]]);
    events.length = 0;
    layer.beginEdit([slot]);
    layer.cancelEdit();
    expect(events.at(-1)).toMatchObject({ name: "annotation-edit-end", committed: false });

    events.length = 0;
    layer.setHover(slot);
    layer.setHover(slot);
    layer.setHover(-1);
    expect(events.map(e => [e.name, e.id])).toEqual([["annotation-hover", x], ["annotation-hover", null]]);
});

test("an import is announced once", () => {
    const { layer, events } = makeLayer();
    layer.importModel({ objects: [rect(0, 0), rect(10, 10)], presets: [], layers: [] }, true);
    expect(events.filter(e => e.name === "import")).toMatchObject([{ count: 2, replace: true }]);
    expect(events.find(e => e.name === "annotation-create").origin).toBe("load");
});

// ------------------------------------------------------------------ per-item persistence

/** A destination that records what it is sent and answers creates with an id. */
function makeSink({ enabled = true, native } = {}) {
    const calls = [], persisted = [];
    const verdicts = { create: { ok: true }, update: { ok: true }, delete: { ok: true } };
    let serial = 0;
    const record = (op, id, item, options) => {
        calls.push({ op, id, item, options });
        return { ok: true, settled: Promise.resolve(op === "create" ? { ok: true, payload: { id: "srv-" + (++serial) } } : { ok: true }) };
    };
    const resource = {
        create: (item, options) => record("create", String(item.id), item, options),
        update: (id, item, options) => record("update", id, item, options),
        delete: (id, options) => record("delete", id, undefined, options),
        canCreate: () => verdicts.create,
        canUpdate: () => verdicts.update,
        canDelete: () => verdicts.delete,
    };
    const sink = { calls, persisted, verdicts, enabled };
    const sync = new m.AnnotationSync(resource, {
        enabled: () => sink.enabled,
        persisted: (_layer, id, uid) => persisted.push({ id, uid }),
        native,
        log() {},
    });
    return { sink, sync };
}

test("an update sends what changed, in the wire names, with the object before and after", async () => {
    const native = (_layer, rec) => ({ presetID: rec.presetId, incrementId: rec.id, empaiaId: rec.props?.empaiaId ?? "srv-x" });
    const { sink, sync } = makeSink({ native });
    const { layer, b } = makeLayer({ sync });
    const [id] = layer.add([rect(0, 0)]);
    await layer.whenSettled();
    const before = layer.get(id).presetId;
    layer.update(id, { presetId: b.presetID });
    await layer.whenSettled();
    const upd = sink.calls.find(c => c.op === "update");
    // A class change is a class change: no geometry on the wire.
    expect(upd.item).toEqual({ presetID: b.presetID, incrementId: id });
    expect(upd.options.meta).toMatchObject({ oldPresetID: before, previous: { presetID: before }, object: { presetID: b.presetID } });
    // A geometry change sends the whole record.
    layer.update(id, { params: { x: 7, y: 0, w: 10, h: 10, angle: 0 } });
    await layer.whenSettled();
    expect(sink.calls.filter(c => c.op === "update").at(-1).item).toMatchObject({ type: S.RECT, id });
    layer.remove([id]);
    await layer.whenSettled();
    expect(sink.calls.at(-1).options.meta.object).toMatchObject({ incrementId: id });
});

test("edits are dispatched one record at a time; loaded data never is", async () => {
    const { sink, sync } = makeSink();
    const { layer } = makeLayer({ sync });
    layer.load([rect(500, 500)], { group: "job" });
    layer.evict({ group: "job" });
    layer.importModel({ objects: [rect(900, 900)], presets: [], layers: [] }, false);
    expect(sink.calls).toEqual([]);

    const [id] = layer.add([rect(0, 0)]);
    expect(sink.calls.map(c => [c.op, c.id])).toEqual([["create", String(id)]]);
    // The resource is handed the record itself; its definition makes the wire form.
    expect(sink.calls[0].item).toMatchObject({ id, type: S.RECT, params: { x: 0, y: 0, w: 10, h: 10 } });
    expect(sink.calls[0].options).toMatchObject({ skipHistory: true, skipGuards: true, meta: { kind: "create", localId: id } });

    layer.update(id, { params: { x: 5, y: 0, w: 10, h: 10, angle: 0 } });
    layer.remove([id]);
    expect(sink.calls.map(c => c.op)).toEqual(["create", "update", "delete"]);
    expect(sink.calls[1].item.params.x).toBe(5);
});

test("the id a destination assigns becomes the uid — without becoming an edit", async () => {
    const { sink, sync } = makeSink();
    const { layer, state } = makeLayer({ sync });
    const [id] = layer.add([rect(0, 0)]);
    await settle();
    const dirtyAfterAdd = state.dirty;
    expect(layer.get(id).uid).toBe("srv-1");
    expect(layer.idOfUid("srv-1")).toBe(id);
    expect(sink.persisted).toEqual([{ id, uid: "srv-1" }]);
    // The uid echo is neither dispatched back nor marked unsaved.
    expect(sink.calls).toHaveLength(1);
    expect(state.dirty).toBe(dirtyAfterAdd);
});

test("undo and redo are dispatched as the inverse operation, marked as replays", () => {
    const { sink, sync } = makeSink();
    const { layer } = makeLayer({ sync });
    const [id] = layer.add([rect(0, 0)]);
    const entry = stack[stack.length - 1];
    entry.backward();
    entry.forward();
    expect(sink.calls.map(c => [c.op, c.options.meta.fromUndo, c.options.meta.fromRedo])).toEqual([
        ["create", undefined, undefined], ["delete", true, undefined], ["create", undefined, true],
    ]);
    expect(layer.get(id)).not.toBeNull();
});

test("the pipeline's guards refuse before anything is applied", () => {
    const { sink, sync } = makeSink();
    const { layer, events, notices } = makeLayer({ sync });
    const [id] = layer.add([rect(0, 0)]);
    sink.verdicts.update = { ok: false, reason: "locked", userMessage: "Locked by a finished job." };
    sink.calls.length = 0;
    layer.update(id, { params: { x: 50, y: 0, w: 10, h: 10, angle: 0 } });
    expect(layer.get(id).params.x).toBe(0);
    expect(sink.calls).toEqual([]);
    expect(events.find(e => e.name === "annotation-refused")).toMatchObject({ ownerId: "io", reason: "Locked by a finished job.", kind: "update" });

    sink.verdicts.delete = { ok: false };
    layer.select([layer.store.slotOf(id)], "replace");
    layer.removeSelection();
    expect(layer.get(id)).not.toBeNull();
    expect(notices).toEqual(["messages.refused"]);
});

test("a late refusal by the destination rolls back that one record, quietly", () => {
    const { sink, sync } = makeSink();
    const { layer, events } = makeLayer({ sync });
    const [kept, refused] = layer.add([rect(0, 0), rect(100, 100)]);
    const before = stack.length;
    events.length = 0;
    sink.calls.find(c => c.id === String(refused)).options.inverseApply();
    expect(layer.get(refused)).toBeNull();
    expect(layer.get(kept)).not.toBeNull();
    expect(stack.length).toBe(before);
    expect(sink.calls).toHaveLength(2);
    expect(events.find(e => e.name === "annotation-delete")).toMatchObject({ origin: "history", ids: [refused] });

    // An update refused late goes back to the previous shape.
    layer.update(kept, { params: { x: 7, y: 0, w: 10, h: 10, angle: 0 } });
    sink.calls.at(-1).options.inverseApply();
    expect(layer.get(kept).params.x).toBe(0);
});

test("a refused create is gone for good: no rollback, undo or redo brings it back", () => {
    const { sink, sync } = makeSink();
    const { layer } = makeLayer({ sync });
    const [id] = layer.add([rect(0, 0)]);
    const createStep = stack[stack.length - 1];
    layer.update(id, { params: { x: 7, y: 0, w: 10, h: 10, angle: 0 } });
    const updateStep = stack[stack.length - 1];
    const create = sink.calls.find(c => c.op === "create");
    const update = sink.calls.find(c => c.op === "update");

    // The destination refuses the create; the update queued behind it is refused too.
    create.options.inverseApply();
    expect(layer.get(id)).toBeNull();
    update.options.inverseApply();
    expect(layer.get(id)).toBeNull();

    // Undo/redo of steps that touched it neither restore it nor dispatch anything.
    sink.calls.length = 0;
    updateStep.backward();
    updateStep.forward();
    createStep.backward();
    createStep.forward();
    expect(layer.get(id)).toBeNull();
    expect(sink.calls).toEqual([]);

    // Other annotations are unaffected.
    const [other] = layer.add([rect(100, 100)]);
    stack[stack.length - 1].backward();
    expect(layer.get(other)).toBeNull();
    expect(sink.calls.map(c => c.op)).toEqual(["create", "delete"]);
});

test("a change of 10 000 records is dispatched whole and in order, and so is its undo", () => {
    const { sink, sync } = makeSink();
    const { layer } = makeLayer({ sync });
    const ids = layer.add(Array.from({ length: 10000 }, (_, i) => rect(i * 20, 0)));
    expect(ids).toHaveLength(10000);
    expect(sink.calls).toHaveLength(10000);
    expect(sink.calls.map(c => c.id)).toEqual(ids.map(String));
    expect(sink.calls.every(c => c.op === "create")).toBe(true);

    sink.calls.length = 0;
    stack[stack.length - 1].backward();
    expect(layer.count).toBe(0);
    expect(sink.calls).toHaveLength(10000);
    expect(sink.calls.every(c => c.op === "delete" && c.options.meta.fromUndo === true)).toBe(true);
});

test("records a guard refuses are left out; the rest of the change is dispatched", () => {
    const { sink, sync } = makeSink();
    const { layer, host } = makeLayer({ sync });
    host.guards.register("odd", c => !(c.after && c.after.params.x % 40 === 20));
    const ids = layer.add(Array.from({ length: 100 }, (_, i) => rect(i * 20, 0)));
    expect(ids).toHaveLength(50);
    expect(sink.calls.map(c => c.id)).toEqual(ids.map(String));
});

test("without a bound destination the sync stays out of the way", () => {
    const { sink, sync } = makeSink({ enabled: false });
    const { layer } = makeLayer({ sync });
    sink.verdicts.create = { ok: false };
    const [id] = layer.add([rect(0, 0)]);
    expect(layer.get(id)).not.toBeNull();
    expect(sink.calls).toEqual([]);
    expect(sync.active).toBe(false);
});

test("class edits pass a guard and are mirrored; implicit classes are not", () => {
    const presets = new m.PresetRegistry();
    const seen = [];
    let allow = true;
    presets.hooks = {
        guard: (kind, rec) => { seen.push(["guard", kind, rec.presetID]); return allow; },
        mirror: (kind, rec) => { seen.push(["mirror", kind, rec.presetID]); },
    };
    const p = presets.create("#ff0000", "Tumor");
    presets.indexFor("implicit-from-a-file");
    presets.upsert({ presetID: "imported", color: "#00ff00" });
    expect(seen).toEqual([["mirror", "create", p.presetID]]);
    expect(presets.update(p.presetID, { color: "#0000ff" })).toBe(true);
    allow = false;
    expect(presets.update(p.presetID, { color: "#ffffff" })).toBe(false);
    expect(presets.remove(p.presetID)).toBe(false);
    expect(presets.byId(p.presetID).color).toBe("#0000ff");
    allow = true;
    expect(presets.remove(p.presetID)).toBe(true);
    // A destination refusing the removal brings the class back, without hooks.
    seen.length = 0;
    presets.revertSync(p.presetID, { presetID: p.presetID, color: "#0000ff", factoryID: "polygon", meta: {} });
    expect(presets.byId(p.presetID)).toBeTruthy();
    expect(seen).toEqual([]);
    // A class that came in implicitly leaves the same way: no guard, no delete mirrored.
    allow = false;
    expect(presets.remove("imported", { bookkeeping: true })).toBe(true);
    expect(presets.all().some(x => x.presetID === "imported")).toBe(false);
    expect(seen).toEqual([]);
});

test("item codecs: one record there and back in both formats", () => {
    const { layer } = makeLayer();
    const [id] = layer.add([rect(10, 20, 30, 40, { uid: "u1" })]);
    const rec = layer.get(id);
    const nativeItem = m.encodeNativeObject(rec, { presetColor: () => "#ff0000", layer: () => undefined });
    expect(m.decodeNativeItem(nativeItem)).toMatchObject({ type: S.RECT, uid: "u1", params: { x: 10, y: 20, w: 30, h: 40 } });
    const feature = m.encodeGeoJSONItem(rec, "#ff0000");
    expect(feature).toMatchObject({ type: "Feature", properties: { factoryID: "rect", color: "#ff0000" } });
    expect(m.decodeGeoJSONItem(feature)).toMatchObject({ type: S.RECT, uid: "u1", params: { x: 10, y: 20, w: 30, h: 40 } });
    expect(m.decodeNativeItem("nope")).toBeUndefined();
    expect(m.decodeGeoJSONItem(null)).toBeUndefined();
});

// ------------------------------------------------------------------ layers switched off

test("with layers off nothing creates, carries, writes or reads a layer", () => {
    const { sink, sync } = makeSink();
    const { layer, events } = makeLayer({ layersEnabled: false, sync });
    expect(layer.layers.enabled).toBe(false);

    // A layer id handed in is dropped, not turned into a layer.
    const [a] = layer.add([rect(0, 0, 10, 10, { layerId: "from-caller" })]);
    const [b] = layer.load([rect(100, 0, 10, 10, { layerId: "from-server" })], { group: "job" });
    layer.setTool("point");
    layer.tool.onClick({ x: 300, y: 300 }, {});
    for (const id of layer.ids()) expect(layer.get(id).layerId).toBeUndefined();
    expect(layer.layers.ordered()).toEqual([]);
    expect(layer.layers.create("x").id).toBe("");
    expect(layer.layers.ordered()).toEqual([]);

    // Still drawn, hit and editable: index 0 is "visible".
    expect(layer.hitTest(5, 5)).toEqual([a]);
    layer.update(a, { layerId: "again", params: { x: 2, y: 0, w: 10, h: 10, angle: 0 } });
    expect(layer.get(a)).toMatchObject({ params: { x: 2 } });
    expect(layer.get(a).layerId).toBeUndefined();

    // Neither the records handed to persistence nor the exported model mention layers.
    expect(sink.calls.length).toBeGreaterThan(0);
    expect(sink.calls.every(c => c.item === undefined || c.item.layerId === undefined)).toBe(true);
    const model = layer.exportModel();
    expect(model.layers).toEqual([]);
    expect(model.activeLayerId).toBeUndefined();
    const text = m.encodeNative(model, "0.1.0");
    expect(text).not.toContain("layerID");
    expect(text).not.toContain("from-caller");

    // A file's layers are ignored on import.
    layer.importModel({
        objects: [rect(500, 500, 10, 10, { layerId: "L1" })], presets: [],
        layers: [{ id: "L1", name: "Stroma", position: 0 }], activeLayerId: "L1",
    }, true);
    expect(layer.layers.ordered()).toEqual([]);
    expect(layer.count).toBe(1);
    expect(layer.get(layer.ids().next().value).layerId).toBeUndefined();

    // A layer filter would hide everything; it is not accepted.
    expect(layer.setFilters([{ id: "l", type: "layer", values: ["L1"] }])).toEqual([]);
    expect(layer.find({ layerId: "L1" }).total).toBe(0);
    expect(b).toBeGreaterThan(0);
    expect(events.some(e => e.name === "annotation-refused")).toBe(false);
});

test("layers are on by default", () => {
    const { layer } = makeLayer();
    const [id] = layer.add([rect(0, 0)]);
    expect(layer.layers.enabled).toBe(true);
    expect(layer.get(id).layerId).toBeTruthy();
    expect(layer.layers.ordered()).toHaveLength(1);
});

// ------------------------------------------------------------------ bookkeeping props

test("setProps is bookkeeping: no undo, not unsaved, never dispatched; transient props never leave the page", async () => {
    const offA = m.PROPS.register("test-int", { serverId: "string" });
    const offB = m.PROPS.register("test-int-values", { jobValues: "json" }, { transient: true });
    try {
        const { sink, sync } = makeSink();
        const { layer, state, events } = makeLayer({ sync });
        const [id] = layer.add([rect(0, 0)]);
        await layer.whenSettled();
        const undoBefore = stack.length, dirtyBefore = state.dirty, callsBefore = sink.calls.length;

        expect(layer.setProps([id], { serverId: "srv-9", jobValues: { score: 0.7 }, undeclared: 1 })).toBe(1);
        expect(layer.get(id).props).toEqual({ serverId: "srv-9", jobValues: { score: 0.7 } });
        expect(stack.length).toBe(undoBefore);
        expect(state.dirty).toBe(dirtyBefore);
        expect(sink.calls.length).toBe(callsBefore);
        expect(events.filter(e => e.name === "annotation-update").at(-1)).toMatchObject({ kind: "meta", bookkeeping: true, ids: [id] });

        // Out of the page: the declared prop yes, the transient one never.
        const rec = layer.get(id);
        const native = m.encodeNativeObject(rec, { presetColor: () => undefined, layer: () => undefined });
        expect(native.serverId).toBe("srv-9");
        expect("jobValues" in native).toBe(false);
        expect("jobValues" in (m.encodeGeoJSONItem(rec, "#000000")?.properties || {})).toBe(false);

        // A later real edit does not carry the transient prop in its patch either.
        layer.update(id, { presetId: layer.get(id).presetId === "x" ? "y" : layer.get(id).presetId, label: "L" });
        await layer.whenSettled();
        const upd = sink.calls.filter(c => c.op === "update").at(-1);
        expect(upd && "jobValues" in upd.item).toBe(false);

        expect(layer.setProps([id], { jobValues: null })).toBe(1);
        expect(layer.get(id).props).toEqual({ serverId: "srv-9" });
    } finally { offA(); offB(); }
});
