/**
 * File formats beyond the module's own: ASAP XML, QuPath, and the bridge that
 * lets a codec written for the fabric annotations module (DICOM SR, EMPAIA)
 * serve this one unchanged.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("foreign-formats");
const m = await buildFrom("foreign-formats-entry", `
    export {encodeAsapXml, decodeAsapXml, sniffAsapXml} from "./formats/asap-xml";
    export {encodeQuPath, decodeQuPath, sniffQuPath, QUPATH_CLASSES} from "./formats/qupath";
    export {bridgeNativeFormat, factoryShim} from "./formats/native-bridge";
    export {decodeNative, nativeModelOf} from "./formats/native";
    export {normalizeRecord, geometryOf} from "./records";
    export {encodeGeoJSON, decodeGeoJSON} from "./formats/geojson";
    export {ellipseRing, rectRing} from "./geometry";
`);
test.afterAll(cleanup);

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, ELLIPSE: 4, POINT: 5, LINE: 6, TEXT: 9, MULTIPOLYGON: 10 };
const tumor = { presetID: "tumor", color: "#c80000", factoryID: "polygon", meta: { category: { name: "Category", value: "Tumor" }, grade: { name: "Grade", value: "2" } } };
const other = { presetID: "my <class> & co", color: "#00ff00", factoryID: "polygon", meta: { category: { name: "Category", value: "Mine" } } };
const model = (objects, presets = [tumor, other]) => ({ objects, presets, layers: [] });
const square = (x, y, s = 10) => [x, y, x + s, y, x + s, y + s, x, y + s];
/** Every decoded record must pass the module's own gate. */
const valid = recs => recs.every(r => { const n = m.normalizeRecord(r); return n && m.geometryOf(n); });

// ------------------------------------------------------------------ ASAP XML

test("ASAP XML round-trips outlines and classes with their fields, escaping what XML reserves", () => {
    const xml = m.encodeAsapXml(model([
        { type: S.POLYGON, presetId: "tumor", rings: [[0.5, 0, 10.25, 0, 10, 10]] },
        { type: S.POLYGON, presetId: "my <class> & co", rings: [square(20, 20)] },
    ]));
    expect(xml).toContain("<ASAP_Annotations>");
    expect(xml).toContain("my &lt;class&gt; &amp; co");
    expect(m.sniffAsapXml(xml)).toBeGreaterThan(0.9);

    const back = m.decodeAsapXml(xml);
    expect(back.skipped).toBe(0);
    expect(back.objects.map(o => [o.type, o.presetId])).toEqual([[S.POLYGON, "tumor"], [S.POLYGON, "my <class> & co"]]);
    // Coordinates keep their fractions.
    expect(back.objects[0].rings).toEqual([[0.5, 0, 10.25, 0, 10, 10]]);
    expect(back.presets.find(p => p.presetID === "tumor")).toEqual(tumor);
    expect(valid(back.objects)).toBe(true);
});

test("ASAP XML keeps only the outer ring, leaves text out, and reads dots and lines for what they are", () => {
    const xml = m.encodeAsapXml(model([
        { type: S.MULTIPOLYGON, presetId: "tumor", rings: [square(0, 0, 100), square(40, 40, 10)] },
        { type: S.TEXT, presetId: "tumor", rings: [], params: { x: 1, y: 1, fontSize: 12, text: "note" } },
        { type: S.POINT, presetId: "tumor", rings: [[7, 8]], params: { x: 7, y: 8 } },
        { type: S.LINE, presetId: "", rings: [[0, 0, 5, 5]] },
    ]));
    const back = m.decodeAsapXml(xml);
    expect(back.objects.map(o => o.type)).toEqual([S.POLYGON, S.POINT, S.POLYLINE]);
    expect(back.objects[0].rings).toEqual([square(0, 0, 100)]);
    expect(back.objects[1].params).toEqual({ x: 7, y: 8 });
    // No class is written as ASAP's "None" and read back as none.
    expect(back.objects[2].presetId).toBe("");
});

test("ASAP XML from another tool: unordered coordinates, single quotes, groups without attributes", () => {
    const xml = `<?xml version='1.0'?><ASAP_Annotations><Annotations>
        <Annotation Name='a' Type='Polygon' PartOfGroup='metastases' Color='#F4FA58'><Coordinates>
            <Coordinate Order='2' X='10' Y='10' /><Coordinate Order='0' X='0' Y='0' /><Coordinate Order='1' X='10' Y='0' />
        </Coordinates></Annotation>
        <Annotation Name='broken' Type='Polygon' PartOfGroup='None'><Coordinates></Coordinates></Annotation>
    </Annotations><AnnotationGroups><Group Name='metastases' PartOfGroup='None' Color='#ff0000'><Attributes /></Group></AnnotationGroups></ASAP_Annotations>`;
    const back = m.decodeAsapXml(xml);
    expect(back.objects).toHaveLength(1);
    expect(back.skipped).toBe(1);
    expect(back.objects[0].rings).toEqual([[0, 0, 10, 0, 10, 10]]);
    expect(back.presets).toEqual([{ presetID: "metastases", color: "#ff0000", factoryID: "polygon", meta: { category: { name: "Name", value: "metastases" } } }]);
    expect(back.colorHints).toEqual({ metastases: "#f4fa58" });
    expect(m.decodeAsapXml("not xml at all").objects).toEqual([]);
    expect(m.sniffAsapXml('{"a":1}')).toBe(0);
});

test("ASAP XML: classes alone, or annotations alone", () => {
    const one = [{ type: S.POLYGON, presetId: "tumor", rings: [square(0, 0)] }];
    expect(m.decodeAsapXml(m.encodeAsapXml(model(one), { exportsObjects: false })).objects).toEqual([]);
    expect(m.decodeAsapXml(m.encodeAsapXml(model(one), { exportsObjects: false })).presets).toHaveLength(2);
    expect(m.decodeAsapXml(m.encodeAsapXml(model(one), { exportsPresets: false })).presets).toEqual([]);
});

// ------------------------------------------------------------------ QuPath

test("QuPath: geometry and class per object round-trip; rings are closed on the way out and opened on the way in", () => {
    const text = m.encodeQuPath(model([
        { type: S.POLYGON, presetId: "tumor", rings: [square(0, 0)] },
        { type: S.MULTIPOLYGON, presetId: "tumor", rings: [square(0, 0, 100), square(40, 40, 10)], locked: true },
        { type: S.POLYLINE, presetId: "tumor", rings: [[0, 0, 5, 5, 9, 2]] },
        { type: S.POINT, presetId: "tumor", rings: [[7, 8]], params: { x: 7, y: 8 } },
        { type: S.ELLIPSE, presetId: "tumor", rings: [square(0, 0)], params: { cx: 5, cy: 5, rx: 5, ry: 5, angle: 0 } },
    ]));
    const json = JSON.parse(text);
    expect(json.type).toBe("FeatureCollection");
    expect(json.features.map(f => f.geometry.type)).toEqual(["Polygon", "Polygon", "LineString", "Point", "Polygon"]);
    expect(json.features[0].geometry.coordinates[0]).toHaveLength(5);
    expect(json.features[0].properties).toEqual({ objectType: "annotation", classification: { name: "Tumor", color: [200, 0, 0] } });
    expect(json.features[4].properties.isEllipse).toBe(true);
    expect(m.sniffQuPath(json)).toBe(0.9);

    const back = m.decodeQuPath(text);
    expect(back.skipped).toBe(0);
    expect(back.objects.map(o => o.type)).toEqual([S.POLYGON, S.MULTIPOLYGON, S.POLYLINE, S.POINT, S.POLYGON]);
    expect(back.objects[0].rings).toEqual([square(0, 0)]);
    expect(back.objects[1].rings).toHaveLength(2);
    expect(back.objects[1].locked).toBe(true);
    // The class is QuPath's own "Tumor", with QuPath's colour.
    expect(back.objects.every(o => o.presetId === "Tumor")).toBe(true);
    expect(back.presets).toEqual([m.QUPATH_CLASSES.find(p => p.presetID === "Tumor")]);
    expect(valid(back.objects)).toBe(true);
});

test("QuPath: the slide's offset is taken off on export and put back on import", () => {
    const options = { addOffset: true, imageCoordinatesOffset: [100, 50] };
    const text = m.encodeQuPath(model([{ type: S.POLYGON, presetId: "tumor", rings: [square(100, 50)] }]), options);
    expect(JSON.parse(text).features[0].geometry.coordinates[0][0]).toEqual([0, 0]);
    expect(m.decodeQuPath(text, options).objects[0].rings).toEqual([square(100, 50)]);
    // Switched off, or without a usable offset, nothing moves.
    expect(m.decodeQuPath(text, { addOffset: false, imageCoordinatesOffset: [100, 50] }).objects[0].rings).toEqual([square(0, 0)]);
    expect(m.decodeQuPath(text, { addOffset: true, imageCoordinatesOffset: { x: "a" } }).objects[0].rings).toEqual([square(0, 0)]);
});

test("QuPath: classes it does not know can be replaced by Ignore* so the file opens there", () => {
    const objects = [
        { type: S.POLYGON, presetId: "tumor", rings: [square(0, 0)] },
        { type: S.POLYGON, presetId: "my <class> & co", rings: [square(20, 0)] },
        { type: S.POLYGON, presetId: "", rings: [square(40, 0)] },
    ];
    const names = options => JSON.parse(m.encodeQuPath(model(objects), options)).features.map(f => f.properties.classification?.name);
    expect(names({})).toEqual(["Tumor", "Mine", undefined]);
    expect(names({ trimToDefaultPresets: true })).toEqual(["Tumor", "Ignore*", "Ignore*"]);
});

test("QuPath from elsewhere: multi-geometries split, collections flatten, broken features are counted, not fatal", () => {
    const back = m.decodeQuPath([
        { type: "Feature", geometry: { type: "MultiPolygon", coordinates: [[[[0, 0], [5, 0], [5, 5], [0, 0]]], [[[10, 10], [15, 10], [15, 15], [10, 10]]]] },
            properties: { classification: { name: "Glands", color: [1, 2, 3] } } },
        { type: "Feature", geometry: { type: "GeometryCollection", geometries: [{ type: "Point", coordinates: [1, 2] }, { type: "LineString", coordinates: [[0, 0], [1, 1]] }] },
            properties: { name: "Mixed" } },
        { type: "Feature", geometry: { type: "Polygon", coordinates: [[[0, 0], [null, 1], [2, 2]]] }, properties: {} },
        { type: "Feature", geometry: null, properties: {} },
    ]);
    expect(back.objects.map(o => [o.type, o.presetId])).toEqual([[S.POLYGON, "Glands"], [S.POLYGON, "Glands"], [S.POINT, "Mixed"], [S.POLYLINE, "Mixed"]]);
    expect(back.skipped).toBe(2);
    expect(back.presets.find(p => p.presetID === "Glands").color).toBe("#010203");
    expect(m.sniffQuPath({ type: "FeatureCollection", features: [] })).toBe(0);
    expect(m.sniffQuPath("x")).toBe(0);
});

// ------------------------------------------------------------------ the bridge for native-model codecs

test("a codec written for the fabric module's native model serves this module through the bridge", async () => {
    // What such a codec looks like: it counts on `{objects, presets}` of fabric-shaped objects.
    const seen = {};
    const codec = {
        id: "fake", title: "Fake", extensions: [".fake"], lossy: "loses things", traits: { presets: false },
        encode(native, fctx) {
            seen.encode = { native, fctx };
            return JSON.stringify(native.objects.map(o => ({ kind: o.factoryID, cls: o.presetID, pts: fctx.context.module.getAnnotationObjectFactory(o.factoryID).toPointArray(o) })));
        },
        decode(data, fctx) {
            const module = fctx.context.module;
            return { objects: JSON.parse(data).map(e => ({ ...module.getAnnotationObjectFactory(e.kind).create(e.pts, module.presets.getCommonProperties()), presetID: e.cls })), presets: [] };
        },
        sniff: data => (String(data).startsWith("[") ? 0.7 : 0),
    };
    const format = m.bridgeNativeFormat("annotations-gl", codec, { version: "1.0.0", defaultPresetId: () => "tumor", viewerFor: () => "the-viewer" });
    expect(format).toMatchObject({ domain: "annotations-gl", id: "fake", lossy: "loses things", traits: { presets: false } });
    expect(format.sniff("[1]")).toBe(0.7);

    const wire = await format.encode(model([
        { type: S.POLYGON, presetId: "tumor", rings: [square(0, 0)] },
        { type: S.RECT, presetId: "tumor", rings: [square(20, 20)], params: { x: 20, y: 20, w: 10, h: 10, angle: 0 } },
        { type: S.POINT, presetId: "tumor", rings: [[7, 8]], params: { x: 7, y: 8 } },
    ]), { options: { a: 1 }, io: {} });
    // The codec saw the native model, its own options and a viewer — and a module that is the shim.
    expect(seen.encode.native.objects.map(o => o.factoryID)).toEqual(["polygon", "rect", "point"]);
    expect(seen.encode.native.metadata.source).toBe("annotations-gl");
    expect(seen.encode.fctx.options).toEqual({ a: 1 });
    expect(seen.encode.fctx.context.viewer).toBe("the-viewer");
    const sent = JSON.parse(wire);
    expect(sent[0].pts).toEqual([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }]);
    expect(sent[1].pts).toHaveLength(4);
    expect(sent[2].pts).toEqual([{ x: 7, y: 8 }]);

    // And back: what the codec builds through "factories" lands as records of this module.
    const back = await format.decode(wire, {});
    expect(back.skipped).toBe(0);
    expect(back.objects.map(o => [o.type, o.presetId])).toEqual([[S.POLYGON, "tumor"], [S.RECT, "tumor"], [S.POINT, "tumor"]]);
    expect(back.objects[0].rings).toEqual([square(0, 0)]);
    expect(valid(back.objects)).toBe(true);
});

test("the factory shim answers what codecs ask a factory: points of an object, an object from points", () => {
    const shim = m.factoryShim(() => "default-class");
    expect(shim.getAnnotationObjectFactory("no-such-shape")).toBeUndefined();
    expect(shim.presets.get()).toEqual({ presetID: "default-class" });
    expect(shim.presets.getCommonProperties({ presetID: "x" })).toEqual({ presetID: "x" });

    const polygon = shim.getAnnotationObjectFactory("polygon");
    const made = polygon.create([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }], { presetID: "p" });
    expect(made).toMatchObject({ factoryID: "polygon", presetID: "p" });
    // Points come back through any converter a codec passes.
    expect(polygon.toPointArray(made, (x, y) => [x, y])).toEqual([[0, 0], [4, 0], [4, 4]]);
    expect(polygon.fromPointArray([{ x: 1, y: 2 }], p => [p.x, p.y])).toEqual([[1, 2]]);

    // A line from flat numbers, a text from `{x, y, text}`, a multipolygon from rings of points.
    const line = shim.getAnnotationObjectFactory("line").create([1, 2, 3, 4], {});
    expect(shim.getAnnotationObjectFactory("line").toPointArray(line)).toEqual([{ x: 1, y: 2 }, { x: 3, y: 4 }]);
    const text = shim.getAnnotationObjectFactory("text").create({ left: 5, top: 6, text: "note" }, {});
    const multi = shim.getAnnotationObjectFactory("multipolygon").create(
        [[{ x: 0, y: 0 }, { x: 9, y: 0 }, { x: 9, y: 9 }], [{ x: 2, y: 2 }, { x: 4, y: 2 }, { x: 4, y: 4 }]], {});
    const decoded = m.decodeNative({ objects: [line, text, multi] });
    expect(decoded.skipped).toBe(0);
    expect(decoded.objects.map(o => o.type)).toEqual([S.LINE, S.TEXT, S.MULTIPOLYGON]);
    expect(decoded.objects[1].params).toMatchObject({ x: 5, y: 6, text: "note" });
    expect(shim.getAnnotationObjectFactory("multipolygon").toPointArray(multi)).toHaveLength(2);
    expect(polygon.create("nonsense", {})).toBeNull();
});

test("a classes-only native model carries every class; with annotations only the used ones", () => {
    const withObjects = m.nativeModelOf(model([{ type: S.POLYGON, presetId: "tumor", rings: [square(0, 0)] }]), "1");
    expect(withObjects.presets.map(p => p.presetID)).toEqual(["tumor"]);
    expect(m.nativeModelOf(model([]), "1").presets).toHaveLength(2);
    expect(m.nativeModelOf(model([]), "1", false).presets).toBeUndefined();
});

// ------------------------------------------------------------------ rect / ellipse survive outline-only formats

const near = (got, want, eps) => Object.entries(want).forEach(([k, v]) => expect(Math.abs(got[k] - v), `${k}: ${got[k]} vs ${v}`).toBeLessThan(eps));
const ellipse = { cx: 1000.5, cy: 2000.25, rx: 80, ry: 30, angle: 33 };
const rect = { x: 500, y: 700, w: 120, h: 40, angle: -20 };
const shapes = () => [
    { type: S.ELLIPSE, presetId: "tumor", rings: [m.ellipseRing(ellipse)], params: { ...ellipse } },
    { type: S.RECT, presetId: "tumor", rings: [m.rectRing(rect)], params: { ...rect } },
];

test("QuPath keeps a rotated ellipse and rect, by the hint it writes next to the outline", () => {
    const text = m.encodeQuPath(model(shapes()));
    const props = JSON.parse(text).features.map(f => f.properties);
    expect([props[0].isEllipse, props[1].isRectangle]).toEqual([true, true]);
    const back = m.decodeQuPath(text).objects;
    expect(back.map(o => o.type)).toEqual([S.ELLIPSE, S.RECT]);
    near(back[0].params, ellipse, 0.5);
    near(back[1].params, rect, 1e-6);
    expect(valid(back)).toBe(true);
});

test("an outline without the hint stays a polygon, however round it is", () => {
    const text = JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature",
        geometry: { type: "Polygon", coordinates: [Array.from({ length: 64 }, (_, i) => [Math.cos(i / 10) * 50, Math.sin(i / 10) * 50])] },
        properties: { objectType: "annotation" } }] });
    expect(m.decodeQuPath(text).objects.map(o => o.type)).toEqual([S.POLYGON]);
    // A hint on an outline that is not that shape is ignored too.
    const lying = JSON.parse(m.encodeQuPath(model([{ type: S.POLYGON, presetId: "tumor", rings: [[0, 0, 100, 0, 50, 10]] }])));
    lying.features[0].properties.isEllipse = true;
    expect(m.decodeQuPath(JSON.stringify(lying)).objects.map(o => o.type)).toEqual([S.POLYGON]);
});

test("ASAP keeps a rect as its own Rectangle type; an ellipse has none and is written as a polygon", () => {
    const xml = m.encodeAsapXml(model(shapes()));
    expect(xml).toContain('Type="Rectangle"');
    const back = m.decodeAsapXml(xml).objects;
    expect(back.map(o => o.type)).toEqual([S.POLYGON, S.RECT]);
    near(back[1].params, rect, 1e-6);
});

test("GeoJSON: parameters lost or outdated by another tool fall back to the outline", () => {
    const fc = JSON.parse(m.encodeGeoJSON(model(shapes())));
    // Another tool dropped the parameters: the kind is read back from the outline.
    delete fc.features[0].properties.xopatParams;
    // Another tool moved the rect by 10 px and left our parameters as they were: the outline wins.
    fc.features[1].geometry.coordinates[0] = fc.features[1].geometry.coordinates[0].map(([x, y]) => [x + 10, y]);
    let back = m.decodeGeoJSON(JSON.stringify(fc)).objects;
    expect(back.map(o => o.type)).toEqual([S.ELLIPSE, S.RECT]);
    near(back[0].params, ellipse, 0.5);
    near(back[1].params, { ...rect, x: rect.x + 10 }, 0.01);
    // Reshaped into something that is no longer a rect: it stays the polygon the tool made.
    fc.features[1].geometry.coordinates[0][1] = [0, 0];
    back = m.decodeGeoJSON(JSON.stringify(fc)).objects;
    expect(back[1].type).toBe(S.POLYGON);
    expect(valid(back)).toBe(true);
});
