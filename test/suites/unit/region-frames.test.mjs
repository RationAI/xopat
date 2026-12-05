/**
 * Region frames (`viewer.regionFrames`): one coordinate contract for anything
 * placed on a split slide. Content is stored in the parent's GLOBAL pixels; a
 * frame's matrix carries the crop origin, the region's transform and the flip
 * OSD applies only when drawing; attribution is by box centre.
 */
import { test, expect } from "@xopat/test-harness";

const rf = await import("../../../src/classes/app/viewer-region-frames.ts");

// Other unit files in this worker may leave a partial OpenSeadragon stub behind;
// install exactly what this module needs rather than trusting whatever is there.
globalThis.OpenSeadragon = globalThis.OpenSeadragon ?? {};
globalThis.OpenSeadragon.Point ??= function (x, y) { this.x = x; this.y = y; };

/**
 * A region tiled image: local px → viewport = rotate(deg) · local / 1000 + (dx, 0),
 * viewport → screen = × 500.
 */
function regionItem(rect, { flip = false, deg = 0, dx = 0, parent = "slide" } = {}) {
    const c = Math.cos(deg * Math.PI / 180), s = Math.sin(deg * Math.PI / 180);
    const crop = {
        dimensions: { x: rect.w, y: rect.h },
        getParentId: () => parent,
        getRegionPx: () => rect,
        getParentDimensions: () => ({ x: 1000, y: 400 }),
        toParentImageCoordinates: p => ({ x: p.x + rect.x, y: p.y + rect.y }),
    };
    return {
        source: crop,
        getFlip: () => flip,
        imageToViewportCoordinates: p => ({ x: (c * p.x - s * p.y) / 1000 + dx, y: (s * p.x + c * p.y) / 1000 }),
    };
}

function viewerOf(items) {
    const handlers = new Map();
    const on = (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    const raised = [];
    const viewer = {
        world: { getItemCount: () => items.length, getItemAt: i => items[i], addHandler: on },
        viewport: { pixelFromPoint: p => ({ x: p.x * 500, y: p.y * 500 }) },
        addHandler: on,
        raiseEvent: (name, e) => raised.push({ name, e }),
    };
    return { viewer, raised, fire: name => (handlers.get(name) ?? []).forEach(fn => fn({})) };
}

const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const near = (a, b) => a.forEach((v, i) => expect(Math.abs(v - b[i])).toBeLessThan(1e-9));

test("a frame's matrix maps global pixels through the crop origin, the region's rotation and its flip", () => {
    const a = regionItem({ x: 100, y: 50, w: 200, h: 100 });
    const b = regionItem({ x: 400, y: 0, w: 200, h: 100 }, { flip: true });
    const r = regionItem({ x: 600, y: 0, w: 200, h: 100 }, { deg: 90, dx: 1 });
    const { viewer } = viewerOf([a, b, r]);
    const frames = new rf.RegionFrames(viewer);
    expect(frames.isSplit()).toBe(true);
    expect(frames.list().map(f => f.index)).toEqual([0, 1, 2]);
    const [fa, fb, fr] = frames.list();
    near(apply(frames.matrix(fa), 100, 50), [0, 0]);
    near(apply(frames.matrix(fa), 300, 150), [100, 50]);
    // OSD mirrors pixels, not coordinates: the matrix must.
    near(apply(frames.matrix(fb), 400, 0), [100, 0]);
    near(apply(frames.matrix(fb), 600, 0), [0, 0]);
    // Rotated 90°: global x runs down the screen.
    near(apply(frames.matrix(fr), 600, 0), [500, 0]);
    near(apply(frames.matrix(fr), 700, 0), [500, 50]);
    // Same answer as the source's own coordinate API.
    expect(frames.toGlobal(fa, { x: 10, y: 20 })).toEqual(a.source.toParentImageCoordinates({ x: 10, y: 20 }));
    expect(frames.toLocal(fa, { x: 110, y: 70 })).toEqual({ x: 10, y: 20 });
    expect(frames.globalSize()).toEqual({ width: 1000, height: 400 });
});

test("attribution is by box centre; a pointer hits the topmost region under it", () => {
    const { viewer } = viewerOf([
        regionItem({ x: 0, y: 0, w: 300, h: 300 }),
        regionItem({ x: 200, y: 0, w: 300, h: 300 }),
    ]);
    const frames = new rf.RegionFrames(viewer);
    expect(frames.attribute({ minX: 10, minY: 10, maxX: 30, maxY: 30 })).toBe(0);
    expect(frames.attribute({ minX: 400, minY: 10, maxX: 420, maxY: 30 })).toBe(1);
    // Overlap: the first region holding the centre, deterministic.
    expect(frames.attribute({ minX: 240, minY: 10, maxX: 260, maxY: 30 })).toBe(0);
    expect(frames.attribute({ minX: 900, minY: 900, maxX: 910, maxY: 910 })).toBe(-1);
    // Both regions are stacked at the viewport origin (no transform): the later one is on top.
    const hit = frames.frameAt({ x: 25, y: 25 });
    expect(hit.frame.index).toBe(1);
    expect(hit.global).toEqual({ x: 250, y: 50 });
    const parts = frames.partition([[10, 10], [410, 10], [900, 900]],
        ([x, y]) => ({ minX: x, minY: y, maxX: x, maxY: y }));
    expect([...parts.entries()].map(([k, v]) => [k, v.length])).toEqual([[0, 1], [1, 1], [-1, 1]]);
});

test("an un-split slide is one unbounded frame; the change event fires only when frames change", () => {
    const ti = { source: { dimensions: { x: 640, y: 480 } }, imageToViewportCoordinates: p => p };
    const items = [ti];
    const { viewer, raised, fire } = viewerOf(items);
    const frames = new rf.RegionFrames(viewer);
    expect(frames.list()).toHaveLength(1);
    expect(frames.list()[0]).toMatchObject({ index: -1, rect: null, parentId: null });
    expect(frames.isSplit()).toBe(false);
    expect(frames.attribute({ minX: 0, minY: 0, maxX: 1, maxY: 1 })).toBe(-1);
    expect(frames.globalSize()).toEqual({ width: 640, height: 480 });
    fire("open");
    expect(raised).toHaveLength(1);
    fire("add-item");
    expect(raised).toHaveLength(1);
    items.splice(0, 1, regionItem({ x: 0, y: 0, w: 10, h: 10 }));
    fire("add-item");
    expect(raised).toHaveLength(2);
    expect(frames.isSplit()).toBe(true);
});

test("placement helpers: screen, viewport and render target all go through the region that holds the box", () => {
    const OSD = globalThis.OpenSeadragon;
    const a = regionItem({ x: 0, y: 0, w: 300, h: 100 });
    const b = regionItem({ x: 400, y: 0, w: 200, h: 100 }, { flip: true, dx: 1 });
    const { viewer } = viewerOf([a, b]);
    // viewport ↔ screen is × 500, as in viewerOf
    viewer.viewport.pointFromPixel = p => new OSD.Point(p.x / 500, p.y / 500);
    viewer.viewport.getBounds = () => ({ x: 1, y: 0, width: 0.2, height: 0.1 });
    const frames = new rf.RegionFrames(viewer);

    expect(frames.frameFor({ minX: 450, minY: 10, maxX: 470, maxY: 20 }).index).toBe(1);
    expect(frames.frameFor({ minX: 350, minY: 10, maxX: 360, maxY: 20 })).toBeNull();

    // Region b is mirrored and sits at viewport x = 1 (screen x = 500).
    near(Object.values(frames.globalToScreen({ x: 400, y: 0 })), [600, 0]);
    near(Object.values(frames.globalToScreen({ x: 600, y: 0 })), [500, 0]);
    near(Object.values(frames.screenToGlobal({ x: 550, y: 25 })), [500, 50]);

    const vr = frames.boxToViewport({ minX: 450, minY: 10, maxX: 500, maxY: 30 });
    near([vr.x, vr.y, vr.width, vr.height], [1.1, 0.01, 0.05, 0.02]);
    expect(frames.boxToViewport({ minX: 350, minY: 0, maxX: 360, maxY: 5 })).toBeNull();

    // The viewport [1, 1.2] × [0, 0.1] shows region b, mirrored: global x 400..600.
    const vb = frames.viewportBounds();
    near([vb.x, vb.y, vb.width, vb.height], [400, 0, 200, 100]);

    // The render takes item b's own pixels, mirrored.
    const t = frames.renderTarget({ minX: 450, minY: 10, maxX: 500, maxY: 30 });
    expect(t.refIndex).toBe(1);
    near(Object.values(t.region), [100, 10, 50, 20]);
});

test("a viewport flip mirrors the matrix across the canvas, and frameAt maps raw canvas px back", () => {
    const ti = { source: { dimensions: { x: 640, y: 480 } }, imageToViewportCoordinates: p => ({ x: p.x / 1000, y: p.y / 1000 }) };
    const { viewer } = viewerOf([ti]);
    let flipped = false;
    viewer.viewport.getFlip = () => flipped;
    viewer.viewport.getContainerSize = () => ({ x: 800, y: 600 });
    const frames = new rf.RegionFrames(viewer);
    const [f] = frames.list();
    near(apply(frames.matrix(f), 100, 40), [50, 20]);
    flipped = true;
    // The drawer mirrors the whole canvas about its centre: x → 800 − x.
    near(apply(frames.matrix(f), 100, 40), [750, 20]);
    near(Object.values(frames.frameAt({ x: 750, y: 20 }).global), [100, 40]);
});

test("the matrix stays exact far from the origin of a large image (sampled at the image size)", () => {
    const s = 1 / 3e5;   // zoomed far out: one image px is a tiny fraction of a screen px
    const ti = { source: { dimensions: { x: 2e5, y: 1e5 } }, imageToViewportCoordinates: p => ({ x: 0.123 + p.x * s, y: 0.456 + p.y * s }) };
    const { viewer } = viewerOf([ti]);
    const frames = new rf.RegionFrames(viewer);
    const m = frames.matrix(frames.list()[0]);
    const [x, y] = apply(m, 2e5, 1e5);
    expect(Math.abs(x - (0.123 + 2e5 * s) * 500)).toBeLessThan(1e-6);
    expect(Math.abs(y - (0.456 + 1e5 * s) * 500)).toBeLessThan(1e-6);
});
