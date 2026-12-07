/**
 * Inputs the user types or picks: parameters, classes, pixel maps, lists, and
 * further regions — and how they reach a job.
 *
 * Until these were supported, every app declaring one was refused outright
 * ("needs an input this viewer cannot supply"). The rules pinned here are the
 * ones that keep a run from starting half-wired:
 *
 *  - every value is checked BEFORE the job exists,
 *  - inputs are written in dependency order, so a parameter that refers to a
 *    region carries that region's id,
 *  - a write that fails removes the job again instead of leaving it in ASSEMBLY.
 */
import { test, expect } from "@xopat/test-harness";

const { resolveModeInputs, modeBlockers, formInputs, inputOrder, classOptions } = await import("../../inputs.ts");
const {
    emptyValues, readValue, problems, validateValues, withOnlyCandidates, needsForm, InputValueError,
} = await import("../../input-values.ts");
const { JobRunner } = await import("../../job-runner.ts");
const { classLabel, eadClasses } = await import("../../ead.ts");

/** An app with one region and every kind of form input. */
const APP = {
    namespace: "org.example.app.v1",
    // A node with a `name` is a class; one without is a group of classes.
    classes: { tumor: { grade1: { name: "Grade 1" } }, stroma: { name: "Stroma" } },
    io: {
        slide: { type: "wsi" },
        roi: { type: "rectangle", reference: "io.slide", classes: ["org.example.app.v1.classes.tumor"] },
        threshold: { type: "float", reference: "io.roi", description: "Minimum score" },
        label: { type: "class", reference: "io.roi" },
        heatmap: { type: "continuous_pixelmap", reference: "io.slide" },
        weights: { type: "collection", items: { type: "integer" } },
        count: { type: "integer" },
    },
    modes: {
        standalone: {
            inputs: ["slide", "roi", "threshold", "label", "heatmap", "weights"],
            outputs: ["count"],
        },
    },
};

const byKey = (inputs) => Object.fromEntries(inputs.map(i => [i.key, i.source]));
const ctx = (over = {}) => ({
    ead: APP,
    choices: { slides: [{ id: "slide-1" }], pixelmaps: [] },
    resolve: (key) => (key === "slide" ? "slide-1" : undefined),
    ...over,
});

// ── the model ───────────────────────────────────────────────────────────────

test("parameters, classes, maps and lists are form inputs, not refusals", () => {
    expect(byKey(resolveModeInputs(APP, "standalone"))).toEqual({
        slide: "wsi", roi: "roi", threshold: "parameter", label: "class",
        heatmap: "pixelmap", weights: "collection",
    });
    expect(modeBlockers(APP, "standalone")).toEqual([]);
});

test("form inputs come in write order: what is referred to first", () => {
    const keys = formInputs(APP, "standalone").map(i => i.key);
    expect(keys).toEqual(["threshold", "label", "heatmap", "weights"]);
    const order = inputOrder(resolveModeInputs(APP, "standalone")).map(i => i.key);
    expect(order.indexOf("roi")).toBeLessThan(order.indexOf("threshold"));
    expect(order.indexOf("slide")).toBeLessThan(order.indexOf("roi"));
});

test("references follow the type rules, and cycles are refused", () => {
    const bad = {
        io: {
            w: { type: "wsi" },
            n: { type: "integer", reference: "io.missing" },
            m: { type: "continuous_pixelmap", reference: "io.n" },
            c: { type: "class" },
        },
        modes: { standalone: { inputs: ["w", "n", "m", "c"], outputs: [] } },
    };
    const keys = modeBlockers(bad, "standalone");
    expect(keys.filter(b => b.key === "ead.blocked.reference").map(b => b.args.key).sort())
        .toEqual(["c", "m", "n"]);

    const cyclic = {
        io: {
            w: { type: "wsi" },
            a: { type: "collection", reference: "io.b", items: { type: "integer" } },
            b: { type: "collection", reference: "io.a", items: { type: "integer" } },
        },
        modes: { standalone: { inputs: ["w", "a", "b"], outputs: [] } },
    };
    expect(modeBlockers(cyclic, "standalone").map(b => b.key)).toContain("ead.blocked.cyclicReference");
});

test("a class constraint accepts the class and everything under it", () => {
    expect(classOptions(APP, ["org.example.app.v1.classes.tumor"]).map(c => c.value)).toEqual([
        "org.example.app.v1.classes.tumor.grade1",
    ]);
    const unknown = { ...APP, io: { ...APP.io, roi: { ...APP.io.roi, classes: ["org.other.classes.x"] } } };
    expect(modeBlockers(unknown, "standalone").map(b => b.key)).toContain("ead.blocked.unknownClasses");
});

test("class labels are names, never the dotted id", () => {
    expect(eadClasses(APP).map(c => c.name)).toEqual(["Grade 1", "Stroma"]);
    expect(classLabel(APP, "org.example.app.v1.classes.stroma")).toBe("Stroma");
    expect(classLabel(APP, "org.other.v1.classes.tumorCell")).toBe("Tumor cell");
    expect(classLabel(APP, "x.y", new Map([["x.y", "From server"]]))).toBe("From server");
});

// ── values ──────────────────────────────────────────────────────────────────

test("values are read strictly: a number is finite, an integer is whole, a bool is a bool", () => {
    const c = ctx();
    expect(readValue({ type: "float" }, " 0.5 ", c)).toBe(0.5);
    expect(readValue({ type: "integer" }, "3", c)).toBe(3);
    expect(readValue({ type: "bool" }, "false", c)).toBe(false);
    for (const [type, value, code] of [
        ["float", "", "finiteNumber"], ["float", "abc", "finiteNumber"],
        ["integer", "1.5", "integer"], ["bool", "", "boolean"],
        ["string", "   ", "string"], ["string", "x".repeat(201), "tooLong"],
        ["collection", [], "emptyCollection"],
    ]) {
        try {
            readValue({ type, items: { type: "integer" } }, value, c);
            throw new Error(`${type} accepted ${JSON.stringify(value)}`);
        } catch (e) {
            expect(e).toBeInstanceOf(InputValueError);
            expect(e.code).toBe(code);
        }
    }
});

test("a pixel map must be of its type and on the slide it refers to", () => {
    const maps = [
        { id: "m1", type: "continuous_pixelmap", reference_id: "slide-1" },
        { id: "m2", type: "continuous_pixelmap", reference_id: "slide-2" },
        { id: "m3", type: "nominal_pixelmap", reference_id: "slide-1" },
    ];
    const c = ctx({ choices: { slides: [{ id: "slide-1" }], pixelmaps: maps } });
    const node = formInputs(APP, "standalone").find(i => i.key === "heatmap").node;
    expect(node.reference).toBe("slide");
    expect(readValue(node, "m1", c)).toBe("m1");
    expect(() => readValue(node, "m2", c)).toThrow();
    expect(() => readValue(node, "m3", c)).toThrow();
});

test("a single pixel-map candidate is filled in, and a stale choice cleared", () => {
    const inputs = formInputs(APP, "standalone");
    const one = ctx({ choices: { slides: [], pixelmaps: [{ id: "m1", type: "continuous_pixelmap", reference_id: "slide-1" }] } });
    expect(emptyValues(inputs, one).heatmap).toBe("m1");

    // Another slide opened: the map belongs to the old one.
    const moved = { ...one, resolve: (key) => (key === "slide" ? "slide-2" : undefined) };
    expect(withOnlyCandidates(inputs, { heatmap: "m1" }, moved).heatmap).toBe("");
});

test("a region class with exactly one option is filled in; problems name every missing slot", () => {
    const inputs = formInputs(APP, "standalone");
    const regions = resolveModeInputs(APP, "standalone").filter(i => i.source === "roi");
    const values = emptyValues(inputs, ctx(), regions);
    expect(values["roi#class"]).toBe("org.example.app.v1.classes.tumor.grade1");
    expect([...problems(inputs, values, ctx(), regions).keys()].sort())
        .toEqual(["heatmap", "label", "threshold", "weights"]);
    expect(needsForm(inputs, APP, regions)).toBe(true);
    expect(needsForm([], APP, [])).toBe(false);
});

// ── writing a job ───────────────────────────────────────────────────────────

function runnerWith({ ead = APP, fail } = {}) {
    const calls = { jobs: [], inputs: [], primitives: [], classes: [], collections: [], items: [], runs: [], deletes: [] };
    let n = 0;
    const client = {
        scopeId: "scope-1",
        async createJob(mode, containerized) { calls.jobs.push({ mode, containerized }); return { id: "job-1", status: "ASSEMBLY", inputs: {} }; },
        async setJobInput(jobId, key, id) {
            if (fail === key) throw new Error(`refused ${key}`);
            calls.inputs.push({ key, id });
        },
        async postPrimitive(body) { calls.primitives.push(body); return { id: `prim-${++n}` }; },
        async postClasses(items) { calls.classes.push(...items); return items.map(() => ({ id: `cls-${++n}`, value: "x" })); },
        async queryClasses() { return []; },
        async postCollection(body) { calls.collections.push(body); return { id: `coll-${++n}` }; },
        async postCollectionItems(id, items) { calls.items.push({ id, items }); },
        async runJob(id) { calls.runs.push(id); return { id, status: "SCHEDULED" }; },
        async deleteJob(id) { calls.deletes.push(id); },
        async listJobs() { return []; },
    };
    const runner = new JobRunner({
        getClient: () => client, getEad: () => ead, getSlideId: () => "slide-1",
        getMode: () => "standalone", getSourceJob: () => undefined,
        pollMs: () => 1e9, onJobsChanged: () => {},
    });
    return { runner, calls };
}

const VALUES = {
    "roi#class": "org.example.app.v1.classes.tumor.grade1",
    threshold: 0.5, label: "org.example.app.v1.classes.stroma", heatmap: "m1", weights: [1, 2],
};

test("form values are written in dependency order, referring to the region by its id", async () => {
    const { runner, calls } = runnerWith();
    await runner.runStandalone({ roiIds: ["roi-1"], roiType: "rectangle", values: VALUES });

    expect(calls.inputs.map(i => i.key)).toEqual(["slide", "roi", "threshold", "label", "heatmap", "weights"]);
    expect(calls.primitives[0]).toMatchObject({
        name: "threshold", type: "float", value: 0.5, reference_id: "roi-1", reference_type: "annotation",
    });
    // The region got the class its input demands, then the class input itself.
    expect(calls.classes[0]).toMatchObject({ value: VALUES["roi#class"], reference_id: "roi-1" });
    expect(calls.classes[1]).toMatchObject({ value: VALUES.label, reference_id: "roi-1" });
    // A pixel map is an existing record: its id is passed through.
    expect(calls.inputs.find(i => i.key === "heatmap").id).toBe("m1");
    // A list: its items stored, then put in a collection.
    expect(calls.collections[0]).toMatchObject({ item_type: "integer" });
    expect(calls.items[0].items).toHaveLength(2);
    expect(calls.runs).toEqual(["job-1"]);
});

test("a failed write removes the job instead of leaving it half-wired", async () => {
    const { runner, calls } = runnerWith({ fail: "label" });
    await expect(runner.runStandalone({ roiIds: ["roi-1"], roiType: "rectangle", values: VALUES }))
        .rejects.toThrow("refused label");
    expect(calls.deletes).toEqual(["job-1"]);
    expect(calls.runs).toEqual([]);
});

test("an app without a region runs from the form alone", async () => {
    const noRegion = {
        io: { slide: { type: "wsi" }, n: { type: "integer" } },
        modes: { standalone: { inputs: ["slide", "n"], outputs: [] } },
    };
    const { runner, calls } = runnerWith({ ead: noRegion });
    await runner.runStandalone({ roiIds: [], roiType: "rectangle", values: { n: 7 } });
    expect(calls.inputs.map(i => i.key)).toEqual(["slide", "n"]);
    expect(calls.primitives[0]).toMatchObject({ name: "n", value: 7 });
});

test("a missing region is refused before any job exists", async () => {
    const { runner, calls } = runnerWith();
    await expect(runner.runStandalone({ roiIds: [], roiType: "rectangle", values: VALUES })).rejects.toThrow();
    expect(calls.jobs).toEqual([]);
});

test("validateValues throws the first problem, before anything is written", () => {
    const inputs = formInputs(APP, "standalone");
    expect(() => validateValues(inputs, { threshold: "x" }, ctx())).toThrow(InputValueError);
});
