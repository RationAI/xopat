/**
 * The workbench's view of the WebGL annotation engine.
 *
 * Everything the integration asks about an annotation — its EMPAIA id, the
 * analysis that produced it, its class, its shape — lives on the engine's record
 * (`record.props` for the EMPAIA linkage, registered with `registerProps`). This
 * file turns a record into the small, plain {@link AnnotationView} the rest of
 * the workbench (and the app-ui plugin) reasons about, and finds annotations by
 * the properties that carry that linkage without scanning a whole slide.
 *
 * No engine code is imported (AGENTS.md §1): the engine is a page singleton,
 * reached through `singletonModule`.
 */

/** Ids the WebGL engine is registered under: `annotations` (`annotations-gl` before the engine rename). */
export const ANNOTATION_ENGINE_IDS = ["annotations", "annotations-gl"] as const;

/** The WebGL annotation engine, when it is the deployment's engine (undefined otherwise). */
export function annotationsEngine(): any {
    const sm = (globalThis as any).singletonModule;
    return ANNOTATION_ENGINE_IDS.map(id => sm?.(id))
        .find((m: any) => m && typeof m.layerFor === "function" && m.active !== false);
}

/**
 * The IO owner id of the annotation engine — its element id, so `annotations-gl`
 * until the engine rename and `annotations` after it. Sink routing, binding
 * claims and format domains must use this, never a literal: a literal
 * `"annotations"` addresses the fabric engine today, so the WebGL engine's
 * writes were never routed to the workbench and a drawn region was never stored.
 */
export function annotationsOwnerId(): string {
    return String(annotationsEngine()?.id ?? ANNOTATION_ENGINE_IDS[0]);
}

/**
 * An annotation as the workbench reads it. A snapshot: build a new one after a
 * change. `incrementId` is the engine's runtime id (unique on the page) under
 * the name the fabric-era code and the app-ui panel use.
 */
export interface AnnotationView {
    id: number;
    incrementId: number;
    presetID: string;
    factoryID: string;
    empaiaId?: string;
    empaiaJobId?: string;
    /** Values an analysis computed for this annotation (transient; `{name: value}`). */
    values?: Record<string, unknown>;
    empaiaCreatorType?: string;
    readOnly: boolean;
    locked: boolean;
    /** Not drawn right now (any visibility owner, filter, hidden class or group). */
    hidden: boolean;
    /** The viewer layer holding it. */
    layer: any;
    viewer: any;
}

/** The EMPAIA linkage properties, as the convertor writes them on a native object. */
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * Plain view of one annotation of `layer`, or undefined when it is not there.
 * `knownEmpaiaId` answers for annotations whose server id was learned this
 * session (a fresh drawing persisted by the sink carries it only in the engine's
 * `uid`, which may also be an unrelated id from a file — so it is not trusted).
 */
export function viewOf(gl: any, layer: any, id: number,
                       knownEmpaiaId?: (id: number) => string | undefined): AnnotationView | undefined {
    const rec = layer?.get?.(id);
    if (!rec) return undefined;
    const props = rec.props || {};
    return {
        id: rec.id,
        incrementId: rec.id,
        presetID: rec.presetId ?? "",
        factoryID: gl?.kind?.(rec.type)?.id ?? "",
        empaiaId: str(props.empaiaId) ?? knownEmpaiaId?.(rec.id),
        empaiaJobId: str(props.empaiaJobId),
        values: props.empaiaValues && typeof props.empaiaValues === "object" ? props.empaiaValues as Record<string, unknown> : undefined,
        empaiaCreatorType: str(props.empaiaCreatorType),
        readOnly: rec.readOnly === true,
        locked: rec.locked === true,
        hidden: typeof layer.isHidden === "function" ? layer.isHidden(rec.id) : false,
        layer,
        viewer: layer.viewer,
    };
}

/**
 * Ids of a layer's annotations carrying any of `props`. Sparse: the cost follows
 * the annotations that carry one (`idsWithProp`), not the slide's total.
 */
export function idsWithAnyProp(layer: any, props: string[]): number[] {
    if (typeof layer?.idsWithProp !== "function") return [];
    const out = new Set<number>();
    for (const name of props) for (const id of layer.idsWithProp(name)) out.add(id);
    return [...out];
}

/**
 * The native (fabric-shaped) form of what the IO pipeline hands a guard: the
 * engine's record for a change it is about to make, or already a native object.
 * The EMPAIA mapping (`isExportable`, `nativeToEmpaia`) reads the native form.
 */
export function nativeOf(gl: any, item: any): any {
    if (!item || typeof item !== "object" || typeof item.type !== "number") return item;
    const encode = gl?.constructor?.fabric?.encodeNativeObject;
    if (typeof encode !== "function") return item;
    try {
        return encode(item, { presetColor: () => undefined, layer: () => undefined });
    } catch {
        return item;
    }
}

/** Union bounding box of image-space boxes, or undefined when none is finite. */
export function unionBounds(boxes: Array<{ minX: number; minY: number; maxX: number; maxY: number } | null | undefined>):
    { minX: number; minY: number; maxX: number; maxY: number } | undefined {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const b of boxes) {
        if (!b || ![b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite)) continue;
        minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY);
        maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY);
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : undefined;
}
