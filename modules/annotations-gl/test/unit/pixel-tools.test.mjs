/**
 * Tools that derive a shape from viewport pixels or from a set size: the magic
 * wand, viewport segmentation, the correction brush and the fixed-area tool.
 * Frames are synthetic, so what is detected is known in advance.
 */
import { test, expect, stubDocument } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";
// The core's region frames (`viewer.regionFrames`), as the loader attaches them.
const { RegionFrames } = await import("../../../../src/classes/app/viewer-region-frames.ts");

const { buildFrom, cleanup } = makeBuilder("pixel-tools");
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
let frameFor = () => null;
const reads = [];
const previous = { ctx: globalThis.APPLICATION_CONTEXT, osd: globalThis.OpenSeadragon, util: globalThis.UTILITIES };
globalThis.APPLICATION_CONTEXT = {
    history: {
        isRecordingEnabled: true,
        push(forward, backward) { forward(); stack.push({ forward, backward }); return Promise.resolve(); },
    },
    // What the tools read the viewport through.
    Scripting: {
        getApi: () => ({
            bindInvocationContext: () => ({
                renderCurrentLayersPixels: async options => { reads.push(options); return frameFor(options); },
            }),
        }),
    },
};
globalThis.OpenSeadragon = {
    Point: class { constructor(x, y) { this.x = x; this.y = y; } },
    MouseTracker: class { constructor(o) { trackers.push(o); } destroy() {} },
};
globalThis.UTILITIES = { getBackgroundShaderSplitIndex: () => 1 };

const m = await buildFrom("pixel-tools-entry", `
    export {GLAnnotationLayer} from "./layer";
    export {PresetRegistry} from "./presets";
    export {LabelProviders} from "./labels";
    export {PillSlots} from "./pill";
    export {ToolRegistry} from "./tool-registry";
    export {BUILTIN_TOOLS, CORRECTION_BRUSH} from "./tools";
    export {StyleRegistry} from "./styles";
    export {GuardRegistry} from "./guards";
    export {fixedAreaTool, snappedArea, fixedAreaRecord} from "./ext/fixed-area";
    export {magicWandTool, WAND} from "./tools/magic-wand";
    export {viewportSegmentationTool, segmentFrame, overlayShaderIds} from "./tools/viewport-segmentation";
    export * as raster from "./tools/raster";
    export {PROPS} from "./props";
`);
test.afterAll(() => {
    cleanup();
    globalThis.APPLICATION_CONTEXT = previous.ctx;
    globalThis.OpenSeadragon = previous.osd;
    globalThis.UTILITIES = previous.util;
});

/** An RGBA frame filled with one colour, with rectangles of other colours painted in. */
function frame(w, h, background, rects = []) {
    const data = new Uint8ClampedArray(w * h * 4);
    const paint = (x0, y0, x1, y1, c) => {
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data.set(c, (y * w + x) * 4);
    };
    paint(0, 0, w, h, background);
    for (const [x0, y0, x1, y1, c] of rects) paint(x0, y0, x1, y1, c);
    return { data, width: w, height: h, isComplete: true };
}
const WHITE = [255, 255, 255, 255], RED = [200, 20, 20, 255], PINK = [205, 30, 28, 255], CLEAR = [0, 0, 0, 0];

function makeLayer({ shaders = ["bg", "heat"] } = {}) {
    const doc = stubDocument({ width: 200, height: 100 });
    const handlers = new Map();
    const viewer = {
        uniqueId: "v1",
        canvas: doc.createElement("div"),
        addHandler(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
        removeHandler() {},
        viewport: { pixelFromPoint: p => p },
        world: { getItemAt: () => ({ imageToViewportCoordinates: p => p }) },
        drawer: { renderer: { getShaderLayerOrder: () => shaders, getShaderLayerConfig: id => ({ name: `Layer ${id}`, visible: 1 }) } },
    };
    viewer.regionFrames = new RegionFrames(viewer);
    const notes = [];
    const presets = new m.PresetRegistry();
    const tumor = presets.create("#ff0000", "Tumor");
    const tools = new m.ToolRegistry();
    for (const desc of m.BUILTIN_TOOLS) tools.register(desc, true);
    tools.register(m.CORRECTION_BRUSH, true);
    const wand = { threshold: 24, shaderId: null, epoch: 0 };
    tools.register(m.magicWandTool("annotations-gl", wand));
    tools.register(m.viewportSegmentationTool("annotations-gl", wand));
    const area = { width: 40, height: 20, mode: "area" };
    tools.register(m.fixedAreaTool("annotations-gl", area));
    let layer, changed = 0;
    const host = {
        presets, tools,
        styles: new m.StyleRegistry(),
        guards: new m.GuardRegistry(),
        settings: { fillOpacity: 0.25, strokeOpacity: 1, strokePx: 1.5, dotPx: 1.6, pointPx: 5, dashPx: 8, lodPx: 3,
            buildBudgetMs: 10, gpuBudgetBytes: 1 << 20, brushPx: 20, textPx: 16, hitTolerancePx: 2, snapEnabled: false, snapPx: 10,
            labelMaxCount: 300, labelMinPx: 24, showLabels: false, commentsEnabled: false, outlineOnly: false },
        chunkCapacity: 2048,
        labelProviders: new m.LabelProviders(),
        pillSlots: new m.PillSlots(),
        emit() {},
        notify: (_viewer, text) => notes.push(text),
        settingsChanged: () => { changed++; },
        requestTool: id => layer.setTool(id),
        activePresetId: () => tumor.presetID,
        hasSecondaryPreset: () => false,
        editingEnabled: true,
        interactive: true,
        t: key => key,
        onLayerChanged() {},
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
    return { layer, host, fire, move, notes, wand, area, tumor, viewer, changes: () => changed };
}

const settle = (ms = 60) => new Promise(r => setTimeout(r, ms));

// ------------------------------------------------------------------ raster helpers

test("a seed is judged by the average of its neighbourhood, never by one noisy pixel", () => {
    const f = frame(10, 10, RED, [[4, 4, 5, 5, [0, 255, 0, 255]]]);
    const avg = m.raster.averageColor(f, 4, 4);
    // 24 red pixels and one green one: still red.
    expect(avg[0]).toBeGreaterThan(190);
    expect(avg[1]).toBeLessThan(40);
    expect(m.raster.averageColor(f, -1, 0)).toBeNull();
    expect(m.raster.averageColor(frame(4, 4, CLEAR), 1, 1)).toBeNull();
});

test("flood fill takes what is connected and close enough in colour, and nothing already selected", () => {
    // Two red islands on white, the second one out of reach.
    const f = frame(20, 10, WHITE, [[2, 2, 8, 8, RED], [12, 2, 18, 8, PINK]]);
    const none = new Uint8Array(200);
    const fill = m.raster.floodFill(f, 4, 4, 24, RED, none);
    expect(fill.area).toBe(36);
    expect(fill.bounds).toEqual({ minX: 2, minY: 2, maxX: 7, maxY: 7 });
    expect(m.raster.floodFill(f, 0, 0, 24, RED, none)).toBeNull();
    // With the island already selected there is nothing left to take.
    expect(m.raster.floodFill(f, 4, 4, 24, RED, fill.data)).toBeNull();
    expect(m.raster.floodFill(f, 99, 0, 24, RED, none)).toBeNull();
});

test("a region only grows, and a fill that floods the frame is a leak that is not added", () => {
    const f = frame(20, 10, WHITE, [[2, 2, 8, 8, RED], [8, 2, 14, 8, PINK]]);
    const region = { data: new Uint8Array(200), bounds: null };
    expect(m.raster.growRegion(f, region, 4, 4, 24, 150)).toBe("added");
    // RED and PINK touch and are within tolerance of each other: one region of 72 cells.
    expect(region.data.reduce((a, b) => a + b, 0)).toBe(72);
    expect(region.bounds).toEqual({ minX: 2, minY: 2, maxX: 13, maxY: 7 });
    expect(m.raster.growRegion(f, region, 5, 5, 24, 150)).toBe("none");
    // The white background is 128 cells: above the limit given here. (Seeded away
    // from the islands: a seed is the average of its neighbourhood.)
    expect(m.raster.growRegion(f, region, 18, 8, 24, 100)).toBe("leak");
    expect(region.data.reduce((a, b) => a + b, 0)).toBe(72);
});

test("seeds follow the drag at most a step apart and end exactly on its end", () => {
    const seeds = m.raster.seedsAlong({ x: 0, y: 0 }, { x: 10, y: 0 }, 4);
    expect(seeds).toEqual([{ x: 3, y: 0 }, { x: 7, y: 0 }, { x: 10, y: 0 }]);
    expect(m.raster.seedsAlong({ x: 5, y: 5 }, { x: 5, y: 5 }, 4)).toEqual([{ x: 5, y: 5 }]);
});

test("small closed holes are filled; holes open to the edge or too large are left", () => {
    const w = 12, h = 8;
    const data = new Uint8Array(w * h).fill(1);
    data[3 * w + 3] = 0;                                            // a speck
    for (let y = 2; y < 6; y++) for (let x = 6; x < 10; x++) data[y * w + x] = 0; // a 16-cell hole
    data[0] = 0;                                                    // open to the edge
    m.raster.fillSmallHoles({ data, width: w, bounds: { minX: 0, minY: 0, maxX: w - 1, maxY: h - 1 } }, 4);
    expect(data[3 * w + 3]).toBe(1);
    expect(data[3 * w + 7]).toBe(0);
    expect(data[0]).toBe(0);
});

test("closing merges masks a few cells apart, keeps a rectangle as it is and keeps an edge the view cuts", () => {
    const w = 30, h = 12;
    const mask = rects => {
        const data = new Uint8Array(w * h);
        let minX = w, minY = h, maxX = -1, maxY = -1;
        for (const [x0, y0, x1, y1] of rects) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
            data[y * w + x] = 1;
            minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        }
        return { data, width: w, height: h, bounds: { minX, minY, maxX, maxY } };
    };
    const count = d => d.reduce((a, v) => a + v, 0);
    // Two blocks 4 cells apart become one with radius 2; the input is left alone.
    const two = mask([[2, 2, 10, 10], [14, 2, 22, 10]]);
    const closed = m.raster.closeMask(two, 2);
    expect(count(two.data)).toBe(128);
    expect(closed.data[5 * w + 12]).toBe(1);
    expect(m.raster.largestComponent({ data: closed.data, width: w, bounds: closed.bounds }).area).toBe(160);
    // A rectangle is its own closing, also where it touches the frame edge.
    const edge = mask([[0, 0, 8, 12]]);
    const same = m.raster.closeMask(edge, 3);
    expect(count(same.data)).toBe(96);
    expect(same.bounds).toEqual({ minX: 0, minY: 0, maxX: 7, maxY: 11 });
});

test("only the largest connected piece of a mask is kept", () => {
    const w = 20, h = 10;
    const data = new Uint8Array(w * h);
    for (let y = 1; y < 7; y++) for (let x = 1; x < 7; x++) data[y * w + x] = 1;   // 36
    for (let y = 1; y < 3; y++) for (let x = 12; x < 14; x++) data[y * w + x] = 1; // 4
    data[7 * w + 7] = 1;                                                           // corner only: separate
    const main = m.raster.largestComponent({ data, width: w, bounds: { minX: 1, minY: 1, maxX: 13, maxY: 7 } });
    expect(main.area).toBe(36);
    expect(main.bounds).toEqual({ minX: 1, minY: 1, maxX: 6, maxY: 6 });
    expect(main.data[1 * w + 12]).toBe(0);
    expect(main.data[7 * w + 7]).toBe(0);
    expect(m.raster.largestComponent({ data: new Uint8Array(w * h), width: w, bounds: null })).toBeNull();
});

test("a mask's outlines come back in image space through the given mapping, holes included", () => {
    const w = 10, h = 10;
    const data = new Uint8Array(w * h);
    for (let y = 2; y < 8; y++) for (let x = 2; x < 8; x++) data[y * w + x] = 1;
    for (let y = 4; y < 6; y++) for (let x = 4; x < 6; x++) data[y * w + x] = 0;
    // A view that is scaled by 2 and shifted.
    const rings = m.raster.maskOutlines({ w, h, data }, (gx, gy) => [100 + gx * 2, 50 + gy * 2], 0.1, 1);
    expect(rings).toHaveLength(2);
    const xs = rings[0].filter((_, i) => i % 2 === 0), ys = rings[0].filter((_, i) => i % 2 === 1);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([104, 116, 54, 66]);
    expect(m.raster.coversFrame([0, 0, 10, 0, 10, 10, 0, 10], 10, 10)).toBe(true);
    // Touching three edges is a shape cut by the view, not the view itself.
    expect(m.raster.coversFrame([0, 0, 10, 0, 10, 6, 0, 6], 10, 10)).toBe(false);
    expect(m.raster.coversFrame([4, 4, 6, 4, 6, 6, 4, 6], 10, 10)).toBe(false);
});

test("1-2-5 snapping, in calibrated units when the slide is calibrated", () => {
    expect([0.9, 1, 1.9, 2, 4.9, 5, 9.9, 10, 37, 5000].map(m.raster.snap125)).toEqual([0.5, 1, 1, 2, 2, 5, 5, 10, 20, 5000]);
    expect(m.raster.snap125(0)).toBe(0);
    expect(m.raster.snap125(-3)).toBe(0);
    // Uncalibrated: a 30 px drag is 900 px² → 500 px².
    expect(m.snappedArea(30, 0, undefined)).toBe(500);
    // 4 px per µm: a 40 px drag is 10 µm → 100 µm² → 1600 px².
    expect(m.snappedArea(40, 0, 4e6)).toBeCloseTo(1600, 6);
    expect(m.snappedArea(0, 0, 4e6)).toBe(0);
});

// ------------------------------------------------------------------ fixed area

test("fixed area: a drag makes a square of the snapped area, growing towards the cursor", async () => {
    const { layer, fire } = makeLayer();
    layer.setTool("fixed-area");
    fire("canvas-press", 100, 50);
    fire("canvas-drag", 70, 50);       // 30 px to the left → 500 px²
    fire("canvas-release", 70, 50);
    await settle(10);
    const [id] = layer.find().ids;
    const side = Math.sqrt(500);
    const b = layer.bbox(id);
    expect(b.maxX).toBeCloseTo(100, 4);
    expect(b.minX).toBeCloseTo(100 - side, 4);
    expect(b.minY).toBeCloseTo(50, 4);
    expect(layer.metrics(id).areaPx).toBeCloseTo(500, 2);
    // A press without a drag has no area: nothing is created.
    fire("canvas-press", 10, 10);
    fire("canvas-release", 10, 10);
    await settle(10);
    expect(layer.count).toBe(1);
});

test("fixed area: a circle of the snapped area around the press; the box mode still places by one click", async () => {
    const { layer, fire, area } = makeLayer();
    layer.setTool("fixed-area");
    area.shape = "ellipse";
    fire("canvas-press", 100, 50);
    fire("canvas-drag", 100, 80);
    fire("canvas-release", 100, 80);
    await settle(10);
    const rec = layer.get(layer.find().ids[0]);
    expect(rec.params.cx).toBe(100);
    expect(rec.params.rx).toBeCloseTo(Math.sqrt(500 / Math.PI), 4);
    expect(m.fixedAreaRecord({ x: 0, y: 0 }, { x: 1, y: 1 }, 0, "rect")).toBeNull();

    area.mode = "box";
    fire("canvas-press", 20, 20);
    fire("canvas-release", 20, 20);
    fire("canvas-click", 20, 20);
    await settle(10);
    expect(layer.count).toBe(2);
    expect(layer.bbox(layer.find().ids[1])).toEqual({ minX: 0, minY: 10, maxX: 40, maxY: 30 });
});

// ------------------------------------------------------------------ correction brush

test("the correction brush claims the right button without a class bound to it, and erases with it", () => {
    const { layer, fire } = makeLayer();
    layer.setTool("brush-correct");
    expect(layer.tool.secondaryGesture).toBe("always");
    // Erasing needs something to erase: on empty ground the stroke waits for a shape and changes nothing.
    fire("canvas-nonprimary-press", 50, 50, { button: 2 });
    expect(layer.secondaryClaimed).toBe(true);
    expect(layer.button).toBe("secondary");
    expect(layer.tool.busy).toBe(true);
    expect(layer.editing).toBeNull();
    layer.tool.cancel();
    expect(layer.tool.busy).toBe(false);
    // The left button starts a stroke that paints.
    fire("canvas-press", 50, 50);
    expect(layer.button).toBe("primary");
    expect(layer.tool.busy).toBe(true);
    layer.tool.cancel();
});

test("Alt or Shift + wheel resizes a brush and tells the UI; a plain wheel is left to the viewer", () => {
    const { layer, fire, host, changes } = makeLayer();
    layer.setTool("brush-add");
    expect(fire("canvas-scroll", 10, 10, { scroll: 1 }).preventDefaultAction).toBeUndefined();
    expect(host.settings.brushPx).toBe(20);
    expect(fire("canvas-scroll", 10, 10, { scroll: 1, shift: true }).preventDefaultAction).toBe(true);
    expect(host.settings.brushPx).toBe(23);
    fire("canvas-scroll", 10, 10, { scroll: -1, originalEvent: { altKey: true } });
    expect(host.settings.brushPx).toBe(20);
    expect(changes()).toBe(2);
});

test("Shift + wheel turned horizontal by the platform (deltaY 0) still resizes both ways", () => {
    const { layer, fire, host } = makeLayer();
    layer.setTool("brush-add");
    fire("canvas-scroll", 10, 10, { scroll: 0, shift: true, originalEvent: { shiftKey: true, deltaY: 0, deltaX: -100 } });
    expect(host.settings.brushPx).toBe(23);
    fire("canvas-scroll", 10, 10, { scroll: 0, shift: true, originalEvent: { shiftKey: true, deltaY: 0, deltaX: 100 } });
    expect(host.settings.brushPx).toBe(20);
});

test("a plain wheel resizes the brush while its hold key keeps the tool active", () => {
    const { layer, fire, host } = makeLayer();
    host.toolHeld = () => true;
    layer.setTool("brush-add");
    expect(fire("canvas-scroll", 10, 10, { scroll: 1 }).preventDefaultAction).toBe(true);
    expect(host.settings.brushPx).toBe(23);
});

test("the brush outline keeps following a hovering pointer after it left the slide once", async () => {
    const { layer, fire, move } = makeLayer();
    layer.setTool("brush-add");
    move(10, 10);
    await settle();
    expect(layer.tool._cursor).not.toBeNull();
    fire("canvas-exit", 0, 0);
    expect(layer.tool._cursor).toBeNull();
    move(20, 20);
    await settle();
    expect(layer.tool._cursor).not.toBeNull();
});

// ------------------------------------------------------------------ magic wand

test("magic wand: a press on a region outlines it as a new annotation of the active class", async () => {
    const { layer, fire, tumor } = makeLayer();
    // The frame is the 200×100 view, one frame pixel per image pixel.
    frameFor = () => frame(200, 100, WHITE, [[40, 20, 90, 70, RED]]);
    reads.length = 0;
    layer.setTool("magic-wand");
    fire("canvas-press", 60, 40);
    expect(layer.tool.busy).toBe(true);
    fire("canvas-release", 60, 40);
    await settle();
    expect(layer.tool.busy).toBe(false);
    // Read once, of the first shader layer only, transparent, at the view's size.
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ layers: { shaderIds: ["bg"] }, transparent: true, width: 200, height: 100, pixelFormat: "typed" });
    const [id] = layer.find().ids;
    expect(layer.get(id).presetId).toBe(tumor.presetID);
    expect(layer.bbox(id)).toEqual({ minX: 40, minY: 20, maxX: 90, maxY: 70 });
    expect(layer.metrics(id).areaPx).toBeCloseTo(2500, 0);
});

test("magic wand: a drag unions what its seeds reach, and the frame is read only once per view", async () => {
    const { layer, fire } = makeLayer();
    const BLUE = [20, 20, 200, 255];
    frameFor = () => frame(200, 100, WHITE, [[20, 20, 60, 60, RED], [60, 20, 100, 60, BLUE]]);
    reads.length = 0;
    layer.setTool("magic-wand");
    fire("canvas-press", 30, 40);
    fire("canvas-drag", 80, 40);
    fire("canvas-release", 80, 40);
    await settle(120);
    expect(reads).toHaveLength(1);
    expect(layer.count).toBe(1);
    expect(layer.bbox(layer.find().ids[0])).toEqual({ minX: 20, minY: 20, maxX: 100, maxY: 60 });
    // A second stroke in the same view re-uses the frame.
    fire("canvas-press", 150, 80);
    fire("canvas-release", 150, 80);
    await settle();
    expect(reads).toHaveLength(1);
});

test("magic wand: a drag over speckled tissue makes one annotation, not one per speck", async () => {
    const { layer, fire } = makeLayer();
    // Red specks 8 px wide with 3 px white gaps: every seed fills one speck on its own.
    const specks = [];
    for (let y = 20; y < 64; y += 11) for (let x = 20; x < 108; x += 11) specks.push([x, y, x + 8, y + 8, RED]);
    specks.push([150, 20, 160, 30, RED]); // far away, reached by the drag's end only
    frameFor = () => frame(200, 100, WHITE, specks);
    layer.setTool("magic-wand");
    fire("canvas-press", 24, 24);
    // Through the speck centres, row by row.
    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 8; col++) fire("canvas-drag", 24 + 11 * (row % 2 ? 7 - col : col), 24 + 11 * row);
    }
    fire("canvas-drag", 155, 25);
    fire("canvas-release", 155, 25);
    await settle(400);
    expect(layer.tool.busy).toBe(false);
    expect(layer.count).toBe(1);
    const id = layer.find().ids[0];
    expect(layer.bbox(id)).toEqual({ minX: 20, minY: 20, maxX: 105, maxY: 61 });
    expect(layer.get(id).rings.length).toBe(1);
});

test("magic wand: a tolerance that floods the view adds nothing and says so; without layers it says that", async () => {
    const { layer, fire, notes, wand } = makeLayer();
    frameFor = () => frame(200, 100, WHITE);
    layer.setTool("magic-wand");
    fire("canvas-press", 60, 40);
    fire("canvas-release", 60, 40);
    await settle();
    expect(layer.count).toBe(0);
    expect(notes).toEqual(["tools.wand.coversViewport"]);
    // Alt/Shift + wheel changes the tolerance within its bounds.
    fire("canvas-scroll", 10, 10, { scroll: -1, shift: true });
    expect(wand.threshold).toBe(21);
    for (let i = 0; i < 60; i++) fire("canvas-scroll", 10, 10, { scroll: 1, shift: true });
    expect(wand.threshold).toBe(m.WAND.MAX_THRESHOLD);

    const empty = makeLayer({ shaders: [] });
    empty.layer.setTool("magic-wand");
    empty.fire("canvas-press", 60, 40);
    expect(empty.notes).toEqual(["tools.wand.noData"]);
    expect(empty.layer.tool.busy).toBe(false);
});

test("magic wand: removing on empty ground changes nothing", async () => {
    const { layer, fire } = makeLayer();
    frameFor = () => frame(200, 100, WHITE, [[40, 20, 90, 70, RED]]);
    layer.setTool("magic-wand");
    fire("canvas-nonprimary-press", 60, 40, { button: 2 });
    expect(layer.secondaryClaimed).toBe(true);
    fire("canvas-nonprimary-release", 60, 40, { button: 2 });
    await settle();
    expect(layer.count).toBe(0);
});

test("magic wand: a press on empty ground makes a new annotation even while another one is selected", async () => {
    const { layer, fire } = makeLayer();
    frameFor = () => frame(200, 100, WHITE, [[120, 20, 170, 70, RED]]);
    const [kept] = [layer.create({ type: 1, rings: [[0, 0, 30, 0, 30, 30, 0, 30]] }, false)];
    await settle(5);
    layer.selectIds([kept]);
    layer.setTool("magic-wand");
    fire("canvas-press", 140, 40);
    fire("canvas-release", 140, 40);
    await settle();
    expect(layer.count).toBe(2);
    expect(layer.bbox(kept)).toEqual({ minX: 0, minY: 0, maxX: 30, maxY: 30 });
});

test("magic wand: hovering shows the annotation a press would grow; a press on it grows it", async () => {
    const { layer, host, fire, move } = makeLayer();
    frameFor = () => frame(200, 100, WHITE, [[40, 20, 90, 70, RED]]);
    const hovered = [];
    host.emit = (name, e) => { if (name === "annotation-hover") hovered.push(e.id); };
    const id = layer.create({ type: 1, rings: [[40, 20, 60, 20, 60, 70, 40, 70]] }, false);
    await settle(5);
    layer.setTool("magic-wand");
    move(50, 40);
    await settle();
    expect(hovered.at(-1)).toBe(id);
    move(150, 80);
    await settle();
    expect(hovered.at(-1)).toBeNull();
    fire("canvas-press", 50, 40);
    fire("canvas-drag", 80, 40);
    fire("canvas-release", 80, 40);
    await settle(120);
    expect(layer.count).toBe(1);
    expect(layer.bbox(id)).toEqual({ minX: 40, minY: 20, maxX: 90, maxY: 70 });
});

test("Escape in an idle tool returns to select; a stroke in progress is cancelled first", async () => {
    const { layer, fire } = makeLayer();
    frameFor = () => frame(200, 100, WHITE, [[40, 20, 90, 70, RED]]);
    for (const tool of ["magic-wand", "brush-add", "brush-remove"]) {
        layer.setTool(tool);
        expect(layer.handleKey("Escape")).toBe(true);
        expect(layer.tool.id).toBe("select");
    }
    layer.setTool("brush-add");
    fire("canvas-press", 60, 40);
    expect(layer.handleKey("Escape")).toBe(true);
    expect(layer.tool.id).toBe("brush-add");
    fire("canvas-release", 60, 40);
    // In select with nothing selected, Escape has nothing left to do.
    layer.setTool("select");
    expect(layer.handleKey("Escape")).toBe(false);
});

// ------------------------------------------------------------------ viewport segmentation

test("segmentFrame outlines every painted area, with its holes, and refuses a frame that is painted all over", () => {
    const heat = [0, 200, 0, 180];
    const f = frame(40, 30, CLEAR, [[5, 5, 15, 15, heat], [20, 5, 35, 25, heat], [25, 10, 30, 15, CLEAR]]);
    const { records, reason } = m.segmentFrame(f, (x, y) => [x, y]);
    expect(reason).toBe("ok");
    expect(records.map(r => r.rings.length).sort()).toEqual([1, 2]);
    expect(m.segmentFrame(frame(40, 30, CLEAR), (x, y) => [x, y])).toEqual({ records: [], reason: "empty" });
    expect(m.segmentFrame(frame(40, 30, heat), (x, y) => [x, y])).toEqual({ records: [], reason: "covers-viewport" });
});

test("only the visible overlays above the slide are outlined", () => {
    const viewer = { drawer: { renderer: {
        getShaderLayerOrder: () => ["bg", "a", "b", "c"],
        getShaderLayerConfig: id => ({ a: { visible: 1 }, b: { visible: 0 }, c: { error: "x" }, bg: { visible: 1 } })[id],
    } } };
    expect(m.overlayShaderIds(viewer)).toEqual(["a"]);
    expect(m.overlayShaderIds({})).toEqual([]);
});

test("viewport segmentation: hovering paint previews the outlines, a click turns them into annotations", async () => {
    const { layer, fire, move, notes } = makeLayer();
    const heat = [0, 200, 0, 180];
    frameFor = () => frame(200, 100, CLEAR, [[30, 20, 80, 60, heat], [120, 30, 160, 70, heat]]);
    reads.length = 0;
    layer.setTool("viewport-segmentation");
    // Nothing accepted yet: a click on unpainted ground only explains.
    fire("canvas-click", 5, 5);
    expect(notes).toEqual(["tools.segmentation.empty"]);
    move(50, 40);
    await settle();
    expect(reads[0]).toMatchObject({ layers: "visualization", transparent: true });
    expect(layer.count).toBe(0);
    fire("canvas-click", 50, 40);
    await settle(10);
    expect(layer.count).toBe(2);
    const boxes = layer.find().ids.map(id => layer.bbox(id)).sort((a, b) => a.minX - b.minX);
    expect(boxes).toEqual([{ minX: 30, minY: 20, maxX: 80, maxY: 60 }, { minX: 120, minY: 30, maxX: 160, maxY: 70 }]);
    // One undo step for all of them.
    stack.pop().backward();
    expect(layer.count).toBe(0);
});

test("viewport segmentation: off the paint nothing is offered, and without overlays it says so", async () => {
    const { layer, fire, move, notes } = makeLayer();
    frameFor = () => frame(200, 100, CLEAR, [[30, 20, 80, 60, [0, 200, 0, 180]]]);
    layer.setTool("viewport-segmentation");
    move(190, 90);
    await settle();
    fire("canvas-click", 190, 90);
    await settle(10);
    expect(layer.count).toBe(0);
    expect(notes).toEqual(["tools.segmentation.empty"]);

    const bare = makeLayer({ shaders: ["bg"] });
    bare.layer.setTool("viewport-segmentation");
    bare.fire("canvas-click", 10, 10);
    expect(bare.notes).toEqual(["tools.segmentation.noOverlays"]);
});

// ------------------------------------------------------------------ brush: live stroke, targets, islands

const SQUARE = [0, 0, 60, 0, 60, 40, 0, 40];
const ringArea = r => {
    let a = 0;
    for (let i = 0; i < r.length; i += 2) {
        const j = (i + 2) % r.length;
        a += r[i] * r[j + 1] - r[j] * r[i + 1];
    }
    return Math.abs(a / 2);
};
/** Area under the even-odd rule for the shapes used here: the outline minus its holes. */
const shapeArea = rec => rec.rings.slice(1).reduce((a, r) => a - ringArea(r), ringArea(rec.rings[0]));

async function withSquares(...rings) {
    const made = makeLayer();
    made.host.settings.brushPx = 5;
    const ids = [];
    for (const r of rings) {
        ids.push(made.layer.create({ type: 1, rings: [r] }, false));
        await settle(5);
    }
    return { ...made, ids };
}

test("the brush edits the annotation while the stroke is painted, and commits one undo step on release", async () => {
    const { layer, fire, ids } = await withSquares(SQUARE);
    layer.setTool("brush-add");
    const steps = stack.length;
    fire("canvas-press", 55, 20);
    // The working copy follows the stroke before anything is committed.
    fire("canvas-drag", 80, 20);
    layer.render();
    const live = layer.editing.get(layer.store.slotOf(ids[0]));
    expect(Math.max(...live.rings[0].filter((_, i) => i % 2 === 0))).toBeGreaterThan(80);
    expect(layer.bbox(ids[0]).maxX).toBe(60);
    expect(stack.length).toBe(steps);
    fire("canvas-release", 80, 20);
    await settle(10);
    expect(layer.count).toBe(1);
    expect(stack.length).toBe(steps + 1);
    expect(layer.bbox(ids[0]).maxX).toBeGreaterThan(84);
    expect(layer.get(ids[0]).rings.length).toBe(1);
    stack.pop().backward();
    expect(layer.bbox(ids[0]).maxX).toBe(60);
});

test("Escape drops a brush stroke and leaves the annotation as it was", async () => {
    const { layer, fire, ids } = await withSquares(SQUARE);
    layer.setTool("brush-add");
    const steps = stack.length;
    fire("canvas-press", 55, 20);
    fire("canvas-drag", 90, 20);
    expect(layer.tool.onKey("Escape")).toBe(true);
    expect(layer.tool.busy).toBe(false);
    expect(layer.editing).toBeNull();
    await settle(10);
    expect(stack.length).toBe(steps);
    expect(layer.bbox(ids[0]).maxX).toBe(60);
});

test("painting on empty ground starts a new annotation even while another one is selected", async () => {
    const { layer, fire, ids } = await withSquares(SQUARE);
    layer.selectIds([ids[0]]);
    layer.setTool("brush-add");
    fire("canvas-press", 150, 80);
    fire("canvas-drag", 170, 80);
    fire("canvas-release", 170, 80);
    await settle(10);
    expect(layer.count).toBe(2);
    // The selected annotation did not grow an island.
    const first = layer.get(ids[0]);
    expect(first.type).toBe(1);
    expect(first.rings.length).toBe(1);
    expect(layer.bbox(ids[0])).toEqual({ minX: 0, minY: 0, maxX: 60, maxY: 40 });
    const other = layer.find().ids.find(id => id !== ids[0]);
    expect(layer.bbox(other).minX).toBeGreaterThan(140);
});

test("the brush takes the annotation its disc touches; a selected one wins among those it touches", async () => {
    const { layer, fire, ids } = await withSquares(SQUARE, [100, 0, 160, 0, 160, 40, 100, 40], [50, 10, 110, 10, 110, 30, 50, 30]);
    // Selected elsewhere: the press lands on the second square, which is the one edited.
    layer.selectIds([ids[0]]);
    layer.setTool("brush-add");
    fire("canvas-press", 150, 20);
    fire("canvas-drag", 180, 20);
    fire("canvas-release", 180, 20);
    await settle(10);
    expect(layer.count).toBe(3);
    expect(layer.bbox(ids[0]).maxX).toBe(60);
    expect(layer.bbox(ids[1]).maxX).toBeGreaterThan(180);
    // Where two overlap, the selected one is edited, not the one on top.
    fire("canvas-press", 55, 20);
    fire("canvas-drag", 55, 60);
    fire("canvas-release", 55, 60);
    await settle(10);
    expect(layer.bbox(ids[0]).maxY).toBeGreaterThan(60);
    expect(layer.bbox(ids[2]).maxY).toBe(30);
    // The disc reaches a shape the pointer is just outside of.
    fire("canvas-press", 30, -3);
    fire("canvas-drag", 30, -20);
    fire("canvas-release", 30, -20);
    await settle(10);
    expect(layer.count).toBe(3);
    expect(layer.bbox(ids[0]).minY).toBeLessThan(-20);
});

test("an eraser that cuts an annotation apart leaves two annotations, undone as one step", async () => {
    const { layer, fire, ids } = await withSquares(SQUARE);
    layer.setTool("brush-remove");
    const steps = stack.length;
    // Off centre, so the two pieces differ in size.
    // Pressed beside the shape: the stroke starts once the brush reaches it, from where the pointer was.
    fire("canvas-press", 40, -10);
    expect(layer.tool.busy).toBe(true);
    expect(layer.editing).toBeNull();
    fire("canvas-drag", 40, 20);
    expect(layer.editing.size).toBe(1);
    fire("canvas-drag", 40, 50);
    fire("canvas-release", 40, 50);
    await settle(10);
    expect(layer.count).toBe(2);
    expect(stack.length).toBe(steps + 1);
    const all = layer.find().ids;
    for (const id of all) {
        const rec = layer.get(id);
        expect(rec.type).toBe(1);
        expect(rec.rings.length).toBe(1);
    }
    // The larger piece keeps the identity; the other one is new and of the same class.
    const cut = all.find(id => id !== ids[0]);
    expect(layer.bbox(ids[0]).maxX).toBeLessThan(36);
    expect(layer.bbox(cut).minX).toBeGreaterThan(44);
    expect(shapeArea(layer.get(ids[0]))).toBeGreaterThan(shapeArea(layer.get(cut)));
    expect(layer.get(cut).presetId).toBe(layer.get(ids[0]).presetId);
    stack.pop().backward();
    expect(layer.count).toBe(1);
    expect(layer.bbox(ids[0])).toEqual({ minX: 0, minY: 0, maxX: 60, maxY: 40 });
});

test("erasing everything removes the annotation; erasing a middle leaves one outline with a hole", async () => {
    const big = [0, 0, 100, 0, 100, 80, 0, 80];
    const { layer, fire, ids, host } = await withSquares(big);
    layer.setTool("brush-remove");
    fire("canvas-press", 50, 40);
    fire("canvas-release", 50, 40);
    await settle(10);
    expect(layer.count).toBe(1);
    const holed = layer.get(ids[0]);
    expect(holed.type).toBe(10);
    expect(holed.rings.length).toBe(2);
    expect(shapeArea(holed)).toBeLessThan(8000);
    expect(shapeArea(holed)).toBeGreaterThan(8000 - 100);
    // Straight away: the annotation is found although the first edit is not on the GPU yet.
    host.settings.brushPx = 400;
    fire("canvas-press", 50, 40);
    fire("canvas-release", 50, 40);
    await settle(10);
    expect(layer.count).toBe(0);
});

test("a boolean drops crumbs it cuts off, and a piece cut off never takes the original's properties", async () => {
    m.PROPS.register("pixel-tools-test", { remoteId: "string" });
    const { layer, ids } = await withSquares(SQUARE);
    layer.setProps(ids[0], { remoteId: "server-1" });
    const slot = () => layer.store.slotOf(ids[0]);
    // A band at x 4..8: the 4 px piece left of it is under 16 cells of 4 px — dropped.
    layer.combine(slot(), [[4, -1, 8, -1, 8, 41, 4, 41]], "remove", 4);
    await settle(10);
    expect(layer.count).toBe(1);
    expect(layer.bbox(ids[0]).minX).toBeGreaterThanOrEqual(8);
    // At one image pixel per cell the same kind of cut leaves a real piece: a new annotation, without the remote id.
    layer.combine(slot(), [[40, -1, 44, -1, 44, 41, 40, 41]], "remove", 1);
    await settle(10);
    expect(layer.count).toBe(2);
    const cut = layer.find().ids.find(id => id !== ids[0]);
    expect(layer.get(ids[0]).props?.remoteId).toBe("server-1");
    expect(layer.get(cut).props?.remoteId).toBeUndefined();
    expect(layer.get(cut).presetId).toBe(layer.get(ids[0]).presetId);
});

test("combining a shape far from its target does not make an island either", async () => {
    const { layer, ids } = await withSquares(SQUARE);
    layer.combine(layer.store.slotOf(ids[0]), [[120, 60, 160, 60, 160, 90, 120, 90]], "add", 1);
    await settle(10);
    expect(layer.count).toBe(2);
    expect(layer.get(ids[0]).rings.length).toBe(1);
    // Overlapping shapes still merge into the target.
    layer.combine(layer.store.slotOf(ids[0]), [[50, 10, 90, 10, 90, 30, 50, 30]], "add", 1);
    await settle(10);
    expect(layer.count).toBe(2);
    expect(layer.bbox(ids[0])).toEqual({ minX: 0, minY: 0, maxX: 90, maxY: 40 });
});
