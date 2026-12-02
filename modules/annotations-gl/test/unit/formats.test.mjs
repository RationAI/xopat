/**
 * Interchange with the fabric-based `annotations` module.
 *
 * The native format is fabric's serialized object model, so reading it means
 * reproducing fabric 5's object matrix (origin, stroke-inclusive dimensions,
 * rotation about the origin, pathOffset). Expected values below are computed by
 * hand from fabric 5.2.1's `calcTransformMatrix` semantics.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("formats");
const fc = await build("fabric-compat");
const native = await build("formats/native");
const geo = await build("formats/geojson");
test.afterAll(cleanup);

const close = (a, b, eps = 1e-6) => {
    expect(a.length).toBe(b.length);
    a.forEach((v, i) => expect(Math.abs(v - b[i]), `index ${i}: ${v} vs ${b[i]}`).toBeLessThan(eps));
};

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, ELLIPSE: 4, POINT: 5, LINE: 6, ARROW: 7, ANGLE: 8, TEXT: 9, MULTIPOLYGON: 10 };

test("trimmed records are literals: left/top is the top-left corner", () => {
    const g = fc.decodeFabricGeometry({ type: "rect", factoryID: "rect", left: 10, top: 20, width: 30, height: 40 });
    expect(g.type).toBe(S.RECT);
    close(g.rings[0], [10, 20, 40, 20, 40, 60, 10, 60]);
    expect(g.params).toEqual({ x: 10, y: 20, w: 30, h: 40, angle: 0 });
});

test("stroke width moves the outline half a stroke inside left/top (fabric dimension rule)", () => {
    const g = fc.decodeFabricGeometry({ type: "rect", factoryID: "rect", left: 10, top: 20, width: 30, height: 40, strokeWidth: 4 });
    close(g.rings[0], [12, 22, 42, 22, 42, 62, 12, 62]);
});

test("rotation is about the origin corner; centre origin is honoured", () => {
    const g = fc.decodeFabricGeometry({ type: "rect", factoryID: "rect", left: 0, top: 0, width: 10, height: 20, angle: 90 });
    // corner (0,0) stays, x axis turns into +y
    close(g.rings[0], [0, 0, 0, 10, -20, 10, -20, 0], 1e-9);
    expect(Math.abs(g.params.angle - 90)).toBeLessThan(1e-9);
    const c = fc.decodeFabricGeometry({ type: "rect", factoryID: "rect", left: 100, top: 100, width: 10, height: 10,
        originX: "center", originY: "center" });
    close(c.rings[0], [95, 95, 105, 95, 105, 105, 95, 105]);
});

test("polygon points are absolute through pathOffset; a moved polygon follows left/top", () => {
    const pts = [{ x: 10, y: 10 }, { x: 30, y: 10 }, { x: 20, y: 40 }];
    const still = fc.decodeFabricGeometry({ type: "polygon", factoryID: "polygon", points: pts });
    close(still.rings[0], [10, 10, 30, 10, 20, 40]);
    const moved = fc.decodeFabricGeometry({ type: "polygon", factoryID: "polygon", points: pts, left: 110, top: 10, strokeWidth: 0 });
    close(moved.rings[0], [110, 10, 130, 10, 120, 40]);
});

test("line endpoints come from the centre-relative x1..y2 and the frame", () => {
    const g = fc.decodeFabricGeometry({ type: "line", factoryID: "line", left: 100, top: 50, width: 40, height: 30,
        x1: -20, y1: 15, x2: 20, y2: -15, strokeWidth: 0 });
    close(g.rings[0], [100, 80, 140, 50]);
});

test("point reads left/top literally; ellipse keeps its centre and radii", () => {
    const p = fc.decodeFabricGeometry({ type: "ellipse", factoryID: "point", left: 5, top: 6, rx: 3, ry: 3 });
    expect(p.params).toEqual({ x: 5, y: 6 });
    const e = fc.decodeFabricGeometry({ type: "ellipse", factoryID: "ellipse", left: 10, top: 10, rx: 20, ry: 5 });
    close([e.params.cx, e.params.cy, e.params.rx, e.params.ry, e.params.angle], [30, 15, 20, 5, 0]);
});

test("every shape survives encode → decode (fabric-compat)", () => {
    const cases = [
        { type: S.POLYGON, rings: [[1, 2, 30, 4, 12, 40]] },
        { type: S.POLYLINE, rings: [[1, 2, 30, 4, 12, 40, 50, 50]] },
        { type: S.ANGLE, rings: [[0, 0, 10, 10, 20, 0]] },
        { type: S.MULTIPOLYGON, rings: [[0, 0, 100, 0, 100, 100, 0, 100], [10, 10, 20, 10, 20, 20, 10, 20], [200, 0, 250, 0, 250, 50]] },
        { type: S.LINE, rings: [[50, 80, 10, 5]] },
        { type: S.ARROW, rings: [[50, 80, 10, 5]] },
        { type: S.RECT, rings: [], params: { x: 10, y: 20, w: 30, h: 40, angle: 25 } },
        { type: S.ELLIPSE, rings: [], params: { cx: 100, cy: 50, rx: 30, ry: 10, angle: 33 } },
        { type: S.POINT, rings: [[7, 9]], params: { x: 7, y: 9 } },
        { type: S.TEXT, rings: [], params: { x: 7, y: 9, fontSize: 12, text: "hi" } },
    ];
    for (const c of cases) {
        const o = { ...fc.encodeFabricGeometry(c.type, c.rings, c.params), factoryID: ["", "polygon", "polyline", "rect", "ellipse",
            "point", "line", "arrow", "angle", "text", "multipolygon"][c.type] };
        const g = fc.decodeFabricGeometry(JSON.parse(JSON.stringify(o)));
        expect(g?.type, `type ${c.type}`).toBe(c.type);
        if (c.params) {
            for (const [k, v] of Object.entries(c.params)) {
                if (typeof v === "number") expect(Math.abs(g.params[k] - v), `${c.type}.${k}`).toBeLessThan(0.02);
                else expect(g.params[k]).toBe(v);
            }
        } else {
            c.rings.forEach((r, i) => close(g.rings[i], r, 0.011));
        }
    }
});

const model = () => ({
    objects: [
        { id: 1, type: S.POLYGON, presetId: "p1", layerId: "L1", rings: [[0, 0, 10, 0, 10, 10]], private: true,
            comments: [{ id: "c1", content: "hello", author: { id: "u", name: "U" } }], meta: { note: { name: "Note", value: "x" } } },
        { id: 2, type: S.RECT, presetId: "p2", layerId: "L1", rings: [[1, 1, 3, 1, 3, 4, 1, 4]], params: { x: 1, y: 1, w: 2, h: 3, angle: 0 }, locked: true },
        { id: 3, type: S.POINT, presetId: "p1", rings: [[5, 5]], params: { x: 5, y: 5 } },
        { id: 4, type: S.TEXT, presetId: "p1", rings: [], params: { x: 5, y: 5, fontSize: 20, text: "Tumour" } },
        { id: 5, type: S.MULTIPOLYGON, presetId: "p2", rings: [[0, 0, 100, 0, 100, 100, 0, 100], [10, 10, 20, 10, 20, 20, 10, 20]] },
        { id: 6, type: S.ARROW, presetId: "p2", rings: [[0, 0, 40, 30]] },
    ],
    presets: [
        { presetID: "p1", color: "#ff0000", factoryID: "polygon", meta: { category: { name: "Category", value: "Tumor" } } },
        { presetID: "p2", color: "#00ff00", factoryID: "rect", meta: {} },
    ],
    layers: [{ id: "L1", name: "Layer A", position: 0 }],
});

test("native: model round-trips through the file format", () => {
    const text = native.encodeNative(model(), "0.1.0");
    const back = native.decodeNative(text);
    expect(back.skipped).toBe(0);
    expect(back.objects.length).toBe(6);
    expect(back.presets.map(p => p.presetID).sort()).toEqual(["p1", "p2"]);
    expect(back.layers).toEqual([{ id: "L1", name: "Layer A", position: 0 }]);
    const [a, b, , t, mp, ar] = back.objects;
    expect(a.private).toBe(true);
    expect(a.comments[0].content).toBe("hello");
    expect(a.meta.note.value).toBe("x");
    expect(a.layerId).toBe("L1");
    close(a.rings[0], [0, 0, 10, 0, 10, 10], 0.011);
    expect(b.locked).toBe(true);
    expect(b.params).toMatchObject({ x: 1, y: 1, w: 2, h: 3 });
    expect(t.params.text).toBe("Tumour");
    expect(mp.rings.length).toBe(2);
    close(ar.rings[0], [0, 0, 40, 30], 0.011);
});

test("geojson: model round-trips and plain GeoJSON is accepted", () => {
    const back = geo.decodeGeoJSON(geo.encodeGeoJSON(model()));
    expect(back.skipped).toBe(0);
    expect(back.objects.map(o => o.type)).toEqual([S.POLYGON, S.RECT, S.POINT, S.TEXT, S.MULTIPOLYGON, S.ARROW]);
    expect(back.objects[3].params.text).toBe("Tumour");
    expect(back.objects[1].params).toMatchObject({ x: 1, y: 1, w: 2, h: 3 });
    const plain = geo.decodeGeoJSON({
        type: "FeatureCollection",
        features: [
            { type: "Feature", properties: { classification: { name: "Stroma", color: [10, 20, 30] } },
                geometry: { type: "Polygon", coordinates: [[[0, 0], [5, 0], [5, 5], [0, 0]]] } },
            { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[0, 0], [5, 5]] } },
        ],
    });
    expect(plain.objects.length).toBe(2);
    expect(plain.presets[0].color).toBe("#0a141e");
    expect(plain.objects[0].rings[0]).toEqual([0, 0, 5, 0, 5, 5]);
});

test("hostile input is rejected, not passed through", () => {
    const bad = native.decodeNative({
        objects: [
            { type: "polygon", factoryID: "polygon", points: [{ x: NaN, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }] },
            { type: "polygon", factoryID: "polygon", points: "nope" },
            { type: "rect", factoryID: "rect", left: 0, top: 0, width: -1, height: 5 },
            { type: "script", factoryID: "evil" },
            { type: "polygon", factoryID: "polygon", points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }],
                meta: { __proto__: { value: "x" }, ok: { value: "y" }, nested: { value: { deep: 1 } } },
                comments: [{ content: 5 }, { content: "fine", author: { id: { x: 1 } } }] },
        ],
    });
    expect(bad.skipped).toBe(4);
    expect(bad.objects.length).toBe(1);
    const o = bad.objects[0];
    expect(Object.keys(o.meta)).toEqual(["ok"]);
    expect(o.comments.length).toBe(1);
    expect(o.comments[0].author).toBeUndefined();
    expect(({}).value).toBeUndefined();
});
