/**
 * Class binding, class slots, quick-draw and the small parsers of the UI —
 * against a stand-in for the engine, so what is tested is the plugin's logic.
 */
import { test, expect, installVan } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("classes-shortcuts");
const previous = { ctx: globalThis.APPLICATION_CONTEXT, dialogs: globalThis.Dialogs };
// The views are not built here, but they are written against van.js: load them against the real one.
const dom = await installVan();
const toasts = [];
globalThis.Dialogs = { MSG_INFO: "info", MSG_WARN: "warn", MSG_ERR: "error", show: (text, _ms, level) => toasts.push({ text, level }) };
const registered = new Map();
globalThis.APPLICATION_CONTEXT = {
    shortcuts: {
        register: spec => { registered.set(spec.id, spec); },
        unregisterAll: owner => { for (const [id, s] of registered) if (s.owner === owner) registered.delete(id); },
        getBinding: id => ({ combos: registered.get(id)?.defaultCombos ?? [] }),
        comboDisplayParts: combo => combo.replace("Digit", "").split("+"),
    },
};

const m = await buildFrom("classes-entry", `
    export {PresetController, CLASS_SLOTS, slotShortcutId} from "./presets/controller";
    export {AnnotationShortcuts, normalizeQuickDraw} from "./shortcuts";
    export {toolSlot} from "./tool-slots";
    export {parseIds, parseRect} from "./board/filter-modal";
`);
test.afterAll(() => {
    cleanup();
    dom.restore();
    globalThis.APPLICATION_CONTEXT = previous.ctx;
    globalThis.Dialogs = previous.dialogs;
});

/** Enough of the engine for the class and shortcut logic. */
function makeHost(options = {}) {
    const list = [];
    const listeners = new Set(), handlers = new Map();
    const bound = { primary: "", secondary: "" };
    const state = { editing: true, tool: "select", inUse: new Set(), vocabulary: null };
    const emit = () => { for (const fn of Array.from(listeners)) fn(); };
    const raise = (name, payload) => { for (const fn of Array.from(handlers.get(name) ?? [])) fn(payload); };
    const tools = new Map(["select", "edit", "polygon", "rect", "point"].map(id => [id, { id, icon: "ph-x" }]));
    const layers = new Map();
    const gl = {
        id: "annotations-gl",
        presets: {
            all: () => list.filter(p => !p.removed),
            byId: id => list.find(p => p.presetID === id && !p.removed),
            create(color, name) {
                const p = { presetID: `p${list.length + 1}`, color, factoryID: "polygon", meta: { category: { name: "Category", value: name } }, index: list.length };
                list.push(p);
                emit();
                return p;
            },
            update(id, patch) {
                const p = this.byId(id);
                if (!p) return false;
                if (patch.color) p.color = patch.color;
                if (patch.name !== undefined) p.meta = { ...p.meta, category: { name: "Category", value: patch.name } };
                if (patch.meta) p.meta = patch.meta;
                emit();
                return true;
            },
            addMeta(id, name) { const p = this.byId(id); if (!p) return null; p.meta[name.toLowerCase()] = { name, value: "" }; emit(); return name.toLowerCase(); },
            removeMeta(id, key) { const p = this.byId(id); if (!p?.meta[key]) return false; delete p.meta[key]; emit(); return true; },
            remove(id) { const p = this.byId(id); if (!p) return false; p.removed = true; emit(); return true; },
            on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        },
        boundPresetId: button => (gl.presets.byId(bound[button]) ? bound[button] : null),
        setActivePreset(id, button = "primary") { bound[button] = id ?? ""; raise("preset-select", { presetId: id, button }); },
        presetInUse: id => state.inUse.has(id),
        get editingEnabled() { return state.editing; },
        interactionEnabled: true,
        visible: true,
        vocabulary: { get active() { return state.vocabulary; } },
        classValueOf: id => (state.vocabulary ? gl.presets.byId(id)?.meta[state.vocabulary.metaKey]?.value : undefined),
        addVocabularyPreset: value => gl.presets.create("#000000", value).presetID,
        tools: { get: id => tools.get(id), list: () => Array.from(tools.values()) },
        toolTitle: id => id,
        get toolId() { return state.tool; },
        setTool(id) {
            if (!tools.has(id)) return false;
            const previousTool = state.tool;
            state.tool = id;
            if (previousTool !== id) raise("tool", { tool: id, previous: previousTool });
            return true;
        },
        layerFor: viewer => layers.get(viewer),
        setToolKeys(keys) { state.toolKeys = keys; },
        addHandler(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
        removeHandler(name, fn) { handlers.set(name, (handlers.get(name) ?? []).filter(x => x !== fn)); },
    };
    const disposers = [];
    const host = {
        id: "gui_annotations_gl", gl,
        t: (key, o) => (o ? `${key}:${JSON.stringify(o)}` : key),
        presetModify: options.presetModify ?? true,
        shapes: options.shapes ?? ["polygon", "rect", "point"],
        onDispose: fn => disposers.push(fn),
        log() {},
    };
    return { host, gl, state, bound, raise, layers, handlers, dispose: () => disposers.splice(0).forEach(fn => fn()) };
}

// ------------------------------------------------------------------ binding

test("a plain pick never unbinds; only the explicit toggle releases a button", () => {
    const { host, bound } = makeHost();
    const presets = new m.PresetController(host);
    const a = presets.create(), b = presets.create();
    expect(presets.bind(a.presetID, "primary")).toBe(true);
    expect(presets.bind(a.presetID, "primary")).toBe(false);
    expect(bound.primary).toBe(a.presetID);
    expect(presets.bind(b.presetID, "secondary")).toBe(true);
    expect(presets.bind(a.presetID, "primary", { toggle: true })).toBe(true);
    expect(presets.boundId("primary")).toBeNull();
    expect(presets.boundId("secondary")).toBe(b.presetID);
    expect(presets.bind("missing", "primary")).toBe(false);
});

test("nothing is bound while annotations take no edits", () => {
    const { host, state } = makeHost();
    const presets = new m.PresetController(host);
    const a = presets.create();
    state.editing = false;
    expect(presets.enabled).toBe(false);
    expect(presets.bind(a.presetID, "primary")).toBe(false);
});

test("ensureBound picks the first class, or creates one only where classes may be created", () => {
    let { host } = makeHost();
    let presets = new m.PresetController(host);
    expect(presets.all()).toHaveLength(0);
    const id = presets.ensureBound("primary");
    expect(presets.all().map(p => p.presetID)).toEqual([id]);
    expect(presets.boundId("primary")).toBe(id);
    expect(presets.ensureBound("primary")).toBe(id);

    ({ host } = makeHost({ presetModify: false }));
    presets = new m.PresetController(host);
    expect(presets.ensureBound("primary")).toBeNull();
    expect(presets.create()).toBeUndefined();
});

test("the drawing shape is the toolbar's tool: it is never written into a class", () => {
    const { host } = makeHost();
    const presets = new m.PresetController(host);
    const a = presets.create();
    expect(presets.updateField(a.presetID, "objectFactory", "rect")).toBe(false);
    expect(presets.updateField(a.presetID, "factoryID", "rect")).toBe(false);
    expect(a.factoryID).toBe("polygon");
    expect(presets.updateField(a.presetID, "category", "Tumor")).toBe(true);
    expect(presets.nameOf(a)).toBe("Tumor");
    expect(presets.updateField(a.presetID, "color", "#112233")).toBe(true);
    expect(presets.updateField(a.presetID, "grade", "2")).toBe(false);
    presets.addMeta(a.presetID, "Grade");
    expect(presets.updateField(a.presetID, "grade", "2")).toBe(true);
    expect(a.meta.grade).toEqual({ name: "Grade", value: "2" });
});

test("with class editing switched off every edit is refused, binding still works", () => {
    const { host, gl } = makeHost({ presetModify: false });
    const p = gl.presets.create("#ff0000", "Tumor");
    const presets = new m.PresetController(host);
    expect(presets.updateField(p.presetID, "category", "x")).toBe(false);
    expect(presets.addMeta(p.presetID, "a")).toBeNull();
    expect(presets.removeMeta(p.presetID, "category")).toBe(false);
    expect(presets.remove(p.presetID)).toBe(false);
    expect(presets.bind(p.presetID, "primary")).toBe(true);
});

test("a class still used by annotations is not removed, and the user is told", () => {
    const { host, state } = makeHost();
    const presets = new m.PresetController(host);
    const a = presets.create();
    state.inUse.add(a.presetID);
    toasts.length = 0;
    expect(presets.remove(a.presetID)).toBe(false);
    expect(toasts).toEqual([{ text: "errors.presetRemoveFail", level: "error" }]);
    state.inUse.clear();
    expect(presets.remove(a.presetID)).toBe(true);
    expect(presets.all()).toHaveLength(0);
});

test("rows carry the slot key of the first nine classes and dim what is not preferred", () => {
    const { host } = makeHost();
    const presets = new m.PresetController(host);
    new m.AnnotationShortcuts(host, presets, { classSlots: true, quickDrawShapes: false, quickDraw: [] });
    for (let i = 0; i < 10; i++) presets.create();
    const rows = presets.rows();
    expect(rows[0].slotKey).toBe("1");
    expect(rows[8].slotKey).toBe("9");
    expect(rows[9].slotKey).toBeNull();
    expect(rows[0].name).toBe("presets.unnamed");
    expect(rows.some(r => r.dimmed)).toBe(false);
    presets.setPreferred([rows[1].id]);
    expect(presets.rows().map(r => r.dimmed).slice(0, 3)).toEqual([true, false, true]);
    presets.setPreferred([]);
    expect(presets.isUnpreferred(rows[0].id)).toBe(false);
});

test("a group scope lists the shown group first, the rest apart, and slots follow that order", () => {
    const { host, bound } = makeHost();
    const presets = new m.PresetController(host);
    const shortcuts = new m.AnnotationShortcuts(host, presets, { classSlots: true, quickDrawShapes: false, quickDraw: [] });
    const [a, b, c] = [presets.create(), presets.create(), presets.create()].map(p => p.presetID);
    const picks = [];
    presets.setScope({
        groups: [{ id: "g1", name: "One", presetIds: [a] }, { id: "g2", name: "Two", presetIds: [c] }],
        selected: "g2",
        onSelect: id => picks.push(id),
    });
    expect(presets.rows().map(r => [r.id, r.other])).toEqual([[c, false], [a, true], [b, true]]);
    expect(shortcuts.selectSlot(0)).toBe(true);
    expect(bound.primary).toBe(c);

    presets.selectGroup(null);
    expect(picks).toEqual([null]);
    expect(presets.rows().map(r => [r.id, r.other])).toEqual([[a, false], [c, false], [b, true]]);
    presets.selectGroup("missing");
    expect(presets.scope.selected).toBeNull();

    presets.setScope(null);
    expect(presets.rows().map(r => r.id)).toEqual([a, b, c]);
    expect(presets.rows().some(r => r.other)).toBe(false);
});

test("a closed vocabulary locks the name and its field of classes that come from it", () => {
    const { host, state, gl } = makeHost();
    const presets = new m.PresetController(host);
    const free = gl.presets.create("#ff0000", "Mine");
    const owned = gl.presets.create("#00ff00", "Tumor");
    owned.meta.code = { name: "Code", value: "T" };
    expect(presets.vocabularyLocked).toBe(false);
    state.vocabulary = { ownerId: "x", metaKey: "code", values: [], allowFreeform: false };
    expect(presets.vocabularyLocked).toBe(true);
    expect(presets.lockOf(owned)).toEqual({ title: true, metaKeys: new Set(["code"]), reason: "presets.vocabularyLocked" });
    expect(presets.lockOf(free).title).toBe(false);
    state.vocabulary = { ...state.vocabulary, allowFreeform: true };
    expect(presets.lockOf(owned).title).toBe(false);
});

// ------------------------------------------------------------------ class slots

test("class slots: a digit binds the n-th class, Shift+digit gives it to the selection of that viewer", () => {
    const { host, layers, bound } = makeHost();
    const presets = new m.PresetController(host);
    const shortcuts = new m.AnnotationShortcuts(host, presets, { classSlots: true, quickDrawShapes: false, quickDraw: [] });
    const a = presets.create(), b = presets.create();
    expect(registered.get(m.slotShortcutId("select", 2)).defaultCombos).toEqual(["Digit2"]);
    expect(registered.get(m.slotShortcutId("assign", 2)).defaultCombos).toEqual(["Shift+Digit2"]);
    expect(registered.has(m.slotShortcutId("select", m.CLASS_SLOTS + 1))).toBe(false);

    registered.get(m.slotShortcutId("select", 2)).handler();
    expect(bound.primary).toBe(b.presetID);
    expect(shortcuts.selectSlot(5)).toBe(false);

    const records = new Map([[1, { presetId: a.presetID }], [2, { presetId: b.presetID }], [3, { presetId: a.presetID }]]);
    const calls = [];
    const viewer = {};
    layers.set(viewer, {
        selectedIds: () => [1, 2, 3],
        get: id => records.get(id),
        updateMany: (ids, fn, opts) => calls.push({ ids, opts, sample: fn({ presetId: "old" }) }),
    });
    // Annotations already of that class are left alone: no empty undo step.
    expect(registered.get(m.slotShortcutId("assign", 2)).handler({ viewer })).toBe(2);
    expect(calls).toEqual([{ ids: [1, 3], opts: { label: "preset", source: "user" }, sample: { presetId: b.presetID } }]);
    expect(shortcuts.assignSlot(1, {})).toBe(0);
    expect(shortcuts.assignSlot(7, viewer)).toBe(0);
});

test("a deployment can switch class slots and per-shape quick-draw off", () => {
    const { host, dispose } = makeHost();
    registered.clear();
    new m.AnnotationShortcuts(host, new m.PresetController(host), { classSlots: false, quickDrawShapes: false, quickDraw: [] });
    expect(Array.from(registered.keys())).toEqual(["annotations-gl.selectAll", "annotations-gl.draw"]);
    expect(registered.get("annotations-gl.selectAll").defaultCombos).toEqual(["Primary+KeyA"]);
    dispose();
    expect(registered.size).toBe(0);
});

// ------------------------------------------------------------------ quick-draw

test("quick-draw configuration: invalid entries are dropped, a session entry replaces the deployment's", () => {
    const specs = m.normalizeQuickDraw(
        [{ id: "tumor", factory: "polygon", preset: { index: 0 }, combo: "Digit1" }, { id: "bad" }, { factory: "rect" }, null,
            { id: "has space", factory: "rect" }, { id: "right", preset: "p9", side: "right", combo: ["KeyA", 5, ""] }],
        [{ id: "tumor", factory: "rect", preset: 2 }],
        "not a list");
    expect(specs).toEqual([
        { id: "tumor", button: "primary", combos: [], shape: "rect", presetIndex: 2 },
        { id: "right", button: "secondary", combos: ["KeyA"], presetId: "p9" },
    ]);
});

test("quick-draw switches to the shape and class, and returns to selecting after one annotation", async () => {
    const { host, gl, raise, bound } = makeHost();
    const presets = new m.PresetController(host);
    const a = presets.create(), b = presets.create();
    const shortcuts = new m.AnnotationShortcuts(host, presets, { classSlots: false, quickDrawShapes: true, quickDraw: [] });
    expect(registered.get("annotations-gl.quickdraw.shape.rect").defaultCombos).toEqual([]);

    expect(shortcuts.fire({ id: "x", shape: "rect", presetIndex: 1, button: "primary", combos: [] })).toBe(true);
    expect(gl.toolId).toBe("rect");
    expect(bound.primary).toBe(b.presetID);
    expect(shortcuts.armed).toBe(true);
    raise("annotation-drawn", { id: 1 });
    await Promise.resolve();
    expect(gl.toolId).toBe("select");
    expect(shortcuts.armed).toBe(false);

    // Leaving the shape by hand disarms: a later annotation must not throw the user out of a tool.
    shortcuts.fire({ id: "x", shape: "polygon", button: "primary", combos: [] });
    gl.setTool("point");
    expect(shortcuts.armed).toBe(false);
    raise("annotation-drawn", { id: 2 });
    await Promise.resolve();
    expect(gl.toolId).toBe("point");
    void a;
});

test("quick-draw says why it cannot run: a missing class, a shape not offered, no class at all", () => {
    const { host, gl } = makeHost({ shapes: ["polygon"], presetModify: false });
    const presets = new m.PresetController(host);
    const shortcuts = new m.AnnotationShortcuts(host, presets, { classSlots: false, quickDrawShapes: false, quickDraw: [] });
    toasts.length = 0;
    expect(shortcuts.fire({ id: "a", shape: "polygon", presetId: "gone", button: "primary", combos: [] })).toBe(false);
    expect(shortcuts.fire({ id: "b", shape: "rect", button: "primary", combos: [] })).toBe(false);
    expect(shortcuts.fire({ id: "c", shape: "polygon", button: "primary", combos: [] })).toBe(false);
    expect(toasts.map(t => t.text)).toEqual(["quickDraw.presetUnavailable", "quickDraw.shapeUnavailable", "quickDraw.noPreset"]);
    expect(gl.toolId).toBe("select");

    // A class alone keeps the shape last drawn with, or takes the first one offered.
    const p = gl.presets.create("#ff0000", "Tumor");
    expect(shortcuts.fire({ id: "d", presetId: p.presetID, button: "secondary", combos: [] })).toBe(true);
    expect(gl.toolId).toBe("polygon");
    expect(gl.boundPresetId("secondary")).toBe(p.presetID);
});

// ------------------------------------------------------------------ small parsers

test("toolbar slots: every tool has one home, unknown tools are extensions", () => {
    const shapes = ["polygon", "rect"];
    expect(m.toolSlot("select-lasso", shapes)).toBe("select");
    expect(m.toolSlot("rect", shapes)).toBe("shape");
    expect(m.toolSlot("ellipse", shapes)).toBe("custom");
    expect(m.toolSlot("brush-remove", shapes)).toBe("brush");
    expect(m.toolSlot("magic-wand", shapes)).toBe("auto");
    expect(m.toolSlot("edit", shapes)).toBe("edit");
    expect(m.toolSlot("sam-segment", shapes)).toBe("custom");
});

test("filter inputs: ids and rectangles are taken only when they are well-formed", () => {
    expect(m.parseIds("12, 15 18;12,abc,-3,0, 1e3")).toEqual([12, 15, 18]);
    expect(m.parseIds("")).toEqual([]);
    expect(m.parseRect("1", "2", "30", "40")).toEqual({ x: 1, y: 2, width: 30, height: 40 });
    expect(m.parseRect("1", "2", "0", "40")).toBeNull();
    expect(m.parseRect("1", "", "30", "40")).toBeNull();
    expect(m.parseRect("a", "2", "30", "40")).toBeNull();
    expect(m.parseRect("-5", "-5", "10", "10")).toEqual({ x: -5, y: -5, width: 10, height: 10 });
});

test("the UI binds the keys users know: Q selects, the drawing tools act while their key is held", () => {
    const { host, state } = makeHost();
    new m.AnnotationShortcuts(host, new m.PresetController(host), { classSlots: false, quickDrawShapes: false, quickDraw: [] });
    expect(state.toolKeys.select).toBe("KeyQ");
    expect(state.toolKeys["brush-add"]).toEqual({ combo: "KeyE", hold: true });
    expect(state.toolKeys["magic-wand"]).toEqual({ combo: "KeyT", hold: true });
    expect(Object.keys(state.toolKeys).sort()).toEqual(
        ["brush-add", "brush-correct", "brush-remove", "fixed-area", "magic-wand", "select", "viewport-segmentation"]);
});

test("holding the draw key lends the last used shape and gives the previous tool back on release", () => {
    const { host, gl } = makeHost();
    const presets = new m.PresetController(host);
    new m.AnnotationShortcuts(host, presets, { classSlots: false, quickDrawShapes: false, quickDraw: [] });
    const draw = registered.get("annotations-gl.draw");
    expect(draw.type).toBe("hold");
    expect(draw.defaultCombos).toEqual(["KeyW"]);
    // Nothing drawn with yet: the first shape offered.
    draw.onPress();
    expect(gl.toolId).toBe("polygon");
    expect(presets.boundId("primary")).not.toBeNull();
    draw.onRelease();
    expect(gl.toolId).toBe("select");
    // The shape the user picked is the one that comes back.
    gl.setTool("rect");
    gl.setTool("edit");
    draw.onPress();
    expect(gl.toolId).toBe("rect");
    draw.onRelease();
    expect(gl.toolId).toBe("edit");
    // Already drawing: the key has nothing to lend, and releasing it takes nothing away.
    gl.setTool("point");
    draw.onPress();
    draw.onRelease();
    expect(gl.toolId).toBe("point");
});
