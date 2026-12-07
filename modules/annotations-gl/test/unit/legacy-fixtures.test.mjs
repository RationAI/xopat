/**
 * Data written by the fabric annotation engine must load in this one.
 *
 * The fixtures under `test/fixtures/fabric-v1/` are frozen output of the real
 * fabric engine (see their README): bundles users stored on a sink (MLflow,
 * GitHub, …), per-item CRUD records, exported files. Every assertion here is a
 * promise to someone who saved annotations before the engine switch.
 */
import { test, expect } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { readFileSync } from "node:fs";
import path from "node:path";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("legacy-fixtures");
const m = await buildFrom("legacy-fixtures-entry", `
    export {decodeNative, decodeNativeItem, encodeNative, nativeModelOf} from "./formats/native";
    export {decodeGeoJSON} from "./formats/geojson";
    export {decodeQuPath} from "./formats/qupath";
    export {decodeAsapXml} from "./formats/asap-xml";
    export {normalizeRecord, geometryOf} from "./records";
    export {PROPS} from "./props";
    export {normalizeFilters} from "./filters";
    export {AnnotationStore} from "./store";
    export {insertRecord, recordOf} from "./records";
    export {PresetRegistry, LayerRegistry} from "./presets";
    export {Shape} from "./types";
`);
test.afterAll(cleanup);

const DIR = fromRoot(path.join("modules", "annotations-gl", "test", "fixtures", "fabric-v1"));
const text = name => readFileSync(path.join(DIR, name), "utf8");
const json = name => JSON.parse(text(name));
const oracle = json("geometry-oracle.json").shapes;

const S = m.Shape;
const FACTORY_SHAPE = {
    rect: S.RECT, ellipse: S.ELLIPSE, text: S.TEXT, point: S.POINT, polygon: S.POLYGON,
    polyline: S.POLYLINE, line: S.LINE, multipolygon: S.MULTIPOLYGON, angle: S.ANGLE, arrow: S.ARROW,
};
/**
 * fabric's bounding rect is wider than the stored geometry: it counts the stroke
 * (≈ 9 px here; rect / ellipse / line put all of it right and below), the arrow
 * head, and the drawn radius of a point.
 */
const MARGIN = { arrow: 40, point: 15 };
const DEFAULT_MARGIN = 10;

const bboxOf = rings => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) {
        minX = Math.min(minX, r[i]); maxX = Math.max(maxX, r[i]);
        minY = Math.min(minY, r[i + 1]); maxY = Math.max(maxY, r[i + 1]);
    }
    return { minX, minY, maxX, maxY };
};
/** The decoded outline sits inside fabric's box, and no further than the stroke margin from it. */
const withinOracle = (rings, b, margin) => {
    const g = bboxOf(rings);
    const d = [g.minX - b.left, g.minY - b.top, (b.left + b.width) - g.maxX, (b.top + b.height) - g.maxY];
    return d.every(v => v > -0.5 && v < margin);
};

const unregister = [];
test.beforeAll(() => {
    // Owners declare their properties before data arrives (recorder, empaia).
    unregister.push(m.PROPS.register("recorder", { presenterSids: "json" }));
    unregister.push(m.PROPS.register("empaia-workbench", { empaiaId: "string" }));
});
test.afterAll(() => unregister.forEach(off => typeof off === "function" && off()));

// ------------------------------------------------------------------ native bundle

test("a fabric native bundle decodes every annotation, nothing skipped", () => {
    const back = m.decodeNative(text("native-bundle.json"));
    expect(back.skipped).toBe(0);
    expect(back.objects).toHaveLength(10);
    const raw = json("native-bundle.json").objects;
    expect(back.objects.map(o => o.type)).toEqual(raw.map(o => FACTORY_SHAPE[o.factoryID]));
    for (const rec of back.objects) expect(m.geometryOf(m.normalizeRecord(rec))).toBeTruthy();
});

test("fabric geometry decodes onto the outline fabric itself reported", () => {
    const back = m.decodeNative(text("native-bundle.json"));
    const raw = json("native-bundle.json").objects;
    raw.forEach((o, i) => {
        const shape = Object.values(oracle).find(s => s.factoryID === o.factoryID);
        if (o.factoryID === "text") return;            // glyph extent: fabric measures the font, GL stores the anchor
        expect({ factoryID: o.factoryID, ok: withinOracle(back.objects[i].rings, shape.bbox, MARGIN[o.factoryID] ?? DEFAULT_MARGIN) })
            .toEqual({ factoryID: o.factoryID, ok: true });
    });
});

test("traits survive: flags, comments, meta, label, author, ids, custom properties", () => {
    const back = m.decodeNative(text("native-bundle.json"));
    const raw = json("native-bundle.json").objects;
    const by = id => back.objects[raw.findIndex(o => o.factoryID === id)];

    expect(by("ellipse").private).toBe(true);
    expect(by("polygon").locked).toBe(true);
    expect(by("polyline").readOnly).toBe(true);
    expect(by("rect").comments?.[0]).toMatchObject({ id: "c-1", content: "check the margin" });
    expect(by("rect").label).toBe("R-1");
    expect(by("polygon").meta?.note?.value).toBe("fixture meta");
    expect(by("rect").author).toMatchObject({ id: "u-1", name: "Fixture Author" });
    raw.forEach((o, i) => expect(back.objects[i].uid).toBe(o.id));
    raw.forEach((o, i) => expect(back.objects[i].presetId).toBe(o.presetID));
    expect(by("polygon").props?.presenterSids).toEqual(["step-1", "step-2"]);
    expect(by("rect").props?.empaiaId).toBe("empaia-annotation-17");
});

test("layers: the one annotation in a layer keeps it, the rest stay outside any", () => {
    const back = m.decodeNative(text("native-bundle.json"));
    const arrow = back.objects.find(o => o.type === S.ARROW);
    expect(arrow.layerId).toBe("layer-b");
    expect(back.objects.filter(o => o.layerId).length).toBe(1);
    expect(back.layers.map(l => l.id)).toEqual(["layer-b"]);
});

test("presets keep their id, colour, factory and meta", () => {
    const back = m.decodeNative(text("native-bundle.json"));
    const tumor = back.presets.find(p => p.presetID === "tumor");
    expect(tumor).toMatchObject({ color: "#c80000", factoryID: "polygon" });
    expect(tumor.meta.grade.value).toBe("G2");
    expect(back.presets.map(p => p.presetID).sort()).toEqual(["stroma", "tumor"]);
});

test("a re-encoded bundle decodes to the same records (stored → loaded → saved → loaded)", () => {
    const first = m.decodeNative(text("native-bundle.json"));
    const again = m.decodeNative(m.encodeNative(first, "test"));
    expect(again.skipped).toBe(0);
    expect(again.objects.map(o => [o.type, o.presetId, o.uid, o.layerId ?? null]))
        .toEqual(first.objects.map(o => [o.type, o.presetId, o.uid, o.layerId ?? null]));
});

// ------------------------------------------------------------------ legacy ruler

test("a pre-3.0 ruler loads as the line fabric migrated it to", () => {
    const { input, expected } = json("legacy-ruler.json");
    const back = m.decodeNative({ objects: [input] });
    expect(back.skipped).toBe(0);
    const rec = back.objects[0];
    expect(rec.type).toBe(S.LINE);
    const [x1, y1, x2, y2] = rec.rings[0];
    expect([x1, y1, x2, y2].map(v => Math.round(v * 1000) / 1000))
        .toEqual([expected.x1, expected.y1, expected.x2, expected.y2]);
    expect(rec.uid).toBe("legacy-ruler-1");
});

// ------------------------------------------------------------------ per-item CRUD records

test("every crud:annotation record a sink holds decodes on its own", () => {
    const items = json("crud-items.json");
    expect(items).toHaveLength(10);
    for (const item of items) {
        const rec = m.decodeNativeItem(item);
        expect({ factoryID: item.factoryID, type: rec?.type }).toEqual({ factoryID: item.factoryID, type: FACTORY_SHAPE[item.factoryID] });
        expect(rec.uid).toBe(item.id);
    }
});

test("crud:preset records carry the fields the preset registry reads", () => {
    for (const p of json("crud-presets.json")) {
        expect(typeof p.presetID).toBe("string");
        expect(p.color).toMatch(/^#[0-9a-f]{6}$/i);
        expect(p.meta?.category).toBeTruthy();
    }
});

// ------------------------------------------------------------------ exported files

test("a fabric GeoJSON export imports", () => {
    const back = m.decodeGeoJSON(text("annotations.xo.geo.json"));
    expect(back.objects.length).toBeGreaterThanOrEqual(9);
    expect(back.presets.map(p => p.presetID)).toEqual(expect.arrayContaining(["tumor", "stroma"]));
});

test("a fabric QuPath export imports, with and without the coordinate offset", () => {
    const shifted = m.decodeQuPath(text("annotations.qu.geo.json"), { addOffset: true, imageCoordinatesOffset: { x: 5, y: 7 } });
    const plain = m.decodeQuPath(text("annotations-no-offset.qu.geo.json"), { addOffset: false });
    expect(shifted.objects.length).toBe(plain.objects.length);
    expect(plain.objects.length).toBeGreaterThan(0);
    const a = bboxOf(shifted.objects[0].rings), b = bboxOf(plain.objects[0].rings);
    expect([Math.round(a.minX - b.minX), Math.round(a.minY - b.minY)]).toEqual([0, 0]);
});

test("a fabric ASAP XML export imports", () => {
    const back = m.decodeAsapXml(text("annotations.asap.xml"));
    expect(back.objects.length).toBeGreaterThan(0);
    expect(back.skipped).toBe(0);
});

// ------------------------------------------------------------------ recordings

test("annotation filters stored by a recording under fabric are translated, not dropped", () => {
    const specs = m.normalizeFilters(json("recording-filters.json").annotationFilters);
    const byId = Object.fromEntries(specs.map(s => [s.id, s]));
    expect(byId["presetName:tumor|stroma"]).toMatchObject({ type: "preset", values: ["tumor", "stroma"] });
    expect(byId["factoryType:polygon"]).toMatchObject({ type: "kind", values: ["polygon"] });
    expect(byId["author:u-1"]).toMatchObject({ type: "author", values: ["u-1"] });
    expect(byId["instanceId:#3|#7"]).toMatchObject({ type: "id", values: [3, 7] });
    expect(byId["boundingRect:0:0:500:400"]).toMatchObject({ type: "rect", mode: "contain", rect: { x: 0, y: 0, width: 500, height: 400 } });
    // A single `value` and no id: fabric accepted it, so does this.
    expect(specs.find(s => s.type === "preset" && s.values?.length === 1)?.values).toEqual(["tumor"]);
    expect(specs).toHaveLength(6);
});

// ------------------------------------------------------------------ properties of owners not loaded

test("custom properties of an owner that is not loaded survive load → save", () => {
    // Nothing registered: the recorder / EMPAIA plugin is not part of this deployment.
    unregister.splice(0).forEach(off => off());
    const back = m.decodeNative(text("native-bundle.json"));
    const polygon = back.objects.find(o => o.type === S.POLYGON);
    expect(polygon.props?.presenterSids).toBeUndefined();
    expect(polygon.carry?.presenterSids).toEqual(["step-1", "step-2"]);
    // Rendering state of fabric is regenerated, not carried.
    expect(polygon.carry?.zoomAtCreation).toBeUndefined();

    const saved = JSON.parse(m.encodeNative(back, "test"));
    expect(saved.objects.find(o => o.factoryID === "polygon").presenterSids).toEqual(["step-1", "step-2"]);
    expect(saved.objects.find(o => o.factoryID === "rect").empaiaId).toBe("empaia-annotation-17");
});

test("an owner registering after the data loaded reads its property", () => {
    unregister.splice(0).forEach(off => off());
    const store = new m.AnnotationStore();
    const presets = new m.PresetRegistry();
    const layers = new m.LayerRegistry();
    const rec = m.decodeNative(text("native-bundle.json")).objects.find(o => o.type === S.POLYGON);
    const slot = m.insertRecord(store, presets, layers, rec);
    expect(slot).toBeGreaterThanOrEqual(0);
    expect(m.recordOf(store, presets, layers, slot).props?.presenterSids).toBeUndefined();

    unregister.push(m.PROPS.register("recorder", { presenterSids: "json" }));
    const now = m.recordOf(store, presets, layers, slot);
    expect(now.props?.presenterSids).toEqual(["step-1", "step-2"]);
    expect(now.carry?.presenterSids).toBeUndefined();
});

test("the carry is bounded and plain JSON only", () => {
    unregister.splice(0).forEach(off => off());
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]));
    const obj = { factoryID: "point", type: "ellipse", left: 1, top: 1, rx: 1, ry: 1, presetID: "p",
        ...many, huge: "x".repeat(20000), __proto__x: 1, fn: { a: [1, { b: 2 }] } };
    const rec = m.decodeNative({ objects: [obj] }).objects[0];
    expect(Object.keys(rec.carry).length).toBeLessThanOrEqual(64);
    expect(rec.carry.huge).toBeUndefined();
});
