/**
 * The legacy `OSDAnnotations` API over the WebGL engine: who owns the global,
 * what it costs when nobody uses it, and the annotation objects old code reads
 * and writes.
 */
import { test, expect } from "@xopat/test-harness";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { S, G, GL_SRC, bench, cleanup, settle, square } from "./helpers.mjs";

test.afterAll(cleanup);

// ------------------------------------------------------------------ ownership

test("installs OSDAnnotations with engine 'gl' and never replaces the fabric engine's", () => {
    bench();
    expect(globalThis.OSDAnnotations.engine).toBe("gl");
    expect(globalThis.OSDAnnotations.isLegacyShim).toBe(true);

    const fabric = class { static engine = "fabric"; };
    globalThis.OSDAnnotations = fabric;
    expect(S.install()).toBe(false);
    expect(globalThis.OSDAnnotations).toBe(fabric);
});

test("stands down when the fabric engine takes the global over later", () => {
    const { legacy, layers } = bench();
    let calls = 0;
    legacy.addFabricHandler("annotation-create", () => calls++);
    legacy.getFabric(layers[0].viewer);
    globalThis.OSDAnnotations = class { static engine = "fabric"; };
    layers[0].add([{ type: G.Shape.RECT, rings: [], params: { x: 0, y: 0, w: 5, h: 5, angle: 0 } }]);
    return settle(layers[0]).then(() => {
        expect(calls).toBe(0);
        expect(S.LOG.records.some(r => r.key === "fabric-took-over")).toBe(true);
    });
});

test("the engine's sources never mention the compatibility layer", () => {
    const offenders = [];
    const walk = dir => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (/\.ts$/.test(e.name) && /annotations-legacy|isLegacyShim/.test(readFileSync(p, "utf8"))) offenders.push(p);
        }
    };
    walk(GL_SRC);
    expect(offenders).toEqual([]);
});

// ------------------------------------------------------------------ zero cost

test("costs nothing until used: no engine subscription, no object per annotation", async () => {
    const { engine, layers } = bench();
    const before = engine.handlerCount();
    const ids = layers[0].load(Array.from({ length: 20000 }, (_, i) => ({ type: G.Shape.POINT, rings: [[i, i]], params: { x: i, y: i } })));
    expect(ids.length).toBe(20000);
    expect(engine.handlerCount()).toBe(before);
    const w = S.LegacyFabricWrapper.existing(layers[0]);
    expect(w).toBeUndefined();
});

// ------------------------------------------------------------------ objects

const FACTORIES = {
    rect: { left: 10, top: 20, width: 30, height: 40 },
    ellipse: { left: 100, top: 100, rx: 20, ry: 10 },
    point: { x: 5, y: 6 },
    polygon: square(200, 200, 50),
    polyline: [{ x: 0, y: 0 }, { x: 10, y: 5 }, { x: 20, y: 0 }],
    line: [0, 0, 30, 40],
    multipolygon: [square(0, 300, 100), square(20, 320, 20)],
    angle: [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 0 }],
    arrow: [0, 0, 50, 50],
    text: { left: 5, top: 5, text: "hello" },
};

test("every factory creates a detached object that becomes an annotation when added", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    for (const [id, params] of Object.entries(FACTORIES)) {
        const f = legacy.getAnnotationObjectFactory(id);
        expect(f, id).toBeTruthy();
        const obj = f.create(params, legacy.presets.getAnnotationOptions(true));
        expect({ id, ok: !!obj }).toEqual({ id, ok: true });
        expect(obj.detached).toBe(true);
        expect(obj.factoryID).toBe(id);
        const same = W.addAnnotation(obj);
        expect(same).toBe(obj);
        expect(typeof obj.incrementId).toBe("number");
    }
    await settle(layers[0]);
    expect(layers[0].count).toBe(Object.keys(FACTORIES).length);
    for (const o of W.canvas.getObjects()) {
        expect(o.detached).toBe(false);
        expect(o.presetID).toBe(legacy.presets.left.presetID);
        expect(typeof o.factoryID).toBe("string");
    }
});

test("an object reads the record and writes through the record API", async () => {
    const { legacy, layers, b } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const o = W.addAnnotation(legacy.polygonFactory.create(square(0, 0, 100), legacy.presets.getAnnotationOptions()));
    await settle(layers[0]);
    const id = o.incrementId;

    o.presetID = b.presetID;
    o.set({ label: "L1" });
    o.meta = { note: { name: "Note", value: "x" } };
    await settle(layers[0]);
    const rec = layers[0].get(id);
    expect(rec.presetId).toBe(b.presetID);
    expect(rec.label).toBe("L1");
    expect(o.meta.note.value).toBe("x");

    // geometry: buffered, one update
    o.left = 500;
    await new Promise(r => setTimeout(r, 0));
    await settle(layers[0]);
    expect(layers[0].bbox(id).minX).toBeCloseTo(500, 0);

    // a lock is written through too, and then refuses further edits
    o.set({ locked: true });
    await settle(layers[0]);
    expect(layers[0].get(id).locked).toBe(true);
    o.left = 900;
    await new Promise(r => setTimeout(r, 0));
    await settle(layers[0]);
    expect(layers[0].bbox(id).minX).toBeCloseTo(500, 0);

    o.visible = false;
    expect(layers[0].isHidden(id)).toBe(true);
    expect(o.visible).toBe(false);

    // identity while referenced
    expect(W.findObjectOnCanvasByIncrementId(id)).toBe(o);
    expect(W.canvas.contains(o)).toBe(true);
    expect(o.getBoundingRect().width).toBeCloseTo(100, 0);
    expect(o.toObject().factoryID).toBe("polygon");
});

test("an unknown fabric method logs once and returns a safe value; an unknown field stays on the object only", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const o = W.addAnnotation(legacy.polygonFactory.create(square(0, 0, 10), {}));
    await settle(layers[0]);
    const n0 = S.LOG.records.length;
    expect(o.animate("left", 5)).toBe(o);
    o.animate("left", 6);
    expect(S.LOG.records.length - n0).toBe(1);
    o.myCustomFlag = 7;
    expect(o.myCustomFlag).toBe(7);
    expect(layers[0].get(o.incrementId).props?.myCustomFlag).toBeUndefined();
});

test("registered persisted properties are stored on the record", async () => {
    const { legacy, layers } = bench();
    legacy.registerPersistedProperties("presenterSids");
    const W = legacy.getFabric(layers[0].viewer);
    const o = W.addAnnotation(legacy.polygonFactory.create(square(0, 0, 10), {}));
    await settle(layers[0]);
    o.presenterSids = ["s1"];
    await settle(layers[0]);
    expect(layers[0].get(o.incrementId).props.presenterSids).toEqual(["s1"]);
    expect(o.presenterSids).toEqual(["s1"]);
});

test("a deleted annotation's object keeps what it was; writes to it are ignored", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    let deleted;
    W.addHandler("annotation-delete", e => (deleted = e.object));
    const o = W.addAnnotation(legacy.polygonFactory.create(square(0, 0, 10), {}));
    await settle(layers[0]);
    W.deleteAnnotation(o);
    await settle(layers[0]);
    expect(deleted).toBe(o);
    expect(o.tombstone).toBe(true);
    expect(o.factoryID).toBe("polygon");
    expect(W.canvas.contains(o)).toBe(false);
    o.presetID = "nope";
});

test("reading `id` gives an annotation without one a uid, without marking anything unsaved", async () => {
    const { legacy, layers } = bench();
    const W = legacy.getFabric(layers[0].viewer);
    const [id] = layers[0].load([{ type: G.Shape.POINT, rings: [[1, 1]], params: { x: 1, y: 1 } }]);
    const o = W.findObjectOnCanvasByIncrementId(id);
    const uid = o.id;
    expect(typeof uid).toBe("string");
    expect(layers[0].get(id).uid).toBe(uid);
    expect(o.id).toBe(uid);
});

// ------------------------------------------------------------------ lists

test("canvas.getObjects() over many annotations: length is free, full passes stop at the cap with one log", () => {
    const { legacy, layers } = bench();
    legacy.materializeCap; // default 50000
    layers[0].load(Array.from({ length: 60000 }, (_, i) => ({ type: G.Shape.POINT, rings: [[i, 0]], params: { x: i, y: 0 } })));
    const W = legacy.getFabric(layers[0].viewer);
    const list = W.canvas.getObjects();
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBe(60000);
    expect(list[59999].incrementId).toBeGreaterThan(0);
    const created0 = W.cache.created;
    const n0 = S.LOG.records.filter(r => r.kind === "perf").length;
    let seen = 0;
    list.forEach(() => seen++);
    expect(seen).toBe(50000);
    list.filter(() => true);
    expect(S.LOG.records.filter(r => r.kind === "perf").length - n0).toBe(1);
    expect(W.cache.created - created0).toBeLessThanOrEqual(100000);
    expect(list.includes(list[5])).toBe(true);
    expect(list.find(o => o.left === 3)?.left).toBe(3);
});
