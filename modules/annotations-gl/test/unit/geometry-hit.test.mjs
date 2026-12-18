/**
 * Picking, tessellation, the brush's contour tracer and record validation —
 * the pieces whose mistakes are silent (an unclickable line, a hole filled in,
 * a shape eaten by the brush).
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("geom");
const geom = await build("geometry");
const { AnnotationStore } = await build("store");
const { ChunkIndex } = await build("chunks");
const hit = await build("hit-test");
const tess = await build("tessellate");
const brush = await build("brush");
const records = await build("records");
test.afterAll(cleanup);

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, ELLIPSE: 4, POINT: 5, LINE: 6, MULTIPOLYGON: 10 };

function world() {
    const st = new AnnotationStore();
    const chunks = new ChunkIndex(st, 64);
    st.on("added", s => chunks.insert(s));
    return { st, chunks };
}

test("even-odd: holes are not inside, nested islands are", () => {
    const outer = [0, 0, 100, 0, 100, 100, 0, 100];
    const hole = [20, 20, 80, 20, 80, 80, 20, 80];
    const island = [40, 40, 60, 40, 60, 60, 40, 60];
    expect(geom.pointInRingsEvenOdd(10, 10, [outer, hole, island])).toBe(true);
    expect(geom.pointInRingsEvenOdd(30, 30, [outer, hole, island])).toBe(false);
    expect(geom.pointInRingsEvenOdd(50, 50, [outer, hole, island])).toBe(true);
    expect(geom.areaEvenOdd([outer, hole, island])).toBe(10000 - 3600 + 400);
    const groups = geom.groupEvenOdd([outer, hole, island]);
    expect(groups).toEqual([{ outer: 0, holes: [1] }, { outer: 2, holes: [] }]);
});

test("hit-test: thin polyline clickable within tolerance only; hole is a miss; topmost first", () => {
    const { st, chunks } = world();
    const line = st.add({ type: S.POLYLINE, rings: [[0, 0, 0, 1000]] }, 0, 0, 0);
    const donut = st.add({ type: S.MULTIPOLYGON, rings: [[100, 100, 300, 100, 300, 300, 100, 300], [150, 150, 250, 150, 250, 250, 150, 250]] }, 0, 0, 0);
    const over = st.add({ type: S.POLYGON, rings: [[110, 110, 140, 110, 140, 140, 110, 140]] }, 0, 0, 0);
    const opts = { tol: 2, pointRadius: 0 };
    expect(hit.hitTest(st, chunks, 1.5, 500, opts)).toEqual([line]);
    expect(hit.hitTest(st, chunks, 3, 500, opts)).toEqual([]);
    expect(hit.hitTest(st, chunks, 200, 200, opts)).toEqual([]);
    expect(hit.hitTest(st, chunks, 120, 120, opts)).toEqual([over, donut]);
    expect(hit.hitTest(st, chunks, 120, 120, { ...opts, accept: s => s !== over })).toEqual([donut]);
    expect(hit.boxQuery(st, chunks, 90, 90, 310, 310).sort()).toEqual([donut, over].sort());
});

test("region query: a rectangle takes what is entirely inside, dead and refused slots excluded", () => {
    const { st, chunks } = world();
    const inside = st.add({ type: S.POLYGON, rings: [[10, 10, 30, 10, 30, 30, 10, 30]] }, 0, 0, 0);
    const crossing = st.add({ type: S.POLYGON, rings: [[80, 10, 120, 10, 120, 30, 80, 30]] }, 0, 0, 0);
    const point = st.add({ type: S.POINT, rings: [[50, 50]], params: [50, 50] }, 0, 0, 0);
    const gone = st.add({ type: S.POLYGON, rings: [[60, 60, 70, 60, 70, 70]] }, 0, 0, 0);
    chunks.remove([gone]);
    st.remove(gone);
    const box = { minX: 0, minY: 0, maxX: 100, maxY: 100 };
    expect(hit.regionQuery(st, chunks, box).sort()).toEqual([inside, point].sort());
    expect(hit.regionQuery(st, chunks, box)).not.toContain(crossing);
    expect(hit.regionQuery(st, chunks, box, s => s !== point)).toEqual([inside]);
    // An inverted or empty region selects nothing rather than everything.
    expect(hit.regionQuery(st, chunks, { minX: 100, minY: 0, maxX: 0, maxY: 100 })).toEqual([]);
    expect(hit.regionQuery(st, chunks, { minX: NaN, minY: 0, maxX: 10, maxY: 10 })).toEqual([]);
});

test("region query: a lasso is exact where boxes are not", () => {
    const { st, chunks } = world();
    // A triangle outline: its bounding box is twice its area.
    const lasso = [0, 0, 200, 0, 0, 200];
    const region = { minX: 0, minY: 0, maxX: 200, maxY: 200, ring: lasso };
    const inside = st.add({ type: S.POLYGON, rings: [[20, 20, 60, 20, 60, 60, 20, 60]] }, 0, 0, 0);
    // In the lasso's bounding box, but beyond its hypotenuse.
    const corner = st.add({ type: S.POLYGON, rings: [[150, 150, 180, 150, 180, 180, 150, 180]] }, 0, 0, 0);
    // Its box pokes out of the lasso, its vertices do not: decided by geometry, not by the box.
    const sliver = st.add({ type: S.POLYGON, rings: [[10, 150, 10, 100, 60, 100]] }, 0, 0, 0);
    // One vertex out.
    const straddle = st.add({ type: S.POLYGON, rings: [[90, 90, 130, 90, 130, 130]] }, 0, 0, 0);
    expect(geom.boxInsideRing(lasso, 20, 20, 60, 60)).toBe(true);
    expect(geom.boxInsideRing(lasso, 10, 100, 60, 150)).toBe(false);
    const got = hit.regionQuery(st, chunks, region);
    expect(got.sort()).toEqual([inside, sliver].sort());
    expect(got).not.toContain(corner);
    expect(got).not.toContain(straddle);
    expect(hit.regionQuery(st, chunks, { ...region, ring: [0, 0, 10, 10] })).toEqual([]);
});

test("region query: a chunk wholly inside is taken without reading its members' geometry", () => {
    const { st, chunks } = world();
    const all = [];
    for (let i = 0; i < 400; i++) {
        const x = (i % 20) * 10, y = Math.floor(i / 20) * 10;
        all.push(st.add({ type: S.POLYGON, rings: [[x, y, x + 4, y, x + 4, y + 4, x, y + 4]] }, 0, 0, 0));
    }
    expect(chunks.chunks.length).toBeGreaterThan(1);
    let reads = 0;
    const ringView = st.ringView.bind(st);
    st.ringView = (s, i) => { reads++; return ringView(s, i); };
    const ring = [-50, -50, 300, -50, 300, 300, -50, 300];
    expect(hit.regionQuery(st, chunks, { minX: -50, minY: -50, maxX: 300, maxY: 300, ring }).sort((a, b) => a - b)).toEqual(all);
    expect(reads).toBe(0);
    // A lasso through the middle reads geometry only near its outline.
    const half = [-50, -50, 97, -50, 97, 300, -50, 300];
    const left = hit.regionQuery(st, chunks, { minX: -50, minY: -50, maxX: 97, maxY: 300, ring: half });
    expect(left).toHaveLength(200);
    expect(reads).toBeLessThan(400 * 4);
});

test("tessellation: holes are cut, strokes cover every ring, open shapes get no fill", () => {
    const { st, chunks } = world();
    st.add({ type: S.MULTIPOLYGON, rings: [[0, 0, 100, 0, 100, 100, 0, 100], [20, 20, 80, 20, 80, 80, 20, 80]] }, 0, 0, 0);
    st.add({ type: S.POLYLINE, rings: [[0, 200, 50, 250, 100, 200]] }, 0, 0, 0);
    st.add({ type: S.POINT, rings: [[5, 5]], params: [5, 5] }, 0, 0, 0);
    const c = chunks.chunks[0];
    const sh = tess.buildShapes(st, c, new Uint16Array(256));
    // area of triangles == ring area under even-odd
    let area = 0;
    for (let i = 0; i < sh.fillIdx.length; i += 3) {
        const [a, b, d] = [sh.fillIdx[i], sh.fillIdx[i + 1], sh.fillIdx[i + 2]];
        const ax = sh.fillPos[a * 2], ay = sh.fillPos[a * 2 + 1];
        const bx = sh.fillPos[b * 2], by = sh.fillPos[b * 2 + 1];
        const cx = sh.fillPos[d * 2], cy = sh.fillPos[d * 2 + 1];
        area += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
    }
    expect(area).toBeCloseTo(10000 - 3600, 3);
    // 4 + 4 closed segments for the multipolygon, 2 open for the polyline
    expect(sh.segSlot.length).toBe(10);
    const dots = tess.buildDots(st, c);
    expect(dots.dotSlot.length).toBe(3);
});

test("contour tracer: square, square with hole, diagonal pixels stay separate", () => {
    const mask = (rows) => ({ w: rows[0].length, h: rows.length, data: Uint8Array.from(rows.join("").split("").map(Number)) });
    const sq = brush.traceMask(mask(["0000", "0110", "0110", "0000"]));
    expect(sq.length).toBe(1);
    expect(sq[0].length).toBe(8); // 4 corners only
    expect(Math.abs(geom.signedArea(sq[0]))).toBe(4);
    const ring = brush.traceMask(mask(["11111", "10001", "10101", "10001", "11111"]));
    expect(ring.length).toBe(3);
    const areas = ring.map(r => geom.signedArea(r)).sort((a, b) => a - b);
    // outer clockwise (+), hole counter-clockwise (−), island clockwise (+)
    expect(areas).toEqual([-9, 1, 25]);
    const diag = brush.traceMask(mask(["10", "01"]));
    expect(diag.length).toBe(2);
    for (const r of diag) expect(Math.abs(geom.signedArea(r))).toBe(1);
});

test("records: invalid geometry is refused, valid normalized", () => {
    expect(records.geometryOf({ type: S.POLYGON, presetId: "", rings: [[0, 0, 1, 1]] })).toBe(null);
    expect(records.geometryOf({ type: S.RECT, presetId: "", rings: [], params: { x: 0, y: 0, w: 0, h: 5 } })).toBe(null);
    expect(records.geometryOf({ type: S.POLYGON, presetId: "", rings: [[0, 0, 1, Infinity, 2, 0]] })).toBe(null);
    const r = records.geometryOf({ type: S.RECT, presetId: "", rings: [], params: { x: 10, y: 10, w: -4, h: 2 } });
    expect(Array.from(r.params)).toEqual([6, 10, 4, 2, 0]);
    const p = records.geometryOf({ type: S.POLYGON, presetId: "", rings: [[0, 0, 0, 0, 5, 0, 5, 5, 0, 0]] });
    expect(p.rings[0]).toEqual([0, 0, 5, 0, 5, 5]);
    expect(records.normalizeRecord({ type: 99, rings: [] })).toBe(null);
    expect(records.normalizeRecord({ type: S.POLYGON, rings: [], evil: "<script>" }).evil).toBeUndefined();
});

test("tessellation: an unordered single-layer chunk is built largest first, drawn as a size prefix", () => {
    const { st, chunks } = world();
    const sq = (x, s) => [x, 0, x + s, 0, x + s, s, x, s];
    const sizes = [4, 40, 10, 2, 20];
    sizes.forEach((s, i) => st.add({ type: S.POLYGON, rings: [sq(i * 100, s)] }, 0, 0, 0));
    const sh = tess.buildShapes(st, chunks.chunks[0], new Uint16Array(256));
    expect(Array.from(sh.bySize.size)).toEqual([40, 20, 10, 4, 2]);
    // 2 triangles (6 indices) and 4 segments per square
    expect(Array.from(sh.bySize.segEnd)).toEqual([4, 8, 12, 16, 20]);
    const all = { fillCount: sh.fillIdx.length, segCount: sh.segSlot.length, bySize: sh.bySize };
    expect(tess.drawnCounts(all, 0)).toEqual({ fill: 30, seg: 20 });
    expect(tess.drawnCounts(all, 10)).toEqual({ fill: 18, seg: 12 });
    expect(tess.drawnCounts(all, 41)).toEqual({ fill: 0, seg: 0 });
    // the segments of the prefix are those of the large squares
    const prefix = new Set(Array.from(sh.segSlot.subarray(0, 8)));
    expect(prefix.size).toBe(2);
    for (const slot of prefix) expect([40, 20]).toContain(st.bbox[slot * 4 + 2] - st.bbox[slot * 4]);

    // An explicit stacking order is kept: no prefix, everything is submitted.
    const ordered = { fillCount: 30, segCount: 20 };
    expect(tess.drawnCounts(ordered, 10)).toEqual({ fill: 30, seg: 20 });
});
