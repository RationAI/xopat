/**
 * The interaction model: which tool lets the slide navigate, that selecting
 * never edits, and the bulk selection tools. Driven through the viewer's own
 * `canvas-*` events (simulated), because the navigation lock lives in how the
 * layer answers them — not in any one tool.
 */
import { test, expect, installVan } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";
// The core's region frames (`viewer.regionFrames`), as the loader attaches them.
const { RegionFrames } = await import("../../../../src/classes/app/viewer-region-frames.ts");

const { buildFrom, cleanup } = makeBuilder("interaction-modes");
// Assigned, not defaulted: a suite earlier in this worker may have left a manually
// pumped rAF behind (`installBrowserGlobals`), and a frame that never fires hangs the layer.
const previousFrame = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);
test.afterAll(() => {
    globalThis.requestAnimationFrame = previousFrame.raf;
    globalThis.cancelAnimationFrame = previousFrame.caf;
});

// The real van.js over the harness document: the in-place text editor is built with it.
const dom = await installVan({ width: 800, height: 600 });

const stack = [];
const previous = { ctx: globalThis.APPLICATION_CONTEXT, osd: globalThis.OpenSeadragon };
globalThis.APPLICATION_CONTEXT = {
    history: {
        isRecordingEnabled: true,
        push(forward, backward) { forward(); stack.push({ forward, backward }); return Promise.resolve(); },
    },
};
// Enough of OpenSeadragon for the layer to map viewer pixels to image pixels 1:1.
globalThis.OpenSeadragon = { Point: class { constructor(x, y) { this.x = x; this.y = y; } } };

const m = await buildFrom("modes-entry", `
    export {GLAnnotationLayer} from "./layer";
    export {PresetRegistry} from "./presets";
    export {LabelProviders} from "./labels";
    export {PillSlots} from "./pill";
    export {ToolRegistry} from "./tool-registry";
    export {BUILTIN_TOOLS, Tool} from "./tools";
    export {StyleRegistry} from "./styles";
    export {GuardRegistry} from "./guards";
`);
test.afterAll(() => {
    cleanup();
    dom.restore();
    globalThis.APPLICATION_CONTEXT = previous.ctx;
    globalThis.OpenSeadragon = previous.osd;
});

const S = { POLYGON: 1, RECT: 3 };
const rect = (x, y, w = 10, h = 10) => ({ type: S.RECT, rings: [], params: { x, y, w, h, angle: 0 } });

/**
 * `coreFrames: false` = a core without `viewer.regionFrames` (the engine's fallback);
 * `flipped` = the viewport is mirrored (800 px wide canvas); `slide: false` = nothing open.
 */
function makeLayer({ coreFrames = true, flipped = false, slide = true } = {}) {
    const logs = [];
    const handlers = new Map(), priorities = new Map();
    const viewer = {
        canvas: dom.document.createElement("div"),
        addHandler(name, fn, _data, priority = 0) {
            handlers.set(name, [...(handlers.get(name) ?? []), fn]);
            priorities.set(name, priority);
        },
        removeHandler() {},
        viewport: { pixelFromPoint: p => p, getFlip: () => flipped, getContainerSize: () => ({ x: 800, y: 600 }) },
        world: slide
            ? { getItemCount: () => 1, getItemAt: () => ({ imageToViewportCoordinates: p => p }) }
            : { getItemCount: () => 0, getItemAt: () => null },
    };
    if (coreFrames) viewer.regionFrames = new RegionFrames(viewer);
    const events = [];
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
            buildBudgetMs: 10, gpuBudgetBytes: 1 << 20, brushPx: 20, textPx: 16, hitTolerancePx: 2, snapEnabled: false, snapPx: 10,
            labelMaxCount: 300, labelMinPx: 24, showLabels: false, commentsEnabled: false },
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
        markDirty() {},
        log: (level, ...args) => logs.push({ level, text: args.join(" ") }),
    };
    layer = new m.GLAnnotationLayer(host, viewer);
    /** Raise a viewer event the way OpenSeadragon does; returns the event object the handlers saw. */
    const fire = (name, x, y, extra = {}) => {
        const e = { position: { x, y }, originalEvent: {}, quick: true, ...extra };
        for (const fn of handlers.get(name) ?? []) fn(e);
        return e;
    };
    /** A whole press → drag… → release → click gesture. */
    const gesture = (points, extra = {}) => {
        const [first, ...rest] = points;
        const out = { press: fire("canvas-press", first[0], first[1], extra), drags: [] };
        for (const [x, y] of rest) out.drags.push(fire("canvas-drag", x, y, extra));
        const [lx, ly] = points[points.length - 1];
        out.dragEnd = fire("canvas-drag-end", lx, ly, extra);
        out.release = fire("canvas-release", lx, ly, extra);
        out.click = fire("canvas-click", lx, ly, { quick: points.length === 1, ...extra });
        return out;
    };
    return { layer, host, events, tools, fire, gesture, handlers, priorities, logs, viewer };
}

const settle = () => new Promise(r => setTimeout(r, 5));

// ------------------------------------------------------------------ navigation lock

test("the select tool navigates: an unclaimed press, drag and click reach the viewer", () => {
    const { layer, gesture, fire } = makeLayer();
    expect(layer.tool.id).toBe("select");
    expect(layer.tool.navigation).toBe("on");
    const g = gesture([[400, 300], [450, 320]]);
    expect(g.press.preventDefaultAction).toBeUndefined();
    expect(g.drags[0].preventDefaultAction).toBeUndefined();
    expect(g.dragEnd.preventDefaultAction).toBeUndefined();
    expect(gesture([[400, 300]]).click.preventDefaultAction).toBeUndefined();
    expect(fire("canvas-double-click", 400, 300).preventDefaultAction).toBeUndefined();
    expect(fire("canvas-scroll", 400, 300, { scroll: 1 }).preventDefaultAction).toBeUndefined();
});

test("a drawing tool holds the slide still for every gesture, used or not; the wheel still zooms", () => {
    const { layer, gesture, fire } = makeLayer();
    // The point tool has no use for a drag — it must not turn into a pan.
    expect(layer.setTool("point")).toBe(true);
    expect(layer.tool.navigation).toBe("zoom");
    const g = gesture([[400, 300], [460, 300], [520, 300]]);
    expect(g.press.preventDefaultAction).toBe(true);
    expect(g.drags.every(e => e.preventDefaultAction === true)).toBe(true);
    expect(g.dragEnd.preventDefaultAction).toBe(true);
    expect(g.click.preventDefaultAction).toBe(true);
    expect(layer.count).toBe(0);   // released far from the press: not a click

    expect(fire("canvas-double-click", 400, 300).preventDefaultAction).toBe(true);
    expect(fire("canvas-scroll", 400, 300, { scroll: 1 }).preventDefaultAction).toBeUndefined();
    const pinch = fire("canvas-pinch", 400, 300);
    expect(pinch.preventDefaultPanAction).toBe(true);
    expect(pinch.preventDefaultZoomAction).toBeUndefined();
});

test("a polygon keeps the slide still between vertices and finishes on double-click without zooming", async () => {
    const { layer, gesture, fire } = makeLayer();
    layer.setTool("polygon");
    for (const [x, y] of [[100, 100], [200, 100], [200, 200]]) gesture([[x, y]]);
    // A drag between two vertices: the fabric module's reliability, kept.
    const stray = gesture([[300, 300], [380, 360]]);
    expect(stray.drags[0].preventDefaultAction).toBe(true);
    expect(layer.tool.busy).toBe(true);
    gesture([[100, 200]]);
    gesture([[100, 200]]);
    expect(fire("canvas-double-click", 100, 200).preventDefaultAction).toBe(true);
    await settle();
    expect(layer.count).toBe(1);
    expect(layer.tool.busy).toBe(false);
});

test("with the slide held still a slow click is still a click; a release elsewhere is not", async () => {
    const { layer, gesture } = makeLayer();
    layer.setTool("point");
    gesture([[100, 100]], { quick: false });          // slow: OSD would not call it quick
    await settle();
    expect(layer.count).toBe(1);
    gesture([[100, 100], [103, 102]]);                // a wobble within tolerance
    await settle();
    expect(layer.count).toBe(2);
    gesture([[100, 100], [140, 100]]);
    await settle();
    expect(layer.count).toBe(2);
});

test("navigation 'off' stops the wheel and the pinch zoom too", () => {
    const { layer, tools, fire } = makeLayer();
    class Frozen extends m.Tool { id = "frozen"; navigation = "off"; }
    tools.register({ id: "frozen", icon: "ph-snowflake", create: h => new Frozen(h) });
    layer.setTool("frozen");
    const wheel = fire("canvas-scroll", 400, 300, { scroll: 1 });
    expect(wheel.preventDefaultAction).toBe(true);
    expect(wheel.preventDefault).toBe(true);
    expect(fire("canvas-pinch", 400, 300).preventDefaultZoomAction).toBe(true);
});

test("hold-to-navigate lifts the lock without leaving the tool or its draft; refused mid-stroke", () => {
    const { layer, gesture, fire } = makeLayer();
    layer.setTool("polygon");
    gesture([[100, 100]]);
    gesture([[200, 100]]);
    expect(layer.setNavigationHeld(true)).toBe(true);
    const pan = gesture([[400, 300], [450, 350]]);
    expect(pan.press.preventDefaultAction).toBeUndefined();
    expect(pan.drags[0].preventDefaultAction).toBeUndefined();
    // A click while navigating is the viewer's, not a third vertex.
    expect(gesture([[300, 300]]).click.preventDefaultAction).toBeUndefined();
    expect(layer.tool.id).toBe("polygon");
    expect(layer.tool.busy).toBe(true);
    layer.setNavigationHeld(false);
    expect(gesture([[400, 300], [450, 350]]).drags[0].preventDefaultAction).toBe(true);

    layer.setTool("rect");
    fire("canvas-press", 10, 10);
    expect(layer.setNavigationHeld(true)).toBe(false);
    expect(layer.navigationHeld).toBe(false);
    fire("canvas-release", 10, 10);
});

test("a layer that stops being interactive releases the slide", () => {
    const { layer, host, gesture } = makeLayer();
    layer.setTool("rect");
    expect(gesture([[10, 10], [60, 60]]).drags[0].preventDefaultAction).toBe(true);
    host.interactive = false;
    const g = gesture([[10, 10], [60, 60]]);
    expect(g.press.preventDefaultAction).toBeUndefined();
    expect(g.drags[0].preventDefaultAction).toBeUndefined();
});

test("the gesture gate answers before the core kinetic pan (priority 100) reads it", () => {
    const { priorities } = makeLayer();
    // Otherwise a fast stroke released in motion coasts the slide: the kinetic
    // controller would launch its glide before this layer said the gesture was kept.
    for (const name of ["canvas-press", "canvas-drag", "canvas-drag-end", "canvas-click", "canvas-double-click", "canvas-scroll", "canvas-pinch"]) {
        expect(priorities.get(name), name).toBeGreaterThan(100);
    }
});

// ------------------------------------------------------------------ select does not edit

test("selecting does not edit: no handles, no move, and the slide pans over a selected shape", async () => {
    const { layer, gesture, events } = makeLayer();
    const [id] = layer.add([rect(100, 100, 100, 100)]);
    await settle();
    expect(gesture([[150, 150]]).click.preventDefaultAction).toBe(true);
    expect(layer.selectedIds()).toEqual([id]);

    const calls = [];
    const ctx = new Proxy({}, { get: (_t, k) => (...args) => { calls.push(k); } , set: () => true });
    layer.tool.draw(ctx, layer.view());
    expect(calls).toEqual([]);

    const drag = gesture([[150, 150], [250, 250]]);
    expect(drag.press.preventDefaultAction).toBeUndefined();
    expect(drag.drags[0].preventDefaultAction).toBeUndefined();
    expect(layer.isEditing).toBe(false);
    expect(events.some(e => e.name === "annotation-edit-start")).toBe(false);
    expect(layer.get(id).params).toMatchObject({ x: 100, y: 100 });
});

test("select: Ctrl+click toggles, a click on nothing clears, Shift+drag selects what is entirely inside", async () => {
    const { layer, gesture } = makeLayer();
    const [a, b, c] = layer.add([rect(100, 100, 20, 20), rect(200, 100, 20, 20), rect(300, 100, 200, 20)]);
    await settle();
    const ctrl = { originalEvent: { ctrlKey: true } };
    gesture([[110, 110]]);
    gesture([[210, 110]], ctrl);
    expect(layer.selectedIds().sort()).toEqual([a, b].sort());
    gesture([[210, 110]], ctrl);
    expect(layer.selectedIds()).toEqual([a]);
    gesture([[700, 500]]);
    expect(layer.selectedIds()).toEqual([]);

    // The box covers a and b whole, and only the left end of c.
    const box = gesture([[90, 90], [350, 130]], { shift: true });
    expect(box.drags[0].preventDefaultAction).toBe(true);
    expect(layer.selectedIds().sort()).toEqual([a, b].sort());
    expect(layer.selectedIds()).not.toContain(c);
});

// ------------------------------------------------------------------ edit tool

test("the edit tool moves and reshapes as one undo step each, and holds the slide still", async () => {
    const { layer, gesture, events } = makeLayer();
    const [id] = layer.add([rect(100, 100, 100, 100)]);
    await settle();
    expect(layer.edit(id)).toBe(true);
    expect(layer.tool.id).toBe("edit");
    expect(layer.tool.navigation).toBe("zoom");

    const before = stack.length;
    const move = gesture([[150, 150], [170, 160], [200, 180]]);
    expect(move.drags[0].preventDefaultAction).toBe(true);
    await settle();
    expect(stack.length).toBe(before + 1);
    expect(layer.get(id).params).toMatchObject({ x: 150, y: 130 });
    expect(events.filter(e => e.name === "annotation-edit-end").pop()).toMatchObject({ committed: true });

    // Empty space: nothing to edit there, and still no pan.
    const empty = gesture([[600, 500], [650, 520]]);
    expect(empty.press.preventDefaultAction).toBe(true);
    expect(empty.drags[0].preventDefaultAction).toBe(true);
    expect(stack.length).toBe(before + 1);
});

test("edit: a click retargets, Escape leaves to select and keeps the selection", async () => {
    const { layer, gesture } = makeLayer();
    const [a, b] = layer.add([rect(100, 100, 50, 50), rect(300, 100, 50, 50)]);
    await settle();
    layer.edit(a);
    gesture([[320, 120]]);
    expect(layer.selectedIds()).toEqual([b]);
    expect(layer.tool.id).toBe("edit");
    expect(layer.handleKey("Escape")).toBe(true);
    expect(layer.tool.id).toBe("select");
    expect(layer.selectedIds()).toEqual([b]);
    // …and the next Escape, in the select tool, clears it.
    expect(layer.handleKey("Escape")).toBe(true);
    expect(layer.selectedIds()).toEqual([]);
});

test("Escape during an edit drag cancels it and stays in the edit tool", async () => {
    const { layer, fire } = makeLayer();
    const [id] = layer.add([rect(100, 100, 100, 100)]);
    await settle();
    layer.edit(id);
    fire("canvas-press", 150, 150);
    fire("canvas-drag", 250, 250);
    expect(layer.isEditing).toBe(true);
    expect(layer.handleKey("Escape")).toBe(true);
    expect(layer.isEditing).toBe(false);
    expect(layer.tool.id).toBe("edit");
    fire("canvas-release", 250, 250);
    await settle();
    expect(layer.get(id).params).toMatchObject({ x: 100, y: 100 });
});

// ------------------------------------------------------------------ bulk selection tools

test("rectangle selection: entirely inside only; Ctrl adds, Alt removes; one event per gesture", async () => {
    const { layer, gesture, events } = makeLayer();
    const [a, b, c, d] = layer.add([rect(100, 100, 20, 20), rect(150, 100, 20, 20), rect(100, 200, 20, 20), rect(190, 100, 100, 20)]);
    await settle();
    expect(layer.setTool("select-rect")).toBe(true);
    events.length = 0;
    const g = gesture([[90, 90], [140, 110], [200, 130]]);
    expect(g.drags.every(e => e.preventDefaultAction === true)).toBe(true);
    expect(layer.selectedIds().sort()).toEqual([a, b].sort());
    expect(layer.selectedIds()).not.toContain(d);     // crosses the right edge
    expect(events.filter(e => e.name === "annotation-selection-changed")).toHaveLength(1);

    gesture([[90, 190], [130, 230]], { originalEvent: { ctrlKey: true } });
    expect(layer.selectedIds().sort()).toEqual([a, b, c].sort());
    gesture([[140, 90], [180, 130]], { originalEvent: { altKey: true } });
    expect(layer.selectedIds().sort()).toEqual([a, c].sort());

    // A click in the tool picks one, as the select tool does.
    gesture([[160, 110]]);
    expect(layer.selectedIds()).toEqual([b]);
    // Escape mid-drag drops the region and selects nothing new.
    layer.tool.onPress({ x: 0, y: 0 }, {});
    layer.tool.onDrag({ x: 500, y: 500 });
    expect(layer.handleKey("Escape")).toBe(true);
    layer.tool.onRelease();
    expect(layer.selectedIds()).toEqual([b]);
});

test("lasso selection follows the outline, concave included", async () => {
    const { layer, gesture } = makeLayer();
    const [inA, inB, notch, outside] = layer.add([
        rect(110, 110, 20, 20), rect(260, 110, 20, 20), rect(190, 110, 20, 20), rect(500, 400, 20, 20)]);
    await settle();
    layer.setTool("select-lasso");
    // A "U": two arms down the sides, the notch between them is outside the outline.
    // It ends back where it started, as a hand-drawn loop does: still a region, not a click.
    const u = [[100, 100], [150, 100], [150, 250], [250, 250], [250, 100], [300, 100], [300, 300], [100, 300], [100, 102]];
    const g = gesture(u);
    expect(g.drags.every(e => e.preventDefaultAction === true)).toBe(true);
    expect(layer.selectedIds().sort()).toEqual([inA, inB].sort());
    expect(layer.selectedIds()).not.toContain(notch);
    expect(layer.selectedIds()).not.toContain(outside);
});

test("selection tools stay available with editing off; the edit tool does not select hidden annotations", async () => {
    const { layer, tools } = makeLayer();
    expect(tools.get("select").readOnly).toBe(true);
    expect(tools.get("select-rect").readOnly).toBe(true);
    expect(tools.get("select-lasso").readOnly).toBe(true);
    expect(tools.get("edit").readOnly).toBeFalsy();
    expect(tools.get("polygon").readOnly).toBeFalsy();

    const [a, b] = layer.add([rect(100, 100, 20, 20), rect(150, 100, 20, 20)]);
    await settle();
    layer.hide([b], "test");
    expect(layer.selectWithin({ bounds: { minX: 0, minY: 0, maxX: 400, maxY: 400 } })).toEqual([a]);
});

test("selectWithin: rectangle and outline, modes, hostile input", async () => {
    const { layer, events } = makeLayer();
    const [a, b, c] = layer.add([rect(100, 100, 20, 20), rect(200, 100, 20, 20), rect(300, 100, 20, 20)]);
    await settle();
    events.length = 0;
    expect(layer.selectWithin({ bounds: { minX: 90, minY: 90, maxX: 230, maxY: 130 } }).sort()).toEqual([a, b].sort());
    expect(events.filter(e => e.name === "annotation-selection-changed")).toHaveLength(1);
    expect(events[0].fromCanvas).toBe(false);
    expect(layer.selectWithin({ polygon: [290, 90, 330, 90, 330, 130, 290, 130] }, "add")).toEqual([c]);
    expect(layer.selectedIds().sort()).toEqual([a, b, c].sort());
    expect(layer.selectWithin({ bounds: { minX: 90, minY: 90, maxX: 130, maxY: 130 } }, "remove")).toEqual([a]);
    expect(layer.selectedIds().sort()).toEqual([b, c].sort());

    expect(layer.selectWithin({ polygon: [0, 0, 10, 10] })).toEqual([]);
    expect(layer.selectWithin({ polygon: [0, 0, NaN, 10, 10, 10] })).toEqual([]);
    expect(layer.selectWithin({})).toEqual([]);
    expect(layer.selectWithin({ bounds: { minX: 10, minY: 0, maxX: 0, maxY: 10 } })).toEqual([]);
});

// ------------------------------------------------------------------ creation parity with the fabric module

const only = layer => layer.get(Array.from(layer.ids())[0]);

test("an ellipse grows around the press point; Shift makes it a circle", async () => {
    const { layer, gesture } = makeLayer();
    layer.setTool("ellipse");
    gesture([[100, 100], [150, 130]]);
    await settle();
    expect(only(layer).params).toMatchObject({ cx: 100, cy: 100, rx: 50, ry: 30 });

    const second = makeLayer();
    second.layer.setTool("ellipse");
    second.gesture([[100, 100], [150, 130]], { shift: true });
    await settle();
    expect(only(second.layer).params).toMatchObject({ cx: 100, cy: 100, rx: 50, ry: 50 });
});

test("an arrow's head stays on the press point: the ring runs tail to head", async () => {
    const { layer, gesture } = makeLayer();
    layer.setTool("arrow");
    gesture([[100, 100], [180, 140]]);
    await settle();
    expect(Array.from(only(layer).rings[0])).toEqual([180, 140, 100, 100]);

    // A plain line keeps the order it was drawn in.
    const second = makeLayer();
    second.layer.setTool("line");
    second.gesture([[100, 100], [180, 140]]);
    await settle();
    expect(Array.from(only(second.layer).rings[0])).toEqual([100, 100, 180, 140]);
});

test("the angle tool shows each placed point at once, and Escape clears it", async () => {
    const { layer, gesture } = makeLayer();
    layer.setTool("angle");
    const arcs = [];
    const ctx = new Proxy({}, {
        get: (_t, key) => key === "arc" ? (x, y) => arcs.push([x, y]) : () => {},
        set: () => true,
    });
    const view = { m: [1, 0, 0, 1, 0, 0], scale: 1, cssW: 800, cssH: 600, dpr: 1 };
    layer.tool.draw(ctx, view);
    expect(arcs).toHaveLength(0);

    gesture([[100, 100]]);
    expect(layer.tool.busy).toBe(true);
    layer.tool.draw(ctx, view);                 // no mouse move in between
    expect(arcs).toEqual([[100, 100]]);

    expect(layer.handleKey("Escape")).toBe(true);
    expect(layer.tool.busy).toBe(false);

    for (const [x, y] of [[100, 100], [200, 100], [200, 200]]) gesture([[x, y]]);
    await settle();
    expect(layer.count).toBe(1);
    expect(only(layer).type).toBe(8);
    expect(layer.tool.busy).toBe(false);
});

test("a placed text is typed in place: commit is one undo step, Escape keeps the text, empty removes it", async () => {
    const { layer, gesture, fire } = makeLayer();
    layer.setTool("text");
    gesture([[100, 100]]);
    await settle();
    expect(layer.count).toBe(1);
    const id = Array.from(layer.ids())[0];
    expect(layer.textEditId).toBe(id);          // the editor opened on the new text

    // The editor is a textarea in the layer, over the glyphs, and what happens in it stays in it.
    const el = layer._textEdit.editor.el;
    expect(el.tagName).toBe("TEXTAREA");
    expect(el.parentNode).toBe(layer.root);
    expect(el.value).toBe("defaults.text");
    expect(el.dispatchEvent({ type: "pointerdown" }).stopped).toBe(true);
    expect(el.dispatchEvent({ type: "keydown", key: "a" }).stopped).toBe(true);

    const steps = stack.length;
    el.value = "Tumor border";
    el.dispatchEvent({ type: "input" });
    expect(el.style.width).toBe("14ch");
    expect(el.dispatchEvent({ type: "keydown", key: "Enter", ctrlKey: true }).defaultPrevented).toBe(true);
    await settle();
    expect(el.parentNode).toBe(null);
    expect(layer.textEditId).toBe(-1);
    expect(layer.get(id).params.text).toBe("Tumor border");
    expect(stack.length).toBe(steps + 1);

    // A click on the text with the text tool edits it instead of stacking another one.
    gesture([[102, 102]]);
    await settle();
    expect(layer.count).toBe(1);
    expect(layer.textEditId).toBe(id);
    layer._textEdit.editor.el.value = "discarded";
    layer._textEdit.editor.el.dispatchEvent({ type: "keydown", key: "Escape" });
    await settle();
    expect(layer.get(id).params.text).toBe("Tumor border");
    expect(stack.length).toBe(steps + 1);

    // The edit tool opens it on double-click; a press on the slide commits what was typed.
    layer.setTool("edit");
    expect(fire("canvas-double-click", 102, 102).preventDefaultAction).toBe(true);
    expect(layer.textEditId).toBe(id);
    layer._textEdit.editor.el.value = "Margin";
    fire("canvas-press", 500, 400);
    await settle();
    expect(layer.textEditId).toBe(-1);
    expect(layer.get(id).params.text).toBe("Margin");

    // Unchanged text commits nothing; emptied text removes the annotation.
    const before = stack.length;
    expect(layer.editText(id)).toBe(true);
    layer._textEdit.editor.el.dispatchEvent({ type: "blur" });
    await settle();
    expect(stack.length).toBe(before);
    expect(layer.editText(id)).toBe(true);
    layer._textEdit.editor.el.value = "   ";
    layer._textEdit.editor.commit();
    await settle();
    expect(layer.count).toBe(0);
});

test("only an editable text opens the editor", async () => {
    const { layer, host } = makeLayer();
    const [r] = layer.add([rect(100, 100, 20, 20)]);
    const [t] = layer.add([{ type: 9, rings: [], params: { x: 300, y: 300, fontSize: 16, text: "Note" } }]);
    await settle();
    expect(layer.editText(r)).toBe(false);
    host.editingEnabled = false;
    expect(layer.editText(t)).toBe(false);
    expect(layer.textEditId).toBe(-1);
});

// ------------------------------------------------------------------ coordinate source

test("without core region frames the engine still draws, and says so once", async () => {
    const { layer, gesture, logs } = makeLayer({ coreFrames: false });
    const p = layer._toImage({ x: 100, y: 100 });
    expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
    layer.setTool("rect");
    expect(gesture([[10, 10], [60, 60]]).drags[0].preventDefaultAction).toBe(true);
    await settle();
    expect(layer.count).toBe(1);
    gesture([[100, 100], [160, 160]]);
    await settle();
    expect(layer.count).toBe(2);
    expect(logs.filter(l => l.level === "warn" && /regionFrames/.test(l.text))).toHaveLength(1);
});

test("with no slide to map through, a drawing press is left to the viewer (it pans)", () => {
    const { layer, gesture } = makeLayer({ slide: false });
    layer.setTool("rect");
    const g = gesture([[10, 10], [60, 60]]);
    expect(g.press.preventDefaultAction).toBeUndefined();
    expect(g.drags[0].preventDefaultAction).toBeUndefined();
    expect(layer.count).toBe(0);
});

test("under a viewport flip a press maps mirrored, and a click (pre-mirrored by OSD) lands on the same point", async () => {
    for (const coreFrames of [true, false]) {
        const { layer, fire } = makeLayer({ coreFrames, flipped: true });
        const p = layer._toImage({ x: 700, y: 50 });
        expect([p.x, p.y]).toEqual([100, 50]);
        layer.setTool("point");
        // OSD raises canvas-press with raw canvas px and canvas-click with x already mirrored.
        fire("canvas-press", 700, 50);
        fire("canvas-release", 700, 50);
        fire("canvas-click", 100, 50);
        await settle();
        expect(layer.count).toBe(1);
    }
});
