/**
 * Scripting wire shapes ↔ records. Script input is untrusted: what does not
 * describe the kind is refused here, and what passes still has to survive the
 * layer's own `normalizeRecord` / `geometryOf` gate.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("scripting");
const W = await build("scripting/shared");
const R = await build("records");
test.afterAll(cleanup);

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, ELLIPSE: 4, POINT: 5, LINE: 6, ARROW: 7, ANGLE: 8, TEXT: 9, MULTIPOLYGON: 10 };

/** wire geometry → record (through the layer's gate) → wire geometry */
function roundTrip(kind, geometry) {
    const type = W.typeOfKind(kind);
    const partial = W.geometryFromWire(type, geometry);
    if (!partial) return null;
    const rec = R.normalizeRecord({ ...partial, presetId: "p" });
    const g = rec && R.geometryOf(rec);
    if (!g) return null;
    // what the store would hand back: validated rings, params rebuilt from its columns
    const q = g.params ? Array.from(g.params) : [];
    const params = {
        [S.RECT]: { x: q[0], y: q[1], w: q[2], h: q[3], angle: q[4] },
        [S.ELLIPSE]: { cx: q[0], cy: q[1], rx: q[2], ry: q[3], angle: q[4] },
        [S.POINT]: { x: q[0], y: q[1] },
        [S.TEXT]: { x: q[0], y: q[1], fontSize: q[2], text: rec.params?.text },
    }[type];
    return W.geometryToWire({ type, rings: g.rings.map(r => Array.from(r)), params });
}

const CASES = [
    ["polygon", { points: [[0, 0], [10, 0], [10, 10]] }],
    ["polyline", { points: [[0, 0], [10, 0], [10, 10]] }],
    ["multipolygon", { rings: [[[0, 0], [10, 0], [10, 10], [0, 10]], [[3, 3], [7, 3], [7, 7]]] }],
    ["rect", { x: 1, y: 2, width: 30, height: 40, angle: 0 }],
    ["ellipse", { cx: 5, cy: 6, rx: 7, ry: 8, angle: 0 }],
    ["point", { x: 3, y: 4 }],
    ["line", { from: [0, 0], to: [3, 4] }],
    ["arrow", { from: [0, 0], to: [3, 4] }],
    ["angle", { points: [[10, 0], [0, 0], [0, 10]] }],
    ["text", { x: 1, y: 2, fontSize: 20, text: "hello" }],
];

for (const [kind, geometry] of CASES) {
    test(`${kind} geometry round-trips`, () => {
        expect(roundTrip(kind, geometry)).toEqual(geometry);
    });
}

test("kinds map both ways and are case-insensitive; unknown kinds are refused", () => {
    for (const [kind] of CASES) expect(W.kindOf(W.typeOfKind(kind))).toBe(kind);
    expect(W.typeOfKind("RECT")).toBe(S.RECT);
    for (const bad of ["circle", "", null, 3, {}, "__proto__", "constructor"]) expect(W.typeOfKind(bad)).toBeUndefined();
});

test("points may be given as {x, y}; a bare array is taken as points", () => {
    const type = W.typeOfKind("polygon");
    expect(W.geometryFromWire(type, { points: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }] }).rings).toEqual([[0, 0, 5, 0, 5, 5]]);
    expect(W.geometryFromWire(type, [[0, 0], [5, 0], [5, 5]]).rings).toEqual([[0, 0, 5, 0, 5, 5]]);
    expect(W.geometryFromWire(W.typeOfKind("line"), { points: [[0, 0], [1, 1]] }).rings).toEqual([[0, 0, 1, 1]]);
});

test("hostile geometry is refused, never passed through", () => {
    const poly = W.typeOfKind("polygon");
    for (const g of [
        null, undefined, "x", 5, {},
        { points: "abc" },
        { points: [[0, 0], [NaN, 1], [2, 2]] },
        { points: [[0, 0], [Infinity, 1], [2, 2]] },
        { points: [[0, 0], ["1", 1], [2, 2]] },
        { points: [[0, 0], null, [2, 2]] },
    ]) expect(W.geometryFromWire(poly, g), JSON.stringify(g)).toBeNull();

    expect(W.geometryFromWire(S.RECT, { x: 0, y: 0, width: "10", height: 10 })).toBeNull();
    expect(W.geometryFromWire(S.ELLIPSE, { cx: 0, cy: 0, rx: NaN, ry: 1 })).toBeNull();
    expect(W.geometryFromWire(S.TEXT, { x: 0, y: 0, text: { toString: () => "x" } })).toBeNull();
    expect(W.geometryFromWire(S.MULTIPOLYGON, { rings: [] })).toBeNull();
    expect(W.geometryFromWire(S.MULTIPOLYGON, { rings: [[[0, 0], [1, NaN]]] })).toBeNull();
    expect(W.geometryFromWire(99, { points: [[0, 0], [1, 1], [2, 2]] })).toBeNull();
});

test("well-formed but degenerate shapes pass the parser and fail the layer's gate", () => {
    expect(roundTrip("rect", { x: 0, y: 0, width: 0, height: 10 })).toBeNull();
    expect(roundTrip("ellipse", { cx: 0, cy: 0, rx: 0, ry: 5 })).toBeNull();
    expect(roundTrip("polygon", { points: [[0, 0], [1, 1]] })).toBeNull();
    expect(roundTrip("angle", { points: [[0, 0], [1, 1]] })).toBeNull();
});

test("a negative rect size is normalised to a positive box", () => {
    expect(roundTrip("rect", { x: 10, y: 10, width: -4, height: -6 })).toEqual({ x: 6, y: 4, width: 4, height: 6, angle: 0 });
});

test("recordToWire: JSON-only, flags always present, geometry optional", () => {
    const rec = {
        id: 7, uid: "abc", type: S.RECT, presetId: "p1", layerId: "l1", rings: [[0, 0, 10, 0, 10, 5, 0, 5]],
        params: { x: 0, y: 0, w: 10, h: 5, angle: 0 }, locked: true, label: 3,
        meta: { grade: { value: 2 } }, comments: [{ id: "c", content: "hi" }], author: { id: "u" }, created: 5,
    };
    const full = W.recordToWire(rec, { bbox: { minX: 0, minY: 0, maxX: 10, maxY: 5 }, value: { text: "50 px²", source: "area" } });
    expect(full).toEqual({
        id: 7, uid: "abc", kind: "rect", presetId: "p1", layerId: "l1",
        geometry: { x: 0, y: 0, width: 10, height: 5, angle: 0 }, bbox: { x: 0, y: 0, width: 10, height: 5 },
        private: false, locked: true, readOnly: false, label: 3, value: { text: "50 px²", source: "area" },
        meta: { grade: { value: 2 } }, comments: [{ id: "c", content: "hi" }], author: { id: "u" }, created: 5,
        // fabric-era names, so scripts stored before the engine switch keep running
        incrementId: 7, presetID: "p1", factoryID: "rect",
    });
    expect(JSON.parse(JSON.stringify(full))).toEqual(full);
    expect("geometry" in W.recordToWire(rec, {}, false)).toBe(false);
});

test("paging is bounded whatever a script asks for", () => {
    expect(W.pageOf(undefined)).toEqual({ limit: W.DEFAULT_PAGE, offset: 0 });
    expect(W.pageOf({ limit: 1e9, offset: -5 })).toEqual({ limit: W.MAX_PAGE, offset: 0 });
    expect(W.pageOf({ limit: -1 }).limit).toBe(0);
    expect(W.pageOf({ limit: 10.9, offset: 3.2 })).toEqual({ limit: 10, offset: 3 });
    expect(W.pageOf({ limit: "50", offset: NaN })).toEqual({ limit: W.DEFAULT_PAGE, offset: 0 });
});

test("boxes: either notation, negative sizes normalised, garbage refused", () => {
    expect(W.boxFromWire({ x: 10, y: 10, width: -4, height: 6 })).toEqual({ minX: 6, minY: 10, maxX: 10, maxY: 16 });
    expect(W.boxFromWire({ minX: 1, minY: 2, maxX: 3, maxY: 4 })).toEqual({ minX: 1, minY: 2, maxX: 3, maxY: 4 });
    for (const bad of [null, "x", {}, { x: 0, y: 0, width: NaN, height: 1 }]) expect(W.boxFromWire(bad)).toBeUndefined();
    expect(W.boxToWire({ minX: 1, minY: 2, maxX: 4, maxY: 6 })).toEqual({ x: 1, y: 2, width: 3, height: 4 });
});

test("meta patch: null removes a key, the rest replaces; the layer's sanitizer has the last word", () => {
    const merged = W.mergeMeta({ a: { value: 1 }, b: { value: 2 } }, { a: null, c: 3, d: { name: "D", value: "x" } });
    expect(merged).toEqual({ b: { value: 2 }, c: 3, d: { name: "D", value: "x" } });
    expect(W.mergeMeta({ a: { value: 1 } }, "nope")).toEqual({ a: { value: 1 } });
    expect(W.mergeMeta({ a: { value: 1 } }, [1, 2])).toEqual({ a: { value: 1 } });
    // nested structures and prototype keys do not survive normalisation
    const rec = R.normalizeRecord({ type: S.POINT, presetId: "p", rings: [[0, 0]],
        meta: W.mergeMeta(undefined, JSON.parse('{"ok": 1, "nested": {"value": {"x": 1}}, "__proto__": {"value": 1}}')) });
    expect(Object.keys(rec.meta)).toEqual(["ok"]);
});
