/**
 * Jobs this viewer WRITES instead of running: `report` mode, and a
 * postprocessing step the app declares `containerized: false`.
 *
 * The workbench contract (workbench_service v3, scopes/jobs.py): such a job is
 * created with `containerized: false`, its inputs are bound as usual, and the
 * app UI binds each output with `PUT /jobs/{id}/outputs/{key}` (`{id}` body).
 * `/run` is refused for it (400), and `/finalize` is refused for a REPORT (412) —
 * the workbench finalizes a report itself when the examination closes.
 *
 * FHIR io is platform-only: there are no FHIR routes on the scope API, so a
 * questionnaire input is neither a form field nor an "unsupported app" fault.
 */
import { test, expect } from "@xopat/test-harness";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { JobRunner } = await import("../../job-runner.ts");
const { isContainerized, isAuthoredMode, getModes, unknownModes } = await import("../../ead.ts");
const { resolveAuthoredOutputs, authoredFormOutputs, modeBlockers, orderedModes, resolveModeInputs,
    reportSelectableKeys, reportSlots } = await import("../../inputs.ts");

const ead = (id) => JSON.parse(readFileSync(
    fileURLToPath(new URL(`../fixtures/ead/${id}.json`, import.meta.url)), "utf8"));
const blockerKeys = (doc, mode) => modeBlockers(doc, mode).map(b => b.key);

// ── the reader ──────────────────────────────────────────────────────────────

test("report is a known mode, never containerized, offered before preprocessing", () => {
    const doc = ead("report01");
    expect(getModes(doc)).toEqual(["standalone", "report"]);
    expect(isContainerized(doc, "report")).toBe(false);
    // Even when the EAD says otherwise — the platform validator forbids it.
    const lying = { ...doc, modes: { ...doc.modes, report: { ...doc.modes.report, containerized: true } } };
    expect(isContainerized(lying, "report")).toBe(false);
    expect(isAuthoredMode(doc, "report")).toBe(true);
    expect(isAuthoredMode(doc, "standalone")).toBe(false);
    expect(orderedModes(doc)).toEqual(["standalone", "report"]);
    expect(unknownModes({ modes: { standalone: {}, future_mode: {} } })).toEqual(["future_mode"]);
});

test("report outputs are described as form values, in write order", () => {
    const doc = ead("report01");
    const outputs = resolveAuthoredOutputs(doc, "report");
    expect(Object.fromEntries(outputs.map(o => [o.key, o.source]))).toEqual({
        conclusion: "parameter", key_region: "region", tumor_score: "parameter",
    });
    expect(outputs.every(o => o.output)).toBe(true);
    // tumor_score refers to key_region, so key_region is written first.
    const order = authoredFormOutputs(doc, "report").map(o => o.key);
    expect(order.indexOf("key_region")).toBeLessThan(order.indexOf("tumor_score"));
    expect(blockerKeys(doc, "report")).toEqual([]);
    // A containerized mode authors nothing.
    expect(resolveAuthoredOutputs(doc, "standalone")).toEqual([]);
});

test("a report SELECTS results another mode produces; only the rest is typed", () => {
    // The spec's shape: the report output is the very key standalone produces.
    const doc = ead("ta01_report");
    expect(Object.fromEntries(resolveAuthoredOutputs(doc, "report").map(o => [o.key, o.source])))
        .toEqual({ tumor_cell_count: "from-job", conclusion: "parameter" });
    expect(reportSelectableKeys(doc)).toEqual(["tumor_cell_count"]);
    expect(authoredFormOutputs(doc, "report").map(o => o.key)).toEqual(["conclusion"]);
    // `"inputs": []` — a report summarizes the examination, it needs no slide.
    expect(blockerKeys(doc, "report")).toEqual([]);
    // Postprocessing computes its outputs, even under a key standalone also has.
    expect(resolveAuthoredOutputs(ead("ta11"), "postprocessing")[0].source).toBe("parameter");
});

test("selecting results: created on first pick, replaced per key, cleared on removal", async () => {
    const doc = ead("ta01_report");
    const { runner, calls } = runnerWith(doc);
    const created = await runner.setReportOutputs({ tumor_cell_count: "prim-A" });
    runner.stopPolling();
    expect(calls[0]).toEqual(["createJob", "REPORT", false]);
    // No `wsi` input declared, so nothing is bound as input.
    expect(calls.some(c => c[0] === "setInput")).toBe(false);
    expect(calls).toContainEqual(["setOutput", "tumor_cell_count", "prim-A"]);

    const report = { ...created, id: "job-1", outputs: { tumor_cell_count: "prim-A" } };
    calls.length = 0;
    await runner.setReportOutputs({ tumor_cell_count: "prim-B" }, report);
    expect(calls).toEqual([["deleteOutput", "tumor_cell_count"], ["setOutput", "tumor_cell_count", "prim-B"]]);

    calls.length = 0;
    await runner.setReportOutputs({ tumor_cell_count: null }, { ...report, outputs: { tumor_cell_count: "prim-B" } });
    runner.stopPolling();
    expect(calls).toEqual([["deleteOutput", "tumor_cell_count"]]);
});

test("report slots: what fills each, and which run it came from", () => {
    const doc = ead("ta01_report");
    // No report job yet: every slot is there, all empty.
    expect(reportSlots(doc, undefined, [])).toEqual([
        { key: "tumor_cell_count", description: undefined, kind: "select", type: "integer", valueId: undefined, sourceJobId: undefined },
        { key: "conclusion", description: undefined, kind: "typed", type: "string", valueId: undefined, sourceJobId: undefined },
    ]);
    const jobs = [
        { id: "run-1", outputs: { tumor_cell_count: "prim-A" } },
        { id: "run-2", outputs: { tumor_cell_count: "prim-B" } },
    ];
    const slots = reportSlots(doc, { tumor_cell_count: "prim-B", conclusion: "prim-C" }, jobs);
    expect(slots.map(s => [s.key, s.valueId, s.sourceJobId])).toEqual([
        ["tumor_cell_count", "prim-B", "run-2"],
        // A typed value has no source run.
        ["conclusion", "prim-C", undefined],
    ]);
    // Chosen from a run this list does not hold: filled, source unknown.
    expect(reportSlots(doc, { tumor_cell_count: "prim-Z" }, jobs)[0].sourceJobId).toBeUndefined();
    // An app without a report has no slots.
    expect(reportSlots(ead("ta01"), undefined, jobs)).toEqual([]);
});

test("a list of regions as a report output is refused with its own reason", () => {
    const doc = ead("report01");
    doc.modes.report.outputs.push("highlighted_cells");
    expect(blockerKeys(doc, "report")).toEqual(["ead.blocked.outputRegionList"]);
});

test("TA11 — non-containerized postprocessing is now authored, not refused", () => {
    const doc = ead("ta11");
    expect(isAuthoredMode(doc, "postprocessing")).toBe(true);
    expect(resolveAuthoredOutputs(doc, "postprocessing").map(o => [o.key, o.source]))
        .toEqual([["tumor_ratio", "parameter"]]);
    expect(blockerKeys(doc, "postprocessing")).toEqual([]);
});

test("TA14 — a FHIR questionnaire is platform-supplied, not an unsupported input", () => {
    const doc = ead("ta14");
    const sources = Object.fromEntries(resolveModeInputs(doc, "preprocessing").map(i => [i.key, i.source]));
    expect(sources).toEqual({ my_wsi: "wsi", my_questionnaire: "platform" });
    // Preprocessing is platform-run; that is the only thing to say about it.
    expect(blockerKeys(doc, "preprocessing")).toEqual(["ead.blocked.platformRun"]);
    // Anywhere a user would start the job, nobody here can bind it.
    const moved = { ...doc, modes: { standalone: doc.modes.preprocessing } };
    expect(blockerKeys(moved, "standalone")).toContain("ead.blocked.inputType");
});

// ── the runner ──────────────────────────────────────────────────────────────

function runnerWith(doc, { mode = "report", existing, live } = {}) {
    const calls = [];
    let primitives = 0;
    const client = {
        scopeId: "scope-1",
        async createJob(m, containerized) {
            calls.push(["createJob", m, containerized]);
            return { id: "job-1", status: "ASSEMBLY", mode: m, containerized, inputs: {}, outputs: {} };
        },
        async setJobInput(jobId, key, id) { calls.push(["setInput", key, id]); },
        async deleteJobInput(jobId, key) { calls.push(["deleteInput", key]); },
        async setJobOutput(jobId, key, id) { calls.push(["setOutput", key, id]); },
        async deleteJobOutput(jobId, key) { calls.push(["deleteOutput", key]); },
        async finalizeJob(id) { calls.push(["finalize", id]); },
        async runJob(id) { calls.push(["run", id]); },
        async deleteJob(id) { calls.push(["deleteJob", id]); },
        async postPrimitive(body) {
            calls.push(["primitive", body.name, body.value, body.reference_id]);
            return { id: `prim-${++primitives}` };
        },
        async queryClasses() { return []; },
        async postClasses(items) { return items.map((_, i) => ({ id: `class-${i}` })); },
        async listJobs() { return existing ? [existing] : []; },
        // What the workbench holds NOW — may be ahead of the caller's copy.
        async getJob(id) { return live && live.id === id ? live : undefined; },
    };
    const runner = new JobRunner({
        getClient: () => client,
        getEad: () => doc,
        getSlideId: () => "slide-1",
        getMode: () => mode,
        pollMs: () => 100000,
        onJobsChanged: () => {},
    });
    return { runner, calls };
}

test("a new report: created non-containerized, outputs bound, never run or finalized", async () => {
    const doc = ead("report01");
    const { runner, calls } = runnerWith(doc);
    await runner.submitAuthored({
        mode: "report", roiIds: [], roiType: "rectangle",
        values: { conclusion: "benign", key_region: "ann-7", tumor_score: 0.25 },
    });
    runner.stopPolling();

    expect(calls[0]).toEqual(["createJob", "REPORT", false]);
    expect(calls).toContainEqual(["setInput", "my_wsi", "slide-1"]);
    // A region output IS the annotation; values are stored, scored against it.
    expect(calls).toContainEqual(["setOutput", "key_region", "ann-7"]);
    expect(calls).toContainEqual(["primitive", "tumor_score", 0.25, "ann-7"]);
    expect(calls.filter(c => c[0] === "setOutput").map(c => c[1]).sort())
        .toEqual(["conclusion", "key_region", "tumor_score"]);
    expect(calls.some(c => c[0] === "run" || c[0] === "finalize")).toBe(false);
});

test("saving the report again: a binding the caller's copy missed is replaced, not PUT over", async () => {
    // The second Save used to fail with "Key already has a value in Job's
    // outputs: conclusion": the copy handed in predated the first save.
    const doc = ead("ta01_report");
    const stale = { id: "job-9", status: "ASSEMBLY", mode: "REPORT", containerized: false,
        inputs: {}, outputs: { tumor_cell_count: "prim-A" } };
    const live = { ...stale, outputs: { ...stale.outputs, conclusion: "prim-first" } };
    const { runner, calls } = runnerWith(doc, { existing: stale, live });
    await runner.submitAuthored({ mode: "report", roiIds: [], roiType: "rectangle", existing: stale,
        values: { conclusion: "second" } });
    runner.stopPolling();
    const conclusion = calls.filter(c => c[1] === "conclusion" && c[0] !== "primitive").map(c => c[0]);
    expect(conclusion).toEqual(["deleteOutput", "setOutput"]);

    // Same for a selection write.
    calls.length = 0;
    await runner.setReportOutputs({ conclusion: "prim-x" }, stale);
    runner.stopPolling();
    expect(calls).toEqual([["deleteOutput", "conclusion"], ["setOutput", "conclusion", "prim-x"]]);
});

test("saving an existing report rewrites only what changed", async () => {
    const doc = ead("report01");
    const existing = {
        id: "job-9", status: "ASSEMBLY", mode: "REPORT", containerized: false,
        inputs: { my_wsi: "slide-1" },
        outputs: { key_region: "ann-7", conclusion: "prim-old", tumor_score: "prim-old2" },
    };
    const { runner, calls } = runnerWith(doc, { existing });
    await runner.submitAuthored({
        mode: "report", roiIds: [], roiType: "rectangle", existing,
        values: { conclusion: "malignant", key_region: "ann-7", tumor_score: 0.9 },
    });
    runner.stopPolling();

    expect(calls.some(c => c[0] === "createJob")).toBe(false);
    // The slide is bound already; the region did not change.
    expect(calls.some(c => c[0] === "setInput")).toBe(false);
    expect(calls.some(c => c[0] === "setOutput" && c[1] === "key_region")).toBe(false);
    // A new value replaces the old binding: remove, then set.
    const conclusion = calls.filter(c => c[1] === "conclusion" && c[0] !== "primitive").map(c => c[0]);
    expect(conclusion).toEqual(["deleteOutput", "setOutput"]);
});

test("TA11 postprocessing: authored output, then finalized — never run", async () => {
    const doc = ead("ta11");
    const { runner, calls } = runnerWith(doc, { mode: "postprocessing" });
    runner._deps.getSourceJob = () => ({
        id: "pre-1", status: "COMPLETED", outputs: { my_cells: "coll-1", my_cell_classes: "coll-2" },
    });
    await runner.submitAuthored({
        mode: "postprocessing", roiIds: ["roi-1"], roiType: "rectangle",
        values: { tumor_ratio: 0.4, "my_rectangle#class": "org.empaia.global.v1.classes.roi" },
    });
    runner.stopPolling();

    expect(calls[0]).toEqual(["createJob", "POSTPROCESSING", false]);
    expect(calls).toContainEqual(["setInput", "my_rectangle", "roi-1"]);
    expect(calls).toContainEqual(["setInput", "my_cells", "coll-1"]);
    expect(calls).toContainEqual(["primitive", "tumor_ratio", 0.4, "roi-1"]);
    expect(calls).toContainEqual(["setOutput", "tumor_ratio", "prim-1"]);
    expect(calls.at(-1)).toEqual(["finalize", "job-1"]);
    expect(calls.some(c => c[0] === "run")).toBe(false);
});

test("a failed write removes the new job, but never an existing report", async () => {
    const doc = ead("report01");
    const fresh = runnerWith(doc);
    fresh.runner._deps.getClient().setJobOutput = async () => { throw new Error("boom"); };
    await expect(fresh.runner.submitAuthored({
        mode: "report", roiIds: [], roiType: "rectangle",
        values: { conclusion: "x", key_region: "ann-1", tumor_score: 1 },
    })).rejects.toThrow("boom");
    expect(fresh.calls).toContainEqual(["deleteJob", "job-1"]);

    const existing = { id: "job-9", status: "ASSEMBLY", mode: "REPORT", containerized: false, inputs: {}, outputs: {} };
    const kept = runnerWith(doc, { existing });
    kept.runner._deps.getClient().setJobOutput = async () => { throw new Error("boom"); };
    await expect(kept.runner.submitAuthored({
        mode: "report", roiIds: [], roiType: "rectangle", existing,
        values: { conclusion: "x", key_region: "ann-1", tumor_score: 1 },
    })).rejects.toThrow("boom");
    expect(kept.calls.some(c => c[0] === "deleteJob")).toBe(false);
});
