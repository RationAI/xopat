/**
 * What a full UI needs from the engine beyond drawing: the class bound to the
 * right mouse button, a stacking order that survives a file, bulk moves between
 * layers, lock policies, filter bookkeeping and the summaries a list shows.
 */
import { test, expect, stubDocument } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";
// The core's region frames (`viewer.regionFrames`), as the loader attaches them.
const { RegionFrames } = await import("../../../../src/classes/app/viewer-region-frames.ts");

const { buildFrom, cleanup } = makeBuilder("ui-support");
// Assigned, not defaulted: a suite earlier in this worker may have left a manually
// pumped rAF behind (`installBrowserGlobals`), and a frame that never fires hangs the layer.
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
});

const stack = [];
const trackers = [];
const previous = { ctx: globalThis.APPLICATION_CONTEXT, osd: globalThis.OpenSeadragon };
globalThis.APPLICATION_CONTEXT = {
    history: {
        isRecordingEnabled: true,
        push(forward, backward) { forward(); stack.push({ forward, backward }); return Promise.resolve(); },
    },
};
globalThis.OpenSeadragon = {
    Point: class { constructor(x, y) { this.x = x; this.y = y; } },
    // The layer's own pointer-move tracker: captured so a test can move the pointer.
    MouseTracker: class { constructor(o) { trackers.push(o); } destroy() {} },
};

const m = await buildFrom("ui-support-entry", `
    export {GLAnnotationLayer} from "./layer";
    export {PresetRegistry, LayerRegistry} from "./presets";
    export {LabelProviders} from "./labels";
    export {PillSlots} from "./pill";
    export {ToolRegistry} from "./tool-registry";
    export {BUILTIN_TOOLS} from "./tools";
    export {StyleRegistry} from "./styles";
    export {GuardRegistry} from "./guards";
    export {PolicyRegistry} from "./policies";
    export {AnnotationStore} from "./store";
    export {normalizeFilters, compileFilters, withFilter, withoutFilter} from "./filters";
`);
test.afterAll(() => {
    cleanup();
    globalThis.APPLICATION_CONTEXT = previous.ctx;
    globalThis.OpenSeadragon = previous.osd;
});

const S = { POLYGON: 1, RECT: 3, POINT: 5 };
const rect = (x, y, w = 10, h = 10, extra = {}) => ({ type: S.RECT, rings: [], params: { x, y, w, h, angle: 0 }, ...extra });

function makeLayer() {
    const doc = stubDocument({ width: 800, height: 600 });
    const handlers = new Map();
    const viewer = {
        canvas: doc.createElement("div"),
        addHandler(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
        removeHandler() {},
        viewport: { pixelFromPoint: p => p },
        world: { getItemAt: () => ({ imageToViewportCoordinates: p => p }) },
    };
    viewer.regionFrames = new RegionFrames(viewer);
    const events = [], kinds = [];
    const presets = new m.PresetRegistry();
    const tumor = presets.create("#ff0000", "Tumor");
    const stroma = presets.create("#00ff00", "Stroma");
    const tools = new m.ToolRegistry();
    for (const desc of m.BUILTIN_TOOLS) tools.register(desc, true);
    const bound = { primary: tumor.presetID, secondary: "" };
    let layer;
    const host = {
        presets, tools,
        styles: new m.StyleRegistry(),
        guards: new m.GuardRegistry(),
        policies: new m.PolicyRegistry(),
        settings: { fillOpacity: 0.25, strokeOpacity: 1, strokePx: 1.5, dotPx: 1.6, pointPx: 5, dashPx: 8, lodPx: 3,
            buildBudgetMs: 10, gpuBudgetBytes: 1 << 20, brushPx: 20, textPx: 16, hitTolerancePx: 2, snapEnabled: false, snapPx: 10,
            labelMaxCount: 300, labelMinPx: 24, showLabels: false, commentsEnabled: false, outlineOnly: false },
        chunkCapacity: 2048,
        labelProviders: new m.LabelProviders(),
        pillSlots: new m.PillSlots(),
        emit: (name, payload) => events.push({ name, ...payload }),
        notify() {},
        requestTool: id => layer.setTool(id),
        activePresetId: (button = "primary") => (button === "secondary" && bound.secondary) || bound.primary,
        hasSecondaryPreset: () => !!bound.secondary,
        editingEnabled: true,
        interactive: true,
        t: key => key,
        onLayerChanged: (_l, kind) => kinds.push(kind),
        markDirty() {},
        log() {},
    };
    trackers.length = 0;
    layer = new m.GLAnnotationLayer(host, viewer);
    const tracker = trackers[trackers.length - 1];
    const fire = (name, x, y, extra = {}) => {
        const e = { position: { x, y }, originalEvent: {}, quick: true, ...extra };
        for (const fn of handlers.get(name) ?? []) fn(e);
        return e;
    };
    const move = (x, y) => tracker.moveHandler({ position: { x, y }, originalEvent: {} });
    return { layer, host, events, kinds, fire, move, presets, tumor, stroma, bound };
}

const settle = () => new Promise(r => setTimeout(r, 5));
const presetOf = (layer, id) => layer.get(id).presetId;

// ------------------------------------------------------------------ right mouse button

test("with a class bound to the right button, a right-button drag draws with it", async () => {
    const { layer, fire, move, tumor, stroma, bound } = makeLayer();
    layer.setTool("rect");
    bound.secondary = stroma.presetID;
    fire("canvas-nonprimary-press", 100, 100, { button: 2 });
    expect(layer.secondaryClaimed).toBe(true);
    expect(layer.button).toBe("secondary");
    move(140, 130);
    fire("canvas-nonprimary-release", 140, 130, { button: 2 });
    await settle();
    const [id] = layer.find().ids;
    expect(presetOf(layer, id)).toBe(stroma.presetID);
    expect(layer.bbox(id)).toEqual({ minX: 100, minY: 100, maxX: 140, maxY: 130 });

    // The left button still draws with the primary class.
    fire("canvas-press", 300, 300);
    fire("canvas-drag", 340, 340);
    fire("canvas-release", 340, 340);
    await settle();
    const ids = layer.find().ids;
    expect(ids.length).toBe(2);
    expect(presetOf(layer, ids[1])).toBe(tumor.presetID);
    expect(layer.button).toBe("primary");
});

test("a right click places a point with the right-button class; without one bound the button is left alone", async () => {
    const { layer, fire, stroma, bound } = makeLayer();
    layer.setTool("point");
    fire("canvas-nonprimary-press", 50, 50, { button: 2 });
    fire("canvas-nonprimary-release", 50, 50, { button: 2 });
    await settle();
    // Nothing bound: the gesture is not the tool's, so a context menu may open.
    expect(layer.secondaryClaimed).toBe(false);
    expect(layer.count).toBe(0);

    bound.secondary = stroma.presetID;
    fire("canvas-nonprimary-press", 50, 50, { button: 2 });
    fire("canvas-nonprimary-release", 50, 50, { button: 2 });
    await settle();
    expect(layer.count).toBe(1);
    expect(presetOf(layer, layer.find().ids[0])).toBe(stroma.presetID);
});

test("the select tool and the middle button never take the right-button path", () => {
    const { layer, fire, stroma, bound } = makeLayer();
    bound.secondary = stroma.presetID;
    fire("canvas-nonprimary-press", 50, 50, { button: 2 });
    expect(layer.secondaryClaimed).toBe(false);
    layer.setTool("rect");
    fire("canvas-nonprimary-press", 50, 50, { button: 1 });
    expect(layer.secondaryClaimed).toBe(false);
});

// ------------------------------------------------------------------ stacking order

test("store: order keys default to the slot and the ordered walk merges the moved few", () => {
    const st = new m.AnnotationStore();
    const g = (x) => ({ type: S.POINT, rings: [[x, 0]], params: [x, 0] });
    const slots = [0, 1, 2, 3, 4].map(i => st.add(g(i), 0, 0, 0));
    expect(Array.from(st.slotsOrdered())).toEqual(slots);
    expect(st.hasOrder).toBe(false);
    st.setOrder(slots[0], 2.5);
    st.setOrder(slots[4], -1);
    expect(Array.from(st.slotsOrdered())).toEqual([4, 1, 2, 0, 3]);
    expect(st.frontKey()).toBeGreaterThan(4);
    expect(st.backKey()).toBeLessThan(-1);
    st.remove(slots[0]);
    expect(Array.from(st.slotsOrdered())).toEqual([4, 1, 2, 3]);
    st.setOrder(slots[4], undefined);
    expect(st.hasOrder).toBe(false);
});

test("moveOrder: one step trades places with the neighbour of the same layer, undo puts it back", async () => {
    const { layer, kinds } = makeLayer();
    const [a, b, c] = layer.add([rect(0, 0), rect(5, 5), rect(8, 8)]);
    await settle();
    expect(layer.find().ids).toEqual([a, b, c]);
    expect(layer.moveOrder([a], "up")).toBe(true);
    expect(layer.find().ids).toEqual([b, a, c]);
    // The topmost annotation is what a click picks.
    expect(layer.hitTest(9, 9)[0]).toBe(c);
    expect(layer.moveOrder([a], "up")).toBe(true);
    expect(layer.find().ids).toEqual([b, c, a]);
    expect(layer.hitTest(9, 9)[0]).toBe(a);
    expect(layer.moveOrder([a], "up")).toBe(false);
    stack.pop().backward();
    expect(layer.find().ids).toEqual([b, a, c]);
    expect(layer.moveOrder([c], "back")).toBe(true);
    expect(layer.find().ids).toEqual([c, b, a]);
    expect(layer.moveOrder([c, b], "front")).toBe(true);
    expect(layer.find().ids).toEqual([a, c, b]);
    await settle();
    expect(kinds).toContain("order");
});

test("moveOrder: a block moves as one and annotations of other layers are not neighbours", async () => {
    const { layer } = makeLayer();
    const l1 = layer.layers.ensureActive();
    const l2 = layer.layers.create("Second");
    const [a, b] = layer.add([rect(0, 0), rect(1, 1)]);
    const [x] = layer.add([rect(2, 2, 10, 10, { layerId: l2.id })]);
    const [c] = layer.add([rect(3, 3, 10, 10, { layerId: l1.id })]);
    await settle();
    expect(layer.moveOrder([a, b], "up")).toBe(true);
    expect(layer.find({ layerId: l1.id }).ids).toEqual([c, a, b]);
    expect(layer.find({ layerId: l2.id }).ids).toEqual([x]);
    expect(layer.moveOrder([x], "up")).toBe(false);
    expect(layer.moveOrder([a, b], "down")).toBe(true);
    expect(layer.find({ layerId: l1.id }).ids).toEqual([a, b, c]);
});

test("the stacking order is carried by the file as the order of its objects, never as a field", async () => {
    const { layer } = makeLayer();
    const [a, b, c] = layer.add([rect(0, 0), rect(20, 0), rect(40, 0)]);
    await settle();
    layer.moveOrder([a], "front");
    const model = layer.exportModel();
    expect(model.objects.map(o => o.params.x)).toEqual([20, 40, 0]);
    expect(model.objects.every(o => !("order" in o))).toBe(true);
    // A record handed out at runtime does carry the key, so undo of a delete restores the place.
    expect(layer.get(a).order).toBeGreaterThan(2);
    expect(layer.get(b).order).toBeUndefined();

    const other = makeLayer().layer;
    other.importModel(model, true);
    expect(Array.from(other.records()).map(r => r.params.x)).toEqual([20, 40, 0]);
    void c;
});

test("deleting a moved annotation and undoing it brings it back in its place", async () => {
    const { layer } = makeLayer();
    const [a, b, c] = layer.add([rect(0, 0), rect(20, 0), rect(40, 0)]);
    await settle();
    layer.moveOrder([c], "back");
    expect(layer.find().ids).toEqual([c, a, b]);
    layer.remove([c]);
    await settle();
    expect(layer.find().ids).toEqual([a, b]);
    stack.pop().backward();
    expect(layer.find().ids).toEqual([c, a, b]);
});

// ------------------------------------------------------------------ layers

test("layer registry: picking layers, folding them and letting go of the active one", () => {
    const reg = new m.LayerRegistry();
    let changes = 0;
    reg.on(() => changes++);
    const a = reg.create("A"), b = reg.create("B");
    reg.select([b.id, a.id, "nope"]);
    expect(reg.selected()).toEqual([a.id, b.id]);
    reg.select([a.id], "toggle");
    expect(reg.selected()).toEqual([b.id]);
    expect(reg.isSelected(b.id)).toBe(true);
    const before = changes;
    reg.select([b.id], "add");
    expect(changes).toBe(before);
    reg.setCollapsed(a.id, true);
    expect(reg.byId(a.id).collapsed).toBe(true);
    reg.setActive(a.id);
    reg.unsetActive();
    expect(reg.activeId).toBeUndefined();
    reg.remove(b.id);
    expect(reg.selected()).toEqual([]);
    // Display state never reaches a file.
    expect(reg.toRecords()).toEqual([{ id: a.id, name: "A", position: a.position }]);
});

test("setLayer moves annotations as one undo step; stats count per layer and class without a list", async () => {
    const { layer, tumor, stroma } = makeLayer();
    const first = layer.layers.ensureActive();
    const second = layer.layers.create("Second");
    const ids = layer.add([rect(0, 0), rect(20, 0), rect(40, 0, 10, 10, { presetId: stroma.presetID })]);
    await settle();
    expect(layer.stats().byLayer.get(first.id)).toBe(3);
    const depth = stack.length;
    expect(layer.setLayer(ids.slice(0, 2), second.id)).toBe(true);
    await settle();
    expect(stack.length).toBe(depth + 1);
    const stats = layer.stats();
    expect(stats.total).toBe(3);
    expect(stats.byLayer.get(first.id)).toBe(1);
    expect(stats.byLayer.get(second.id)).toBe(2);
    expect(stats.byPreset.get(tumor.presetID)).toBe(2);
    expect(stats.byPreset.get(stroma.presetID)).toBe(1);
    expect(layer.setLayer(ids, "missing")).toBe(false);
    expect(Array.from(layer.idsOf({ layerId: second.id }))).toEqual(ids.slice(0, 2));
});

test("removeLayer deletes its annotations with it, or hands them to another layer", async () => {
    const { layer } = makeLayer();
    const first = layer.layers.ensureActive();
    const second = layer.layers.create("Second");
    layer.add([rect(0, 0), rect(20, 0, 10, 10, { layerId: second.id }), rect(40, 0, 10, 10, { layerId: second.id })]);
    await settle();
    expect(await layer.removeLayer(second.id, { withAnnotations: false })).toBe(true);
    expect(layer.count).toBe(3);
    expect(layer.layers.byId(second.id)).toBeUndefined();
    expect(layer.stats().byLayer.get(first.id)).toBe(3);

    const third = layer.layers.create("Third");
    const moved = layer.find().ids.slice(0, 2);
    layer.setLayer(moved, third.id);
    await settle();
    expect(await layer.removeLayer(third.id)).toBe(true);
    expect(layer.count).toBe(1);
    // Undo restores the annotations — and the layer they lived in.
    stack.pop().backward();
    expect(layer.count).toBe(3);
    expect(layer.layers.byId(third.id)?.name).toBe("Third");
    expect(await layer.removeLayer("missing")).toBe(false);
});

test("groupByCriterion collects siblings of the same layer into a new or an existing layer", async () => {
    const { layer, stroma } = makeLayer();
    const first = layer.layers.ensureActive();
    const ids = layer.add([
        rect(0, 0), rect(20, 0),
        rect(40, 0, 10, 10, { presetId: stroma.presetID }),
        { type: S.POINT, rings: [[5, 50]], params: { x: 5, y: 50 }, author: { id: "u1" } },
        { type: S.POINT, rings: [[9, 50]], params: { x: 9, y: 50 }, presetId: stroma.presetID, author: { id: "u1" } },
    ]);
    await settle();
    const byPreset = layer.groupByCriterion(ids[2], "preset", { name: "Stroma", collapsed: true });
    await settle();
    expect(byPreset.ids).toEqual([ids[2], ids[4]]);
    expect(layer.layers.byId(byPreset.layerId).collapsed).toBe(true);
    expect(layer.stats().byLayer.get(first.id)).toBe(3);

    const byKind = layer.groupByCriterion(ids[0], "kind", { layerId: byPreset.layerId });
    await settle();
    expect(byKind.ids).toEqual([ids[0], ids[1]]);
    expect(layer.stats().byLayer.get(byPreset.layerId)).toBe(4);

    // What is left in the first layer is the point by u1; its sibling by author moved away already.
    expect(layer.groupByCriterion(ids[3], "author", { name: "Mine" }).ids).toEqual([ids[3]]);
    expect(layer.groupByCriterion(ids[0], "author", { name: "None" })).toBeNull();
    expect(layer.groupByCriterion(ids[0], "kind", { layerId: "missing" })).toBeNull();
});

test("selectAll takes visible annotations only, optionally of one layer", async () => {
    const { layer } = makeLayer();
    layer.layers.ensureActive();
    const second = layer.layers.create("Second");
    const ids = layer.add([rect(0, 0), rect(20, 0), rect(40, 0, 10, 10, { layerId: second.id })]);
    await settle();
    expect(layer.selectAll()).toBe(3);
    expect(layer.selectAll({ layerId: second.id })).toBe(1);
    expect(layer.selectedIds()).toEqual([ids[2]]);
    layer.hide([ids[0]], "test");
    expect(layer.selectAll()).toBe(2);
    expect(layer.selectAll({ layerId: "missing" })).toBe(0);
});

test("selectSimilar picks visible annotations alike across layers, or only the reference's layer", async () => {
    const { layer, stroma } = makeLayer();
    layer.layers.ensureActive();
    const second = layer.layers.create("Second");
    const ids = layer.add([
        rect(0, 0), rect(20, 0, 10, 10, { layerId: second.id }),
        rect(40, 0, 10, 10, { presetId: stroma.presetID }),
        { type: S.POINT, rings: [[5, 50]], params: { x: 5, y: 50 }, author: { id: "u1" } },
        { type: S.POINT, rings: [[9, 50]], params: { x: 9, y: 50 }, presetId: stroma.presetID, author: { id: "u1" } },
    ]);
    await settle();
    expect(layer.selectSimilar(ids[0], "kind")).toBe(3);
    expect(layer.selectSimilar(ids[0], "kind", { sameLayer: true })).toBe(2);
    expect(layer.selectSimilar(ids[2], "preset")).toBe(2);
    expect(layer.selectedIds().sort()).toEqual([ids[2], ids[4]].sort());
    expect(layer.selectSimilar(ids[3], "author")).toBe(2);
    layer.hide([ids[4]], "test");
    expect(layer.selectSimilar(ids[3], "author")).toBe(1);
    expect(layer.selectSimilar(ids[0], "author")).toBe(0);
    expect(layer.selectSimilar(-1, "kind")).toBe(0);
});

// ------------------------------------------------------------------ locks and privacy

test("lock state: the flags decide until a policy speaks; a throwing policy has no say", async () => {
    const { layer, host } = makeLayer();
    const [a, b, c] = layer.add([rect(0, 0), rect(20, 0, 10, 10, { locked: true }), rect(40, 0, 10, 10, { readOnly: true })]);
    await settle();
    expect(layer.lockStateOf(a)).toEqual({ locked: false, mutable: true, releasable: true });
    expect(layer.lockStateOf(b)).toEqual({ locked: true, mutable: false, releasable: true });
    expect(layer.lockStateOf(c)).toEqual({ locked: true, mutable: false, releasable: false });
    expect(layer.lockStateOf(999)).toBeNull();
    const slot = id => layer.store.slotOf(id);
    expect(layer.isEditable(slot(a))).toBe(true);

    const off = host.policies.registerLockPolicy("job", r => r.params.x === 0
        ? { locked: true, mutable: false, releasable: false, reason: "Job running" } : undefined);
    host.policies.registerLockPolicy("broken", () => { throw new Error("boom"); });
    expect(layer.lockStateOf(a)).toEqual({ locked: true, mutable: false, releasable: false, reason: "Job running" });
    expect(layer.isEditable(slot(a))).toBe(false);
    expect(layer.lockStateOf(b).releasable).toBe(true);
    off();
    expect(layer.isEditable(slot(a))).toBe(true);
});

test("a lock is enforced for every caller: comments and its own release pass, nothing else", async () => {
    const { layer, host } = makeLayer();
    const [user, imposed, free] = layer.add([rect(0, 0, 10, 10, { locked: true }), rect(20, 0, 10, 10, { readOnly: true }), rect(40, 0)]);
    await settle();
    // Not only the tools that ask `isEditable`: the record API (menus, scripts) too.
    expect(layer.update(user, { label: "x" })).toBe(false);
    expect(layer.remove([imposed])).toEqual([]);
    expect(layer.setFlags([user], { private: true })).toEqual([]);
    expect(layer.get(imposed)).not.toBeNull();
    // A locked finding is still discussable.
    expect(layer.addComment(user, { content: "hi" })).not.toBeNull();
    expect(layer.get(user).comments.length).toBe(1);
    // The user's own lock can be lifted, an imposed one cannot.
    expect(layer.setFlags([imposed], { readOnly: false })).toEqual([]);
    expect(layer.setFlags([user], { locked: false })).toEqual([user]);
    expect(layer.update(user, { label: "x" })).toBe(true);
    // A policy that makes an annotation immutable is enforced the same way.
    const off = host.policies.registerLockPolicy("job", r => r.params.x === 40
        ? { locked: true, mutable: false, releasable: false, reason: "Job running" } : undefined);
    expect(layer.update(free, { label: "y" })).toBe(false);
    expect(layer.setFlags([free], { locked: true })).toEqual([]);
    off();
    expect(layer.update(free, { label: "y" })).toBe(true);
});

test("privacy is offered only while a provider is registered", () => {
    const reg = new m.PolicyRegistry();
    let n = 0;
    reg.on(() => n++);
    expect(reg.privacySupported).toBe(false);
    const off = reg.registerPrivacyProvider("empaia");
    expect(reg.privacySupported).toBe(true);
    // Re-registering replaces: the older disposer no longer withdraws it.
    const off2 = reg.registerPrivacyProvider("empaia");
    off();
    expect(reg.privacySupported).toBe(true);
    off2();
    expect(reg.privacySupported).toBe(false);
    expect(n).toBe(3);
    expect(() => reg.registerPrivacyProvider("")).toThrow();
    expect(() => reg.registerLockPolicy("x", null)).toThrow();
});

// ------------------------------------------------------------------ filters, classes, summaries

test("filters: a rectangle may demand containment; add and remove keep the rest", async () => {
    const { layer, events } = makeLayer();
    const [a, b] = layer.add([rect(0, 0), rect(95, 0)]);
    await settle();
    layer.addFilter({ id: "area", type: "rect", rect: { x: -5, y: -5, width: 105, height: 50 } });
    expect([layer.isHidden(a), layer.isHidden(b)]).toEqual([false, false]);
    layer.addFilter({ id: "area", type: "rect", mode: "contain", rect: { x: -5, y: -5, width: 105, height: 50 } });
    expect(layer.getFilters()).toHaveLength(1);
    expect([layer.isHidden(a), layer.isHidden(b)]).toEqual([false, true]);
    layer.addFilter({ id: "ids", type: "id", values: [b] });
    expect(layer.isHidden(a)).toBe(true);
    expect(layer.removeFilter("ids").map(f => f.id)).toEqual(["area"]);
    const n = events.filter(e => e.name === "annotation-filter-change").length;
    layer.removeFilter("ids");
    expect(events.filter(e => e.name === "annotation-filter-change").length).toBe(n);
    expect(m.normalizeFilters([{ type: "rect", mode: "bogus", rect: { x: 0, y: 0, width: 1, height: 1 } }])[0].mode).toBeUndefined();
});

test("availableFilterValues lists what is on the slide, not what could be", async () => {
    const { layer, tumor } = makeLayer();
    layer.add([rect(0, 0, 10, 10, { author: { id: 7, name: "Eva" } }), rect(20, 0, 10, 10, { author: { name: "Petr" } }),
        { type: S.POINT, rings: [[5, 50]], params: { x: 5, y: 50 } }]);
    await settle();
    layer.load([rect(60, 60)], { group: "job-1" });
    const v = layer.availableFilterValues();
    expect(v.presets).toEqual([{ value: tumor.presetID, label: "Tumor" }]);
    expect(v.kinds.map(k => k.value).sort()).toEqual(["point", "rect"]);
    expect(v.authors).toEqual([{ value: "7", label: "Eva" }, { value: "Petr", label: "Petr" }]);
    expect(v.groups).toEqual([{ value: "job-1", label: "job-1" }]);
    expect(v.layers).toHaveLength(1);
    // Cached until the data changes.
    expect(layer.availableFilterValues()).toBe(v);
    layer.load([rect(80, 80)]);
    expect(layer.availableFilterValues()).not.toBe(v);
});

test("class meta fields are added and removed one at a time; the class name stays", () => {
    const presets = new m.PresetRegistry();
    const p = presets.create("#123456", "Tumor");
    const key = presets.addMeta(p.presetID, "Grade", "2");
    expect(key).toBe("grade");
    expect(presets.addMeta(p.presetID, "Grade")).toBe("grade_2");
    expect(presets.byId(p.presetID).meta.grade).toEqual({ name: "Grade", value: "2" });
    expect(presets.nameOf(presets.byId(p.presetID))).toBe("Tumor");
    expect(presets.removeMeta(p.presetID, "grade")).toBe(true);
    expect(presets.removeMeta(p.presetID, "grade")).toBe(false);
    expect(presets.removeMeta(p.presetID, "category")).toBe(false);
    expect(presets.addMeta(p.presetID, "   ")).toBeNull();
    expect(presets.addMeta("missing", "x")).toBeNull();
    expect(Object.keys(presets.byId(p.presetID).meta).sort()).toEqual(["category", "grade_2"]);
});

test("describe names an annotation by its class, else by its shape", async () => {
    const { layer, presets, tumor } = makeLayer();
    const [a] = layer.add([rect(0, 0)]);
    await settle();
    expect(layer.describe(a)).toBe("Tumor");
    presets.update(tumor.presetID, { name: "" });
    expect(layer.describe(a)).not.toBe("");
    expect(layer.describe(a)).not.toBe("Tumor");
    expect(layer.describe(12345)).toBe("");
});

// ------------------------------------------------------------------ what a list is built from

test("listing hands a layer's annotations over as typed arrays, in stacking order", async () => {
    const { layer, tumor, stroma } = makeLayer();
    const first = layer.layers.ensureActive();
    const second = layer.layers.create("Second");
    const [a, b, c] = layer.add([rect(0, 0), rect(20, 0, 10, 10, { presetId: stroma.presetID }), rect(40, 0, 10, 10, { layerId: second.id })]);
    await settle();
    const before = layer.dataRevision;
    layer.moveOrder([a], "up");
    expect(layer.dataRevision).not.toBe(before);
    const l = layer.listing({ layerId: first.id });
    expect(l.ids).toBeInstanceOf(Uint32Array);
    expect(Array.from(l.ids)).toEqual([b, a]);
    expect(Array.from(l.presets)).toEqual([stroma.index, tumor.index]);
    expect(Array.from(l.types)).toEqual([S.RECT, S.RECT]);
    expect(Array.from(layer.listing().ids).sort()).toEqual([a, b, c].sort());
    expect(layer.listing({ layerId: "missing" }).ids.length).toBe(0);
    // Selecting changes what rows look like, not which rows there are.
    const rev = layer.dataRevision;
    layer.selectIds([a]);
    expect(layer.dataRevision).toBe(rev);
});

test("rowOf describes a row without its geometry", async () => {
    const { layer, tumor } = makeLayer();
    const [a] = layer.add([rect(0, 0, 10, 10, { locked: true, label: "A1", created: 1700000000000,
        comments: [{ id: "c1", content: "x" }, { id: "c2", content: "y", removed: true }] })]);
    await settle();
    layer.selectIds([a]);
    const row = layer.rowOf(a);
    expect(row).toEqual({
        id: a, type: S.RECT, presetId: tumor.presetID, layerId: layer.layers.activeId, locked: true, readOnly: false, private: false,
        selected: true, hidden: false, created: 1700000000000, comments: 1, label: "A1", author: undefined,
    });
    expect("rings" in row).toBe(false);
    expect(layer.isSelected(a)).toBe(true);
    expect(layer.selectedCount).toBe(1);
    layer.hide([a], "test");
    expect(layer.rowOf(a).hidden).toBe(true);
    expect(layer.rowOf(999)).toBeNull();
});

test("search matches class, shape, label and id, and stops at its limit", async () => {
    const { layer, stroma } = makeLayer();
    const many = Array.from({ length: 30 }, (_, i) => rect(i * 20, 0));
    layer.add(many);
    const [labelled, other, point] = layer.add([
        rect(0, 100, 10, 10, { label: "Margin-7" }),
        rect(20, 100, 10, 10, { presetId: stroma.presetID }),
        { type: S.POINT, rings: [[5, 200]], params: { x: 5, y: 200 }, presetId: stroma.presetID },
    ]);
    await settle();
    expect(layer.search("margin").ids).toEqual([labelled]);
    expect(layer.search("STROMA").ids).toEqual([other, point]);
    expect(layer.search(String(labelled)).ids).toContain(labelled);
    expect(layer.search("point").ids).toEqual([point]);
    const capped = layer.search("tumor", { limit: 10 });
    expect(capped.ids).toHaveLength(10);
    expect(capped.more).toBe(true);
    expect(layer.search("tumor", { limit: 1000 }).more).toBe(false);
    expect(layer.search("   ")).toEqual({ ids: [], more: false });
    expect(layer.search("tumor", { layerId: "missing" }).ids).toEqual([]);
});
