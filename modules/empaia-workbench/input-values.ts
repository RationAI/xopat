/**
 * Values for the inputs the user fills in the input form: what each starts as,
 * how a typed value is read, and what is still missing.
 *
 * Pure — no DOM, no client — so the form, the run button and the job writer all
 * read the same verdict, and it is directly testable. Every check here runs
 * BEFORE the job is created: a value the backend would reject must never leave
 * a half-filled job behind.
 *
 * Defaults come from the EAD alone (an empty value the user must fill). A
 * deployment-specific viewer config (labels, limits, defaults) is deliberately
 * not part of the standard viewer.
 */

import { classOptions, PARAMETER_TYPES, PIXELMAP_TYPES, type InputNode, type ModeInput } from "./inputs";
import { eadClasses, EAD_ANNOTATION_TYPES, GLOBAL_ROI_CLASS, type EadDocument } from "./ead";

/** What the form offers to pick from. */
export interface InputChoices {
    /** Slides of the examination (for slide-list inputs). */
    slides: Array<{ id: string }>;
    /** Pixel maps in the scope, with `type` and `reference_id`. */
    pixelmaps: Array<{ id: string; type?: string; reference_id?: string | null; name?: string; created_at?: number | null }>;
}

/** io key (or `<key>#class` for a region's class) → raw form value. */
export type InputValues = Record<string, unknown>;

/** Longest string parameter accepted. */
export const MAX_STRING_LENGTH = 200;

/** Suffix of the value slot holding a region input's class. */
export const REGION_CLASS_SUFFIX = "#class";

/** A value the user still has to fix. `code` is the i18n key tail (`input.validation.<code>`). */
export class InputValueError extends Error {
    constructor(readonly code: string, readonly args: Record<string, unknown> = {}, readonly key = "") {
        super(`${key || "input"}: ${code}`);
        this.name = "InputValueError";
    }
}

const isParameter = (t: string) => (PARAMETER_TYPES as readonly string[]).includes(t);
const isPixelmap = (t: string) => (PIXELMAP_TYPES as readonly string[]).includes(t);
const isRegion = (t: string) => (EAD_ANNOTATION_TYPES as readonly string[]).includes(t);

/** Context a value is read against. */
export interface ReadContext {
    ead?: EadDocument;
    choices: InputChoices;
    /** The value an io key resolves to — the open slide for a `wsi` key, else the form value. */
    resolve(key: string): unknown;
}

/** Classes a `class` input may take: everything the app declares, plus the ROI class. */
export function classChoices(ead: EadDocument | undefined): Array<{ value: string; name: string }> {
    return [{ value: GLOBAL_ROI_CLASS, name: "" }, ...eadClasses(ead)];
}

/** Pixel maps a pixel-map input can take: of its type, on the slide it refers to. */
export function mapChoices(node: InputNode, ctx: Pick<ReadContext, "choices" | "resolve">) {
    const slide = node.reference ? ctx.resolve(node.reference) : undefined;
    return (ctx.choices.pixelmaps ?? []).filter(map => map.type === node.type
        && (!slide || String(map.reference_id ?? "") === String(slide)));
}

/** The value an input starts with in the form. */
export function emptyValue(node: InputNode): unknown {
    if (node.type === "collection") return [];
    return "";
}

/**
 * Starting values for every form input, plus a region's class when its
 * constraint leaves exactly one option (nothing to ask). A pixel-map input with
 * a single candidate is filled in too — see {@link withOnlyCandidates}.
 */
export function emptyValues(inputs: ModeInput[], ctx: ReadContext, regionInputs: ModeInput[] = []): InputValues {
    const values: InputValues = {};
    for (const input of inputs) if (input.node) values[input.key] = emptyValue(input.node);
    for (const input of [...inputs, ...regionInputs]) {
        if (!input.classes?.length) continue;
        const options = classOptions(ctx.ead, input.classes);
        values[input.key + REGION_CLASS_SUFFIX] = options.length === 1 ? options[0]!.value : "";
    }
    return withOnlyCandidates(inputs, values, ctx);
}

/**
 * Fill a pixel-map input that has exactly one candidate, and clear a choice no
 * longer among the candidates (another slide was opened). Returns a new object.
 */
export function withOnlyCandidates(inputs: ModeInput[], values: InputValues, ctx: ReadContext): InputValues {
    const next = { ...values };
    for (const input of inputs) {
        if (!input.node || !isPixelmap(input.node.type)) continue;
        // A pixel map refers to a slide (`modeBlockers` enforces it), which the
        // caller's resolver answers.
        const maps = mapChoices(input.node, ctx);
        if (!maps.some(map => map.id === next[input.key])) next[input.key] = maps.length === 1 ? maps[0]!.id : "";
    }
    return next;
}

/**
 * Read one value. Returns it converted (numbers as numbers, bools as bools) or
 * throws {@link InputValueError} naming what is wrong.
 */
export function readValue(node: InputNode, value: unknown, ctx: ReadContext, key = ""): unknown {
    const fail = (code: string, args: Record<string, unknown> = {}): never => {
        throw new InputValueError(code, args, key);
    };
    if (node.type === "collection") {
        if (!Array.isArray(value)) fail("collection");
        const list = value as unknown[];
        if (!list.length) fail("emptyCollection");
        if (!node.items) fail("collection");
        return list.map(item => readValue(node.items!, item, ctx, key));
    }
    if (node.type === "bool") {
        if (value === true || value === "true") return true;
        if (value === false || value === "false") return false;
        return fail("boolean");
    }
    if (node.type === "string") {
        if (typeof value !== "string" || !value.trim()) fail("string");
        if ((value as string).length > MAX_STRING_LENGTH) fail("tooLong", { max: MAX_STRING_LENGTH });
        return value;
    }
    if (node.type === "integer" || node.type === "float") {
        const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
        if (!text || !Number.isFinite(Number(text))) fail("finiteNumber");
        const number = Number(text);
        if (node.type === "integer" && !Number.isSafeInteger(number)) fail("integer");
        return number;
    }
    if (node.type === "wsi") {
        if (!ctx.choices.slides.some(slide => slide.id === value)) fail("slide");
        return value;
    }
    if (node.type === "class") {
        if (!classChoices(ctx.ead).some(option => option.value === value)) fail("class");
        return value;
    }
    if (isPixelmap(node.type)) {
        if (!mapChoices(node, ctx).some(map => map.id === value)) fail("pixelmap");
        return value;
    }
    if (isRegion(node.type)) {
        // A region is an annotation already stored upstream; its id is the value.
        if (typeof value !== "string" || !value) fail("region");
        return value;
    }
    return fail("unsupported", { type: node.type });
}

/** Read every form input, or throw on the first that is not ready. */
export function validateValues(inputs: ModeInput[], values: InputValues, ctx: ReadContext,
                               regionInputs: ModeInput[] = []): InputValues {
    const problem = problems(inputs, values, ctx, regionInputs).values().next();
    if (!problem.done) throw problem.value;
    const out: InputValues = {};
    for (const input of inputs) {
        if (input.node) out[input.key] = readValue(input.node, values[input.key], ctx, input.key);
    }
    for (const input of [...inputs, ...regionInputs]) {
        if (input.classes?.length) out[input.key + REGION_CLASS_SUFFIX] = values[input.key + REGION_CLASS_SUFFIX];
    }
    return out;
}

/** Every form input that is not ready: its key and the error that says why. */
export function problems(inputs: ModeInput[], values: InputValues, ctx: ReadContext,
                         regionInputs: ModeInput[] = []): Map<string, InputValueError> {
    const found = new Map<string, InputValueError>();
    for (const input of inputs) {
        if (!input.node) continue;
        try { readValue(input.node, values[input.key], ctx, input.key); }
        catch (e) { found.set(input.key, asValueError(e, input.key)); }
    }
    for (const input of [...inputs, ...regionInputs]) {
        if (!input.classes?.length) continue;
        const slot = input.key + REGION_CLASS_SUFFIX;
        if (!classOptions(ctx.ead, input.classes).some(o => o.value === values[slot])) {
            found.set(slot, new InputValueError("regionClass", {}, slot));
        }
    }
    return found;
}

function asValueError(e: unknown, key: string): InputValueError {
    return e instanceof InputValueError ? e : new InputValueError("unsupported", { message: String((e as any)?.message ?? e) }, key);
}

/**
 * Does the user have something to fill before the run? True when the mode has
 * a form input, or a region whose class must be picked.
 */
export function needsForm(inputs: ModeInput[], ead: EadDocument | undefined, regionInputs: ModeInput[] = []): boolean {
    if (inputs.length) return true;
    return regionInputs.some(input => input.classes?.length && classOptions(ead, input.classes).length > 1);
}

/** `annotation` / `primitive` / `pixelmap` / `wsi` / `collection` / `class` — a record's `reference_type`. */
export function referenceTypeOf(type: string): string {
    if (isRegion(type)) return "annotation";
    if (isParameter(type)) return "primitive";
    if (isPixelmap(type)) return "pixelmap";
    return type;
}
