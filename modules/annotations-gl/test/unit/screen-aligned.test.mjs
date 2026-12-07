/**
 * Interaction is upright on screen whatever the view does to the image: under a
 * rotated viewport or a rotated / mirrored split region, a dragged rectangle or
 * ellipse is stored rotated in the image so that it stays axis-aligned on screen.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("screen-aligned");
const { DragShapeTool, MarqueeTool } = await build("tools");
const { toScreen } = await build("overlay");
test.afterAll(cleanup);

/** Image → screen similarity: rotate by `deg`, scale `k`, optionally mirror x, translate. */
function view(deg, k = 2, mirror = false) {
    const c = Math.cos(deg * Math.PI / 180) * k, s = Math.sin(deg * Math.PI / 180) * k;
    const f = mirror ? -1 : 1;
    return { m: [c * f, s * f, -s, c, 300, 200], scale: k, cssW: 800, cssH: 600, dpr: 1 };
}

const fromScreen = (v, sx, sy) => {
    const [a, b, c, d, e, f] = v.m, det = a * d - b * c;
    return { x: (d * (sx - e) - c * (sy - f)) / det, y: (-b * (sx - e) + a * (sy - f)) / det };
};

function drag(make, v, from, to) {
    const created = [];
    const tool = make({ view: () => v, requestRender() {}, create: rec => created.push(rec), selectInRegion: r => created.push(r) });
    tool.onPress(fromScreen(v, ...from), {});
    tool.onDrag(fromScreen(v, ...to), {});
    tool.onRelease();
    return created[0];
}

const close = (a, b) => expect(Math.abs(a - b)).toBeLessThan(1e-6);

for (const [deg, mirror] of [[0, false], [56.7, false], [-120, false], [30, true]]) {
    test(`rect is upright on screen under a ${deg}° ${mirror ? "mirrored " : ""}view`, () => {
        const v = view(deg, 2, mirror);
        const rec = drag(h => new DragShapeTool(h, "rect"), v, [100, 100], [260, 180]);
        const corners = [];
        for (let i = 0; i < 8; i += 2) corners.push(toScreen(v, rec.rings[0][i], rec.rings[0][i + 1]));
        const xs = corners.map(p => Math.round(p[0] * 1e6) / 1e6).sort((a, b) => a - b);
        const ys = corners.map(p => Math.round(p[1] * 1e6) / 1e6).sort((a, b) => a - b);
        expect([xs[0], xs[3], ys[0], ys[3]]).toEqual([100, 260, 100, 180]);
        close(rec.params.w, 80);
        close(rec.params.h, 40);
        // The params reproduce the ring (what editing and every format rebuild from).
        const p = rec.params, cs = Math.cos(p.angle * Math.PI / 180), sn = Math.sin(p.angle * Math.PI / 180);
        close(p.x + p.w * cs - p.h * sn, rec.rings[0][4]);
        close(p.y + p.w * sn + p.h * cs, rec.rings[0][5]);
    });
}

test("ellipse radii follow the screen axes under a rotated view", () => {
    const v = view(56.7);
    const rec = drag(h => new DragShapeTool(h, "ellipse"), v, [200, 200], [260, 220]);
    close(rec.params.rx, 30);
    close(rec.params.ry, 10);
    // The x radius points along the screen x axis.
    const end = toScreen(v, rec.params.cx + 30 * Math.cos(rec.params.angle * Math.PI / 180),
        rec.params.cy + 30 * Math.sin(rec.params.angle * Math.PI / 180));
    close(end[0], 260);
    close(end[1], 200);
});

test("rectangle selection covers the screen box, not its image-axis bounds", () => {
    const v = view(45);
    const region = drag(h => new MarqueeTool(h, "rect"), v, [100, 100], [200, 200]);
    expect(region.ring).toHaveLength(8);
    const pts = [];
    for (let i = 0; i < 8; i += 2) pts.push(toScreen(v, region.ring[i], region.ring[i + 1]).map(n => Math.round(n)));
    expect(pts.map(p => p.join(",")).sort()).toEqual(["100,100", "100,200", "200,100", "200,200"]);
});
