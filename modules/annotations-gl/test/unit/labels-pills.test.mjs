/**
 * The label value slot (what a pill shows and why) and the pill layout.
 * Both are pure: no canvas, no DOM.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("labels");
const L = await build("labels");
const P = await build("pill");
test.afterAll(cleanup);

const S = { POLYGON: 1, POLYLINE: 2, RECT: 3, ELLIPSE: 4, POINT: 5, LINE: 6, ARROW: 7, ANGLE: 8, TEXT: 9, MULTIPOLYGON: 10 };
const square = [0, 0, 10, 0, 10, 10, 0, 10];
const units = { area: v => `${v} A`, length: v => `${v} L` };

const resolve = (over = {}) => L.resolveLabel({
    type: S.POLYGON,
    record: () => ({ id: 1, type: S.POLYGON, presetId: "p", rings: [square] }),
    ctx: { viewer: null, layer: null },
    metrics: () => L.metricsOf(over.type ?? S.POLYGON, over.rings ?? [square]),
    units,
    ...over,
});

test("metrics are ground truth: area, perimeter, length, angle", () => {
    expect(L.metricsOf(S.POLYGON, [square])).toEqual({ areaPx: 100, perimeterPx: 40 });
    // even-odd: a 4×4 hole inside the 10×10 square
    const hole = [3, 3, 7, 3, 7, 7, 3, 7];
    expect(L.metricsOf(S.MULTIPOLYGON, [square, hole])).toEqual({ areaPx: 84, perimeterPx: 56 });
    expect(L.metricsOf(S.LINE, [[0, 0, 3, 4]])).toEqual({ lengthPx: 5 });
    expect(L.metricsOf(S.POLYLINE, [[0, 0, 3, 4, 3, 10]])).toEqual({ lengthPx: 11 });
    expect(L.metricsOf(S.ANGLE, [[10, 0, 0, 0, 0, 10]]).angleDeg).toBeCloseTo(90, 9);
    expect(L.metricsOf(S.POINT, [[1, 2]])).toEqual({});
});

test("default label: area for closed shapes, length for open ones, angle for angles", () => {
    expect(resolve()).toEqual({ text: "100 A", source: "area" });
    expect(resolve({ type: S.LINE, rings: [[0, 0, 3, 4]] })).toEqual({ text: "5 L", source: "length" });
    expect(resolve({ type: S.ANGLE, rings: [[10, 0, 0, 0, 0, 10]] })).toEqual({ text: "90.0°", source: "angle" });
    expect(resolve({ type: S.POINT, rings: [[1, 2]] })).toEqual({ text: "", source: "" });
});

test("an arrow has no default label, but a value still labels it", () => {
    const arrow = { type: S.ARROW, rings: [[0, 0, 3, 4]] };
    expect(resolve(arrow).text).toBe("");
    expect(resolve({ ...arrow, displayValue: "look here" })).toEqual({ text: "look here", source: "value" });
});

test("resolution order: display value, provider, preset labelSource, measurement", () => {
    const providers = new L.LabelProviders();
    providers.register("p", () => "from provider");
    const presetMeta = { labelSource: { value: "score" } };
    const meta = { score: { value: 0.62 } };

    expect(resolve({ displayValue: "attached", providers, presetMeta, meta }).text).toBe("attached");
    expect(resolve({ providers, presetMeta, meta })).toEqual({ text: "from provider", source: "value" });
    expect(resolve({ presetMeta, meta })).toEqual({ text: "0.62", source: "value" });
    expect(resolve({ presetMeta, meta: {} }).source).toBe("area");
    expect(resolve({ presetMeta: { labelSource: { value: "missing" } }, meta }).source).toBe("area");
});

test("0 and false are values; undefined, null and the empty string fall through", () => {
    expect(resolve({ displayValue: 0 })).toEqual({ text: "0", source: "value" });
    expect(resolve({ displayValue: false }).text).toBe("false");
    for (const empty of [undefined, null, ""]) expect(resolve({ displayValue: empty }).source).toBe("area");
    const meta = { n: { value: 0 } };
    expect(resolve({ presetMeta: { labelSource: { value: "n" } }, meta }).text).toBe("0");
});

test("labelSource cannot reach inherited object properties", () => {
    for (const key of ["__proto__", "constructor", "toString"]) {
        expect(resolve({ presetMeta: { labelSource: { value: key } }, meta: {} }).source).toBe("area");
    }
});

test("providers: priority order, pass-through, replace by id, unregister, isolation of a throwing one", () => {
    const providers = new L.LabelProviders();
    let changes = 0;
    providers.on(() => changes++);
    providers.register("low", () => "low", 0);
    const offHigh = providers.register("high", r => (r.id === 1 ? { text: "high", source: "area" } : null), 10);
    providers.register("boom", () => { throw new Error("x"); }, 99);
    const errors = [];
    const ask = id => providers.ask({ id, type: 1, presetId: "p", rings: [] }, {}, eid => errors.push(eid));

    expect(ask(1)).toEqual({ text: "high", source: "area" });
    expect(ask(2)).toEqual({ text: "low", source: "value" });
    expect(errors).toEqual(["boom", "boom"]);

    providers.register("low", () => "replaced", 0);
    expect(ask(2).text).toBe("replaced");
    expect(providers.size).toBe(3);

    offHigh();
    expect(ask(1).text).toBe("replaced");
    offHigh(); // idempotent
    expect(changes).toBe(5);
});

test("the record for providers is built only when a provider exists", () => {
    let built = 0;
    const record = () => { built++; return { id: 1, type: 1, presetId: "p", rings: [square] }; };
    resolve({ record });
    resolve({ record, providers: new L.LabelProviders() });
    expect(built).toBe(0);
    const providers = new L.LabelProviders();
    providers.register("p", () => null);
    resolve({ record, providers });
    expect(built).toBe(1);
});

test("units come from the scalebar when it can format, pixels otherwise", () => {
    expect(L.scalebarUnits(undefined)).toBe(L.PIXEL_UNITS);
    expect(L.scalebarUnits({ imageAreaToGivenUnits: () => "x" })).toBe(L.PIXEL_UNITS);
    const u = L.scalebarUnits({ imageAreaToGivenUnits: v => `${v / 4} µm²`, imageLengthToGivenUnits: v => `${v / 2} µm` });
    expect(u.area(100)).toBe("25 µm²");
    expect(u.length(10)).toBe("5 µm");
    expect(L.PIXEL_UNITS.area(99.6)).toBe("100 px²");
    expect(L.measurementSummary(S.POLYGON, { areaPx: 100, perimeterPx: 40 }, units)).toBe("100 A · 40 L");
});

// ---------------------------------------------------------------- pill

test("tint mixes the class colour toward white; an unparsable colour is neutral", () => {
    // 255 + (c - 255) * k, per channel
    expect(P.tintOf("#ff0000")).toEqual({ fill: "rgb(255,214,214)", stroke: "rgb(255,77,77)" });
    expect(P.tintOf("#000")).toEqual({ fill: "rgb(214,214,214)", stroke: "rgb(77,77,77)" });
    expect(P.tintOf("not a colour")).toEqual({ fill: "#ffffff", stroke: "#000000" });
    expect(P.tintOf("javascript:alert(1)")).toEqual({ fill: "#ffffff", stroke: "#000000" });
});

const ctxOf = (record, label = { text: "12 µm²", source: "area" }) => ({ viewer: null, layer: null, id: 1, record, label });
const slot = (id, order, extra) => ({ id, order, ...extra });

test("slots resolve in order; hidden, empty and throwing slots are left out", () => {
    const slots = new P.PillSlots();
    slots.register(slot("more", 30, { icon: () => "ph-dots-three" }));
    slots.register(slot("value", 0, { text: c => c.label.text }));
    slots.register(slot("hidden", 5, { visible: () => false, icon: () => "ph-lock" }));
    slots.register(slot("empty", 6, { text: () => "" }));
    slots.register(slot("boom", 7, { icon: () => { throw new Error("x"); } }));
    slots.register(slot("comments", 10, { icon: () => "ph-chat-teardrop-dots", count: c => c.record.comments.length }));
    const errors = [];
    const out = slots.resolve(ctxOf({ comments: [1, 2, 3] }), id => errors.push(id));
    expect(out.map(s => s.slot.id)).toEqual(["value", "comments", "more"]);
    expect(out[1].count).toBe("3");
    expect(errors).toEqual(["boom"]);
    // no value → no value slot; a zero count shows no number
    const bare = slots.resolve(ctxOf({ comments: [] }, { text: "", source: "" }));
    expect(bare.map(s => s.slot.id)).toEqual(["comments", "more"]);
    expect(bare[0].count).toBe("");
});

test("toolbar layout: fabric's geometry, and each click lands in its slot", () => {
    const measure = text => text.length * 6; // "12 µm²" = 36, "3" = 6
    const slots = new P.PillSlots();
    slots.register(slot("value", 0, { text: c => c.label.text }));
    slots.register(slot("comments", 10, { icon: () => "ph-chat-teardrop-dots", count: () => 3 }));
    slots.register(slot("lock", 20, { icon: () => "ph-lock" }));
    const layout = P.layoutToolbar(slots.resolve(ctxOf({})), measure);
    // pad 5 | 36 | gap 5 | 13 + 3 + 6 | gap 5 | 13 | pad 5
    expect(layout.h).toBe(19);
    expect(layout.w).toBe(5 + 36 + 5 + 22 + 5 + 13 + 5);
    expect(layout.zones.map(z => [z.x, z.w])).toEqual([[5, 36], [46, 22], [73, 13]]);
    expect(P.zoneAt(layout, 10).slot.slot.id).toBe("value");
    expect(P.zoneAt(layout, 50).slot.slot.id).toBe("comments");
    expect(P.zoneAt(layout, 80).slot.slot.id).toBe("lock");
    expect(P.zoneAt(layout, 0)).toBeNull();
    expect(P.layoutToolbar([], measure).w).toBe(0);
});

test("docked toolbar leads with a swatch and sits at the viewport's top centre", () => {
    const measure = text => text.length * 6;
    const slots = new P.PillSlots();
    slots.register(slot("value", 0, { text: () => "abc" }));
    const plain = P.layoutToolbar(slots.resolve(ctxOf({})), measure);
    const docked = P.layoutToolbar(slots.resolve(ctxOf({})), measure, { swatch: true });
    // pad 5 | swatch 8 | gap 5 | 18 | pad 5
    expect(docked.swatch).toBe(true);
    expect(docked.w).toBe(plain.w + 8 + 5);
    expect(docked.zones[0].x).toBe(5 + 8 + 5);
    expect(P.layoutToolbar([], measure, { swatch: true }).swatch).toBeUndefined();

    const box = { minX: 100, maxX: 200, minY: 300 };
    expect(P.placeToolbar(docked, box, 800, 600, "docked")).toEqual({ x: Math.round((800 - docked.w) / 2), y: 8 });
    // Anchored: centred above the box, 16 px over its top edge.
    expect(P.placeToolbar(plain, box, 800, 600, "anchored"))
        .toEqual({ x: Math.round(150 - plain.w / 2), y: Math.round(300 - 16 - 19 / 2) });
    // …and clamped into the viewport when the annotation runs off it.
    expect(P.placeToolbar(plain, { minX: -500, maxX: -400, minY: -50 }, 800, 600, "anchored")).toEqual({ x: 2, y: 2 });
});

test("re-registering a slot id replaces it; unregister removes it", () => {
    const slots = new P.PillSlots();
    slots.register(slot("a", 0, { text: () => "one" }));
    const off = slots.register(slot("a", 0, { text: () => "two" }));
    expect(slots.resolve(ctxOf({})).map(s => s.text)).toEqual(["two"]);
    off();
    expect(slots.resolve(ctxOf({}))).toEqual([]);
});

test("comment helpers ignore removed comments", () => {
    const comments = [{ removed: true }, {}, {}];
    expect(P.liveCommentCount(comments)).toBe(2);
    expect(P.hasLiveComments(comments)).toBe(true);
    expect(P.hasLiveComments([{ removed: true }])).toBe(false);
    expect(P.hasLiveComments(undefined)).toBe(false);
});

test("icon glyphs: only Phosphor class names, with a table until the stylesheet answers", () => {
    expect(P.glyphFor("ph-lock", undefined)).toBe("");
    expect(P.glyphFor("ph-unknown-icon", undefined)).toBe("");
    expect(P.glyphFor("fa-lock", undefined)).toBe("");
    expect(P.glyphFor('ph-x"><script>', undefined)).toBe("");
});
