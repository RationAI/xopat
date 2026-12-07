/**
 * Wire shapes of the scripting namespaces ↔ module records.
 *
 * Scripts (and the assistants that write them) get a small, self-describing
 * JSON shape per annotation kind instead of flat coordinate rings. Everything
 * coming from a script is untrusted: geometry is parsed here into finite
 * numbers, and the result still goes through `normalizeRecord` in the layer.
 * Pure — unit-testable in Node.
 */
import type {AnnotationComment, AnnotationRecord, Bounds, LayerRecord, MetaEntry, ShapeCode} from "../types";
import {KINDS, kindFromWire, kindToWire} from "../kinds";
import type {LabelValue, Metrics} from "../labels";

export const DEFAULT_PAGE = 200;
export const MAX_PAGE = 2000;
/** Creating more than this many annotations in one call asks the user first. */
export const BULK_CONSENT_ABOVE = 10;

export type WirePoint = [number, number];

export interface WireBox { x: number; y: number; width: number; height: number; }

export interface WireAnnotation {
    id: number;
    uid?: string | number;
    kind: string;
    presetId: string;
    layerId?: string;
    zRange?: [number, number];
    geometry?: Record<string, unknown>;
    bbox?: WireBox;
    private: boolean;
    locked: boolean;
    readOnly: boolean;
    /** A region of interest (by its own flag or by its class). */
    roi?: boolean;
    label?: string | number;
    value?: LabelValue;
    meta?: Record<string, MetaEntry>;
    comments?: AnnotationComment[];
    author?: AnnotationRecord["author"];
    created?: number;
    /** @deprecated fabric-era name of `id`, kept so stored scripts keep running */
    incrementId: number;
    /** @deprecated fabric-era name of `presetId` */
    presetID: string;
    /** @deprecated fabric-era name of `kind` */
    factoryID: string;
}

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function kindOf(type: number): string {
    return KINDS.idOf(type);
}

export function typeOfKind(kind: unknown): ShapeCode | undefined {
    return KINDS.byId(kind)?.code;
}

export function boxToWire(b: Bounds): WireBox {
    return {x: b.minX, y: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY};
}

export function boxFromWire(v: unknown): Bounds | undefined {
    const o = v as any;
    if (!o || typeof o !== "object") return undefined;
    if (fin(o.x) && fin(o.y) && fin(o.width) && fin(o.height)) {
        return {minX: Math.min(o.x, o.x + o.width), minY: Math.min(o.y, o.y + o.height),
            maxX: Math.max(o.x, o.x + o.width), maxY: Math.max(o.y, o.y + o.height)};
    }
    if (fin(o.minX) && fin(o.minY) && fin(o.maxX) && fin(o.maxY)) return {minX: o.minX, minY: o.minY, maxX: o.maxX, maxY: o.maxY};
    return undefined;
}

export function geometryToWire(rec: Pick<AnnotationRecord, "type" | "rings" | "params">): Record<string, unknown> {
    const kind = KINDS.get(rec.type);
    return kind ? kindToWire(kind, rec) : {};
}

/**
 * Script geometry → record geometry, or null when it does not describe the
 * kind. Validity of the shape itself (zero size, too few points) is decided by
 * the layer.
 */
export function geometryFromWire(type: ShapeCode, g: unknown): Pick<AnnotationRecord, "type" | "rings" | "params"> | null {
    const kind = KINDS.get(type);
    const out = kind ? kindFromWire(kind, g) : null;
    return out ? {type, ...out} : null;
}

export function recordToWire(rec: AnnotationRecord, extra: {bbox?: Bounds | null; value?: LabelValue; roi?: boolean} = {},
                             includeGeometry = true): WireAnnotation {
    const out: WireAnnotation = {
        id: rec.id!,
        kind: kindOf(rec.type),
        presetId: rec.presetId,
        private: !!rec.private,
        locked: !!rec.locked,
        readOnly: !!rec.readOnly,
        // Fabric-era names: scripts stored before the engine switch (user actions,
        // assistant snippets) read these. Same values, no extra lookups.
        incrementId: rec.id!,
        presetID: rec.presetId,
        factoryID: kindOf(rec.type),
    };
    if (rec.uid !== undefined) out.uid = rec.uid;
    if (rec.layerId !== undefined) out.layerId = rec.layerId;
    if (rec.zRange) out.zRange = [rec.zRange[0], rec.zRange[1]];
    if (includeGeometry) out.geometry = geometryToWire(rec);
    if (extra.bbox) out.bbox = boxToWire(extra.bbox);
    if (rec.roi || extra.roi) out.roi = true;
    if (rec.label !== undefined) out.label = rec.label;
    if (extra.value) out.value = {text: extra.value.text, source: extra.value.source};
    if (rec.meta) out.meta = rec.meta;
    if (rec.comments?.length) out.comments = rec.comments;
    if (rec.author) out.author = rec.author;
    if (rec.created !== undefined) out.created = rec.created;
    return out;
}

/** Page bounds from untrusted input. */
export function pageOf(input: any): {limit: number; offset: number} {
    const limit = fin(input?.limit) ? Math.max(0, Math.min(MAX_PAGE, Math.floor(input.limit))) : DEFAULT_PAGE;
    const offset = fin(input?.offset) ? Math.max(0, Math.floor(input.offset)) : 0;
    return {limit, offset};
}

/**
 * Meta patch: a key set to `null` is removed, anything else replaces the entry.
 * Values may be given bare (`{grade: 2}`) or as `{name, value}`.
 */
export function mergeMeta(current: Record<string, MetaEntry> | undefined, patch: unknown): Record<string, unknown> {
    const out: Record<string, unknown> = {...(current || {})};
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return out;
    for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
        if (v === null || v === undefined) delete out[k];
        else out[k] = v;
    }
    return out;
}

export function metricsToWire(m: Metrics | null, text: string): Record<string, unknown> {
    return {...(m || {}), text};
}

export function layerToWire(l: LayerRecord & {visible?: boolean; opacity?: number}, activeId: string | undefined): Record<string, unknown> {
    return {id: l.id, name: l.name, position: l.position, visible: l.visible !== false, opacity: l.opacity ?? 1, active: l.id === activeId};
}
