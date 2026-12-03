/**
 * Column store + adaptive chunk index: the two structures every other part of
 * the module trusts. A slot indexed twice draws twice; a slot not indexed is
 * invisible and unclickable — both are pinned here.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("store");
const { AnnotationStore } = await build("store");
const { ChunkIndex } = await build("chunks");
test.afterAll(cleanup);

const POLY = 1, POINT = 5;

function square(x, y, s = 10) {
    return { type: POLY, rings: [[x, y, x + s, y, x + s, y + s, x, y + s]] };
}

/** Every live slot is in exactly one chunk, at the position the index says. */
function assertIndexConsistent(store, chunks) {
    const problems = [];
    const seen = new Map();
    for (const c of chunks.chunks) {
        for (let i = 0; i < c.count; i++) {
            const s = c.members[i];
            if (seen.has(s)) problems.push(`slot ${s} indexed twice`);
            seen.set(s, c);
        }
    }
    for (const s of store.slots()) {
        if (!seen.has(s)) problems.push(`live slot ${s} not indexed`);
        else if (chunks.chunkOf(s) !== seen.get(s)) problems.push(`slot ${s} maps to the wrong chunk`);
    }
    for (const s of seen.keys()) if (!store.isLive(s)) problems.push(`dead slot ${s} still indexed`);
    expect(problems.slice(0, 5)).toEqual([]);
}

test("store keeps geometry, bbox and ids; slots are never reused", () => {
    const st = new AnnotationStore(4);
    const a = st.add(square(0, 0), 0, 0, 0);
    const b = st.add({ type: POLY, rings: [[0, 0, 4, 0, 4, 4], [1, 1, 2, 1, 2, 2]] }, 1, 0, 0);
    const p = st.add({ type: POINT, rings: [[7, 8]], params: [7, 8] }, 0, 0, 0);
    expect(st.live).toBe(3);
    expect(Array.from(st.ringView(a, 0))).toEqual([0, 0, 10, 0, 10, 10, 0, 10]);
    expect(st.ringCount(b)).toBe(2);
    expect(Array.from(st.ringView(b, 1))).toEqual([1, 1, 2, 1, 2, 2]);
    expect(st.bounds(b)).toEqual({ minX: 0, minY: 0, maxX: 4, maxY: 4 });
    expect(st.paramsOf(p).slice(0, 2)).toEqual([7, 8]);
    const idA = st.idOf(a);
    expect(st.slotOf(idA)).toBe(a);
    st.remove(a);
    expect(st.isLive(a)).toBe(false);
    expect(st.slotOf(idA)).toBe(-1);
    const c = st.add(square(50, 50), 0, 0, 0);
    expect(c).not.toBe(a);
    // re-adding with the old id restores it (history relies on this)
    const again = st.add(square(0, 0), 0, 0, 0, undefined, idA);
    expect(st.idOf(again)).toBe(idA);
});

test("setGeometry + pool compaction keep every other annotation intact", () => {
    const st = new AnnotationStore();
    const slots = [];
    for (let i = 0; i < 200; i++) slots.push(st.add(square(i * 20, 0), 0, 0, 0));
    for (let r = 0; r < 50; r++) for (const s of slots.slice(0, 100)) st.setGeometry(s, square(r, r, 3));
    st.compactPool();
    for (let i = 100; i < 200; i++) {
        expect(Array.from(st.ringView(slots[i], 0))).toEqual([i * 20, 0, i * 20 + 10, 0, i * 20 + 10, 10, i * 20, 10]);
    }
    expect(Array.from(st.ringView(slots[0], 0))).toEqual([49, 49, 52, 49, 52, 52, 49, 52]);
});

test("batch coalesces events, cleared first", () => {
    const st = new AnnotationStore();
    const log = [];
    for (const ev of ["added", "removed", "cleared"]) st.on(ev, slots => log.push([ev, slots.length]));
    st.batch(() => {
        st.add(square(0, 0), 0, 0, 0);
        st.clear();
        st.add(square(0, 0), 0, 0, 0);
        st.add(square(0, 0), 0, 0, 0);
    });
    expect(log).toEqual([["cleared", 0], ["added", 3]]);
});

test("chunks: partition respects capacity and indexes every slot once", () => {
    const st = new AnnotationStore();
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 5000; i++) st.add(square(rnd() * 10000, rnd() * 10000, 5), 0, 0, 0);
    const chunks = new ChunkIndex(st, 256);
    chunks.rebuild();
    expect(Math.max(...chunks.chunks.map(c => c.count))).toBeLessThanOrEqual(256);
    assertIndexConsistent(st, chunks);
});

test("chunks: inserts split overfull leaves; removals un-index; replace-in-batch does not double index", () => {
    const st = new AnnotationStore();
    const chunks = new ChunkIndex(st, 64);
    st.on("added", s => chunks.insert(s));
    st.on("removed", s => chunks.remove(s));
    st.on("cleared", () => chunks.rebuild());
    // all in one spot: ties on the split plane must not lose or duplicate slots
    for (let i = 0; i < 1000; i++) st.add(square(100, 100, 2), 0, 0, 0);
    for (let i = 0; i < 1000; i++) st.add(square(i * 7, (i * 13) % 900, 2), 0, 0, 0);
    expect(Math.max(...chunks.chunks.map(c => c.count))).toBeLessThanOrEqual(64 * 2);
    assertIndexConsistent(st, chunks);
    let k = 0;
    for (const s of Array.from(st.slots())) if (k++ % 3 === 0) st.remove(s);
    assertIndexConsistent(st, chunks);
    st.batch(() => {
        st.clear();
        for (let i = 0; i < 300; i++) st.add(square(i, i, 1), 0, 0, 0);
    });
    assertIndexConsistent(st, chunks);
    expect(chunks.chunks.reduce((n, c) => n + c.count, 0)).toBe(300);
});

test("chunks: query returns every chunk holding an intersecting member", () => {
    const st = new AnnotationStore();
    for (let i = 0; i < 3000; i++) st.add(square((i % 60) * 100, Math.floor(i / 60) * 100, 20), 0, 0, 0);
    const chunks = new ChunkIndex(st, 128);
    chunks.rebuild();
    const box = { minX: 1234, minY: 2345, maxX: 2500, maxY: 3100 };
    const found = new Set();
    for (const c of chunks.query(box.minX, box.minY, box.maxX, box.maxY)) {
        for (let i = 0; i < c.count; i++) found.add(c.members[i]);
    }
    const missing = [];
    for (const s of st.slots()) {
        const b = st.bounds(s);
        const hit = !(b.maxX < box.minX || b.minX > box.maxX || b.maxY < box.minY || b.minY > box.maxY);
        if (hit && !found.has(s)) missing.push(s);
    }
    expect(missing).toEqual([]);
});
