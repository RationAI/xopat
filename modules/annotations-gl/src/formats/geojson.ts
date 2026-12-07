/**
 * GeoJSON in image-pixel coordinates, laid out like the `annotations` module's
 * `geo-json` format: native properties on each Feature, presets as
 * geometry-less Features. Exact shape parameters (rect/ellipse/text) travel in
 * `properties.xopatParams` so they round-trip without fitting.
 */
import {normalizeColor, sanitizeMeta} from "../presets";
import {normalizeRecord, sanitizeComments, zRangeOfPlane} from "../records";
import {isFiniteRing} from "../geometry";
import type {AnnotationRecord, GLAnnotationModel, LayerRecord, PresetRecord, ShapeCode} from "../types";
import {Shape} from "../types";
import {KINDS, shapeFromOutline} from "../kinds";
import type {DecodeResult} from "./native";
import {PROPS} from "../props";

const r2 = (v: number) => Math.round(v * 100) / 100;

function pairs(r: ArrayLike<number>): number[][] {
    const out: number[][] = [];
    for (let i = 0; i + 1 < r.length; i += 2) out.push([r2(r[i]), r2(r[i + 1])]);
    return out;
}

function closed(r: ArrayLike<number>): number[][] {
    const p = pairs(r);
    if (p.length && (p[0][0] !== p[p.length - 1][0] || p[0][1] !== p[p.length - 1][1])) p.push([p[0][0], p[0][1]]);
    return p;
}

function geometryOf(rec: AnnotationRecord): any {
    const kind = KINDS.get(rec.type);
    if (!kind || (!rec.rings.length && kind.base !== "text")) return null;
    switch (kind.base) {
        case "area":
            // Even-odd rings in one Polygon, like the annotations module writes it.
            return {type: "Polygon", coordinates: (kind.multiRing ? rec.rings : rec.rings.slice(0, 1)).map(closed)};
        case "path":
            return kind.multiRing && rec.rings.length > 1
                ? {type: "MultiLineString", coordinates: rec.rings.map(pairs)}
                : {type: "LineString", coordinates: pairs(rec.rings[0])};
        default: {
            const p: any = rec.params ?? {x: rec.rings[0]?.[0], y: rec.rings[0]?.[1]};
            return {type: "Point", coordinates: [r2(p.x), r2(p.y)]};
        }
    }
}

export function encodeGeoJSON(model: GLAnnotationModel, withPresets = true): string {
    const layers = new Map<string, LayerRecord>(model.layers.map(l => [l.id, l]));
    const presetColor = new Map(model.presets.map(p => [p.presetID, p.color]));
    const features: any[] = [];
    for (const rec of model.objects) {
        const geometry = geometryOf(rec);
        if (!geometry) continue;
        const kindId = rec.foreign?.kind ?? KINDS.idOf(rec.type);
        const props: Record<string, unknown> = {
            factoryID: kindId,
            type: kindId,
            presetID: rec.presetId,
        };
        const color = presetColor.get(rec.presetId);
        if (color) props.color = color;
        const layer = rec.layerId ? layers.get(rec.layerId) : undefined;
        if (layer) {
            props.layerID = layer.id;
            props.layer = {id: layer.id, name: layer.name, position: layer.position};
        }
        if (rec.foreign) { if (rec.foreign.params) props.xopatParams = {...rec.foreign.params}; }
        else if (rec.params) props.xopatParams = {...rec.params};
        if (rec.uid !== undefined) props.id = rec.uid;
        if (rec.author) props.author = rec.author;
        if (rec.created !== undefined) props.created = rec.created;
        if (rec.comments?.length) props.comments = sanitizeComments(rec.comments);
        if (rec.meta) props.meta = rec.meta;
        if (rec.label !== undefined) props.label = rec.label;
        if (rec.private) props.private = true;
        if (rec.locked) props.locked = true;
        if (rec.readOnly) props.readOnly = true;
        if (rec.roi) props.roi = true;
        if (rec.zRange) props.zRange = [rec.zRange[0], rec.zRange[1]];
        const persisted = PROPS.persisted(rec.props);
        if (persisted) for (const [k, v] of Object.entries(persisted)) if (!(k in props)) props[k] = v;
        features.push({type: "Feature", geometry, properties: props});
    }
    if (withPresets) {
        const used = new Set(model.objects.map(o => o.presetId));
        for (const p of model.presets) {
            if (used.has(p.presetID)) features.push({type: "Feature", geometry: null, properties: {...p}});
        }
    }
    return JSON.stringify({type: "FeatureCollection", features});
}

function ringFromCoords(c: unknown, dropClosing: boolean): number[] | null {
    if (!Array.isArray(c)) return null;
    const flat: number[] = [];
    for (const p of c) {
        if (!Array.isArray(p) || p.length < 2) return null;
        flat.push(p[0], p[1]);
    }
    if (!isFiniteRing(flat)) return null;
    if (dropClosing && flat.length >= 4 && flat[0] === flat[flat.length - 2] && flat[1] === flat[flat.length - 1]) {
        flat.length -= 2;
    }
    return flat;
}

/** Every ring of a GeoJSON geometry as flat rings, or null when malformed. */
function ringsOfGeometry(g: any): number[][] | null {
    const out: number[][] = [];
    const add = (c: unknown, dropClosing: boolean) => {
        const r = ringFromCoords(c, dropClosing);
        if (r) out.push(r);
        return !!r;
    };
    const c = g?.coordinates;
    switch (g?.type) {
        case "Point": return add([c], false) ? out : null;
        case "MultiPoint":
        case "LineString": return add(c, false) ? out : null;
        case "MultiLineString":
            if (!Array.isArray(c)) return null;
            for (const l of c) if (!add(l, false)) return null;
            return out.length ? out : null;
        case "Polygon":
        case "MultiPolygon": {
            const polys: unknown[] = g.type === "Polygon" ? [c] : (Array.isArray(c) ? c : []);
            for (const poly of polys) {
                if (!Array.isArray(poly)) return null;
                for (const r of poly) if (!add(r, true)) return null;
            }
            return out.length ? out : null;
        }
    }
    return null;
}

function colorOfClassification(c: any): string | null {
    if (!c) return null;
    const v = c.color ?? c.colorRGB;
    if (Array.isArray(v) && v.length >= 3) {
        return "#" + v.slice(0, 3).map((x: unknown) => Math.max(0, Math.min(255, Number(x) | 0)).toString(16).padStart(2, "0")).join("");
    }
    if (typeof v === "number" && Number.isFinite(v)) {
        const n = v & 0xffffff;
        return "#" + n.toString(16).padStart(6, "0");
    }
    return normalizeColor(v);
}

const idStr = (v: unknown) => (typeof v === "string" && v.length <= 256) ? v : (typeof v === "number" && Number.isFinite(v) ? String(v) : undefined);

export function decodeGeoJSON(data: unknown): DecodeResult {
    const json: any = typeof data === "string" ? JSON.parse(data) : data;
    const features: any[] =
        json?.type === "FeatureCollection" && Array.isArray(json.features) ? json.features
            : json?.type === "Feature" ? [json]
                : Array.isArray(json) ? json
                    : json && typeof json === "object" && json.type ? [{type: "Feature", geometry: json, properties: {}}] : [];
    const out: DecodeResult = {objects: [], presets: [], layers: [], skipped: 0, colorHints: {}};
    const presets = new Map<string, PresetRecord>();
    const layers = new Map<string, LayerRecord>();

    const push = (raw: any) => {
        const rec = normalizeRecord(raw);
        if (rec) out.objects.push(rec); else out.skipped++;
    };

    for (const f of features) {
        if (!f || typeof f !== "object") { out.skipped++; continue; }
        const props = f.properties && typeof f.properties === "object" ? f.properties : {};
        if (f.geometry === null || f.geometry === undefined) {
            const presetID = idStr(props.presetID);
            if (presetID) {
                presets.set(presetID, {
                    presetID, color: normalizeColor(props.color) ?? "#808080",
                    factoryID: typeof props.factoryID === "string" ? props.factoryID : "polygon",
                    meta: sanitizeMeta(props.meta) || {},
                });
            }
            continue;
        }
        // Preset: explicit id, else a QuPath-style classification name.
        let presetId = idStr(props.presetID);
        const cls = props.classification;
        if (!presetId && cls && typeof cls.name === "string") {
            presetId = `class:${cls.name.slice(0, 200)}`;
            if (!presets.has(presetId)) {
                presets.set(presetId, {
                    presetID: presetId, color: colorOfClassification(cls) ?? "#808080", factoryID: "polygon",
                    meta: {category: {name: "Category", value: cls.name.slice(0, 256)}},
                });
            }
        }
        presetId = presetId ?? "";
        const c = normalizeColor(props.color);
        if (presetId && c && !out.colorHints[presetId]) out.colorHints[presetId] = c;
        const layerRec = props.layer && typeof props.layer === "object" ? props.layer : undefined;
        const layerId = idStr(props.layerID) ?? idStr(layerRec?.id);
        if (layerId && !layers.has(layerId)) {
            layers.set(layerId, {
                id: layerId, name: typeof layerRec?.name === "string" ? layerRec.name.slice(0, 256) : layerId,
                position: typeof layerRec?.position === "number" ? layerRec.position : layers.size,
            });
        }
        const common = {
            presetId, layerId,
            uid: props.id, author: props.author, created: props.created, comments: props.comments,
            meta: props.meta, label: props.label,
            private: props.private === true, locked: props.locked === true || props.isLocked === true,
            readOnly: props.readOnly === true,
            roi: props.roi === true,
            // A QuPath-style single plane is read too (see qupath.ts).
            zRange: props.zRange ?? zRangeOfPlane(f.geometry?.plane ?? f.plane ?? props.plane),
            props,
        };
        const xp = props.xopatParams && typeof props.xopatParams === "object" ? props.xopatParams : undefined;
        const kind = KINDS.byId(props.factoryID);
        const declared = kind?.builtin ? kind.code : undefined;
        const g = f.geometry;
        if (kind && !kind.builtin) {
            // A kind registered by an extension: it validates its own parameters.
            const rings = ringsOfGeometry(g);
            if (rings) push({...common, type: kind.code, rings, params: xp});
            else out.skipped++;
            continue;
        }
        if (!kind && typeof props.factoryID === "string") (common as any).foreign = {kind: props.factoryID, params: xp};
        switch (g?.type) {
            case "Point": {
                const ring = ringFromCoords([g.coordinates], false);
                if (!ring) { out.skipped++; break; }
                if (declared === Shape.TEXT) {
                    push({...common, type: Shape.TEXT, rings: [],
                        params: {x: ring[0], y: ring[1], fontSize: xp?.fontSize ?? props.fontSize,
                            text: typeof (xp?.text ?? props.text) === "string" ? (xp?.text ?? props.text) : ""}});
                } else {
                    push({...common, type: Shape.POINT, rings: [ring], params: {x: ring[0], y: ring[1]}});
                }
                break;
            }
            case "MultiPoint":
                for (const p of Array.isArray(g.coordinates) ? g.coordinates : []) {
                    const ring = ringFromCoords([p], false);
                    if (ring) push({...common, type: Shape.POINT, rings: [ring], params: {x: ring[0], y: ring[1]}});
                    else out.skipped++;
                }
                break;
            case "LineString": {
                const ring = ringFromCoords(g.coordinates, false);
                if (!ring) { out.skipped++; break; }
                const t: ShapeCode = declared === Shape.LINE || declared === Shape.ARROW || declared === Shape.ANGLE
                    ? declared : Shape.POLYLINE;
                push({...common, type: t, rings: [ring]});
                break;
            }
            case "MultiLineString":
                for (const l of Array.isArray(g.coordinates) ? g.coordinates : []) {
                    const ring = ringFromCoords(l, false);
                    if (ring) push({...common, type: Shape.POLYLINE, rings: [ring]});
                    else out.skipped++;
                }
                break;
            case "Polygon":
            case "MultiPolygon": {
                const polys: unknown[] = g.type === "Polygon" ? [g.coordinates] : (Array.isArray(g.coordinates) ? g.coordinates : []);
                const rings: number[][] = [];
                let bad = false;
                for (const poly of polys) {
                    if (!Array.isArray(poly)) { bad = true; break; }
                    for (const r of poly) {
                        const ring = ringFromCoords(r, true);
                        if (!ring) { bad = true; break; }
                        rings.push(ring);
                    }
                }
                if (bad || !rings.length) { out.skipped++; break; }
                // A rect or ellipse stays one even when the file lost its parameters or another tool reshaped it.
                const shape = kind?.builtin ? shapeFromOutline(kind, rings, xp) : null;
                if (shape) push({...common, ...shape});
                else if (rings.length === 1) push({...common, type: Shape.POLYGON, rings});
                else push({...common, type: Shape.MULTIPOLYGON, rings});
                break;
            }
            default:
                out.skipped++;
        }
    }
    out.presets = Array.from(presets.values());
    out.layers = Array.from(layers.values());
    return out;
}

export function sniffGeoJSON(json: unknown): number {
    const j: any = json;
    if (!j || typeof j !== "object") return 0;
    if (j.type === "FeatureCollection" || j.type === "Feature") return 0.7;
    if (Array.isArray(j) && j.some(o => o?.type === "Feature")) return 0.6;
    return 0;
}

/** One record as one Feature (per-item persistence). */
export function encodeGeoJSONItem(rec: AnnotationRecord, presetColor?: string): unknown {
    const model: GLAnnotationModel = {
        objects: [rec], layers: [],
        presets: presetColor ? [{presetID: rec.presetId, color: presetColor, factoryID: "polygon", meta: {}}] : [],
    };
    return JSON.parse(encodeGeoJSON(model, false)).features[0];
}

/** One Feature as one record, or undefined when it does not describe an annotation. */
export function decodeGeoJSONItem(raw: unknown): AnnotationRecord | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    return decodeGeoJSON({type: "FeatureCollection", features: [raw]}).objects[0];
}
