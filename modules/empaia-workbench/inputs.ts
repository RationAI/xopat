/// <reference path="../../src/types/globals.d.ts" />

/**
 * What a mode needs, and where each of it comes from.
 *
 * The reader used to ask the io block two hardcoded questions — "which key is the
 * wsi?" and "which keys are ROI shapes?" — and throw away everything else,
 * including the collection depth of the answers. That is how an app declaring
 * `"my_wsis": {"type":"collection","items":{"type":"wsi"}}` had a bare slide id
 * PUT into a collection-typed input and produced a job that could only fail
 * server-side, with no warning anywhere in the UI.
 *
 * So describe the whole input list instead, once, and let every other decision —
 * can this mode run, what does the drawing tool produce, what does a job need
 * wiring to — read off that description.
 *
 * Pure functions, no DOM, no client: directly testable against the tutorial EADs
 * in `test/fixtures/ead/`, the way `visibility.ts` and `outputs.ts` are.
 */

import {
    eadClasses, getInputs, getModes, getOutputs, GLOBAL_ROI_CLASS, isAuthoredMode, leafTypeOf,
    EAD_ANNOTATION_TYPES, type EadAnnotationType, type EadClass, type EadDocument, type EadMode,
} from "./ead";
import { FAILED_JOB_STATUSES, type JobStatus } from "./types";

/** Where the value for an input comes from. */
export type InputSource =
    /** The open slide. */
    | "wsi"
    /** The region the user selected/drew for the run — the primary region input. */
    | "roi"
    /** A collection of regions the user draws — the staged batch. */
    | "roi-collection"
    /** A further single region, drawn for this input in the input form. */
    | "region"
    /** Produced by another mode of this same app (postprocessing consumes preprocessing). */
    | "from-job"
    /** A value the user types: integer, float, bool or string. */
    | "parameter"
    /** A class the user picks from the app's class tree; attached to a region. */
    | "class"
    /** A pixel map already in the scope, picked by the user. */
    | "pixelmap"
    /** A list the user fills in the form: slides, parameters, classes or pixel maps. */
    | "collection"
    /**
     * Supplied by the platform, never by an app UI: FHIR questionnaires. The
     * medical data service binds one to a preprocessing job by selector; the
     * workbench scope API has no FHIR routes at all, so this viewer can neither
     * fill nor read it.
     */
    | "platform"
    /** Nothing here can supply it. */
    | "unsupported";

/** The element of a `collection` input, described the same way as an input. */
export interface InputNode {
    type: string;
    /** io key this value refers to (`reference: "io.<key>"`). */
    reference?: string;
    /** EAD class constraints (`classes: [...]`) — region inputs only. */
    classes?: string[];
    /** The element of a collection. */
    items?: InputNode;
}

export interface ModeInput {
    /** The io key, e.g. `"my_rectangles"`. */
    key: string;
    source: InputSource;
    /** The leaf type, after descending through any `collection` wrappers. */
    type: string;
    /** Collection nesting: 0 = the value itself, 1 = inside one collection. */
    depth: number;
    /** The declaration itself, for the form and the writer. */
    node?: InputNode;
    /** io key this input refers to (EAD `reference`). */
    reference?: string;
    /** EAD class constraints on a region input. */
    classes?: string[];
    /** EAD description, shown under the form control. */
    description?: string;
    /**
     * An OUTPUT the user authors (report, non-containerized postprocessing):
     * written upstream like a form input, then bound with `PUT …/outputs/{key}`.
     */
    output?: boolean;
    /** For `unsupported`, the i18n key naming why (namespace `empaia-workbench`). */
    reasonKey?: string;
    /** Interpolation for `reasonKey`. */
    reasonArgs?: Record<string, string>;
}

/** Value types the user can type in the form. */
export const PARAMETER_TYPES = ["integer", "float", "bool", "string"] as const;
/** Pixel map types a pixel-map input can name. */
export const PIXELMAP_TYPES = ["continuous_pixelmap", "discrete_pixelmap", "nominal_pixelmap"] as const;
/** Deepest collection nesting the form builds. */
export const MAX_COLLECTION_DEPTH = 8;

/** FHIR io types (EAD v3). Read and written only by the platform and the app container. */
export const FHIR_TYPES: ReadonlySet<string> = new Set(["fhir_questionnaire", "fhir_questionnaire_response"]);

const isParameterType = (t: string) => (PARAMETER_TYPES as readonly string[]).includes(t);
const isPixelmapType = (t: string) => (PIXELMAP_TYPES as readonly string[]).includes(t);
const isRegionType = (t: string) => (EAD_ANNOTATION_TYPES as readonly string[]).includes(t);

/** Inputs whose value the user supplies in the input form (not the slide or the region selection). */
export const FORM_SOURCES: ReadonlySet<InputSource> =
    new Set<InputSource>(["region", "parameter", "class", "pixelmap", "collection"]);

/** Every io key any OTHER mode of this app declares as an output. */
function keysProducedElsewhere(ead: EadDocument, mode: EadMode): Set<string> {
    const produced = new Set<string>();
    for (const other of getModes(ead)) {
        if (other === mode) continue;
        for (const key of getOutputs(ead, other)) produced.add(key);
    }
    return produced;
}

/**
 * `reference: "io.<key>"` → `<key>`. A reference into a collection's items
 * (`io.<key>.items`) pairs element with element across collections — the
 * multi-slide shape — and is reported separately (`itemReference`).
 */
function parseReference(reference: unknown): { key?: string; itemReference?: boolean; invalid?: boolean } {
    if (reference === undefined || reference === null || reference === "") return {};
    const match = /^io\.([A-Za-z0-9_]+)((?:\.items)*)$/.exec(String(reference));
    if (!match) return { invalid: true };
    return { key: match[1], itemReference: !!match[2] };
}

/** The declaration as an {@link InputNode}, or undefined when unreadable. */
function nodeOf(raw: any, depth = 0): InputNode | undefined {
    if (!raw || typeof raw !== "object" || typeof raw.type !== "string" || !raw.type) return undefined;
    const node: InputNode = { type: raw.type };
    const ref = parseReference(raw.reference);
    if (ref.key) node.reference = ref.key;
    if (Array.isArray(raw.classes)) node.classes = raw.classes.filter((c: unknown) => typeof c === "string");
    if (raw.type === "collection" && depth <= MAX_COLLECTION_DEPTH) {
        const element = Array.isArray(raw.items) ? raw.items[0] : raw.items;
        const items = nodeOf(element, depth + 1);
        if (items) node.items = items;
    }
    return node;
}

/** Every item reference in a declaration, for the `itemReference` refusal. */
function hasItemReference(raw: any, depth = 0): boolean {
    if (!raw || typeof raw !== "object" || depth > MAX_COLLECTION_DEPTH) return false;
    if (parseReference(raw.reference).itemReference) return true;
    const element = Array.isArray(raw.items) ? raw.items[0] : raw.items;
    return hasItemReference(element, depth + 1);
}

/** Every input `mode` declares, described. Order follows the EAD. */
export function resolveModeInputs(ead: EadDocument | undefined, mode: EadMode): ModeInput[] {
    if (!ead) return [];
    const io = ead.io;
    if (!io || typeof io !== "object") return [];
    const produced = keysProducedElsewhere(ead, mode);
    return assignRegionRoles(getInputs(ead, mode).map(key => describeKey(io, key, produced)));
}

/** One io key, described as a value to supply. Shared by inputs and authored outputs. */
function describeKey(io: Record<string, any>, key: string, produced: Set<string>): ModeInput {
    const raw = io[key];
    const leaf = leafTypeOf(raw);
    const node = nodeOf(raw);
    if (!leaf || !node) {
        return {
            key, source: "unsupported", type: "", depth: 0,
            reasonKey: "ead.blocked.unreadableInput", reasonArgs: { key },
        };
    }
    const input: ModeInput = {
        key, node, ...classify(key, leaf, node, produced),
        ...(node.reference ? { reference: node.reference } : {}),
        ...(node.classes?.length ? { classes: node.classes } : {}),
        ...(typeof raw.description === "string" && raw.description ? { description: raw.description } : {}),
    };
    // Element-wise references pair the n-th item with the n-th item of another
    // collection (TA09: thresholds per region per slide). Not a form shape.
    if (input.source !== "from-job" && input.source !== "unsupported" && hasItemReference(raw)) {
        Object.assign(input, {
            source: "unsupported", reasonKey: "ead.blocked.itemReference", reasonArgs: { key },
        });
    }
    return input;
}

/**
 * The outputs the USER writes in `mode`, described like form inputs — or none,
 * for a mode whose outputs a container produces.
 *
 * A report (and a `containerized: false` postprocessing step) is a job the app
 * UI fills itself: the values are stored upstream exactly as form inputs are,
 * then bound to the job as outputs. Describing them in the input vocabulary is
 * what lets the form, its validation and the value writer serve both.
 *
 * A region output is a region the user draws for it (`region`). A LIST of
 * regions has no form control — the drawing flow fills one slot per input key —
 * so it is refused with its own reason rather than misread as the staged batch.
 */
export function resolveAuthoredOutputs(ead: EadDocument | undefined, mode: EadMode): ModeInput[] {
    if (!ead || !isAuthoredMode(ead, mode)) return [];
    const io = ead.io;
    if (!io || typeof io !== "object") return [];
    // An output another mode produces is a result to SELECT, not a value to
    // type: the report's purpose is "select the most important diagnostic
    // results" (app_modes.md), and its spec example reports `tumor_ratio`, the
    // very key the standalone job outputs. Same io key = same declaration, so
    // the chosen job's output id binds as-is (`from-job`).
    // A non-containerized postprocessing step is the opposite: it COMPUTES its
    // outputs in the UI (TA11's `tumor_ratio`), even where standalone has a key
    // of the same name, so there everything is authored.
    const produced = mode === "report" ? keysProducedElsewhere(ead, mode) : new Set<string>();
    return getOutputs(ead, mode).map(key => {
        const described = { ...describeKey(io, key, produced), output: true };
        if (described.source === "roi") described.source = "region";
        else if (described.source === "roi-collection") {
            Object.assign(described, {
                source: "unsupported", reasonKey: "ead.blocked.outputRegionList", reasonArgs: { key },
            });
        } else if (described.source === "wsi" || described.source === "platform") {
            Object.assign(described, {
                source: "unsupported", reasonKey: "ead.blocked.outputType",
                reasonArgs: { type: described.type, key },
            });
        }
        return described;
    });
}

function classify(
    key: string,
    leaf: { type: string; depth: number },
    node: InputNode,
    produced: Set<string>,
): Pick<ModeInput, "source" | "type" | "depth" | "reasonKey" | "reasonArgs"> {
    const { type, depth } = leaf;
    const base = { type, depth };

    // Provenance beats shape. TA12's `my_cells` is a `collection<polygon>` — the
    // shape of something the user could draw — but the app declares it as an
    // output of its preprocessing mode, so it is a *result being consumed*, not a
    // region to ask for.
    if (produced.has(key)) return { ...base, source: "from-job" };

    if (depth > MAX_COLLECTION_DEPTH) {
        return { ...base, source: "unsupported", reasonKey: "ead.blocked.inputType", reasonArgs: { type, key } };
    }

    if (type === "wsi") {
        // The open slide, or a list of slides picked in the form. A slide list is
        // only buildable next to a single slide input (see `modeBlockers`).
        return depth === 0 ? { ...base, source: "wsi" } : { ...base, source: "collection" };
    }

    if (isRegionType(type)) {
        if (depth === 0) return { ...base, source: "roi" };
        if (depth === 1) return { ...base, source: "roi-collection" };
        return { ...base, source: "unsupported", reasonKey: "ead.blocked.nestedRoiCollection" };
    }

    if (isParameterType(type) || type === "class" || isPixelmapType(type)) {
        if (depth > 0) return { ...base, source: "collection" };
        if (isParameterType(type)) return { ...base, source: "parameter" };
        if (type === "class") return { ...base, source: "class" };
        return { ...base, source: "pixelmap" };
    }

    // FHIR documents: bound by the platform (selector tagging on the medical
    // data service), never by an app UI. Not a fault of the app — whether the
    // mode is still startable here is `modeBlockers`' question.
    if (depth === 0 && FHIR_TYPES.has(type)) return { ...base, source: "platform" };

    // Anything else: nothing the user can author, and no other mode produces it
    // (that was checked first), so nothing can fill it.
    void node;
    return {
        ...base, source: "unsupported",
        reasonKey: "ead.blocked.inputType", reasonArgs: { type, key },
    };
}

/**
 * The first region input is the PRIMARY one — filled from the region selection
 * or the staged batch, as before. A further single region input is a form
 * field the user draws for (`region`), keyed by its io key, so two rectangle
 * inputs are no longer ambiguous. Region collections all ride the batch, which
 * routes regions by type — two collections of one type stay ambiguous.
 */
function assignRegionRoles(inputs: ModeInput[]): ModeInput[] {
    let primary = false;
    for (const input of inputs) {
        if (input.source !== "roi" && input.source !== "roi-collection") continue;
        if (!primary) { primary = true; continue; }
        if (input.source === "roi") input.source = "region";
    }
    return inputs;
}

/**
 * Reference rules, checked once the whole input list is known: what may refer
 * to what. A reference to anything outside this mode's inputs is refused — the
 * writer has nothing to resolve it to.
 */
function referenceProblem(node: InputNode, byKey: Map<string, ModeInput>): boolean {
    const check = (n: InputNode | undefined): boolean => {
        if (!n) return false;
        if (n.reference) {
            const target = byKey.get(n.reference);
            if (!target || target.source === "unsupported") return true;
            const targetType = target.node?.type ?? target.type;
            const region = isRegionType(targetType);
            if (isParameterType(n.type) && !(targetType === "wsi" || targetType === "collection" || region)) return true;
            if (isPixelmapType(n.type) && targetType !== "wsi") return true;
            if (n.type === "collection" && !(targetType === "wsi" || region)) return true;
            if (isRegionType(n.type) && targetType !== "wsi") return true;
            if (n.type === "class" && !region) return true;
        } else if (n.type === "class") {
            // A class labels something. Without a reference it labels nothing.
            return true;
        }
        return check(n.items);
    };
    return check(node);
}

/**
 * The order inputs must be WRITTEN in: everything an input refers to before it
 * (a parameter's `reference_id` is the id of what it refers to). Undefined when
 * the references form a cycle.
 */
export function inputOrder(inputs: ModeInput[]): ModeInput[] | undefined {
    const byKey = new Map(inputs.map(i => [i.key, i]));
    const deps = (n: InputNode | undefined): string[] =>
        n ? [n.reference, ...deps(n.items)].filter((k): k is string => !!k) : [];
    const order: ModeInput[] = [];
    const visiting = new Set<string>(), visited = new Set<string>();
    const visit = (key: string): boolean => {
        if (visited.has(key)) return true;
        if (visiting.has(key)) return false;
        const input = byKey.get(key);
        if (!input) return true;
        visiting.add(key);
        for (const dep of deps(input.node)) if (!visit(dep)) return false;
        visiting.delete(key);
        visited.add(key);
        order.push(input);
        return true;
    };
    for (const input of inputs) if (!visit(input.key)) return undefined;
    return order;
}

/** Inputs the user fills in the input form, in write order. */
export function formInputs(ead: EadDocument | undefined, mode: EadMode): ModeInput[] {
    const inputs = resolveModeInputs(ead, mode);
    return (inputOrder(inputs) ?? inputs).filter(i => FORM_SOURCES.has(i.source));
}

/**
 * Authored outputs the user fills in the form, in write order. An output may
 * refer to an input (TA11's `tumor_ratio` refers to `my_rectangle`), which is
 * already written by then; ordering only matters among the outputs themselves.
 */
/** Report outputs filled by choosing a finished job's result (`from-job`). */
export function reportSelectableKeys(ead: EadDocument | undefined): string[] {
    return resolveAuthoredOutputs(ead, "report").filter(o => o.source === "from-job").map(o => o.key);
}

/** One output slot of the report, and what currently fills it. */
export interface ReportSlot {
    key: string;
    description?: string;
    /** `select`: filled by picking another job's result; `typed`: entered in the form. */
    kind: "select" | "typed";
    /** The EAD value type (`string`, `integer`, `float`, `bool`, …). */
    type?: string;
    /** The bound output id, when the slot is filled. */
    valueId?: string;
    /** For a filled `select` slot: the job whose output it is, when still listed. */
    sourceJobId?: string;
}

/**
 * The report's slots, in declaration order, with what fills each.
 *
 * Pure: `reportOutputs` is the report job's `outputs` map (or nothing when no
 * report exists yet), `jobs` every listed job the selection may come from.
 * An output the workbench refuses as an authored report value (`unsupported`)
 * is not a slot — nothing in the UI could fill it.
 */
export function reportSlots(
    ead: EadDocument | undefined,
    reportOutputs: Record<string, unknown> | undefined,
    jobs: Array<{ id?: unknown; outputs?: Record<string, unknown> | null }> = [],
): ReportSlot[] {
    return resolveAuthoredOutputs(ead, "report")
        .filter(o => o.source !== "unsupported")
        .map(o => {
            const bound = reportOutputs?.[o.key];
            const valueId = bound ? String(bound) : undefined;
            const kind: ReportSlot["kind"] = o.source === "from-job" ? "select" : "typed";
            const source = kind === "select" && valueId
                ? jobs.find(job => job?.outputs && String(job.outputs[o.key] ?? "") === valueId)
                : undefined;
            return {
                key: o.key,
                description: o.description,
                kind,
                type: o.node?.type ?? o.type,
                valueId,
                sourceJobId: source?.id ? String(source.id) : undefined,
            };
        });
}

export function authoredFormOutputs(ead: EadDocument | undefined, mode: EadMode): ModeInput[] {
    const outputs = resolveAuthoredOutputs(ead, mode);
    return (inputOrder(outputs) ?? outputs).filter(i => FORM_SOURCES.has(i.source));
}

// ── derived questions ───────────────────────────────────────────────────────

/** The slide input key, only when it really is one slide. */
export function wsiInputKey(ead: EadDocument | undefined, mode: EadMode): string | undefined {
    return resolveModeInputs(ead, mode).find(i => i.source === "wsi")?.key;
}

/** ROI inputs, single and collection alike, in declaration order. */
export function roiInputs(ead: EadDocument | undefined, mode: EadMode): ModeInput[] {
    return resolveModeInputs(ead, mode)
        .filter(i => i.source === "roi" || i.source === "roi-collection");
}

/**
 * `"single"` = one region per job, `"multiple"` = regions go into a collection.
 *
 * Read off the input model so a collection the app *produces* and consumes
 * (postprocessing) never makes the UI ask the user to draw a batch.
 */
export function roiMode(ead: EadDocument | undefined, mode: EadMode): "single" | "multiple" {
    const rois = roiInputs(ead, mode);
    if (!rois.length) return "single";
    return rois.every(input => input.source === "roi-collection") ? "multiple" : "single";
}

/** Inputs that must be filled from another job's outputs. */
export function fromJobInputs(ead: EadDocument | undefined, mode: EadMode): ModeInput[] {
    return resolveModeInputs(ead, mode).filter(i => i.source === "from-job");
}

/**
 * The mode whose outputs fill `mode`'s `from-job` inputs.
 *
 * A `from-job` input is by definition a key some *other* mode declares as an
 * output ({@link classify}), so this only has to name which one. First match in
 * `getModes` order wins: an EAD where two modes produce the same key gives no
 * ordering to appeal to, and the question is "where do these results come from",
 * not "who uniquely produces them".
 *
 * Exists so a refusal can say *which* step is missing. "Built on an earlier
 * analysis, and none has finished" was true of TA12 and told its user nothing
 * they could act on — not which step, not that the platform is the one that runs
 * it, not whether waiting would help.
 */
export function sourceModeFor(
    ead: EadDocument | undefined, mode: EadMode,
): EadMode | undefined {
    if (!ead) return undefined;
    const needed = fromJobInputs(ead, mode);
    if (!needed.length) return undefined;
    for (const other of getModes(ead)) {
        if (other === mode) continue;
        const outputs = new Set(getOutputs(ead, other));
        if (needed.some(input => outputs.has(input.key))) return other;
    }
    return undefined;
}

/** Why the results a mode is built on are missing — and whether waiting helps. */
export type MissingSource =
    /** No producing mode could be named. Nothing to say beyond the generic. */
    | { kind: "unknown" }
    /** A run of the producing mode exists but has not finished. Waiting helps. */
    | { kind: "pending"; mode: EadMode; status: string }
    /** The producing mode's last run ended badly. Waiting will not help. */
    | { kind: "failed"; mode: EadMode; status: string }
    /** The producing mode is platform-run: nothing here starts it. */
    | { kind: "platform"; mode: EadMode }
    /** The producing mode is one the user can start from this viewer. */
    | { kind: "run"; mode: EadMode };

/**
 * Classify a missing source, given the most recent job of the producing mode.
 *
 * Kept separate from the sentence it becomes so the decision is testable without
 * i18n, and so the three cases cannot silently collapse back into one. They are
 * three different next moves: nothing to do, wait, or run the other step.
 *
 * `latestSourceJob` is the newest job of the producing mode in *any* state —
 * deliberately not the COMPLETED filter used to decide runnability, because
 * "still running" and "never started" are the distinction being drawn.
 */
export function missingSourceKind(
    ead: EadDocument | undefined, mode: EadMode,
    latestSourceJob?: { status?: string },
): MissingSource {
    const source = sourceModeFor(ead, mode);
    if (!source) return { kind: "unknown" };

    const status = latestSourceJob?.status as JobStatus | undefined;
    if (status && FAILED_JOB_STATUSES.has(status)) return { kind: "failed", mode: source, status };
    if (status && status !== "COMPLETED") return { kind: "pending", mode: source, status };

    // Platform-run means no button anywhere starts it; telling the user to "run
    // it first" sends them looking for one that does not exist.
    const platformRun = modeBlockers(ead, source)
        .some(blocker => blocker.key === "ead.blocked.platformRun");
    return { kind: platformRun ? "platform" : "run", mode: source };
}

/**
 * Every region shape the user could be asked to draw, across all modes.
 *
 * The fallback the ROI preset uses when the *current* mode declares none — a
 * preprocessing mode has no regions of its own, but the preset still has to
 * carry some factory. Derived from the input model, so a collection the app
 * produces for itself is not mistaken for one the user must fill.
 */
export function allRoiTypes(ead: EadDocument | undefined): EadAnnotationType[] {
    if (!ead) return [];
    const seen = new Set<EadAnnotationType>();
    for (const mode of orderedModes(ead)) {
        for (const input of roiInputs(ead, mode)) seen.add(input.type as EadAnnotationType);
    }
    return [...seen];
}

/** The shape regions are drawn with when the app declares none. */
const DEFAULT_ROI_TYPE: EadAnnotationType = "rectangle";

/**
 * The shape to draw regions with: what this mode declares, else what any mode
 * does, else a rectangle.
 *
 * Total on purpose. Drawing a region is not running an app — the region is a
 * scope-owned annotation with an `is_roi` flag, stored without the EAD being
 * consulted at all — so an app that declares no usable region input is a reason
 * to draw a *default* shape, not a reason to refuse. It used to return nothing,
 * which left the ROI preset unmintable and the whole drawing path dead for
 * TA09; `factoryForRoiType` already ends in `?? "rect"`, so the fallback existed
 * and was simply never reached.
 *
 * Whether *this* analysis will accept what was drawn is a separate question,
 * answered later by the region verdict and the run button.
 */
export function roiTypeForDrawing(
    ead: EadDocument | undefined, mode: EadMode,
): EadAnnotationType {
    const declared = roiInputs(ead, mode)[0]?.type as EadAnnotationType | undefined;
    return declared ?? allRoiTypes(ead)[0] ?? DEFAULT_ROI_TYPE;
}

/**
 * Every reason this viewer cannot START a job in `mode`, as i18n keys with their
 * interpolation. Empty means runnable.
 *
 * This is the single source of the answer. The panel banner and the refusal at
 * the run button both read it, so they cannot disagree — the previous split (an
 * advisory banner from `checkCompatibility`, and run paths that consulted
 * nothing) let a UI say "this app is not supported here" and then start the job
 * anyway.
 */
export function modeBlockers(
    ead: EadDocument | undefined, mode: EadMode,
): Array<{ key: string; args?: Record<string, string> }> {
    if (!ead) return [{ key: "ead.blocked.noApp" }];
    const blockers: Array<{ key: string; args?: Record<string, string> }> = [];
    const seen = new Set<string>();
    const add = (key: string, args?: Record<string, string>) => {
        // One sentence per reason: three nested collections are one problem.
        const id = key + JSON.stringify(args ?? {});
        if (seen.has(id)) return;
        seen.add(id);
        blockers.push({ key, args });
    };

    // Preprocessing runs are scheduled by the platform when the examination
    // opens — there is no "start" for the user to press. Saying so is not the
    // same as saying the app is unsupported, and TA13/TA14 are exactly that case.
    if (mode === "preprocessing") add("ead.blocked.platformRun");

    const inputs = resolveModeInputs(ead, mode);
    for (const input of inputs) {
        if (input.source === "unsupported" && input.reasonKey) add(input.reasonKey, input.reasonArgs);
        // Only the platform binds a FHIR input, and only to a job it starts
        // itself (preprocessing — already refused above as platform-run).
        if (input.source === "platform" && mode !== "preprocessing") {
            add("ead.blocked.inputType", { type: input.type, key: input.key });
        }
    }

    // A non-containerized step: this viewer writes the outputs itself.
    const outputs = resolveAuthoredOutputs(ead, mode);
    for (const output of outputs) {
        if (output.source === "unsupported" && output.reasonKey) add(output.reasonKey, output.reasonArgs);
    }
    // The authored flow wires one region per job; a staged batch is a
    // containerized-run shape with nothing to finish it here.
    if (isAuthoredMode(ead, mode) && roiMode(ead, mode) === "multiple") add("ead.blocked.authoredBatch");

    // Only when the app names no slide at all. A rejected slide *collection* has
    // already said what is wrong; adding "declares no slide input" on top of it
    // describes our own refusal back to the user.
    // A report summarizes the examination, not a slide — the spec's example
    // declares `"inputs": []`.
    if (mode !== "report" && !inputs.some(i => i.type === "wsi")) add("ead.blocked.noWsi");

    // A slide list is fine NEXT TO the open slide; a job whose only slide input
    // is a list belongs to no slide, and this viewer lists jobs per slide.
    const hasSlide = inputs.some(i => i.source === "wsi");
    if (!hasSlide && inputs.some(i => i.type === "wsi" && i.source === "collection")) {
        add("ead.blocked.wsiCollection");
    }

    // The primary region decides the run shape: one region per job, or a staged
    // batch. A single primary next to a region collection has no batch to put
    // the collection in.
    const rois = inputs.filter(i => i.source === "roi" || i.source === "roi-collection");
    if (rois[0]?.source === "roi" && rois.some(i => i.source === "roi-collection")) {
        add("ead.blocked.singleAndMulti");
    }
    // The batch routes a region by its type; two collections of one type are
    // ambiguous. Single regions are keyed by io key (the form), so they are not.
    const collectionTypes = rois.filter(i => i.source === "roi-collection").map(i => i.type);
    if (new Set(collectionTypes).size !== collectionTypes.length) add("ead.blocked.sameInputTypes");

    // References: what may refer to what, and no cycles. Authored outputs are
    // written after the inputs, so they may refer to an input or to each other.
    const values = [...inputs, ...outputs];
    const byKey = new Map(values.map(i => [i.key, i]));
    for (const input of values) {
        if (input.source === "unsupported" || input.source === "from-job"
            || input.source === "platform" || !input.node) continue;
        if (referenceProblem(input.node, byKey)) add("ead.blocked.reference", { key: input.key });
    }
    if (!inputOrder(values)) add("ead.blocked.cyclicReference");

    // A region input constrained to classes the app does not declare could
    // never be satisfied.
    for (const input of values) {
        if (!input.classes?.length) continue;
        if (!classOptions(ead, input.classes).length) add("ead.blocked.unknownClasses", { key: input.key });
    }

    return blockers;
}

/**
 * Classes a region input accepts: each EAD constraint matches the class itself
 * and everything under it (`…tumor` accepts `…tumor.grade1`).
 */
export function classOptions(ead: EadDocument | undefined, constraints?: string[]): EadClass[] {
    const all = [{ value: GLOBAL_ROI_CLASS, name: "" }, ...eadClasses(ead)];
    if (!constraints?.length) return [];
    const seen = new Map<string, EadClass>();
    for (const c of constraints) {
        for (const option of all) {
            if (option.value === c || option.value.startsWith(`${c}.`)) seen.set(option.value, option);
        }
    }
    return [...seen.values()];
}

/**
 * Modes this viewer can start a job in, in the order to offer them.
 *
 * `standalone` first because it is the one that needs nothing but a slide and a
 * region; `postprocessing` next because it needs a preprocessing result to exist
 * first. Reading the EAD's own key order instead — which is what the boot used to
 * do — meant the session opened in whichever mode the vendor happened to write
 * first in their JSON.
 */
// `report` before `preprocessing`: it is something the user does; preprocessing
// is only ever watched.
export const MODE_PREFERENCE: EadMode[] = ["standalone", "postprocessing", "report", "preprocessing"];

export function orderedModes(ead: EadDocument | undefined): EadMode[] {
    if (!ead) return [];
    const declared = new Set(getModes(ead));
    return MODE_PREFERENCE.filter(mode => declared.has(mode));
}
