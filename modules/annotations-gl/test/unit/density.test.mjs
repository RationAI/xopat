/**
 * Density handling at low zoom (`src/density.ts`): which chunks stop drawing
 * their dots and where count pills go. The planner is the only thing between a
 * million annotations and a viewport of solid colour, and picking follows what
 * it withholds — so its decisions are pinned here, without a GL context.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("density");
const { AnnotationStore } = await build("store");
const { ChunkIndex } = await build("chunks");
const { planDensity, isWithheld, densityModeOf, Suppress, MIN_CROWD } = await build("density");
const { pointPxAt } = await build("marker-size");
test.afterAll(cleanup);

const POLY = 1, POINT = 5;
const SETTINGS = { dotPx: 1.6, pointPx: 5, lodPx: 3, densityCoverage: 0.35, clusterCellPx: 96 };
const EVERYTHING = { minX: -1e9, minY: -1e9, maxX: 1e9, maxY: 1e9 };

function rng(seed) {
    let s = seed >>> 0;
    return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/** `n` squares of side `size` (or points) scattered over a `span`-wide square at (ox, oy). */
function scatter(store, n, { ox = 0, oy = 0, span = 10000, size = 10, point = false, seed = 1 } = {}) {
    const r = rng(seed);
    const slots = [];
    for (let i = 0; i < n; i++) {
        const x = ox + r() * span, y = oy + r() * span;
        slots.push(point
            ? store.add({ type: POINT, rings: [[x, y]], params: [x, y] }, 0, 0, 0)
            : store.add({ type: POLY, rings: [[x, y, x + size, y, x + size, y + size, x, y + size]] }, 0, 0, 0));
    }
    return slots;
}

/** The statistics the layer supplies: everything drawable unless listed in `hidden`. */
function stats(store, hidden = new Set()) {
    return c => {
        const sizes = [];
        let points = 0;
        for (let i = 0; i < c.count; i++) {
            const s = c.members[i];
            if (hidden.has(s)) continue;
            if (store.type[s] === POINT) { points++; continue; }
            const b = s * 4;
            sizes.push(Math.max(store.bbox[b + 2] - store.bbox[b], store.bbox[b + 3] - store.bbox[b + 1]));
        }
        sizes.sort((a, b) => a - b);
        c.drawn = sizes.length + points;
        c.drawnPoints = points;
        c.medSize = sizes.length ? sizes[sizes.length >> 1] : 0;
    };
}

function setup(fill, capacity = 256) {
    const store = new AnnotationStore(1024);
    const chunks = new ChunkIndex(store, capacity);
    const slots = fill(store);
    chunks.rebuild();
    return { store, chunks, slots };
}

const plan = (chunks, store, mode, scale, extra = {}) =>
    planDensity(chunks, { scale, bounds: extra.bounds ?? EVERYTHING }, { ...SETTINGS, densityMode: mode, ...extra.settings },
        extra.stats ?? stats(store));

const total = p => p.pills.reduce((n, q) => n + q.count, 0);

test("off, an unknown mode and a missing mode plan nothing", () => {
    const { store, chunks } = setup(st => scatter(st, 5000));
    expect(plan(chunks, store, "off", 0.01)).toBe(null);
    expect(plan(chunks, store, undefined, 0.01)).toBe(null);
    expect(plan(chunks, store, "everything", 0.01)).toBe(null);
    expect(densityModeOf("cull")).toBe("cull");
    expect(densityModeOf("nonsense")).toBe("cluster");
    expect(densityModeOf(undefined, "off")).toBe("off");
});

test("cluster: zoomed out, every annotation is behind exactly one pill", () => {
    const { store, chunks } = setup(st => scatter(st, 20000));
    // 10 000 image px across 50 screen px: 20 000 dots cannot be told apart.
    const p = plan(chunks, store, "cluster", 0.005);
    expect(total(p)).toBe(20000);
    expect(p.suppressed.size).toBe(chunks.chunks.length);
    for (const what of p.suppressed.values()) expect(what).toBe(Suppress.ALL);
    // The whole slide fits one cell here, so it is one pill, not one per chunk.
    expect(p.pills.length).toBe(1);
});

test("cluster: pills split as the view zooms in and vanish once dots are sparse", () => {
    const { store, chunks } = setup(st => scatter(st, 20000));
    const far = plan(chunks, store, "cluster", 0.005).pills.length;
    const mid = plan(chunks, store, "cluster", 0.03);
    expect(mid.pills.length).toBeGreaterThan(far);
    // A pill stands for exactly the chunks it withholds, never more.
    let withheld = 0;
    for (const c of mid.suppressed.keys()) withheld += c.drawn;
    expect(total(mid)).toBe(withheld);
    expect(withheld).toBeGreaterThan(10000);
    // 20 000 dots over 4000×4000 screen px paint about 1 % of it.
    const near = plan(chunks, store, "cluster", 0.4);
    expect(near.pills).toEqual([]);
    expect(near.suppressed.size).toBe(0);
});

test("cluster: shapes large enough to draw as shapes are never replaced", () => {
    const { store, chunks } = setup(st => scatter(st, 20000, { size: 400 }));
    // 400 image px at 0.01 is 4 screen px: above lodPx, so real geometry.
    const p = plan(chunks, store, "cluster", 0.01);
    expect(p.pills).toEqual([]);
    expect(p.suppressed.size).toBe(0);
});

test("cluster: one slide-wide annotation does not hide the crowd around it", () => {
    const { store, chunks } = setup(st => {
        const slots = scatter(st, 20000);
        slots.push(st.add({ type: POLY, rings: [[0, 0, 10000, 0, 10000, 10000, 0, 10000]] }, 0, 0, 0));
        return slots;
    });
    const p = plan(chunks, store, "cluster", 0.01);
    expect(total(p)).toBe(20001);
    expect(p.suppressed.size).toBe(chunks.chunks.length);
});

test("cluster: a handful of annotations on one spot stays drawn", () => {
    const { store, chunks } = setup(st => scatter(st, MIN_CROWD - 1, { span: 1 }));
    expect(plan(chunks, store, "cluster", 0.01).pills).toEqual([]);
});

test("cluster: pills are anchored to the image, not to the view", () => {
    const { store, chunks } = setup(st => scatter(st, 20000));
    const key = p => p.pills.map(q => `${q.x},${q.y},${q.count}`).sort();
    const whole = plan(chunks, store, "cluster", 0.05);
    const window = { minX: 2000, minY: 2000, maxX: 6000, maxY: 6000 };
    const part = plan(chunks, store, "cluster", 0.05, { bounds: window });
    expect(part.pills.length).toBeGreaterThan(0);
    expect(part.pills.length).toBeLessThan(whole.pills.length);
    // Every pill of the narrower view is one of the wider view, unmoved and with the same count.
    const all = new Set(key(whole));
    for (const k of key(part)) expect(all.has(k)).toBe(true);
});

test("cluster: counts leave out what is not drawable, once the chunk is marked stale", () => {
    const { store, chunks, slots } = setup(st => scatter(st, 20000));
    const hidden = new Set();
    const st = stats(store, hidden);
    expect(total(plan(chunks, store, "cluster", 0.01, { stats: st }))).toBe(20000);
    for (let i = 0; i < 5000; i++) hidden.add(slots[i]);
    // Cached until told otherwise…
    expect(total(plan(chunks, store, "cluster", 0.01, { stats: st }))).toBe(20000);
    for (const c of chunks.chunks) c.drawn = -1;
    expect(total(plan(chunks, store, "cluster", 0.01, { stats: st }))).toBe(15000);
});

test("membership changes mark a chunk's statistics stale", () => {
    const { store, chunks, slots } = setup(st => scatter(st, 2000));
    plan(chunks, store, "cluster", 0.01);
    expect(chunks.chunks.every(c => c.drawn >= 0)).toBe(true);
    const victim = chunks.chunkOf(slots[0]);
    chunks.remove([slots[0]]);
    expect(victim.drawn).toBe(-1);
    const added = store.add({ type: POLY, rings: [[5, 5, 9, 5, 9, 9, 5, 9]] }, 0, 0, 0);
    chunks.insert([added]);
    expect(chunks.chunkOf(added).drawn).toBe(-1);
});

test("cull: only chunks crowded with markers stop drawing them", () => {
    const { store, chunks } = setup(st => [
        ...scatter(st, 4000, { point: true, span: 1000 }),                      // crowded corner
        ...scatter(st, 200, { point: true, ox: 50000, span: 50000, seed: 7 }),  // sparse elsewhere
    ]);
    const p = plan(chunks, store, "cull", 0.05);
    expect(p.pills).toEqual([]);
    expect(p.suppressed.size).toBeGreaterThan(0);
    for (const [c, what] of p.suppressed) {
        expect(what).toBe(Suppress.POINTS);
        expect(c.cMaxX).toBeLessThan(2000);
    }
    // Zoomed in, the crowded corner is readable again.
    expect(plan(chunks, store, "cull", 2).suppressed.size).toBe(0);
});

test("cull: sized shapes are left to the per-feature size rule", () => {
    const { store, chunks } = setup(st => scatter(st, 20000));
    expect(plan(chunks, store, "cull", 0.01).suppressed.size).toBe(0);
    expect(isWithheld("cull", Suppress.NONE, false, 0.4, 3, 1)).toBe(true);
    expect(isWithheld("cull", Suppress.NONE, false, 1.5, 3, 1)).toBe(false);
});

test("isWithheld mirrors the dot shader", () => {
    // markers
    expect(isWithheld("cull", Suppress.NONE, true, 0, 3, 1)).toBe(false);
    expect(isWithheld("cull", Suppress.POINTS, true, 0, 3, 1)).toBe(true);
    expect(isWithheld("cluster", Suppress.ALL, true, 0, 3, 1)).toBe(true);
    // dots of a clustered chunk, and a member big enough to be a shape
    expect(isWithheld("cluster", Suppress.ALL, false, 1, 3, 1)).toBe(true);
    expect(isWithheld("cluster", Suppress.ALL, false, 40, 3, 1)).toBe(false);
    // cluster mode has no size rule of its own
    expect(isWithheld("cluster", Suppress.NONE, false, 0.1, 3, 1)).toBe(false);
    expect(isWithheld("off", Suppress.ALL, false, 0.1, 3, 1)).toBe(false);
});

test("point markers keep their size up close and shrink toward a floor zoomed out", () => {
    const s = { pointPx: 5, pointMinPx: 2 };
    expect(pointPxAt(s, 1)).toBe(5);
    expect(pointPxAt(s, 4)).toBe(5);
    expect(pointPxAt(s, 0.25)).toBeCloseTo(2.5);
    expect(pointPxAt(s, 0.001)).toBe(2);
    expect(pointPxAt({ pointPx: 5, pointMinPx: 5 }, 0.01)).toBe(5);
    expect(pointPxAt({ pointPx: 5 }, 0.0001)).toBe(2);
    expect(pointPxAt(s, 0)).toBe(5);
});
