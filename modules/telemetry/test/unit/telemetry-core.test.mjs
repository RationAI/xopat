/**
 * The telemetry core's two promises: the hot path costs nothing, and nothing
 * identifying can be expressed in an attribute.
 */
import { test, expect, fromRoot, installBrowserGlobals, loadBrowserScript } from "@xopat/test-harness";

let shim;
let core;

test.beforeAll(async () => {
    shim = installBrowserGlobals();
    core = await loadBrowserScript(fromRoot("modules", "telemetry", "telemetry-core.js"), "XOpatTelemetryCore");
});

test.afterAll(() => shim?.restore());

// ---- privacy ---------------------------------------------------------------

test("paths, URLs, queries and free text collapse to 'other'", { tag: ["@unit"] }, () => {
    for (const value of [
        "https://tiles.example.org/slide.svs",
        "/data/patient-42/slide.tiff",
        "C:\\slides\\case.ndpi",
        "slide.svs?token=abc",
        "jane.doe@hospital.org",
        "two words",
        "x".repeat(65),
    ]) {
        expect(core.attr(value), value).toBe("other");
    }
    expect(core.attr("DziTileSource")).toBe("DziTileSource");
    expect(core.attr("plugin.annotations")).toBe("plugin.annotations");
    expect(core.attr(404)).toBe("404");
    expect(core.attr(true)).toBe("true");
    expect(core.attr(undefined)).toBe("none");
});

test("attribute names are validated and sorted", { tag: ["@unit"] }, () => {
    expect(core.attrs({ b: "1", a: "2", "Bad Name": "x", __proto__x: "y" })).toEqual({ a: "2", b: "1" });
});

test("message fingerprints ignore numbers, quoted strings and paths", { tag: ["@unit"] }, () => {
    const a = core.messageFingerprint("tile 12/3/4 failed for 'case-1.svs' at https://a.org/x");
    const b = core.messageFingerprint("tile 9/1/1 failed for 'other.svs' at https://b.org/y");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}$/);
    expect(core.messageFingerprint("different")).not.toBe(a);
});

test("error origin is an element id, core, or external", { tag: ["@unit"] }, () => {
    expect(core.errorOrigin("https://host/xopat/plugins/annotations/x.js")).toBe("plugin.annotations");
    expect(core.errorOrigin("at f (https://host/modules/webtiff/index.js:1:2)")).toBe("module.webtiff");
    expect(core.errorOrigin("https://host/src/dist/app.js")).toBe("core");
    expect(core.errorOrigin("https://cdn.example/lib.js")).toBe("external");
    expect(core.errorOrigin("")).toBe("unknown");
});

test("status classes", { tag: ["@unit"] }, () => {
    expect(core.statusClass(404)).toBe("4xx");
    expect(core.statusClass(503)).toBe("5xx");
    expect(core.statusClass(0)).toBe("none");
    expect(core.statusClass(undefined)).toBe("none");
});

// ---- aggregation -----------------------------------------------------------

test("histogram buckets, sum and reset in place", { tag: ["@unit"] }, () => {
    const agg = new core.Aggregator({ now: () => 1000 });
    const h = agg.series("lat", "histogram", { source: "A" }, [10, 100]);
    for (const v of [5, 10, 11, 100, 101, 5000]) agg.observe(h, v);
    agg.observe(h, NaN);
    agg.observe(h, -1);
    const snap = agg.snapshot();
    const m = snap.metrics.find(x => x.name === "lat");
    expect(m.counts).toEqual([2, 2, 2]);
    expect(m.count).toBe(6);
    expect(m.sum).toBe(5227);
    expect(m.min).toBe(5);
    expect(m.max).toBe(5000);
    expect(agg.snapshot().metrics.length, "a snapshot resets the window").toBe(0);
});

test("the same name + attrs intern to one handle", { tag: ["@unit"] }, () => {
    const agg = new core.Aggregator();
    expect(agg.series("c", "counter", { a: 1, b: 2 })).toBe(agg.series("c", "counter", { b: 2, a: 1 }));
    expect(agg.series("c", "counter", { a: 1 })).not.toBe(agg.series("c", "counter", { a: 2 }));
});

test("series are bounded; the excess lands in one overflow counter", { tag: ["@unit"] }, () => {
    const agg = new core.Aggregator({ maxSeries: 10 });
    for (let i = 0; i < 100; i++) agg.add(agg.series("c", "counter", { i }));
    expect(agg.size).toBe(10);
    const overflow = agg.snapshot().metrics.find(m => m.name === "xopat.client.telemetry.series_overflow");
    expect(overflow.value).toBe(91);
});

test("invalid caller bounds fall back to the latency buckets", { tag: ["@unit"] }, () => {
    const agg = new core.Aggregator();
    const h = agg.series("x", "histogram", {}, [5, 3, 1]);
    agg.observe(h, 1);
    expect(agg.snapshot().metrics[0].bounds).toEqual([...core.LATENCY_BOUNDS_MS]);
});

test("the seen-set is bounded", { tag: ["@unit"] }, () => {
    const seen = new core.SeenSet(3);
    expect(seen.first("a")).toBe(true);
    expect(seen.first("a")).toBe(false);
    seen.first("b"); seen.first("c");
    expect(seen.first("d"), "past the cap nothing new is remembered").toBe(false);
});

// ---- strain budget ---------------------------------------------------------

test("100k hot-path events stay within a few milliseconds", { tag: ["@unit"] }, () => {
    const agg = new core.Aggregator();
    const loaded = agg.series("xopat.client.tile.loaded", "counter", { source: "A" });
    const latency = agg.series("xopat.client.tile.latency_ms", "histogram", { source: "A" });
    // Warm up so the measurement is the steady state, not JIT compilation.
    for (let i = 0; i < 10_000; i++) { agg.add(loaded); agg.observe(latency, i % 20000); }
    agg.snapshot();

    const runs = [];
    for (let r = 0; r < 5; r++) {
        const t0 = performance.now();
        for (let i = 0; i < 100_000; i++) { agg.add(loaded); agg.observe(latency, i % 20000); }
        runs.push(performance.now() - t0);
    }
    const best = Math.min(...runs);
    // Generous for slow CI; the real figure is well under 1 ms per 100k on a laptop.
    expect(best, `best of 5 runs: ${best.toFixed(2)} ms`).toBeLessThan(25);
    expect(agg.size, "the hot path never mints series").toBe(3);
});
