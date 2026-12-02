/**
 * UI fixes carried over from the AigoPath fork of this plugin:
 *
 *  - output validation decides a run's badge, filter and "newest result",
 *  - "yesterday" survives a daylight-saving day,
 *  - the empty-output sentence depends on where the run is,
 *  - a pixel map's channel list keeps the selected channel and offers
 *    "all channels" for class maps, named by class, not by dotted id,
 *  - the input form marks missing values only after Run, fills a single map
 *    candidate, and a region drawn for it fills its slot instead of running.
 */
import { test, expect, installVan } from "@xopat/test-harness";

const dom = await installVan();
test.afterAll(() => dom.restore());
globalThis.$ = globalThis.$ ?? { t: (key) => String(key).split(".").pop() };
globalThis.Dialogs = globalThis.Dialogs ?? { show() {}, MSG_WARN: 1 };

const { dayGroupOf, displayStatus, latestCompletedJob, selectJobs, statusGroup } =
    await import("../../sections/job-status.mjs");
const { outputChips } = await import("../../sections/results.mjs");
const { pixelmapChannelOptions } = await import("../../sections/pixelmaps.mjs");
const { AppInputs } = await import("../../app-inputs.mjs");

const t = (key) => key;
const textOf = (node) => {
    if (!node) return "";
    if (node.nodeType === 3) return node.textContent;
    return [...(node.childNodes ?? node.children ?? [])].map(textOf).join("");
};

// ── status ──────────────────────────────────────────────────────────────────

test("output validation decides the badge, the filter and the default result", () => {
    const validating = { id: "a", status: "COMPLETED", output_validation_status: "RUNNING", ended_at: 2 };
    const rejected = { id: "b", status: "COMPLETED", output_validation_status: "FAILED", ended_at: 3 };
    const good = { id: "c", status: "COMPLETED", output_validation_status: "COMPLETED", ended_at: 1 };

    expect(displayStatus(validating)).toBe("RUNNING");
    expect(displayStatus(rejected)).toBe("ERROR");
    expect(statusGroup(rejected)).toBe("failed");
    expect(selectJobs([validating, rejected, good], { filter: "completed" }).map(j => j.id)).toEqual(["c"]);
    // Newer runs whose results are not usable never replace the one being read.
    expect(latestCompletedJob([validating, rejected, good]).id).toBe("c");
});

test("yesterday's first hour stays 'yesterday' across a daylight-saving change", () => {
    // The day after the EU spring-forward is 24 h, but the day of it is 23 h.
    const now = new Date(2026, 2, 30, 12, 0, 0).getTime();          // 30 March, noon
    const yesterdayEarly = new Date(2026, 2, 29, 0, 30, 0).getTime(); // 29 March, 00:30
    expect(dayGroupOf(yesterdayEarly / 1000, now)).toBe("yesterday");
    expect(dayGroupOf(new Date(2026, 2, 28, 23, 59).getTime() / 1000, now)).toBe("earlier");
});

// ── output chips ────────────────────────────────────────────────────────────

const plugin = { t, workbench: { getClassLabel: (v) => `label:${v}` } };

test("an empty output says what fits the run's state", () => {
    const outputs = { outputs: [], primitives: [], pixelmaps: [], lockedInputs: [] };
    const say = (group) => textOf(outputChips(plugin, outputs, { declaredCount: 2, annotationCount: 0, group }));
    expect(say("running")).toContain("results.outputs.running");
    expect(say("completed")).toContain("results.outputs.unresolved");
    // A failed run owes nothing; blaming the workbench for its outputs is wrong.
    expect(say("failed")).toContain("results.outputs.none");
});

// ── pixel map channels ──────────────────────────────────────────────────────

test("channel options keep the selection, name classes, and offer all channels for class maps", () => {
    const map = {
        type: "nominal_pixelmap", channel_count: 2,
        channel_class_mapping: [{ number_value: 1, class_value: "org.x.classes.tumor" }],
    };
    const options = pixelmapChannelOptions(plugin, map, { getChannel: () => 1 });
    const valueOf = (o) => o.value ?? o.getAttribute?.("value");
    expect(options.map(valueOf)).toEqual(["-1", "0", "1"]);
    // The stub DOM reflects `selected` as an attribute; a browser as a property.
    const selected = (o) => o.selected === true || o.getAttribute?.("selected") === "true";
    expect(options.filter(selected).map(o => o.value ?? o.getAttribute("value"))).toEqual(["1"]);
    expect(textOf(options[2])).toBe("label:org.x.classes.tumor");

    const scalar = pixelmapChannelOptions(plugin, { type: "continuous_pixelmap", channel_count: 2 }, { getChannel: () => 0 });
    expect(scalar.map(valueOf)).toEqual(["0", "1"]);
});

// ── the input form's controller ─────────────────────────────────────────────

function inputsWith({ problems = new Map(), plan } = {}) {
    const opened = [];
    const workbench = {
        getInputPlan: () => plan ?? {
            inputs: [{ key: "threshold", source: "parameter", type: "float" }, { key: "extra", source: "region", type: "circle" }],
            regionInputs: [], needsForm: true, hasRegionInput: true,
        },
        inputProblems: () => problems,
        emptyInputValues: () => ({ threshold: "", extra: "" }),
        refreshInputValues: (values) => values,
        getInputChoices: async () => ({ slides: [], pixelmaps: [] }),
        activateRoiTool: () => new Promise(() => {}),
    };
    const owner = { t, workbench, openPanel: () => opened.push(true) };
    return { inputs: new AppInputs(owner), opened };
}

test("missing inputs are marked only after Run, and the panel opens to show them", () => {
    const { inputs, opened } = inputsWith({ problems: new Map([["threshold", { code: "finiteNumber" }]]) });
    inputs.reset();
    expect(inputs.state.showErrors.val).toBe(false);
    expect(inputs.valuesForRun()).toBeUndefined();
    expect(inputs.state.showErrors.val).toBe(true);
    expect(opened).toEqual([true]);
});

test("ready values go to the run; an app without a form runs with none", () => {
    const { inputs } = inputsWith();
    inputs.reset();
    inputs.set(["threshold"], "0.5");
    expect(inputs.valuesForRun()).toMatchObject({ threshold: "0.5" });

    const plain = inputsWith({ plan: { inputs: [], regionInputs: [], needsForm: false, hasRegionInput: true } });
    expect(plain.inputs.valuesForRun()).toEqual({});
});

test("a region drawn for a form field fills that field instead of running", () => {
    const { inputs } = inputsWith();
    inputs.reset();
    inputs.drawRegion({ key: "extra", type: "circle" });
    expect(inputs.state.drawingFor.val).toBe("extra");

    expect(inputs.claimDrawn("17")).toBe(true);
    expect(inputs.isSaving("extra")).toBe(true);
    // Not the form's: a second region is left to the ordinary flows.
    expect(inputs.claimDrawn("18")).toBe(false);

    expect(inputs.onLinked("17", "roi-server-id")).toBe(true);
    expect(inputs.get(["extra"])).toBe("roi-server-id");
});

test("another slide drops regions and maps, keeps typed parameters", () => {
    const { inputs } = inputsWith();
    inputs.reset();
    inputs.set(["threshold"], "0.5");
    inputs.set(["extra"], "roi-1");
    inputs.onSlideChanged();
    expect(inputs.get(["threshold"])).toBe("0.5");
    expect(inputs.get(["extra"])).toBe("");
});

test("list values are set immutably by path", () => {
    const { inputs } = inputsWith();
    inputs.reset();
    inputs.set(["weights"], []);
    inputs.set(["weights", 0], "1");
    inputs.set(["weights", 1], "2");
    expect(inputs.get(["weights"])).toEqual(["1", "2"]);
    expect(inputs.peek(["weights", 1])).toBe("2");
});
