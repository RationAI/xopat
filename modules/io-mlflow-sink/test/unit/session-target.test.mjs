/**
 * Session-chosen MLflow destination (`params.mlflowTarget` + trusted
 * `sessionTarget`). The target is untrusted session input, so what is pinned here
 * is mostly where it must NOT reach: no allowlist = no redirect, names outside a
 * plain charset are dropped, the resolved name is what the allowlist judges, and
 * a run the session fixes never makes records overwrite each other.
 */
import { test, expect } from "@xopat/test-harness";
import * as MlflowUtils from "../../../mlflow/utils.mjs";
import { makeMlflowSink, normalizeTarget, OPT_IN_TARGET_PLACEHOLDER_NAMES, targetPlaceholdersFor } from "../../mlflow-sink-factory.ts";
import { BUILT_IN_TEMPLATES } from "../../templates.ts";

// Replaced, not mutated, and handed back afterwards: `globalThis` outlives this
// file in a reused worker, and a `$.t` left behind changes what later files assert on.
const inherited$ = globalThis.$;
globalThis.$ = { ...inherited$, t: (key) => key };
test.afterAll(() => { globalThis.$ = inherited$; });

/** Fake MLflow client: records what the sink asked for. */
function installFakeMlflow() {
    const calls = { runs: [], batches: [], uploads: [] };
    globalThis.MlFlow = {
        Utils: MlflowUtils,
        MlFlowClient: class {
            experiments = { ensure: async (name) => `exp:${name}` };
            runs = {
                getOrCreateRunByTag: async (args) => {
                    calls.runs.push(args);
                    return `run:${args.experiment_id}:${args.identifierTag.value}`;
                },
                logBatch: async (runId, payload) => { calls.batches.push({ runId, ...payload }); },
            };
            artifacts = {
                uploadBytes: async (runId, path) => { calls.uploads.push({ runId, path }); },
            };
        },
    };
    return calls;
}

const ctxFor = (extra = {}) => ({
    ownerId: "annotations",
    ownerUid: "module.annotations",
    xoType: "module",
    direction: "export",
    capabilityId: "crud:score",
    viewerId: "v1",
    backgroundId: "slideA",
    ...extra,
});

function sinkWith(config, target, rejected = false) {
    return makeMlflowSink({
        getOptions: () => ({ proxy: "mlflow", template: "slide-scoring", experimentTemplate: "xopat-{ownerId}",
            runTemplate: "xopat-{viewerId}", identifierTag: "data_id", ...config }),
        getMapper: (name) => BUILT_IN_TEMPLATES[name],
        getTarget: () => target,
        isTargetRejected: () => rejected,
    });
}

const score = (slideId, value = 1) => ({ slideId, scoreKey: "grade", value });

test("without experimentAllow a session target is ignored, and \"required\" refuses @unit", async () => {
    const calls = installFakeMlflow();
    const target = { experiment: "attacker-exp" };

    const allowed = sinkWith({ sessionTarget: "allowed" }, target);
    expect((await allowed.create(ctxFor(), score("s1"))).ok).toBe(true);
    expect(calls.runs[0].experiment_id).toBe("exp:xopat-annotations"); // template, not the session

    const required = sinkWith({ sessionTarget: "required" }, target);
    const decision = required.accepts(ctxFor());
    expect(decision.accept).toBe(false);
    const result = await required.create(ctxFor(), score("s1"));
    expect(result.code).toBe("W_MLFLOW_TARGET_UNBOUNDED");
});

test("\"required\" with no target refuses; unset sessionTarget ignores a target @unit", async () => {
    const calls = installFakeMlflow();
    const required = sinkWith({ sessionTarget: "required", experimentAllow: ["xopat-*"] }, undefined);
    expect(required.accepts(ctxFor()).accept).toBe(false);
    expect((await required.create(ctxFor(), score("s1"))).code).toBe("W_MLFLOW_NO_TARGET");

    const off = sinkWith({ experimentAllow: ["xopat-*"] }, { experiment: "xopat-chosen" });
    await off.create(ctxFor(), score("s1"));
    expect(calls.runs[0].experiment_id).toBe("exp:xopat-annotations");
});

test("\"allowed\": an invalid session target refuses, an absent one falls back to the template @unit", async () => {
    const calls = installFakeMlflow();
    const rejected = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"] }, undefined, true);
    expect((await rejected.create(ctxFor(), score("s1"))).code).toBe("W_MLFLOW_NO_TARGET");
    expect(calls.runs.length).toBe(0);

    const absent = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"] }, undefined);
    expect((await absent.create(ctxFor(), score("s1"))).ok).toBe(true);
    expect(calls.runs[0].experiment_id).toBe("exp:xopat-annotations");
});

test("placeholders resolve per dispatch: one run per slide @unit", async () => {
    const calls = installFakeMlflow();
    const sink = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"] },
        { experiment: "xopat-cohort", run: "review-{backgroundId}" });
    await sink.create(ctxFor({ backgroundId: "slideA" }), score("slideA"));
    await sink.create(ctxFor({ backgroundId: "slideB" }), score("slideB"));
    expect(calls.runs.map(r => r.identifierTag)).toEqual([
        { key: "mlflow.runName", value: "review-slideA" },
        { key: "mlflow.runName", value: "review-slideB" },
    ]);
    expect(calls.runs.every(r => r.experiment_id === "exp:xopat-cohort")).toBe(true);
});

test("placeholder values are sanitized and the RESOLVED name meets the allowlists @unit", async () => {
    const calls = installFakeMlflow();
    const sink = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"], runAllow: ["review-*"] },
        { experiment: "xopat-cohort", run: "review-{backgroundId}" });
    // A hostile background id cannot smuggle quotes/slashes into the run name.
    await sink.create(ctxFor({ backgroundId: "a\" AND tags.x = \"/../b" }), score("s"));
    expect(calls.runs[0].identifierTag.value).toMatch(/^review-[A-Za-z0-9._-]+$/);

    const outside = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"] },
        { experiment: "{ownerId}-private" });
    expect((await outside.create(ctxFor(), score("s"))).code).toBe("W_MLFLOW_EXPERIMENT_DENIED");

    const badRun = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"], runAllow: ["review-*"] },
        { experiment: "xopat-cohort", run: "other-{backgroundId}" });
    expect((await badRun.create(ctxFor(), score("s"))).code).toBe("W_MLFLOW_RUN_DENIED");
});

test("normalizeTarget rejects rather than coerces untrusted names @unit", () => {
    expect(normalizeTarget({ experiment: "xopat-A", run: "review-{backgroundId}" }))
        .toEqual({ experiment: "xopat-A", run: "review-{backgroundId}" });
    expect(normalizeTarget('{"experiment":"xopat-A"}')).toEqual({ experiment: "xopat-A" });
    for (const bad of [
        { experiment: 'x"y' }, { experiment: "x\\" }, { experiment: "x`y" },
        { experiment: "x".repeat(251) }, { experiment: 42 }, { experiment: "" },
        { experiment: "ok", run: 'r" AND 1' }, { experiment: "ok", run: 5 },
        [], null, "not json", { run: "r" },
    ]) {
        expect(normalizeTarget(bad), JSON.stringify(bad)).toBeUndefined();
    }
    // Control characters are stripped, not kept.
    expect(normalizeTarget({ experiment: "xo\u0000pat" })).toEqual({ experiment: "xopat" });
});

test("a session-fixed run keeps built-in records apart @unit", () => {
    const ctx = ctxFor();
    const shared = { experimentTemplate: "e", runTemplate: "r", identifierTag: "data_id", sharedRun: true };
    const plain = { ...shared, sharedRun: false };

    const scoring = BUILT_IN_TEMPLATES["slide-scoring"];
    expect(scoring(ctx, score("slideA"), plain).metrics[0].key).toBe("grade");
    expect(scoring(ctx, score("slideA"), shared).metrics[0].key).toBe("slideA.grade");
    expect(scoring(ctx, score("slideA"), shared).tags[0].key).toBe("slideA.grade.label");

    const perViewer = BUILT_IN_TEMPLATES["run-per-viewer"];
    expect(perViewer(ctx, score("slideA"), plain).metrics[0].key).toBe("grade.slideA");
    expect(perViewer(ctx, score("slideA"), shared).metrics[0].key).toBe("v1.grade.slideA");

    const perSession = BUILT_IN_TEMPLATES["run-per-session"];
    expect(perSession(ctx, score("slideA"), plain).params[0].key).toBe("slideA.grade");
    expect(perSession(ctx, score("slideA"), shared).params[0].key).toBe("annotations.slideA.grade");

    const bundle = BUILT_IN_TEMPLATES["bundle-artifact"];
    const bctx = ctxFor({ key: "annotations", capabilityId: "bundle-export" });
    expect(bundle(bctx, { a: 1 }, plain).artifacts[0].path).toBe("xopat/annotations.json");
    expect(bundle(bctx, { a: 1 }, shared).artifacts[0].path).toBe("xopat/v1/annotations.json");
});

test("sink tells the mapper the run is shared only when the session fixed one @unit", async () => {
    const seen = [];
    installFakeMlflow();
    const sink = (target) => makeMlflowSink({
        getOptions: () => ({ proxy: "mlflow", template: "spy", sessionTarget: "allowed", experimentAllow: ["xopat-*"] }),
        getMapper: () => (ctx, item, o) => {
            seen.push(o.sharedRun);
            return { experiment: "xopat-x", run: { identifierTag: { key: "data_id", value: "1" } } };
        },
        getTarget: () => target,
    });
    await sink({ experiment: "xopat-a" }).create(ctxFor(), {});
    await sink({ experiment: "xopat-a", run: "r" }).create(ctxFor(), {});
    expect(seen).toEqual([false, true]);
});

test("an artifact target moves the one file a template writes, bounded by the prefix @unit", async () => {
    const calls = installFakeMlflow();
    const sink = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"], template: "bundle-artifact",
        artifacts: { type: "mlflow-artifacts" } },
        { experiment: "xopat-cohort", run: "review", artifact: "annotations/{slideHash}.json" });
    globalThis.IO_PIPELINE = { formatPath: (tmpl, ctx, o) => tmpl.replace("{slideHash}", "0123456789abcdef").replace(/\{(\w+)\}/g, (_, k) => String(ctx[k] ?? "") || (o?.empty ?? "")) };
    try {
        expect((await sink.writeBundle(ctxFor(), { objects: [] })).ok).toBe(true);
        expect(calls.uploads.map(u => u.path)).toEqual(["annotations/0123456789abcdef.json"]);

        const fenced = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"], template: "bundle-artifact",
            artifacts: { type: "mlflow-artifacts" }, artifactPathPrefix: "xopat" },
            { experiment: "xopat-cohort", artifact: "elsewhere/x.json" });
        expect((await fenced.writeBundle(ctxFor(), {})).code).toBe("W_MLFLOW_ARTIFACT_DENIED");
    } finally {
        delete globalThis.IO_PIPELINE;
    }
});

test("an artifact target is ignored by templates that write no file @unit", async () => {
    const calls = installFakeMlflow();
    const sink = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"] },
        { experiment: "xopat-cohort", artifact: "annotations/x.json" });
    expect((await sink.create(ctxFor(), score("s1"))).ok).toBe(true);
    expect(calls.uploads).toEqual([]);
    expect(calls.runs[0].experiment_id).toBe("exp:xopat-cohort");
});

test("normalizeTarget validates artifact like a name @unit", () => {
    expect(normalizeTarget({ experiment: "e", artifact: "a/{slideHash}.json" }))
        .toEqual({ experiment: "e", artifact: "a/{slideHash}.json" });
    expect(normalizeTarget({ experiment: "e", artifact: "a\"b.json" })).toBeUndefined();
});

test("normalizeTarget rejects {slideName} and unknown or malformed placeholders @unit", () => {
    expect(normalizeTarget({ experiment: "xopat-A", run: "review-{slideHash}" }))
        .toEqual({ experiment: "xopat-A", run: "review-{slideHash}" });
    for (const bad of [
        // The raw file name may carry a case number: never from a session or script.
        { experiment: "xopat-A", run: "review-{slideName}" },
        { experiment: "xopat-{slideName}" },
        { experiment: "xopat-A", artifact: "a/{slideName}.json" },
        // Typos must not collapse to "review-" and merge every slide into one run.
        { experiment: "xopat-A", run: "review-{slidehash}" },
        { experiment: "xopat-A", run: "review-{typo}" },
        // Empty on bundle dispatches.
        { experiment: "xopat-A", run: "review-{itemId}" },
        { experiment: "xopat-A", run: "review-{resourceName}" },
        // Stray braces.
        { experiment: "xopat-A", run: "review-{" },
        { experiment: "xopat-A", run: "review-}" },
        { experiment: "xopat-A", run: "review-{}" },
    ]) {
        expect(normalizeTarget(bad)).toBeUndefined();
    }
});

test("allowUnsafeTargetPlaceholders opts a deployment into {slideName}, nothing else @unit @security", async () => {
    // Opt-in admits it; the default still rejects; unknown entries are ignored.
    expect(normalizeTarget({ experiment: "xopat-A", run: "review-{slideName}" }, ["slideName"]))
        .toEqual({ experiment: "xopat-A", run: "review-{slideName}" });
    expect(normalizeTarget({ experiment: "xopat-A", run: "review-{slideName}" })).toBeUndefined();
    expect(normalizeTarget({ experiment: "xopat-A", run: "review-{typo}" }, ["typo"])).toBeUndefined();

    const calls = installFakeMlflow();
    globalThis.IO_PIPELINE = { formatPath: (tmpl, ctx, o) =>
        tmpl.replace(/\{(\w+)\}/g, (_, k) => (k === "slideName" ? "case-42.svs" : String(ctx[k] ?? "")) || (o?.empty ?? "")) };
    try {
        const target = { experiment: "xopat-cohort", run: "review-{slideName}" };
        const base = { sessionTarget: "allowed", experimentAllow: ["xopat-*"] };
        const optIn = sinkWith({ ...base, allowUnsafeTargetPlaceholders: ["slideName"] }, target);
        expect((await optIn.create(ctxFor(), score("s1"))).ok).toBe(true);
        expect(calls.runs[0].identifierTag.value).toBe("review-case-42.svs");

        // A dispatch whose config lacks the opt-in refuses the same target.
        const plain = sinkWith(base, target);
        expect((await plain.create(ctxFor(), score("s1"))).code).toBe("W_MLFLOW_NO_TARGET");
        expect(calls.runs.length).toBe(1);
    } finally {
        delete globalThis.IO_PIPELINE;
    }
});

test("a target placeholder that resolves to nothing refuses instead of merging runs @unit", async () => {
    const calls = installFakeMlflow();
    // Sentinel-honouring formatPath, as the core one is.
    globalThis.IO_PIPELINE = { formatPath: (tmpl, ctx, o) =>
        tmpl.replace(/\{(\w+)\}/g, (_, k) => String(ctx[k] ?? "") || (o?.empty ?? "")) };
    try {
        // `key` is an allowed token but empty in this context.
        const sink = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"] },
            { experiment: "xopat-cohort", run: "review-{key}" });
        const result = await sink.create(ctxFor({ key: "" }), score("s1"));
        expect(result.ok).toBe(false);
        expect(result.code).toBe("W_MLFLOW_NO_TARGET");
        expect(calls.runs).toEqual([]);

        // A target that bypassed normalizeTarget (e.g. set by an older build) still refuses.
        const typo = sinkWith({ sessionTarget: "allowed", experimentAllow: ["xopat-*"] },
            { experiment: "xopat-cohort", run: "review-{typo}" });
        expect((await typo.create(ctxFor(), score("s1"))).code).toBe("W_MLFLOW_NO_TARGET");
        expect(calls.runs).toEqual([]);
    } finally {
        delete globalThis.IO_PIPELINE;
    }
});

test("the sink's own `formats` config is reported as its format pin @unit", async () => {
    const { pinnedFormatFrom } = await import("../../../../src/classes/io/io-pipeline.ts");
    globalThis.IO_PIPELINE = { pinnedFormatFrom };
    try {
        const pinned = sinkWith({ formats: { annotations: { id: "geo-json", options: { precision: 2 } }, "*": "native" } });
        expect(pinned.preferredFormat("annotations", ctxFor())).toEqual({ id: "geo-json", options: { precision: 2 } });
        expect(pinned.preferredFormat("scores", ctxFor())).toBe("native");
        expect(sinkWith({}).preferredFormat("annotations", ctxFor())).toBeUndefined();
    } finally {
        delete globalThis.IO_PIPELINE;
    }
    // An older core without the helper: no pin, never a throw.
    expect(sinkWith({ formats: { annotations: "geo-json" } }).preferredFormat("annotations", ctxFor())).toBeUndefined();
});

// `strictSessionTarget` is opt-in: the default leaves run and artifact free inside
// an allowed experiment (deliberate), strict closes the three remaining routes.
test("strictSessionTarget refuses a run or artifact the operator never bounded @unit @security", async () => {
    const calls = installFakeMlflow();
    const base = { sessionTarget: "allowed", experimentAllow: ["xopat-*"] };
    const target = { experiment: "xopat-cohort", run: "someone-elses-run" };

    // Default: unchanged behaviour.
    expect((await sinkWith(base, target).create(ctxFor(), score("s"))).ok).toBe(true);
    expect(calls.runs[0].identifierTag.value).toBe("someone-elses-run");

    const strict = { ...base, strictSessionTarget: true };
    expect((await sinkWith(strict, target).create(ctxFor(), score("s"))).code).toBe("W_MLFLOW_TARGET_UNBOUNDED");
    expect((await sinkWith({ ...strict, runAllow: ["review-*"] }, target).create(ctxFor(), score("s"))).code)
        .toBe("W_MLFLOW_RUN_DENIED");
    expect((await sinkWith({ ...strict, runAllow: ["someone-*"] }, target).create(ctxFor(), score("s"))).ok).toBe(true);

    const artifact = { experiment: "xopat-cohort", artifact: "anywhere/file.json" };
    expect((await sinkWith(strict, artifact).create(ctxFor(), score("s"))).code).toBe("W_MLFLOW_TARGET_UNBOUNDED");
    // An experiment-only target needs no further allowlist.
    expect((await sinkWith(strict, { experiment: "xopat-cohort" }).create(ctxFor(), score("s"))).ok).toBe(true);
});

test("strictSessionTarget refuses slide tokens on a dispatch without a slide @unit @security", async () => {
    const calls = installFakeMlflow();
    const base = { sessionTarget: "allowed", experimentAllow: ["xopat-*"], runAllow: ["review-*"] };
    const target = { experiment: "xopat-cohort", run: "review-{backgroundId}" };
    const noSlide = ctxFor({ backgroundId: undefined });

    // Default: the token falls back to the shared constant.
    expect((await sinkWith(base, target).create(noSlide, score("s"))).ok).toBe(true);
    expect(calls.runs[0].identifierTag.value).toBe("review-_any");

    const strict = sinkWith({ ...base, strictSessionTarget: true }, target);
    expect((await strict.create(noSlide, score("s"))).code).toBe("W_MLFLOW_NO_TARGET");
    expect((await strict.create(ctxFor(), score("s"))).ok).toBe(true);
});

test("artifactPathPrefix matches whole path segments @unit @security", async () => {
    installFakeMlflow();
    const config = { sessionTarget: "allowed", experimentAllow: ["xopat-*"], template: "bundle-artifact",
        artifacts: { type: "mlflow-artifacts" } };
    const bundleCtx = ctxFor({ capabilityId: "bundle-export" });
    const write = (prefix, artifact) => sinkWith({ ...config, artifactPathPrefix: prefix },
        { experiment: "xopat-cohort", artifact }).writeBundle(bundleCtx, { a: 1 });

    expect((await write("xopat", "xopat-other/file.json")).code).toBe("W_MLFLOW_ARTIFACT_DENIED");
    expect((await write("xopat", "xopatfile.json")).code).toBe("W_MLFLOW_ARTIFACT_DENIED");
    expect((await write("xopat", "elsewhere/file.json")).code).toBe("W_MLFLOW_ARTIFACT_DENIED");
    expect((await write("xopat", "xopat/file.json")).ok).toBe(true);
    expect((await write("xopat", "xopat/deep/file.json")).ok).toBe(true);
    expect((await write("xopat/", "xopat/file.json")).ok).toBe(true);
    expect((await write("xopat/annotations", "xopat/annotations/file.json")).ok).toBe(true);
    expect((await write("xopat/annotations", "xopat/annotations-b/file.json")).code).toBe("W_MLFLOW_ARTIFACT_DENIED");
});

// A deployment's own mapper is the common setup: it must behave identically whether or
// not the new key exists, and strict mode must leave it alone when no session target is set.
test("a custom mapper is untouched by strictSessionTarget @unit", async () => {
    const custom = () => ({
        experiment: "lab-results",
        run: { name: "nightly", identifierTag: { key: "data_id", value: "nightly" } },
        metrics: [{ key: "grade", value: 2 }],
        artifacts: [{ path: "xopat/scores/out.json", bytes: "{}" }],
    });
    const sinkFor = (extra) => makeMlflowSink({
        getOptions: () => ({ proxy: "mlflow", template: "custom", artifacts: { type: "mlflow-artifacts" },
            artifactPathPrefix: "xopat", ...extra }),
        getMapper: (name) => (name === "custom" ? custom : BUILT_IN_TEMPLATES[name]),
        getTarget: () => undefined,
        isTargetRejected: () => false,
    });

    for (const extra of [{}, { strictSessionTarget: false }, { sessionTarget: "allowed", experimentAllow: ["lab-*"] }]) {
        const calls = installFakeMlflow();
        expect((await sinkFor(extra).create(ctxFor({ backgroundId: undefined }), score("s"))).ok,
            JSON.stringify(extra)).toBe(true);
        expect(calls.runs[0].experiment_id).toBe("exp:lab-results");
        expect(calls.runs[0].identifierTag).toEqual({ key: "data_id", value: "nightly" });
    }
});

test("a target is set by syntax; a binding-only opt-in decides at dispatch @unit @security", async () => {
    // Set-time validation accepts every opt-in token (syntax only) …
    const target = normalizeTarget({ experiment: "xopat-cohort", run: "review-{slideName}" },
        OPT_IN_TARGET_PLACEHOLDER_NAMES);
    expect(target).toEqual({ experiment: "xopat-cohort", run: "review-{slideName}" });
    // … but never {direction}: it differs between write and read, breaking round trips.
    expect(OPT_IN_TARGET_PLACEHOLDER_NAMES).not.toContain("direction");
    expect(normalizeTarget({ experiment: "e", artifact: "a/{direction}.json" }, OPT_IN_TARGET_PLACEHOLDER_NAMES))
        .toBeUndefined();
    // A non-array opt-in is ignored, not half-applied.
    expect(targetPlaceholdersFor("slideName").has("slideName")).toBe(false);

    const calls = installFakeMlflow();
    globalThis.IO_PIPELINE = { formatPath: (tmpl, ctx, o) =>
        tmpl.replace(/\{(\w+)\}/g, (_, k) => (k === "slideName" ? "case-42.svs" : String(ctx[k] ?? "")) || (o?.empty ?? "")) };
    try {
        const base = { sessionTarget: "allowed", experimentAllow: ["xopat-*"] };
        // The binding that opted in writes; one that set `[]` (or never opted in) refuses.
        const bindingOptIn = makeMlflowSink({
            getOptions: (ctx) => ({ proxy: "mlflow", template: "slide-scoring", identifierTag: "data_id", ...base,
                ...(ctx?.capabilityId === "crud:score" ? { allowUnsafeTargetPlaceholders: ["slideName"] }
                    : { allowUnsafeTargetPlaceholders: [] }) }),
            getMapper: (name) => BUILT_IN_TEMPLATES[name],
            getTarget: () => target,
            isTargetRejected: () => false,
        });
        expect((await bindingOptIn.create(ctxFor(), score("s1"))).ok).toBe(true);
        expect(calls.runs[0].identifierTag.value).toBe("review-case-42.svs");
        expect((await bindingOptIn.create(ctxFor({ capabilityId: "crud:other" }), score("s2"))).code)
            .toBe("W_MLFLOW_NO_TARGET");
        expect(calls.runs.length).toBe(1);
    } finally {
        delete globalThis.IO_PIPELINE;
    }
});
