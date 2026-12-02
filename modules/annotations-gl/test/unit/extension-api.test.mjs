/**
 * The extension surface: custom shape kinds, custom tools, per-annotation
 * styles, custom properties, change guards and owner-keyed visibility — what a
 * plugin uses instead of the fabric module's factories, modes and policies.
 * Driven headless (no WebGL context), so CPU behaviour and the data handed to
 * the GPU are pinned, not pixels.
 */
import { test, expect, stubDocument } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("extension-api");
// Assigned, not defaulted: a suite earlier in this worker may have left a manually
// pumped rAF behind (`installBrowserGlobals`), and a frame that never fires hangs the layer.
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
});
// One bundle: KINDS and PROPS are page-wide singletons the layer must share with the test.
const m = await buildFrom("ext-entry", `
    export {GLAnnotationLayer} from "./layer";
    export {PresetRegistry} from "./presets";
    export {LabelProviders} from "./labels";
    export {PillSlots} from "./pill";
    export {ToolRegistry} from "./tool-registry";
    export {BUILTIN_TOOLS, Tool, CreateTool, handlesOf, dragHandle} from "./tools";
    export {StyleRegistry, STYLE_COLUMNS} from "./styles";
    export {GuardRegistry} from "./guards";
    export {KINDS} from "./kinds";
    export {PROPS} from "./props";
    export {ellipseRing} from "./geometry";
    export {encodeNative, decodeNative} from "./formats/native";
    export {encodeGeoJSON, decodeGeoJSON} from "./formats/geojson";
    export {geometryToWire, geometryFromWire, typeOfKind} from "./scripting/shared";
    export {fixedAreaTool} from "./ext/fixed-area";
    export {Flag} from "./types";
`);
test.afterAll(cleanup);

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, POINT: 5 };

/** A circle: three parameters, an area, one radius handle. */
const CIRCLE = m.KINDS.register({
    id: "circle",
    base: "area",
    icon: "ph-circle",
    paramLayout: ["cx", "cy", "r"],
    normalize(rec) {
        const p = rec.params;
        if (!p || ![p.cx, p.cy, p.r].every(Number.isFinite) || !(p.r > 0)) return null;
        return { rings: [m.ellipseRing({ cx: p.cx, cy: p.cy, rx: p.r, ry: p.r, angle: 0 }, 32)], params: [p.cx, p.cy, p.r] };
    },
    handles: rec => [{ kind: "custom", ring: 0, index: 0, x: rec.params.cx + rec.params.r, y: rec.params.cy }],
    drag(rec, _h, p) {
        const r = Math.max(1e-3, Math.hypot(p.x - rec.params.cx, p.y - rec.params.cy));
        const params = { ...rec.params, r };
        return { ...rec, params, rings: [m.ellipseRing({ cx: params.cx, cy: params.cy, rx: r, ry: r, angle: 0 }, 32)] };
    },
});
const circle = (cx, cy, r, extra = {}) => ({ type: CIRCLE, rings: [], params: { cx, cy, r }, ...extra });
const rect = (x, y, w = 10, h = 10, extra = {}) => ({ type: S.RECT, rings: [], params: { x, y, w, h, angle: 0 }, ...extra });

function makeLayer({ canEdit = true } = {}) {
    const doc = stubDocument({ width: 800, height: 600 });
    const viewer = {
        canvas: doc.createElement("div"),
        addHandler() {}, removeHandler() {},
        world: { getItemAt: () => null },
    };
    const events = [], notices = [];
    const presets = new m.PresetRegistry();
    const a = presets.create("#ff0000", "Tumor");
    const b = presets.create("#00ff00", "Stroma");
    const tools = new m.ToolRegistry();
    for (const desc of m.BUILTIN_TOOLS) tools.register(desc, true);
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
        activePresetId: () => a.presetID,
        canEdit: () => canEdit,
        interactive: () => true,
        t: key => key,
        onLayerChanged() {},
        markDirty() {},
        log() {},
    };
    const layer = new m.GLAnnotationLayer(host, viewer);
    return { layer, host, events, notices, presets, tools, a, b };
}

// ------------------------------------------------------------------ kinds

test("kind registry: built-ins keep their codes, a custom kind gets the next one and cannot be replaced", () => {
    expect(m.KINDS.byId("rect").code).toBe(3);
    expect(m.KINDS.byId("RECT").code).toBe(3);
    expect(CIRCLE).toBeGreaterThan(10);
    expect(m.KINDS.get(CIRCLE)).toMatchObject({ id: "circle", base: "area", builtin: false });
    // Same id again: the existing code, never a second kind under one name.
    expect(m.KINDS.register({ id: "circle", base: "path" })).toBe(CIRCLE);
    expect(m.KINDS.get(CIRCLE).base).toBe("area");
    expect(() => m.KINDS.register({ id: "Bad Id", base: "area" })).toThrow();
    expect(() => m.KINDS.register({ id: "glyph", base: "text" })).toThrow();
    expect(() => m.KINDS.register({ id: "needs-normalize", base: "area", paramLayout: ["a"] })).toThrow();
    expect(() => m.KINDS.register({ id: "too-many", base: "area", paramLayout: ["a", "b", "c", "d", "e", "f", "g"], normalize: () => null })).toThrow();
});

test("a custom kind is stored, hit, measured and read back with its parameters", () => {
    const { layer } = makeLayer();
    const [id] = layer.add([circle(100, 100, 50)]);
    const rec = layer.get(id);
    expect(rec.type).toBe(CIRCLE);
    expect(rec.params).toEqual({ cx: 100, cy: 100, r: 50 });
    expect(rec.rings[0].length).toBe(64);
    expect(layer.hitTest(100, 100)).toEqual([id]);
    expect(layer.hitTest(100, 200)).toEqual([]);
    // 32-gon inscribed in r=50: a little under πr².
    const area = layer.metrics(id).areaPx;
    expect(area).toBeGreaterThan(7700);
    expect(area).toBeLessThan(Math.PI * 2500);
    // The kind validates its own input.
    expect(layer.add([circle(0, 0, -1), circle(NaN, 0, 5), { type: CIRCLE, rings: [[0, 0, 1, 1, 2, 0]] }])).toEqual([]);
    expect(layer.add([{ type: 250, rings: [[0, 0, 1, 1, 2, 0]] }])).toEqual([]);
});

test("a custom kind brings its own edit handle", () => {
    const { layer } = makeLayer();
    const [id] = layer.add([circle(0, 0, 10)]);
    const rec = layer.get(id);
    const handles = m.handlesOf(rec);
    expect(handles).toMatchObject([{ kind: "custom", x: 10, y: 0 }]);
    const dragged = m.dragHandle(rec, handles[0], { x: 0, y: 30 });
    expect(dragged.params.r).toBe(30);
    layer.update(id, { params: dragged.params });
    expect(layer.get(id).params.r).toBe(30);
    expect(layer.bbox(id).maxX).toBeCloseTo(30, 3);
});

test("a custom kind round-trips through both formats and the scripting wire shape", () => {
    const { layer } = makeLayer();
    layer.add([circle(40, 60, 20, { uid: "c1" })]);
    for (const [encode, decode] of [
        [mod => m.encodeNative(mod, "0.1.0"), m.decodeNative],
        [mod => m.encodeGeoJSON(mod), m.decodeGeoJSON],
    ]) {
        const decoded = decode(encode(layer.exportModel()));
        expect(decoded.skipped).toBe(0);
        expect(decoded.objects).toHaveLength(1);
        expect(decoded.objects[0]).toMatchObject({ type: CIRCLE, uid: "c1", params: { cx: 40, cy: 60, r: 20 } });
    }
    expect(m.typeOfKind("circle")).toBe(CIRCLE);
    const wire = m.geometryToWire(layer.get(layer.idOfUid("c1")));
    expect(wire).toEqual({ cx: 40, cy: 60, r: 20 });
    expect(m.geometryFromWire(CIRCLE, wire)).toMatchObject({ type: CIRCLE, params: { cx: 40, cy: 60, r: 20 } });
    expect(m.geometryFromWire(CIRCLE, { cx: 1, cy: 2 })).toBeNull();
});

test("a file with a kind this page does not know keeps its geometry and its kind on re-export", () => {
    const nativeFile = JSON.stringify({ objects: [{
        type: "gl-kind", factoryID: "star", glBase: "area", presetID: "p",
        glRings: [[0, 0, 10, 0, 5, 10]], glParams: { points: 5, label: "x" },
    }] });
    const decoded = m.decodeNative(nativeFile);
    expect(decoded.objects[0]).toMatchObject({ type: S.POLYGON, foreign: { kind: "star", params: { points: 5, label: "x" } } });
    const { layer } = makeLayer();
    layer.importModel(decoded, true);
    const again = JSON.parse(m.encodeNative(layer.exportModel(), "0.1.0")).objects[0];
    expect(again).toMatchObject({ type: "gl-kind", factoryID: "star", glBase: "area", glParams: { points: 5, label: "x" } });
    expect(again.glRings).toEqual([[0, 0, 10, 0, 5, 10]]);

    const geo = JSON.parse(m.encodeGeoJSON(layer.exportModel()));
    expect(geo.features[0].properties).toMatchObject({ factoryID: "star", xopatParams: { points: 5, label: "x" } });
    expect(m.decodeGeoJSON(geo).objects[0]).toMatchObject({ type: S.POLYGON, foreign: { kind: "star" } });
    // A hostile kind name does not ride along.
    const bad = m.decodeGeoJSON({ type: "Feature", geometry: { type: "Point", coordinates: [1, 2] }, properties: { factoryID: "<img onerror=x>" } });
    expect(bad.objects[0].foreign).toBeUndefined();
});

// ------------------------------------------------------------------ tools

class ProbeTool extends m.Tool {
    id = "probe";
    cursor = "cell";
    allow = true;
    log = [];
    onActivate() { this.log.push("on"); return this.allow; }
    onDeactivate() { this.log.push("off"); }
    cancel() { this.log.push("cancel"); }
    onClick(p) { return this.host.create({ type: S.POINT, rings: [[p.x, p.y]], params: { x: p.x, y: p.y } }) >= 0; }
}

test("tool registry: ordering, duplicates, removal falls back to select", () => {
    const { layer, tools } = makeLayer();
    expect(tools.list()[0].id).toBe("select");
    const off = tools.register({ id: "probe", icon: "ph-crosshair", order: 15, create: h => new ProbeTool(h) });
    expect(tools.list().map(t => t.id).slice(0, 6)).toEqual(["select", "select-rect", "select-lasso", "edit", "polygon", "probe"]);
    expect(() => tools.register({ id: "probe", icon: "ph-x", create: () => null })).toThrow();
    expect(() => tools.register({ id: "no-create", icon: "ph-x" })).toThrow();
    // An icon that is not a Phosphor class is replaced, never rendered as given.
    const offIcon = tools.register({ id: "odd-icon", icon: 'x" onload="y', create: h => new ProbeTool(h) });
    expect(tools.get("odd-icon").icon).toBe("ph-cursor-click");
    offIcon();

    expect(layer.setTool("probe")).toBe(true);
    expect(layer.tool.id).toBe("probe");
    expect(layer.viewer.canvas.style.cursor).toBe("cell");
    off();
    expect(layer.tool.id).toBe("select");
    expect(layer.setTool("probe")).toBe(false);
});

test("a tool may refuse activation; lifecycle hooks run in order", () => {
    const { layer, tools } = makeLayer();
    tools.register({ id: "probe", icon: "ph-crosshair", create: h => new ProbeTool(h) });
    const probe = layer.toolById("probe");
    probe.allow = false;
    expect(layer.setTool("probe")).toBe(false);
    expect(layer.tool.id).toBe("select");
    probe.allow = true;
    probe.log.length = 0;
    expect(layer.setTool("probe")).toBe(true);
    expect(layer.setTool("select")).toBe(true);
    expect(probe.log).toEqual(["on", "cancel", "off"]);
});

test("a tool creates through the host: preset override, 'annotation-drawn' names the tool", async () => {
    const { layer, tools, events, b } = makeLayer();
    class Stamp extends m.Tool {
        id = "stamp";
        onClick(p) { return this.host.create(rect(p.x, p.y), { presetId: b.presetID, select: false }) >= 0; }
    }
    tools.register({ id: "stamp", icon: "ph-stamp", create: h => new Stamp(h) });
    layer.setTool("stamp");
    expect(layer.tool.onClick({ x: 5, y: 5 }, {})).toBe(true);
    await layer.whenSettled();
    await Promise.resolve();
    const drawn = events.find(e => e.name === "annotation-drawn");
    expect(drawn).toMatchObject({ tool: "stamp" });
    expect(layer.get(drawn.id)).toMatchObject({ presetId: b.presetID });
    expect(layer.selectedIds()).toEqual([]);
});

test("reference tool: fixed-area drops a box of the set size centred on the click", async () => {
    const { layer, tools, events } = makeLayer();
    const options = { width: 200, height: 100 };
    tools.register(m.fixedAreaTool("annotations-gl", options));
    expect(tools.get("fixed-area")).toMatchObject({ titleKey: "annotations-gl:tools.fixedArea.title" });
    layer.setTool("fixed-area");
    layer.tool.onClick({ x: 1000, y: 500 }, {});
    await layer.whenSettled();
    await Promise.resolve();
    const id = events.find(e => e.name === "annotation-drawn").id;
    expect(layer.get(id).params).toEqual({ x: 900, y: 450, w: 200, h: 100, angle: 0 });
    // Size is clamped, never trusted.
    expect(m.fixedAreaTool("x", { width: -5, height: Infinity })).toBeTruthy();
});

// ------------------------------------------------------------------ styles

test("styles: interned in a table, column 0 inherits, redefinition reuses a freed column", () => {
    const styles = new m.StyleRegistry();
    const off = styles.define("processing", { color: "#0000ff", fillOpacity: 0, strokeScale: 1.5, dash: [4, 3], dashSpeed: 20 });
    styles.define("failed", { strokeOpacity: 0.5 });
    expect(() => styles.define("failed", {})).toThrow();
    const i = styles.indexOf("processing");
    expect(i).toBe(1);
    const t = styles.table();
    const W = m.STYLE_COLUMNS * 4;
    // column 0 = no style: no colour, inherit both opacities, scale 1, solid.
    expect(Array.from(t.subarray(0, 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(t.subarray(W, W + 4))).toEqual([-1, -1, 1, 0]);
    expect(Array.from(t.subarray(i * 4, i * 4 + 4))).toEqual([0, 0, 1, 1]);
    expect(Array.from(t.subarray(W + i * 4, W + i * 4 + 4))).toEqual([0, -1, 1.5, 4]);
    expect(Array.from(t.subarray(2 * W + i * 4, 2 * W + i * 4 + 2))).toEqual([3, 20]);
    expect(styles.forcesFill).toBe(false);
    expect(styles.forcesStroke).toBe(true);
    // Hostile values are clamped or dropped.
    styles.update("failed", { color: "javascript:x", fillOpacity: 9, strokeScale: 1e9, dash: [NaN, 2], dashSpeed: 5 });
    expect(styles.get("failed")).toMatchObject({ color: null, fillOpacity: 1, strokeScale: 8, dash: null, dashSpeed: 0 });
    const rev = styles.revision;
    off();
    expect(styles.revision).toBeGreaterThan(rev);
    expect(styles.indexOf("processing")).toBe(0);
    styles.define("again", {});
    expect(styles.indexOf("again")).toBe(1);
});

test("layer.setStyle is transient, per annotation, and released with the annotation or the style", () => {
    const { layer, host } = makeLayer();
    const off = host.styles.define("processing", { dash: [4, 3] });
    host.styles.define("done", { color: "#00ff00" });
    const ids = layer.add([rect(0, 0), rect(100, 0), rect(200, 0)]);
    expect(layer.setStyle(ids, "nope")).toBe(false);
    expect(layer.setStyle([ids[0], ids[1]], "processing")).toBe(true);
    layer.setStyle([ids[2]], "done");
    expect(layer.styleOf(ids[0])).toBe("processing");
    expect(layer.idsWithStyle("processing")).toEqual([ids[0], ids[1]]);
    // What the GPU reads: one byte per slot.
    expect(layer.renderer.style[layer.store.slotOf(ids[0])]).toBe(host.styles.indexOf("processing"));
    // Not part of the record, hence not of history or export.
    expect(layer.get(ids[0]).style).toBeUndefined();
    expect(JSON.stringify(layer.exportModel())).not.toContain("processing");

    layer.remove([ids[1]]);
    expect(layer.idsWithStyle("processing")).toEqual([ids[0]]);
    layer.setStyle([ids[0]], null);
    expect(layer.styleOf(ids[0])).toBeNull();
    layer.setStyle([ids[0]], "processing");
    // Removing the definition frees its column: nothing may keep pointing at it.
    off();
    expect(layer.styleOf(ids[0])).toBeNull();
    expect(layer.renderer.style[layer.store.slotOf(ids[0])]).toBe(0);
    expect(layer.styleOf(ids[2])).toBe("done");
    layer.clearStyle();
    expect(layer.styleOf(ids[2])).toBeNull();
});

// ------------------------------------------------------------------ props

test("custom properties: only declared names survive, typed, through history and both formats", () => {
    const off = m.PROPS.register("test-owner", { jobId: "string", score: "number", tags: "json", even: v => v % 2 === 0 });
    try {
        expect(() => m.PROPS.register("other", { jobId: "string" })).toThrow();
        expect(() => m.PROPS.register("test-owner", { presetID: "string" })).toThrow();
        expect(() => m.PROPS.register("test-owner", { __proto__x: "nope" })).toThrow();
        const { layer } = makeLayer();
        const [id] = layer.add([rect(0, 0, 10, 10, { props: {
            jobId: "j-1", score: "not a number", tags: ["a", { b: 1 }], even: 3, smuggled: "x",
        } })]);
        expect(layer.get(id).props).toEqual({ jobId: "j-1", tags: ["a", { b: 1 }] });
        layer.update(id, { props: { jobId: "j-2", even: 4 } });
        expect(layer.get(id).props).toEqual({ jobId: "j-2", even: 4 });

        const nativeObj = JSON.parse(m.encodeNative(layer.exportModel(), "0.1.0")).objects[0];
        expect(nativeObj).toMatchObject({ jobId: "j-2", even: 4 });
        expect(m.decodeNative({ objects: [{ ...nativeObj, smuggled: 1 }] }).objects[0].props).toEqual({ jobId: "j-2", even: 4 });
        const geo = JSON.parse(m.encodeGeoJSON(layer.exportModel()));
        expect(geo.features[0].properties).toMatchObject({ jobId: "j-2", even: 4 });
        expect(m.decodeGeoJSON(geo).objects[0].props).toEqual({ jobId: "j-2", even: 4 });
        // Not plain JSON, or too large: dropped, not truncated into something else.
        const [big] = layer.add([rect(50, 50, 10, 10, { props: { tags: "x".repeat(20000), jobId: "y".repeat(5000) } })]);
        expect(layer.get(big).props).toBeUndefined();
    } finally {
        off();
    }
    const { layer } = makeLayer();
    const [id] = layer.add([rect(0, 0, 10, 10, { props: { jobId: "j-1" } })]);
    expect(layer.get(id).props).toBeUndefined();
});

// ------------------------------------------------------------------ guards

test("guards: refuse, give a reason, stamp a record; a throwing guard refuses", () => {
    const { layer, host, events, notices } = makeLayer();
    const off = m.PROPS.register("guard-owner", { jobId: "string" });
    try {
        const offStamp = host.guards.register("stamper", c => c.kind === "create" ? { ...c.after, props: { jobId: "stamped" } } : true);
        const [id] = layer.add([rect(0, 0)]);
        expect(layer.get(id).props).toEqual({ jobId: "stamped" });
        offStamp();

        host.guards.register("job", c => c.before?.props?.jobId === "stamped" && c.kind !== "create"
            ? { reason: "A job is running on this annotation." } : true);
        events.length = 0;
        expect(layer.update(id, { params: { x: 5, y: 5, w: 10, h: 10, angle: 0 } })).toBe(true);
        expect(layer.get(id).params.x).toBe(0);
        expect(events.find(e => e.name === "annotation-refused")).toMatchObject({
            ids: [id], kind: "update", source: "api", ownerId: "job", reason: "A job is running on this annotation.",
        });
        // API calls are not the user's gesture: no toast.
        expect(notices).toEqual([]);

        // Mixed batch: the refused record stays, the others go.
        const [other] = layer.add([rect(100, 100, 10, 10, { props: { jobId: "free" } })]);
        layer.remove([id, other]);
        expect(layer.get(id)).not.toBeNull();
        expect(layer.get(other)).toBeNull();

        // The user's own gesture is answered where they made it.
        layer.select([layer.store.slotOf(id)], "replace");
        layer.removeSelection();
        expect(layer.get(id)).not.toBeNull();
        expect(notices).toEqual(["A job is running on this annotation."]);

        host.guards.register("broken", () => { throw new Error("boom"); });
        expect(layer.add([rect(300, 300)])).toEqual([]);
    } finally {
        off();
    }
});

test("guards see a refused interactive edit: the annotation reappears unchanged", () => {
    const { layer, host } = makeLayer();
    const [id] = layer.add([rect(0, 0)]);
    const slot = layer.store.slotOf(id);
    host.guards.register("frozen", c => c.kind !== "update");
    const work = layer.beginEdit([slot]);
    expect(layer.renderer.transient[slot] & m.Flag.HIDDEN).toBe(m.Flag.HIDDEN);
    work.set(slot, { ...work.get(slot), params: { x: 50, y: 50, w: 10, h: 10, angle: 0 } });
    layer.commitEdit();
    expect(layer.renderer.transient[slot] & m.Flag.HIDDEN).toBe(0);
    expect(layer.get(id).params.x).toBe(0);
});

// ------------------------------------------------------------------ visibility, read-only, highlight

test("visibility owners compose: an annotation shows only while nobody hides it", () => {
    const { layer } = makeLayer();
    const [a, b] = layer.add([rect(0, 0), rect(100, 100)]);
    layer.setVisible([a, b], false, "jobs");
    layer.setVisible([a], false, "recorder");
    expect(layer.isFiltered(a)).toBe(true);
    expect(layer.hitTest(5, 5)).toEqual([]);
    layer.clearFilter("jobs");
    expect(layer.isFiltered(a)).toBe(true);
    expect(layer.isFiltered(b)).toBe(false);
    layer.setVisible([a], true, "recorder");
    expect(layer.isFiltered(a)).toBe(false);
    expect(layer.hitTest(5, 5)).toEqual([a]);
    layer.setVisible([a], false);
    layer.clearFilter();
    expect(layer.isFiltered(a)).toBe(false);
});

test("read-only can be imposed without an undo step; highlight is a single slot", () => {
    const { layer } = makeLayer();
    const [a, b] = layer.add([rect(0, 0), rect(100, 100)]);
    layer.setFlags([a], { readOnly: true }, { history: false });
    expect(layer.get(a).readOnly).toBe(true);
    expect(layer.isEditable(layer.store.slotOf(a))).toBe(false);
    expect(layer.isEditable(layer.store.slotOf(b))).toBe(true);

    layer.highlight(a);
    layer.highlight(b);
    expect(layer.renderer.extra[layer.store.slotOf(a)]).toBe(0);
    expect(layer.renderer.extra[layer.store.slotOf(b)]).toBe(1);
    layer.remove([b]);
    layer.highlight(null);
    expect(Array.from(layer.renderer.extra).every(v => v === 0)).toBe(true);
});
