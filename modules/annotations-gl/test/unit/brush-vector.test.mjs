/**
 * The vector brush engine: polygon clipping instead of a pixel grid. What is
 * checked is what a floating-point clipper gets wrong silently — degenerate
 * input — and that a stroke painted step by step ends where one pass would.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("brush-vector");
const { BRUSH_ENGINES, brushEngine, splitIslands } = await build("brush-engine");
const geom = await build("geometry");
test.afterAll(cleanup);

const vector = BRUSH_ENGINES.vector;
const SQUARE = [0, 0, 100, 0, 100, 100, 0, 100];
const area = rings => geom.areaEvenOdd(rings);
const stroke = (rings, path, { radius = 10, mode = "add", cell = 1 } = {}) => {
    const s = vector.begin({ rings, radius, mode, cell });
    s.extend(path);
    return s.finish();
};
const wellFormed = rings => {
    for (const r of rings) {
        expect(r.length).toBeGreaterThanOrEqual(6);
        expect(r.length % 2).toBe(0);
        for (const v of r) expect(Number.isFinite(v)).toBe(true);
    }
};

test("the vector engine is the default; only `raster` selects the other one", () => {
    expect(brushEngine(undefined).id).toBe("vector");
    expect(brushEngine("vector").id).toBe("vector");
    expect(brushEngine("something").id).toBe("vector");
    expect(brushEngine("raster").id).toBe("raster");
    // No canvas in this environment: the raster engine says so instead of throwing.
    expect(BRUSH_ENGINES.raster.begin({ rings: [SQUARE], radius: 5, mode: "add", cell: 1 })).toBeNull();
});

test("a press without movement paints a disc", () => {
    const rings = stroke([], [50, 50]);
    expect(rings.length).toBe(1);
    wellFormed(rings);
    expect(area(rings)).toBeGreaterThan(Math.PI * 100 * 0.96);
    expect(area(rings)).toBeLessThanOrEqual(Math.PI * 100);
});

test("painting grows the shape by the stroke outside it, and keeps the untouched corners exact", () => {
    const rings = stroke([SQUARE], [90, 50, 130, 50]);
    expect(rings.length).toBe(1);
    // A 30 × 20 bar past the edge and half a disc at its end.
    const expected = 10000 + 30 * 20 + Math.PI * 100 / 2;
    expect(Math.abs(area(rings) - expected)).toBeLessThan(expected * 0.005);
    const has = (x, y) => rings[0].some((v, i) => i % 2 === 0 && v === x && rings[0][i + 1] === y);
    expect(has(0, 0)).toBe(true);
    expect(has(0, 100)).toBe(true);
    expect(has(100, 100)).toBe(true);
});

test("a stroke that closes on itself leaves a hole; one across the shape leaves two pieces", () => {
    const loop = stroke([], [20, 20, 120, 20, 120, 120, 20, 120, 20, 20], { radius: 5 });
    expect(loop.length).toBe(2);
    expect(splitIslands(loop).length).toBe(1);
    expect(splitIslands(loop)[0].length).toBe(2);
    const cut = stroke([SQUARE], [30, -20, 30, 120], { radius: 5, mode: "remove" });
    const parts = splitIslands(cut);
    expect(parts.length).toBe(2);
    // Largest first.
    // The stroke is simplified to a fraction of a pixel, so its sides are near x = 25 and x = 35.
    expect(Math.abs(area(parts[0]) - 6500)).toBeLessThan(30);
    expect(Math.abs(area(parts[1]) - 2500)).toBeLessThan(30);
});

test("erasing all of it leaves nothing, and a sliver thinner than a pixel is dropped", () => {
    expect(stroke([SQUARE], [50, 50], { radius: 200, mode: "remove" })).toEqual([]);
    // What is left of the square is a strip 0.5 px wide at a cell of 20 px.
    const sliver = stroke([[0, 0, 100, 0, 100, 10.5, 0, 10.5]], [-20, 0, 120, 0], { radius: 10, mode: "remove", cell: 20 });
    expect(sliver).toEqual([]);
});

test("degenerate input is repaired, not thrown on", () => {
    const cases = {
        "repeated vertices": [[0, 0, 0, 0, 100, 0, 100, 0, 100, 100, 0, 100, 0, 100]],
        "a zero-area ring": [[0, 0, 50, 0, 100, 0]],
        "a ring crossing itself": [[0, 0, 100, 100, 100, 0, 0, 100]],
        "a spike going out and back": [[0, 0, 50, 0, 50, -40, 50, 0, 100, 0, 100, 100, 0, 100]],
        "a coordinate that is not a number": [[0, 0, NaN, 5, 100, 0, 100, 100, 0, 100]],
        "a hole touching the outline at a vertex": [SQUARE, [0, 0, 40, 20, 20, 40]],
        "the same ring twice": [SQUARE, SQUARE.slice()],
        "a ring too short to be one": [[0, 0, 10, 10]],
        "nothing": [],
    };
    for (const [name, rings] of Object.entries(cases)) {
        for (const mode of ["add", "remove"]) {
            const out = stroke(rings, [50, 50, 60, 60], { mode });
            wellFormed(out);
            expect(Number.isFinite(area(out)), name).toBe(true);
        }
    }
    // The spike has no area: it is gone, the square is whole.
    expect(area(stroke(cases["a spike going out and back"], [50, 50]))).toBeCloseTo(10000, 0);
    // A bow-tie under the even-odd rule is its two triangles.
    const bow = vector.combine(cases["a ring crossing itself"], [[0, 40, 0, 60, 10, 50]], "remove", 0.01);
    expect(area(bow)).toBeCloseTo(5000 - 100, 0);
    // Its halves touch at one point: two shapes, not an outline and a hole.
    expect(splitIslands(bow).length).toBe(2);
});

test("a stroke applied point by point ends where a single pass does", () => {
    const path = [];
    for (let i = 0; i <= 60; i++) path.push(80 + i * 2, 50 + 30 * Math.sin(i / 6));
    const whole = stroke([SQUARE], path);
    const s = vector.begin({ rings: [SQUARE], radius: 10, mode: "add", cell: 1 });
    let live = [];
    for (let i = 0; i < path.length; i += 2) live = s.extend([path[i], path[i + 1]]);
    const stepped = s.finish();
    expect(stepped.length).toBe(1);
    expect(Math.abs(area(stepped) - area(whole))).toBeLessThan(area(whole) * 0.002);
    // What was shown while painting is the same shape, before the stroke is simplified.
    expect(Math.abs(area(live) - area(stepped))).toBeLessThan(area(whole) * 0.005);
    expect(stepped[0].length).toBeLessThanOrEqual(live[0].length);
    // A repeated point changes nothing.
    const again = vector.begin({ rings: [SQUARE], radius: 10, mode: "add", cell: 1 });
    again.extend([90, 50]);
    expect(again.extend([90, 50])).toEqual(again.extend([]));
});

test("combine adds or cuts a shape; splitIslands orders the pieces and keeps holes with their outline", () => {
    const merged = vector.combine([SQUARE], [[50, 50, 150, 50, 150, 150, 50, 150]], "add", 1);
    expect(merged.length).toBe(1);
    expect(area(merged)).toBeCloseTo(17500, 0);
    const apart = vector.combine([SQUARE], [[200, 0, 220, 0, 220, 20, 200, 20]], "add", 1);
    expect(splitIslands(apart).map(p => Math.round(area(p)))).toEqual([10000, 400]);
    const holed = vector.combine([SQUARE], [[40, 40, 60, 40, 60, 60, 40, 60]], "remove", 1);
    expect(splitIslands(holed).map(p => p.length)).toEqual([2]);
    // An island inside a hole is a shape of its own.
    const nested = [SQUARE, [20, 20, 80, 20, 80, 80, 20, 80], [40, 40, 60, 40, 60, 60, 40, 60]];
    expect(splitIslands(nested).map(p => p.length)).toEqual([2, 1]);
    expect(splitIslands([])).toEqual([]);
    expect(splitIslands([[0, 0, 1, 1]])).toEqual([]);
});
