/**
 * Fixes carried over from the AigoPath fork of this integration, each pinned:
 *
 *  - a job's own output pixel maps are read by id (the query by job answers []),
 *    and a declared map that could not be read keeps the result uncached,
 *  - a job's own input primitives are not its results,
 *  - output validation decides success, everywhere,
 *  - a pixel map renders only the levels it has, so OSD upscales past them,
 *  - shapes the backend would accept and the app then fail on are not exported,
 *  - a region shows the run that is using it,
 *  - an arriving analysis replaces the shown ones covering the same area.
 */
import { test, expect } from "@xopat/test-harness";

const { JobRunner } = await import("../../job-runner.ts");
const { displayStatus, jobSucceeded } = await import("../../types.ts");
const { osdLevelSpan } = await import("../../pixelmap-tile-source.ts");
const { pixelmapDisplayName } = await import("../../outputs.ts");
const { isValidLine, isValidPolygon } = await import("../../convertor.ts");
const { regionRuns } = await import("../../region-status.ts");
const { resolveVisibleJobs, areasOverlap } = await import("../../visibility.ts");

const EAD = {
    io: {
        slide: { type: "wsi" },
        roi: { type: "rectangle", reference: "io.slide" },
        heat: { type: "continuous_pixelmap", reference: "io.slide" },
    },
    modes: { standalone: { inputs: ["slide", "roi"], outputs: ["heat"] } },
};

function runner({ query = [], byId = {}, primitives = [] } = {}) {
    const client = {
        scopeId: "scope-1",
        queryPrimitives: async () => primitives,
        queryPixelmaps: async () => query,
        getPixelmap: async (id) => byId[id],
        queryAnnotations: async () => ({ items: [], item_count: 0 }),
        getCollection: async () => undefined,
    };
    return new JobRunner({
        getClient: () => client, getEad: () => EAD, getSlideId: () => "slide-1",
        getMode: () => "standalone", pollMs: () => 1e9, onJobsChanged: () => {},
    });
}

const JOB = { id: "job-1", mode: "STANDALONE", status: "COMPLETED", outputs: { heat: "map-1" }, inputs: {} };

test("output pixel maps are read by id when the job query returns none", async () => {
    const results = await runner({ byId: { "map-1": { id: "map-1", type: "continuous_pixelmap", reference_id: "slide-1", levels: [] } } })
        .loadResolvedResults(JOB, "slide-1", "standalone");
    expect(results.pixelmaps.map(m => m.id)).toEqual(["map-1"]);
    expect(results.failed).toBeUndefined();
});

test("a declared map that cannot be read marks the read failed — never cached as 'no maps'", async () => {
    const results = await runner().loadResolvedResults(JOB, "slide-1", "standalone");
    expect(results.pixelmaps).toEqual([]);
    expect(results.failed).toContain("pixelmaps");
});

test("a map on another slide is not this slide's result", async () => {
    const results = await runner({ byId: { "map-1": { id: "map-1", type: "continuous_pixelmap", reference_id: "slide-2", levels: [] } } })
        .loadResolvedResults(JOB, "slide-1", "standalone");
    expect(results.pixelmaps).toEqual([]);
});

test("primitives a job consumed are not its results", async () => {
    const results = await runner({
        primitives: [
            { name: "threshold", type: "float", value: 0.5, creator_id: "scope-1" },
            { name: "count", type: "integer", value: 3, creator_id: "job-1" },
            { name: "legacy", type: "integer", value: 1 },
        ],
    }).loadResults(["job-1"], "slide-1");
    expect(results.primitives.map(p => p.name)).toEqual(["count", "legacy"]);
});

test("validation decides what a finished job is", () => {
    expect(displayStatus({ status: "COMPLETED", output_validation_status: "COMPLETED" })).toBe("COMPLETED");
    expect(displayStatus({ status: "COMPLETED", output_validation_status: "RUNNING" })).toBe("RUNNING");
    expect(displayStatus({ status: "COMPLETED", output_validation_status: "ERROR" })).toBe("ERROR");
    expect(displayStatus({ status: "RUNNING", input_validation_status: "FAILED" })).toBe("ERROR");
    // A validation that never runs is not pending forever.
    expect(jobSucceeded({ status: "COMPLETED", output_validation_status: "NONE" })).toBe(true);
    expect(jobSucceeded({ status: "COMPLETED", output_validation_status: "FAILED" })).toBe(false);
});

test("a pixel map is offered to OSD only at the levels it has", () => {
    // Slide pyramid of 5 levels (OSD 0..4); the map has slide levels 2 and 3 only.
    expect(osdLevelSpan({ levels: [{ slide_level: 2 }, { slide_level: 3 }] }, 5))
        .toEqual({ min: 1, max: 2, slideMax: 4 });
    // Nothing declared: the whole pyramid, the bounds check blanks the rest.
    expect(osdLevelSpan({ levels: [] }, 5)).toEqual({ min: 0, max: 4, slideMax: 4 });
});

test("same-named maps are told apart by time, unique names stay bare", () => {
    const a = { id: "aaaaaaaa-1", name: "tumor", created_at: 1_700_000_000 };
    const b = { id: "bbbbbbbb-2", name: "tumor" };
    expect(pixelmapDisplayName(a, [a])).toBe("tumor");
    expect(pixelmapDisplayName(a, [a, b])).toMatch(/^tumor · .+/);
    expect(pixelmapDisplayName(b, [a, b])).toBe("tumor · bbbbbbbb");
});

test("lines are two distinct points; polygons enclose an area", () => {
    expect(isValidLine([[0, 0], [1, 1]])).toBe(true);
    expect(isValidLine([[1, 1], [1, 1]])).toBe(false);
    expect(isValidLine([[0, 0], [1, 1], [2, 2]])).toBe(false);
    expect(isValidPolygon([[0, 0], [4, 0], [0, 4]])).toBe(true);
    expect(isValidPolygon([[0, 0], [1, 1], [2, 2]])).toBe(false);
    expect(isValidPolygon([[0, 0], [1, 1]])).toBe(false);
});

test("a region shows its newest run: running with progress, failed, or nothing", () => {
    const runs = regionRuns([
        { id: "old", status: "ERROR", created_at: 1, inputs: { roi: "r1" } },
        { id: "new", status: "RUNNING", progress: 0.42, created_at: 2, inputs: { roi: "r1" } },
        { id: "bad", status: "FAILED", created_at: 3, inputs: { roi: "r2" } },
        { id: "ok", status: "COMPLETED", created_at: 4, inputs: { roi: "r3" } },
        { id: "batch", status: "SCHEDULED", created_at: 5, inputs: { rois: "coll" } },
    ], (jobId) => (jobId === "batch" ? ["r4"] : []));
    expect(runs.get("r1")).toEqual({ state: "running", jobId: "new", progress: 0.42 });
    expect(runs.get("r2")).toEqual({ state: "failed", jobId: "bad" });
    expect(runs.has("r3")).toBe(false);
    expect(runs.get("r4")?.state).toBe("running");
});

test("an arriving analysis replaces the shown ones it overlaps, and only those", () => {
    const areas = {
        old: [{ minX: 0, minY: 0, maxX: 10, maxY: 10 }],
        far: [{ minX: 100, minY: 100, maxX: 110, maxY: 110 }],
        unknown: undefined,
        fresh: [{ minX: 5, minY: 5, maxX: 15, maxY: 15 }],
    };
    const next = resolveVisibleJobs({
        current: ["old", "far", "unknown"], live: ["old", "far", "unknown", "fresh"],
        userOwned: true, arrivedIds: ["fresh"], limit: 8,
        overlaps: (a, b) => areasOverlap(areas[a], areas[b]),
    });
    expect([...next].sort()).toEqual(["far", "fresh", "unknown"]);
    // A whole-slide run overlaps everything.
    expect(areasOverlap("slide", areas.far)).toBe(true);
});
