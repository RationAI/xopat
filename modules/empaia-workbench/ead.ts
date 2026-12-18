/// <reference path="../../src/types/globals.d.ts" />

/**
 * EMPAIA App Description (EAD) v3 reader.
 *
 * Pure functions ported from the reference `EadService`
 * (`libs/empaia-ui-commons/src/lib/shared/services/ead.service.ts`) plus the
 * v3 model constants from `../models/ead.models.ts`, with the app-side
 * compatibility checks from
 * `apps/generic-app-ui-v3/src/app/ead/store/ead/ead.effects.ts`.
 *
 * The EAD arrives inside the scope record and is therefore **backend-supplied,
 * not operator-supplied**: every accessor tolerates a missing/misshaped block
 * and returns an empty answer rather than throwing into the boot path.
 */

export const V3_MODES = ["standalone", "preprocessing", "postprocessing", "report"] as const;
export type EadMode = typeof V3_MODES[number];

/** ROI shapes an app may take as input. Same list the reference UI supports. */
export const EAD_ANNOTATION_TYPES = ["rectangle", "polygon", "circle", "point", "line", "arrow"] as const;
export type EadAnnotationType = typeof EAD_ANNOTATION_TYPES[number];



export interface RenderingHint {
    class_value: string;
    color: string;
    color_selection?: string;
    color_hover?: string;
}

export interface EadDocument {
    name?: string;
    name_short?: string;
    namespace?: string;
    description?: string;
    io?: Record<string, any>;
    modes?: Partial<Record<EadMode, { inputs?: string[]; outputs?: string[]; containerized?: boolean }>>;
    rendering?: { annotations?: RenderingHint[]; nominal_pixelmaps?: RenderingHint[] };
    [key: string]: any;
}

export function isV3Ead(ead: unknown): ead is EadDocument {
    return !!ead && typeof ead === "object" && "io" in (ead as any) && "modes" in (ead as any);
}


// ── mode / io accessors ─────────────────────────────────────────────────────

/**
 * The app's display name. `name_short` exists for exactly this — narrow UI
 * labels — so it wins; `name` is the fallback, and an EAD that declares neither
 * yields undefined so callers can keep a generic label.
 */
export function getAppName(ead: EadDocument | undefined): string | undefined {
    const short = ead?.name_short;
    if (typeof short === "string" && short.trim()) return short.trim();
    const full = ead?.name;
    return typeof full === "string" && full.trim() ? full.trim() : undefined;
}

/**
 * Descend through `collection` wrappers to the value an io node actually holds.
 *
 * The one place that knows how a v3 collection nests. Both halves of the reader
 * need it — the input side to tell a slide from a slide *collection*, the output
 * side to tell a collection of numbers from a collection of annotations — and
 * having each answer it separately is how the output side ended up asking the
 * server for the `value` of records that have none.
 *
 * v3 collections always name their element type under `items`; the sibling scan
 * is the fallback for a document that does not.
 */
export function leafTypeOf(node: any, depth = 0): { type: string; depth: number } | undefined {
    if (!node || typeof node !== "object") return undefined;
    const type = typeof node.type === "string" ? node.type : "";
    if (!type) return undefined;
    if (type !== "collection") return { type, depth };

    const items = node.items;
    // `items` is an object in v3. A document that writes it as a one-element
    // array still names the element type, and refusing to read that is how an
    // annotation-leaf output came to be treated as "unknown" — which routed it
    // to the collection-items query and earned a 422 from a backend that has no
    // `value` to give for a collection of collections.
    const element = Array.isArray(items) ? items[0] : items;
    if (element && typeof element === "object") {
        const leaf = leafTypeOf(element, depth + 1);
        if (leaf) return leaf;
    }
    for (const value of Object.values(node)) {
        if (value && typeof value === "object" && typeof (value as any).type === "string") {
            return leafTypeOf(value, depth + 1);
        }
    }
    return undefined;
}

/** Annotation shapes the wire models, whether or not the tool can draw them. */
export const EMPAIA_ANNOTATION_TYPES =
    ["point", "line", "arrow", "circle", "rectangle", "polygon"] as const;

/** Primitive value types a collection may hold. */
export const EMPAIA_PRIMITIVE_TYPES = ["integer", "float", "bool", "string"] as const;

export function getModes(ead: EadDocument): EadMode[] {
    const modes = ead?.modes;
    if (!modes || typeof modes !== "object") return [];
    return Object.keys(modes).filter(m => (V3_MODES as readonly string[]).includes(m)) as EadMode[];
}

/**
 * Mode keys the EAD declares that this reader does not know. Reported rather
 * than silently dropped: an app built for a newer platform would otherwise lose
 * a mode with nothing in any log to say so.
 */
export function unknownModes(ead: EadDocument | undefined): string[] {
    const modes = ead?.modes;
    if (!modes || typeof modes !== "object") return [];
    return Object.keys(modes).filter(m => !(V3_MODES as readonly string[]).includes(m));
}

export function getInputs(ead: EadDocument, mode: EadMode): string[] {
    const inputs = ead?.modes?.[mode]?.inputs;
    return Array.isArray(inputs) ? inputs.filter(k => typeof k === "string") : [];
}

export function getOutputs(ead: EadDocument, mode: EadMode): string[] {
    const outputs = ead?.modes?.[mode]?.outputs;
    return Array.isArray(outputs) ? outputs.filter(k => typeof k === "string") : [];
}

export function isContainerized(ead: EadDocument, mode: EadMode): boolean {
    // A report is authored in the app UI and never runs a container: the
    // platform's EAD validator refuses `containerized: true` on it, and the
    // workbench accepts scope-written outputs only on a non-containerized job.
    if (mode === "report") return false;
    // Only postprocessing may choose; standalone and preprocessing always run a container.
    const declared = ead?.modes?.[mode]?.containerized;
    return typeof declared === "boolean" ? declared : mode !== "postprocessing";
}

/**
 * Is `mode` one whose OUTPUTS the app UI writes (a non-containerized job)?
 * Report always; postprocessing when the app declares `containerized: false`.
 */
export function isAuthoredMode(ead: EadDocument | undefined, mode: EadMode): boolean {
    return !!ead && !isContainerized(ead, mode);
}

// ── rendering hints ─────────────────────────────────────────────────────────

export function getAnnotationRenderingHints(ead: EadDocument): RenderingHint[] {
    const hints = ead?.rendering?.annotations;
    return Array.isArray(hints) ? hints.filter(h => h && typeof h.class_value === "string") : [];
}

export function getPixelmapRenderingHints(ead: EadDocument): RenderingHint[] {
    const hints = ead?.rendering?.nominal_pixelmaps;
    return Array.isArray(hints) ? hints.filter(h => h && typeof h.class_value === "string") : [];
}

/** class value → color, from the EAD's annotation rendering hints. */
export function annotationColorMap(ead: EadDocument): Map<string, string> {
    const map = new Map<string, string>();
    for (const hint of getAnnotationRenderingHints(ead)) {
        if (typeof hint.color === "string") map.set(hint.class_value, hint.color);
    }
    return map;
}

/** class value → color, from the EAD's nominal-pixelmap rendering hints. */
export function pixelmapColorMap(ead: EadDocument): Map<string, string> {
    const map = new Map<string, string>();
    for (const hint of getPixelmapRenderingHints(ead)) {
        if (typeof hint.color === "string") map.set(hint.class_value, hint.color);
    }
    return map;
}

// ── xOpat interop ───────────────────────────────────────────────────────────

/**
 * EMPAIA ROI type → the xOpat annotation factory that draws it.
 * A `circle` becomes an ellipse constrained to rx === ry on export
 * (see `convertor.ts`); xOpat has no dedicated circle factory.
 */
export const ROI_TYPE_TO_FACTORY: Record<EadAnnotationType, string> = {
    rectangle: "rect",
    polygon: "polygon",
    circle: "ellipse",
    point: "point",
    line: "line",
    arrow: "arrow",
};

export function factoryForRoiType(type: EadAnnotationType): string {
    return ROI_TYPE_TO_FACTORY[type] ?? "rect";
}

// ── classes ─────────────────────────────────────────────────────────────────

/** The global class the workbench attaches to every `is_roi` annotation. */
export const GLOBAL_ROI_CLASS = "org.empaia.global.v1.classes.roi";

/** One leaf of the EAD `classes` tree, with its fully qualified value. */
export interface EadClass { value: string; name: string; description?: string }

/**
 * Every class the EAD declares, flattened to qualified values
 * (`<namespace>.classes.<path>`). A node with a `name` is a leaf; anything else
 * is a group whose children carry the path on.
 */
export function eadClasses(ead: EadDocument | undefined): EadClass[] {
    const out: EadClass[] = [];
    if (!ead?.namespace || !ead.classes || typeof ead.classes !== "object") return out;
    const visit = (node: any, path: string, depth: number) => {
        if (depth > 16) return;
        for (const [key, child] of Object.entries(node ?? {})) {
            if (!child || typeof child !== "object") continue;
            const value = `${path}.${key}`;
            if (typeof (child as any).name === "string") {
                out.push({ value, name: (child as any).name, description: (child as any).description });
            } else {
                visit(child, value, depth + 1);
            }
        }
    };
    visit(ead.classes, `${ead.namespace}.classes`, 0);
    return out;
}

/**
 * The name to SHOW for a class value: what the EAD (or `known`, e.g. the
 * server's class namespaces) calls it, else the last path segment made
 * readable (`tumorCell` → "Tumor cell"). Never the raw dotted value — that is
 * an identifier, not a label.
 */
export function classLabel(
    ead: EadDocument | undefined, value: unknown, known?: ReadonlyMap<string, string>,
): string {
    const v = String(value ?? "");
    if (!v) return "";
    const named = known?.get(v) ?? eadClasses(ead).find(c => c.value === v)?.name;
    if (named) return named;
    const words = (v.split(".").pop() ?? v)
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .toLowerCase();
    return words.replace(/^./, c => c.toUpperCase());
}
