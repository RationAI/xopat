/**
 * Legacy events from the engine's, legacy modes running as engine tools, and
 * the presets / layers / factories / convertor / IO facades.
 */
import { test, expect } from "@xopat/test-harness";
import { S, G, bench, cleanup, settle, square } from "./helpers.mjs";

test.afterAll(cleanup);

const rec = (x, extra = {}) => ({ type: G.Shape.RECT, rings: [], params: { x, y: 0, w: 5, h: 5, angle: 0 }, ...extra });

// ------------------------------------------------------------------ events

test("create/delete: one legacy event per annotation; a bulk becomes one annotation-loaded", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const created = [], deleted = [], loaded = [];
    W.addHandler("annotation-create", e => created.push(e.object));
    W.addHandler("annotation-delete", e => deleted.push(e.object));
    W.addHandler("annotation-loaded", e => loaded.push(e));
    const ids = layers[0].add([rec(0), rec(10)]);
    await settle(layers[0]);
    expect(created.map(o => o.incrementId)).toEqual(ids);
    layers[0].load(Array.from({ length: 1500 }, (_, i) => rec(i * 10)));
    expect(loaded.length).toBe(1);
    expect(loaded[0].bulk).toBe(true);
    expect(loaded[0].objects.length).toBe(1500);
    layers[0].remove([ids[0]]);
    await settle(layers[0]);
    expect(deleted[0].incrementId).toBe(ids[0]);
    expect(deleted[0].tombstone).toBe(true);
    expect(deleted[0].factoryID).toBe("rect");
});

test("above the engine's id limit a batch carries no ids: one bulk event, no per-object work", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const loaded = [], changed = [];
    W.addHandler("annotation-loaded", e => loaded.push(e));
    W.addHandler("layer-objects-changed", e => changed.push(e));
    W.addHandler("annotation-create", () => { throw new Error("must not fan out"); });
    const ids = layers[0].load(Array.from({ length: 12000 }, (_, i) => rec(i)));
    expect(loaded.length).toBe(1);
    expect(loaded[0].count).toBe(12000);
    layers[0].evict(ids);
    expect(changed.some(e => e.kind === "delete")).toBe(true);
});

test("update events become preset-change, lock, private, readonly, comment and replace events", async () => {
    const { legacy, layers, b } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const got = [];
    for (const n of ["annotation-preset-change", "annotation-lock-change", "annotation-set-private",
        "annotation-readonly-change", "annotation-add-comment", "annotation-delete-comment", "annotation-replace"]) {
        W.addHandler(n, e => got.push([n, e]));
    }
    const [id] = layers[0].add([rec(0)]);
    await settle(layers[0]);
    const before = layers[0].get(id).presetId;
    layers[0].update(id, { presetId: b.presetID }); await settle(layers[0]);
    layers[0].setFlags([id], { private: true }); await settle(layers[0]);
    layers[0].update(id, { params: { x: 50, y: 0, w: 5, h: 5, angle: 0 } }); await settle(layers[0]);
    // Locked last: a lock refuses every later edit except comments (and its own release).
    layers[0].setFlags([id], { locked: true }); await settle(layers[0]);
    const c = layers[0].addComment(id, { content: "hi" }); await settle(layers[0]);
    layers[0].removeComment(id, c.id); await settle(layers[0]);
    const names = got.map(g => g[0]);
    expect(names).toEqual(expect.arrayContaining(["annotation-preset-change", "annotation-lock-change",
        "annotation-set-private", "annotation-add-comment", "annotation-delete-comment", "annotation-replace"]));
    const pc = got.find(g => g[0] === "annotation-preset-change")[1];
    expect(pc).toMatchObject({ presetID: b.presetID, oldPresetID: before });
    const rp = got.find(g => g[0] === "annotation-replace")[1];
    expect(rp.next.incrementId).toBe(id);
    expect(rp.previous.getBoundingRect().left).toBeCloseTo(0, 0);
    expect(rp.next.getBoundingRect().left).toBeCloseTo(50, 0);
});

test("selection events say what was selected and deselected", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const ids = layers[0].load([rec(0), rec(10), rec(20)]);
    const got = [];
    W.addHandler("annotation-selection-changed", e => got.push({ s: e.selected.map(o => o.incrementId), d: e.deselected.map(o => o.incrementId) }));
    layers[0].selectIds([ids[0], ids[1]]);
    layers[0].selectIds([ids[1], ids[2]]);
    expect(got[0]).toEqual({ s: [ids[0], ids[1]], d: [] });
    expect(got[1]).toEqual({ s: [ids[2]], d: [ids[0]] });
});

test("addFabricHandler reaches viewers whose wrapper is made later; a throwing handler is isolated", async () => {
    const { legacy, layers } = bench({ viewers: 2 });
    const seen = [];
    legacy.addFabricHandler("annotation-create", e => { seen.push(e.eventSource.viewer.uniqueId); throw new Error("boom"); });
    layers[1].add([rec(0)]);
    await settle(layers[1]);
    expect(seen).toEqual(["v1"]);
    expect(S.LOG.records.some(r => r.key === "handler:annotation-create")).toBe(true);
});

test("module events: mode-changed, preset-create/update/delete, import with an owner", async () => {
    const { legacy, layers, engine } = bench();
    const got = [];
    for (const n of ["mode-changed", "preset-create", "preset-update", "preset-delete", "import"]) legacy.addHandler(n, e => got.push([n, e]));
    legacy.getFabric(layers[0].viewer);
    engine.setTool("polygon");
    const p = legacy.presets.addPreset("new-class", "New", "#123456");
    p.color = "#654321";
    legacy.presets.removePreset("new-class");
    engine.raise("import", { viewer: layers[0].viewer, layer: layers[0], count: 0, replace: true, format: "native", source: "restore" });
    const names = got.map(g => g[0]);
    expect(names).toEqual(expect.arrayContaining(["mode-changed", "preset-create", "preset-update", "preset-delete", "import"]));
    expect(got.find(g => g[0] === "mode-changed")[1].mode.toolId).toBe("polygon");
    expect(got.find(g => g[0] === "import")[1].owner).toBe(legacy.getFabric(layers[0].viewer));
});

test("layer events from the layer registry", () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const got = [];
    for (const n of ["layer-added", "active-layer-changed", "layer-visibility-changed"]) W.addHandler(n, e => got.push(n));
    W.createLayer();
    const l = W.getActiveLayer();
    l.visible = false;
    expect(got).toEqual(expect.arrayContaining(["layer-added", "active-layer-changed", "layer-visibility-changed"]));
});

// ------------------------------------------------------------------ modes

class ClickMode extends S.LegacyOSDAnnotations.AnnotationState {
    constructor(context) { super(context, "click-mode", "ph-hand", "Click mode"); this.calls = []; this.refuse = false; }
    setFromAuto() { this.calls.push("on"); return !this.refuse; }
    setToAuto() { this.calls.push("off"); return true; }
    handleClickDown(o, p, isLeft) { this.calls.push(["down", Math.round(p.x), isLeft, this.context.fabric.viewer.uniqueId]); }
    handleMouseMove(o, p) { this.calls.push(["move", Math.round(p.x)]); }
    handleClickUp(o, p, isLeft, factory) {
        this.calls.push(["up", factory?.factoryID]);
        return S.LegacyOSDAnnotations.AnnotationState.CLICK_CONSUMED;
    }
    getHistoryDelegate() { return { canUndo: () => true, undo: () => (this.calls.push("undo"), true) }; }
}

test("a custom AnnotationState runs as an engine tool, per viewer", () => {
    const { legacy, layers, engine } = bench({ viewers: 2 });
    let added = 0;
    legacy.addHandler("custom-mode-added", () => added++);
    legacy.setCustomModeUsed("CLICK", ClickMode);
    expect(added).toBe(1);
    const toolId = S.toolIdOfMode("click-mode");
    expect(engine.tools.get(toolId)).toBeTruthy();
    expect(legacy.setMode(legacy.Modes.CLICK)).toBe(true);
    expect(legacy.mode).toBe(legacy.Modes.CLICK);

    const tool = layers[1].toolById(toolId);
    tool.onPress({ x: 3, y: 4 }, {});
    tool.onDrag({ x: 5, y: 4 }, {});
    tool.onRelease({ x: 5, y: 4 }, {});
    expect(tool.canUndo()).toBe(true);
    tool.undo();
    const m = legacy.Modes.CLICK;
    expect(m.calls).toEqual(expect.arrayContaining([["down", 3, true, "v1"], ["move", 5], ["up", "polygon"], "undo"]));
    expect(() => legacy.setCustomModeUsed("CLICK", ClickMode)).toThrow();
    expect(() => legacy.setCustomModeUsed("X", class {})).toThrow();
});

test("a mode refusing activation keeps the previous tool", () => {
    const { legacy, engine } = bench();
    class Refuse extends ClickMode { constructor(c) { super(c); this._id = "refuse"; this.refuse = true; } }
    legacy.setCustomModeUsed("REFUSE", Refuse);
    expect(legacy.setMode(legacy.Modes.REFUSE)).toBe(false);
    expect(engine.toolId).toBe("select");
});

test("a mode not consuming the release selects what is under the pointer", async () => {
    const { legacy, layers } = bench();
    class Passive extends S.LegacyOSDAnnotations.AnnotationState {
        constructor(c) { super(c, "passive", "", ""); }
        handleClickUp() { return false; }
    }
    legacy.setCustomModeUsed("PASSIVE", Passive);
    legacy.setMode(legacy.Modes.PASSIVE);
    const [id] = layers[0].load([rec(0)]);
    layers[0].toolById(S.toolIdOfMode("passive")).onRelease({ x: 2, y: 2 }, {});
    expect(layers[0].selectedIds()).toEqual([id]);
});

test("the shipped modes name engine tools; CUSTOM draws with the active factory", () => {
    const { legacy, engine } = bench();
    expect(legacy.isModeAuto()).toBe(true);
    legacy.setActiveFactory(legacy.getAnnotationObjectFactory("rect"));
    legacy.setMode(legacy.Modes.CUSTOM);
    expect(engine.toolId).toBe("rect");
    legacy.setMode(legacy.Modes.FREE_FORM_TOOL_ADD);
    expect(engine.toolId).toBe("brush-add");
    legacy.setModeById("auto");
    expect(engine.toolId).toBe("select");
});

// ------------------------------------------------------------------ presets, layers, factories, IO

test("presets facade: add, update, select left/right, meta, vocabulary-free basics", () => {
    const { legacy, engine } = bench();
    const P = legacy.presets;
    const p = P.addPreset("cls-1", "Class one", "#112233", legacy.getAnnotationObjectFactory("rect"));
    expect(p.presetID).toBe("cls-1");
    expect(p.factoryID).toBe("rect");
    expect(p.getMetaValue()).toBe("Class one");
    P.updatePreset("cls-1", { color: "#445566" });
    expect(engine.presets.byId("cls-1").color).toBe("#445566");
    P.selectPreset("cls-1", false);
    expect(P.right.presetID).toBe("cls-1");
    const key = P.addCustomMeta("cls-1", "Grade", "G2", "grade");
    expect(P.get("cls-1").meta.grade.value).toBe("G2");
    expect(P.deleteCustomMeta("cls-1", key)).toBe(true);
    expect(P.get("cls-1")).toBe(P.get("cls-1"));
    p.setTemporaryMeta("x", 1);
    expect(P.get("cls-1").getTemporaryMeta("x")).toBe(1);
    expect(P.getAnnotationOptions(true).presetID).toBe(P.left.presetID);
});

test("factories: points, area and length from the engine's metrics", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const f = legacy.polygonFactory;
    const o = W.addAnnotation(f.create(square(0, 0, 10), {}));
    await settle(layers[0]);
    expect(f.getArea(o)).toBeCloseTo(100, 3);
    expect(f.toPointArray(o, S.LegacyOSDAnnotations.AnnotationObjectFactory.withObjectPoint).length).toBe(4);
    const line = legacy.getAnnotationObjectFactory("line").create([0, 0, 30, 40], {});
    expect(legacy.getAnnotationObjectFactory("line").getLength(line)).toBeCloseTo(50, 3);
    expect(S.LegacyOSDAnnotations.resolveFactoryID("ruler")).toBe("line");
});

test("wrapper IO: toModel is the native model; loadObjects without history loads; bulk add; replace keeps the id", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const o = W.addAnnotation(legacy.polygonFactory.create(square(0, 0, 10), {}));
    await settle(layers[0]);
    const model = W.toModel();
    expect(model.objects[0].factoryID).toBe("polygon");
    await W.loadObjects({ objects: [model.objects[0]] }, false, true, false);
    expect(layers[0].count).toBe(2);
    W.addAnnotationsBulk([legacy.polygonFactory.create(square(50, 50, 5), {}), { ...model.objects[0] }]);
    await settle(layers[0]);
    expect(layers[0].count).toBe(4);
    const next = legacy.polygonFactory.create(square(100, 100, 20), {});
    const back = W.replaceAnnotation(o, next);
    await settle(layers[0]);
    expect(back.incrementId).toBe(o.incrementId);
    expect(layers[0].bbox(o.incrementId).minX).toBeCloseTo(100, 0);
    W.dropAnnotations([o]);
    expect(layers[0].get(o.incrementId)).toBeNull();
});

test("Convertor facade: DOMAIN, detection by name, unused-class filter", () => {
    bench();
    const C = globalThis.OSDAnnotations.Convertor;
    expect(C.DOMAIN).toBe("annotations");
    expect(C.filterUnusedPresets([{ presetID: "a" }], [{ presetID: "a" }, { presetID: "b" }])).toEqual([{ presetID: "a" }]);
});

test("forwarders: fabric names on the engine module go to the shim, the engine's own names stay", () => {
    const { legacy, engine, layers } = bench();
    // install() already wired them; a second call adds nothing.
    expect(S.installForwarders(engine, () => legacy)).toEqual([]);
    const names = engine.__legacyForwarders;
    expect(names).toContain("getFabric");
    expect(names).not.toContain("presets");
    expect(Object.keys(engine)).not.toContain("getFabric");
    expect(engine.getFabric(layers[0].viewer)).toBe(legacy.getFabric(layers[0].viewer));
    expect(engine.presets).not.toBe(legacy.presets);
});

test("logging: each message once, a bound on remembered keys", () => {
    const log = new (S.LOG.constructor)();
    log.unsupported("x"); log.unsupported("x");
    expect(log.records.length).toBe(1);
    for (let i = 0; i < 600; i++) log.unsupported(`k${i}`);
    expect(log.records.some(r => r.key === "suppressed")).toBe(true);
});

test("magic wand contour tracer returns fabric-shaped outlines", () => {
    bench();
    const data = new Uint8Array(16); data[5] = data[6] = data[9] = data[10] = 1;
    const out = globalThis.OSDAnnotations.makeMagicWand().traceContours({ width: 4, height: 4, data });
    expect(out.length).toBe(1);
    expect(out[0].inner).toBe(false);
    expect(out[0].points.length).toBeGreaterThanOrEqual(4);
});

test("visibility gates hide what a predicate rejects, through an owner of the layer", async () => {
    const { legacy, layers } = bench();
    const ids = layers[0].load([rec(0, { label: "keep" }), rec(10, { label: "hide" })]);
    legacy.getFabric(layers[0].viewer);
    const off = legacy.registerVisibilityGate("test", o => o.label !== "hide");
    expect(layers[0].isHidden(ids[1])).toBe(true);
    expect(layers[0].isHidden(ids[0])).toBe(false);
    off();
    expect(layers[0].isHidden(ids[1])).toBe(false);
});
