/**
 * The annotation list's row model: it must lay out any number of annotations
 * without holding a row per annotation, and answer "which row is this" for
 * selection ranges.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("board-model");
const m = await build("board/model");
test.afterAll(cleanup);

/** A layer's listing: ids bottom first, with the class index of each. */
const listing = (ids, presets) => ({ ids: Uint32Array.from(ids), presets: Uint16Array.from(presets ?? ids.map(() => 0)) });
const rows = model => Array.from({ length: model.rowCount }, (_, i) => model.rowAt(i));

test("layers show top first, and each layer's annotations top of the stack first", () => {
    const model = new m.BoardModel();
    const data = { bottom: listing([1, 2, 3]), top: listing([4, 5]) };
    model.build({
        layers: [{ id: "bottom", collapsed: false }, { id: "top", collapsed: false }],
        listing: id => data[id],
        expandedGroups: new Set(),
    });
    expect(rows(model)).toEqual([
        { kind: "layer", layerId: "top", count: 2 },
        { kind: "annotation", id: 5, depth: 1 },
        { kind: "annotation", id: 4, depth: 1 },
        { kind: "layer", layerId: "bottom", count: 3 },
        { kind: "annotation", id: 3, depth: 1 },
        { kind: "annotation", id: 2, depth: 1 },
        { kind: "annotation", id: 1, depth: 1 },
    ]);
    expect(model.rowAt(7)).toBeUndefined();
    expect(model.rowAt(-1)).toBeUndefined();
});

test("a collapsed layer keeps its header and count but no rows; layers off means no headers", () => {
    const model = new m.BoardModel();
    model.build({ layers: [{ id: "a", collapsed: true }], listing: () => listing([1, 2, 3]), expandedGroups: new Set() });
    expect(rows(model)).toEqual([{ kind: "layer", layerId: "a", count: 3 }]);

    model.build({ layers: null, listing: id => { expect(id).toBeUndefined(); return listing([7, 8]); }, expandedGroups: new Set() });
    expect(rows(model)).toEqual([{ kind: "annotation", id: 8, depth: 0 }, { kind: "annotation", id: 7, depth: 0 }]);
});

test("a large class folds into one group row; small ones stay listed; unfolding shows its members", () => {
    const model = new m.BoardModel();
    // Class 1 has 4 members (the threshold here), class 2 has 2.
    const data = listing([10, 11, 12, 13, 14, 15], [1, 2, 1, 1, 2, 1]);
    const input = { layers: [{ id: "L", collapsed: false }], listing: () => data, groupMin: 4, expandedGroups: new Set() };
    model.build(input);
    const key = m.groupKey("L", 1);
    expect(rows(model)).toEqual([
        { kind: "layer", layerId: "L", count: 6 },
        { kind: "group", key, layerId: "L", presetIndex: 1, count: 4, expanded: false },
        { kind: "annotation", id: 14, depth: 1 },
        { kind: "annotation", id: 11, depth: 1 },
    ]);
    expect(Array.from(model.groupMembers(key))).toEqual([10, 12, 13, 15]);
    expect(model.indexOf(10)).toBe(-1);

    model.build({ ...input, expandedGroups: new Set([key]) });
    expect(rows(model).map(r => r.kind === "annotation" ? `${r.id}@${r.depth}` : r.kind)).toEqual(
        ["layer", "group", "15@2", "13@2", "12@2", "10@2", "14@1", "11@1"]);
    expect(model.indexOf(10)).toBe(5);
    expect(model.groupMembers("nope").length).toBe(0);
});

test("a million annotations cost a handful of segments, and any row is found at once", () => {
    const n = 1_000_000;
    const ids = new Uint32Array(n), presets = new Uint16Array(n);
    for (let i = 0; i < n; i++) { ids[i] = i + 1; presets[i] = i % 3 === 0 ? 7 : 8; }
    const model = new m.BoardModel();
    const key = m.groupKey("L", 8);
    const started = performance.now();
    model.build({ layers: [{ id: "L", collapsed: false }], listing: () => ({ ids, presets }), expandedGroups: new Set([key]) });
    const built = performance.now() - started;
    // layer + group(7) + group(8) + the unfolded members of class 8
    const members8 = n - Math.ceil(n / 3);
    expect(model.rowCount).toBe(3 + members8);
    expect(model.rowAt(0).kind).toBe("layer");
    const last = model.rowAt(model.rowCount - 1);
    expect(last).toEqual({ kind: "annotation", id: 2, depth: 2 });
    const lookups = performance.now();
    for (let i = 0; i < 10_000; i++) model.rowAt((i * 7919) % model.rowCount);
    // Generous bounds: they catch an accidental per-row scan, not a slow machine.
    expect(performance.now() - lookups).toBeLessThan(500);
    expect(built).toBeLessThan(3000);
});

test("search shows its matches flat, top first, with a note when there are more", () => {
    const model = new m.BoardModel();
    model.buildSearch([3, 9, 12], true);
    expect(rows(model)).toEqual([
        { kind: "annotation", id: 12, depth: 0 },
        { kind: "annotation", id: 9, depth: 0 },
        { kind: "annotation", id: 3, depth: 0 },
        { kind: "more" },
    ]);
    model.buildSearch([], false);
    expect(model.rowCount).toBe(0);
});

test("a range between two rows collects annotation ids in list order and skips headers", () => {
    const model = new m.BoardModel();
    const data = { a: listing([1, 2]), b: listing([3, 4]) };
    model.build({ layers: [{ id: "a", collapsed: false }, { id: "b", collapsed: false }], listing: id => data[id], expandedGroups: new Set() });
    // rows: layer b, 4, 3, layer a, 2, 1
    expect(model.idsBetween(1, 5)).toEqual([4, 3, 2, 1]);
    expect(model.idsBetween(5, 2)).toEqual([3, 2, 1]);
    expect(model.idsBetween(0, 0)).toEqual([]);
    expect(model.idsBetween(-5, 99)).toEqual([4, 3, 2, 1]);
    expect(model.indexOf(3)).toBe(2);
});

test("the scroll window stays inside what a browser can lay out, however many rows", () => {
    const base = { rowHeight: 30, viewport: 300, maxHeight: 8_000_000 };
    // Few rows: one to one.
    let w = m.virtualWindow({ ...base, rowCount: 100, scrollTop: 600, overscan: 0 });
    expect(w).toEqual({ domHeight: 3000, first: 20, last: 30, offset: 600 });
    // A million rows are 30 million pixels: the element is capped and the scrollbar scales.
    const rowCount = 1_000_000;
    w = m.virtualWindow({ ...base, rowCount, scrollTop: 0 });
    expect(w.domHeight).toBe(8_000_000);
    expect(w.first).toBe(0);
    w = m.virtualWindow({ ...base, rowCount, scrollTop: 8_000_000 - 300, overscan: 0 });
    expect(w.last).toBe(rowCount - 1);
    // The first row drawn always lands within a row of the viewport's top.
    for (const scrollTop of [0, 1234, 4_000_000, 7_999_700]) {
        const x = m.virtualWindow({ ...base, rowCount, scrollTop, overscan: 0 });
        expect(x.offset).toBeLessThanOrEqual(scrollTop);
        expect(x.offset).toBeGreaterThan(scrollTop - 30);
    }
    expect(m.virtualWindow({ ...base, rowCount: 0, scrollTop: 0 }).last).toBe(-1);
});
