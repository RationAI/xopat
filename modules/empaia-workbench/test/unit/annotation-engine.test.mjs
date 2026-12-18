/**
 * The workbench's view of the WebGL annotation engine (`annotation-engine.ts`).
 *
 * Pinned here: the EMPAIA linkage is read off the engine record's `props`
 * (where `registerProps` keeps it), a server id learned this session answers
 * for a fresh drawing that carries none, the engine's own record handed to an
 * IO guard becomes the native form the mapping reads, and the engine lookup
 * ignores a dormant engine.
 */
import { test, expect } from "@xopat/test-harness";

const E = await import("../../annotation-engine.ts");

const KIND = { 1: "polygon", 3: "rect" };
const gl = {
    kind: (code) => (KIND[code] ? { id: KIND[code] } : undefined),
    constructor: { fabric: { encodeNativeObject: (rec) => ({ factoryID: KIND[rec.type], presetID: rec.presetId, ...rec.props }) } },
};

function layer(records, hidden = new Set()) {
    const byId = new Map(records.map(r => [r.id, r]));
    return {
        viewer: { uniqueId: "v1" },
        get: id => byId.get(id) ?? null,
        isHidden: id => hidden.has(id),
        idsWithProp: name => records.filter(r => r.props && name in r.props).map(r => r.id),
    };
}

test("a view reads the linkage off the record's props", () => {
    const l = layer([{ id: 7, type: 3, presetId: "empaia:roi", rings: [], readOnly: true,
        props: { empaiaId: "srv-7", empaiaJobId: "job-1", empaiaCreatorType: "job" } }], new Set([7]));
    expect(E.viewOf(gl, l, 7)).toMatchObject({
        id: 7, incrementId: 7, presetID: "empaia:roi", factoryID: "rect",
        empaiaId: "srv-7", empaiaJobId: "job-1", empaiaCreatorType: "job", readOnly: true, hidden: true,
    });
    expect(E.viewOf(gl, l, 8)).toBeUndefined();
});

test("a server id learned this session answers for a drawing that carries none", () => {
    const l = layer([{ id: 3, type: 1, presetId: "", rings: [] }]);
    expect(E.viewOf(gl, l, 3, id => (id === 3 ? "srv-3" : undefined)).empaiaId).toBe("srv-3");
    expect(E.viewOf(gl, l, 3).empaiaId).toBeUndefined();
});

test("ids carrying any of several properties are each counted once", () => {
    const l = layer([
        { id: 1, type: 1, presetId: "", rings: [], props: { empaiaJobId: "a", empaiaCreatorType: "job" } },
        { id: 2, type: 1, presetId: "", rings: [], props: { empaiaCreatorType: "job" } },
        { id: 3, type: 1, presetId: "", rings: [] },
    ]);
    expect(E.idsWithAnyProp(l, ["empaiaJobId", "empaiaCreatorType"]).sort()).toEqual([1, 2]);
    expect(E.idsWithAnyProp({}, ["x"])).toEqual([]);
});

test("the engine's record becomes the native form; a native object passes as it is", () => {
    expect(E.nativeOf(gl, { id: 1, type: 3, presetId: "p", rings: [], props: { empaiaId: "s" } }))
        .toEqual({ factoryID: "rect", presetID: "p", empaiaId: "s" });
    const native = { factoryID: "polygon", points: [] };
    expect(E.nativeOf(gl, native)).toBe(native);
});

test("the union of boxes skips missing ones", () => {
    expect(E.unionBounds([{ minX: 0, minY: 5, maxX: 10, maxY: 6 }, null, { minX: -2, minY: 1, maxX: 3, maxY: 20 }]))
        .toEqual({ minX: -2, minY: 1, maxX: 10, maxY: 20 });
    expect(E.unionBounds([null])).toBeUndefined();
});

test("a dormant engine is not the engine", () => {
    const prev = globalThis.singletonModule;
    try {
        globalThis.singletonModule = id => (id === "annotations" ? { layerFor() {}, active: false }
            : id === "annotations-gl" ? { layerFor() {}, tag: "gl" } : undefined);
        expect(E.annotationsEngine()?.tag).toBe("gl");
        globalThis.singletonModule = () => undefined;
        expect(E.annotationsEngine()).toBeUndefined();
    } finally {
        globalThis.singletonModule = prev;
    }
});

test("the IO owner is the engine's own id, not a literal", () => {
    // Before the engine rename `annotations` is the fabric engine: claiming the
    // sink for that id left the WebGL engine's writes unrouted, so a drawn region
    // was never stored and its quick analysis never started.
    const prev = globalThis.singletonModule;
    try {
        globalThis.singletonModule = id => (id === "annotations" ? { tag: "fabric" }
            : id === "annotations-gl" ? { layerFor() {}, id: "annotations-gl" } : undefined);
        expect(E.annotationsOwnerId()).toBe("annotations-gl");
        globalThis.singletonModule = id => (id === "annotations" ? { layerFor() {}, id: "annotations" } : undefined);
        expect(E.annotationsOwnerId()).toBe("annotations");
        globalThis.singletonModule = () => undefined;
        expect(E.annotationsOwnerId(), "no engine: the post-rename id").toBe("annotations");
    } finally {
        globalThis.singletonModule = prev;
    }
});
