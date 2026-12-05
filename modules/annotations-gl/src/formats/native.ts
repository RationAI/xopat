/**
 * Native xOpat annotation format (the fabric-shaped JSON the `annotations`
 * module reads and writes). Files round-trip between the two modules.
 */
import {decodeFabricGeometry, encodeFabricGeometry} from "../fabric-compat";
import {normalizeColor, sanitizeMeta} from "../presets";
import {normalizeRecord, sanitizeComments} from "../records";
import type {AnnotationRecord, GLAnnotationModel, LayerRecord, PresetRecord} from "../types";
import {Shape} from "../types";
import {KINDS, fallbackType} from "../kinds";
import {isFiniteRing} from "../geometry";
import {PROPS} from "../props";

export interface DecodeResult extends GLAnnotationModel {
    skipped: number;
    /** colour hint per preset id for presets the file references but does not define */
    colorHints: Record<string, string>;
}

const MAX_OBJECTS = 20_000_000;

function idString(v: unknown): string | undefined {
    if (typeof v === "string" && v.length && v.length <= 256) return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    return undefined;
}

export function decodeNative(data: unknown): DecodeResult {
    const json: any = typeof data === "string" ? JSON.parse(data) : data;
    const list: unknown[] = Array.isArray(json) ? json : Array.isArray(json?.objects) ? json.objects : [];
    if (list.length > MAX_OBJECTS) throw new Error("Too many annotations in one file.");
    const out: DecodeResult = {objects: [], presets: [], layers: [], skipped: 0, colorHints: {}};
    const layerById = new Map<string, LayerRecord>();

    if (!Array.isArray(json) && Array.isArray(json?.presets)) {
        for (const p of json.presets) {
            const presetID = idString(p?.presetID);
            if (!presetID) continue;
            out.presets.push({
                presetID,
                color: normalizeColor(p.color) ?? "#808080",
                factoryID: typeof p.factoryID === "string" ? p.factoryID : "polygon",
                meta: sanitizeMeta(p.meta) || {},
            });
        }
    }
    if (!Array.isArray(json) && Array.isArray(json?.layers)) {
        for (const l of json.layers) {
            const id = idString(l?.id);
            if (!id) continue;
            layerById.set(id, {
                id, name: typeof l.name === "string" ? l.name.slice(0, 256) : id,
                position: typeof l.position === "number" && Number.isFinite(l.position) ? l.position : layerById.size,
            });
        }
    }
    if (!Array.isArray(json)) {
        const a = idString(json?.activeLayerId);
        if (a) out.activeLayerId = a;
    }

    for (const o of list) {
        if (!o || typeof o !== "object") { out.skipped++; continue; }
        const obj = o as any;
        let g;
        let foreign: unknown;
        try {
            if (obj.type === GL_KIND) {
                const decoded = decodeGLKind(obj);
                g = decoded?.geometry ?? null;
                foreign = decoded?.foreign;
            } else {
                g = decodeFabricGeometry(obj);
            }
        } catch {
            g = null;
        }
        if (!g) { out.skipped++; continue; }
        const presetId = idString(obj.presetID) ?? "";
        const layerRec = obj.layer && typeof obj.layer === "object" ? obj.layer : undefined;
        const layerId = idString(obj.layerID) ?? idString(layerRec?.id);
        if (layerId && layerRec && !layerById.has(layerId)) {
            layerById.set(layerId, {
                id: layerId, name: typeof layerRec.name === "string" ? layerRec.name.slice(0, 256) : layerId,
                position: typeof layerRec.position === "number" ? layerRec.position : layerById.size,
            });
        }
        const params: any = g.params;
        if (g.type === Shape.TEXT && params) params.text = String(params.text ?? "");
        const rec = normalizeRecord({
            type: g.type,
            presetId,
            layerId,
            rings: g.rings,
            params,
            uid: obj.id,
            private: obj.private === true,
            locked: obj.locked === true,
            readOnly: obj.readOnly === true,
            roi: obj.roi === true,
            author: obj.author,
            created: obj.created,
            comments: obj.comments,
            meta: obj.meta,
            label: obj.label,
            sessionID: obj.sessionID,
            foreign,
            zRange: obj.zRange,
            // Custom properties sit on the object itself, like the fabric module writes them.
            props: obj,
            // …and whatever no owner on this page declared is carried, not lost.
            carry: obj,
        });
        if (!rec) { out.skipped++; continue; }
        if (presetId && !out.colorHints[presetId]) {
            const c = normalizeColor(obj.color) ?? normalizeColor(obj.stroke);
            if (c) out.colorHints[presetId] = c;
        }
        out.objects.push(rec);
    }
    out.layers = Array.from(layerById.values());
    return out;
}

/**
 * Kinds without a fabric counterpart (registered by an extension) are written
 * as plain rings + parameters. The fabric `annotations` module skips them; this
 * module reads them back, also when the kind is not registered on that page.
 */
const GL_KIND = "gl-kind";
const round2 = (v: number) => Math.round(v * 100) / 100;

function encodeGLKind(rec: AnnotationRecord): Record<string, unknown> {
    const kind = KINDS.get(rec.type);
    return {
        type: GL_KIND,
        factoryID: rec.foreign?.kind ?? kind?.id,
        glBase: kind?.base,
        glRings: rec.rings.map(r => Array.from(r, round2)),
        glParams: rec.foreign ? rec.foreign.params : rec.params,
    };
}

function decodeGLKind(o: any): {geometry: {type: number; rings: number[][]; params?: any}; foreign?: unknown} | null {
    if (!Array.isArray(o.glRings) || o.glRings.length > 100_000) return null;
    const rings: number[][] = [];
    for (const r of o.glRings) {
        if (!isFiniteRing(r)) return null;
        rings.push(r);
    }
    const params = o.glParams && typeof o.glParams === "object" ? {...o.glParams} : undefined;
    const kind = KINDS.byId(o.factoryID);
    if (kind && !kind.builtin) return {geometry: {type: kind.code, rings, params}};
    if (!rings.length) return null;
    const type = fallbackType(o.glBase, rings.length);
    return {
        geometry: {type, rings, params: type === Shape.POINT ? {x: rings[0][0], y: rings[0][1]} : undefined},
        foreign: {kind: o.factoryID, params},
    };
}

export interface EncodeContext {
    presetColor(presetId: string): string | undefined;
    layer(layerId: string | undefined): LayerRecord | undefined;
}

export function encodeNativeObject(rec: AnnotationRecord, ctx: EncodeContext): Record<string, unknown> {
    const kind = KINDS.get(rec.type);
    const o: Record<string, unknown> = kind?.builtin && !rec.foreign
        ? {...encodeFabricGeometry(rec.type, rec.rings, rec.params), factoryID: kind.id}
        : encodeGLKind(rec);
    o.presetID = rec.presetId;
    const color = ctx.presetColor(rec.presetId);
    if (color) o.color = color;
    const layer = ctx.layer(rec.layerId);
    if (layer) {
        o.layerID = layer.id;
        o.layer = {id: layer.id, name: layer.name, position: layer.position};
    }
    if (rec.uid !== undefined) o.id = rec.uid;
    if (rec.author) o.author = rec.author;
    if (rec.created !== undefined) o.created = rec.created;
    if (rec.comments?.length) o.comments = sanitizeComments(rec.comments);
    if (rec.meta) o.meta = rec.meta;
    if (rec.label !== undefined) o.label = rec.label;
    if (rec.sessionID !== undefined) o.sessionID = rec.sessionID;
    if (rec.private) o.private = true;
    if (rec.locked) o.locked = true;
    if (rec.readOnly) o.readOnly = true;
    if (rec.roi) o.roi = true;
    if (rec.zRange) o.zRange = [rec.zRange[0], rec.zRange[1]];
    const persisted = PROPS.persisted(rec.props);
    if (persisted) for (const [k, v] of Object.entries(persisted)) if (!(k in o)) o[k] = v;
    if (rec.carry) for (const [k, v] of Object.entries(rec.carry)) if (!(k in o)) o[k] = v;
    return o;
}

/**
 * The native (fabric-shaped) model of a GL model, as an object. Classes are
 * the used ones — or all of them when the model carries no annotations, which
 * is how a classes-only export is asked for.
 */
export function nativeModelOf(model: GLAnnotationModel, version: string, withPresets = true): Record<string, unknown> {
    const presets = new Map<string, PresetRecord>(model.presets.map(p => [p.presetID, p]));
    const layers = new Map<string, LayerRecord>(model.layers.map(l => [l.id, l]));
    const ctx: EncodeContext = {
        presetColor: id => presets.get(id)?.color,
        layer: id => (id ? layers.get(id) : undefined),
    };
    const used = new Set(model.objects.map(o => o.presetId));
    return {
        metadata: {version, created: Date.now(), source: "annotations-gl"},
        objects: model.objects.map(o => encodeNativeObject(o, ctx)),
        layers: model.layers,
        activeLayerId: model.activeLayerId,
        presets: withPresets ? (model.objects.length ? model.presets.filter(p => used.has(p.presetID)) : model.presets) : undefined,
    };
}

export function encodeNative(model: GLAnnotationModel, version: string, withPresets = true): string {
    return JSON.stringify(nativeModelOf(model, version, withPresets));
}

/** Confidence that the data is the native format (0..1). */
export function sniffNative(json: unknown): number {
    if (Array.isArray(json)) return json.some(o => (o as any)?.type === "Feature") ? 0 : 0.4;
    if (!json || typeof json !== "object") return 0;
    const j = json as any;
    if (!Array.isArray(j.objects) && !Array.isArray(j.presets)) return 0;
    return j.metadata ? 0.95 : 0.8;
}

/** One native object as one record, or undefined when it does not describe an annotation. */
export function decodeNativeItem(raw: unknown): AnnotationRecord | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    return decodeNative([raw]).objects[0];
}
