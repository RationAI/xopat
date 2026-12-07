/**
 * QuPath annotations: GeoJSON features carrying QuPath's `objectType` and
 * `classification`.
 *
 * QuPath keeps geometry and a class per object, nothing else: text becomes a
 * point, lines, arrows and angles come back as plain polylines, and extra
 * class fields do not survive (the format's `lossy` note says so).
 *
 * Two options matter in practice. QuPath draws a slide without the padding
 * some slide servers add, so coordinates may need shifting by the slide's
 * offset (`addOffset` + `imageCoordinatesOffset`). And QuPath refuses to open
 * a file naming classes it does not know, so foreign classes can be replaced
 * by its own "Ignore*" on export (`trimToDefaultPresets`).
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {AnnotationRecord, GLAnnotationModel, PresetRecord} from "../types";
import {Shape} from "../types";
import {KINDS, shapeFromOutline} from "../kinds";
import {normalizeColor} from "../presets";
import {zRangeOfPlane} from "../records";
import type {DecodeResult} from "./native";

const MAX_FEATURES = 5_000_000;

const preset = (presetID: string, color: string): PresetRecord =>
    ({presetID, color, factoryID: "polygon", meta: {category: {name: "Name", value: presetID}}});

/** The classes a fresh QuPath project knows; safe to name in a file it will open. */
export const QUPATH_CLASSES: readonly PresetRecord[] = Object.freeze([
    preset("Ignore*", "#b4b4b4"), preset("Tumor", "#c80000"), preset("Stroma", "#96c896"), preset("Immune cells", "#a05aa0"),
    preset("Necrosis", "#323232"), preset("Region*", "#0000b4"), preset("Positive", "#fa3e3e"), preset("Negative", "#7070e1"),
]);

export interface QuPathOptions {
    exportsObjects?: boolean;
    /** Shift coordinates by `imageCoordinatesOffset`: subtracted on export, added on import. */
    addOffset?: boolean;
    imageCoordinatesOffset?: {x: number; y: number} | [number, number];
    /** Replace classes QuPath does not know by "Ignore*" on export. */
    trimToDefaultPresets?: boolean;
}

function offsetOf(o: QuPathOptions): {x: number; y: number} {
    const raw: any = o.addOffset ? o.imageCoordinatesOffset : undefined;
    const x = Array.isArray(raw) ? raw[0] : raw?.x, y = Array.isArray(raw) ? raw[1] : raw?.y;
    return Number.isFinite(x) && Number.isFinite(y) ? {x, y} : {x: 0, y: 0};
}

const rgbOf = (hex: string): number[] => {
    const c = normalizeColor(hex) ?? "#808080";
    return [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));
};

const hexOf = (rgb: unknown): string | null => {
    if (!Array.isArray(rgb) || rgb.length < 3 || !rgb.slice(0, 3).every(v => Number.isFinite(v))) return null;
    return "#" + rgb.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
};

export function encodeQuPath(model: GLAnnotationModel, options: QuPathOptions = {}): string {
    const features: unknown[] = [];
    if (options.exportsObjects !== false) {
        const off = offsetOf(options);
        const known = new Set(QUPATH_CLASSES.map(p => p.presetID));
        const presets = new Map(model.presets.map(p => [p.presetID, p]));
        const coords = (ring: number[], closed: boolean) => {
            const out: number[][] = [];
            for (let i = 0; i + 1 < ring.length; i += 2) out.push([ring[i] - off.x, ring[i + 1] - off.y]);
            // A GeoJSON linear ring repeats its first position.
            if (closed && out.length) out.push([...out[0]]);
            return out;
        };
        for (const rec of model.objects) {
            const kind = KINDS.get(rec.type);
            if (!kind) continue;
            let geometry: {type: string; coordinates: unknown};
            if (kind.base === "area") {
                const rings = (kind.multiRing ? rec.rings : rec.rings.slice(0, 1)).filter(r => r.length >= 6);
                if (!rings.length) continue;
                geometry = {type: "Polygon", coordinates: rings.map(r => coords(r, true))};
            } else if (kind.base === "path") {
                if (!rec.rings[0] || rec.rings[0].length < 4) continue;
                geometry = {type: "LineString", coordinates: coords(rec.rings[0], false)};
            } else {
                // A point, or a text (QuPath has no text: its anchor is kept).
                const p: any = rec.params;
                const x = rec.rings[0]?.[0] ?? p?.x, y = rec.rings[0]?.[1] ?? p?.y;
                if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
                geometry = {type: "Point", coordinates: [x - off.x, y - off.y]};
            }
            const properties: Record<string, unknown> = {objectType: "annotation"};
            let cls = presets.get(rec.presetId);
            if (options.trimToDefaultPresets && (!cls || !known.has(String(cls.meta?.category?.value ?? cls.presetID)))) cls = QUPATH_CLASSES[0];
            if (cls) properties.classification = {name: String(cls.meta?.category?.value ?? cls.presetID), color: rgbOf(cls.color)};
            // Only an outline is written: the hint lets the reader restore the shape (see `shapeFromOutline`).
            if (kind.id === "ellipse") properties.isEllipse = true;
            else if (kind.id === "rect") properties.isRectangle = true;
            if (rec.locked || rec.readOnly) properties.isLocked = true;
            if (rec.layerId) properties.layer = rec.layerId;
            // QuPath's ROIs sit on one plane; a range keeps its first.
            if (rec.zRange) (geometry as any).plane = {c: -1, z: rec.zRange[0], t: 0};
            features.push({type: "Feature", geometry, properties});
        }
    }
    return JSON.stringify({type: "FeatureCollection", features});
}

export function decodeQuPath(data: unknown, options: QuPathOptions = {}): DecodeResult {
    const json: any = typeof data === "string" ? JSON.parse(data) : data instanceof ArrayBuffer || ArrayBuffer.isView(data)
        ? JSON.parse(new TextDecoder().decode(data as ArrayBuffer)) : data;
    const features: any[] = Array.isArray(json) ? json : json?.type === "FeatureCollection" ? (json.features || [])
        : json?.type === "Feature" ? [json] : [];
    if (features.length > MAX_FEATURES) throw new Error("Too many annotations in one file.");
    const off = offsetOf(options);
    const result: DecodeResult = {objects: [], presets: [], layers: [], skipped: 0, colorHints: {}};
    const presets = new Map<string, PresetRecord>();
    const builtin = new Map(QUPATH_CLASSES.map(p => [p.presetID, p]));

    const flat = (list: unknown, closed: boolean): number[] | null => {
        if (!Array.isArray(list)) return null;
        const out: number[] = [];
        for (const p of list) {
            if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
            out.push(p[0] + off.x, p[1] + off.y);
        }
        // Drop the repeated closing position of a linear ring.
        if (closed && out.length >= 8 && out[0] === out[out.length - 2] && out[1] === out[out.length - 1]) out.length -= 2;
        return out;
    };
    /** Geometries of one feature as records without a class; null marks a broken geometry. */
    const shapes = (g: any): (Pick<AnnotationRecord, "type" | "rings" | "params"> | null)[] => {
        if (!g || typeof g !== "object") return [null];
        switch (g.type) {
            case "Point": {
                const c = g.coordinates;
                if (!Array.isArray(c) || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) return [null];
                const x = c[0] + off.x, y = c[1] + off.y;
                return [{type: Shape.POINT, rings: [[x, y]], params: {x, y}}];
            }
            case "LineString": {
                const ring = flat(g.coordinates, false);
                return [ring && ring.length >= 4 ? {type: Shape.POLYLINE, rings: [ring]} : null];
            }
            case "Polygon": {
                if (!Array.isArray(g.coordinates)) return [null];
                const rings = g.coordinates.map((r: unknown) => flat(r, true));
                if (!rings.length || rings.some((r: number[] | null) => !r || r.length < 6)) return [null];
                return [{type: rings.length > 1 ? Shape.MULTIPOLYGON : Shape.POLYGON, rings}];
            }
            case "MultiPoint": case "MultiLineString": case "MultiPolygon": {
                const type = g.type.slice(5);
                return Array.isArray(g.coordinates) ? g.coordinates.flatMap((c: unknown) => shapes({type, coordinates: c})) : [null];
            }
            case "GeometryCollection":
                return Array.isArray(g.geometries) ? g.geometries.flatMap(shapes) : [null];
        }
        return [null];
    };

    for (const feature of features) {
        const props = feature?.properties && typeof feature.properties === "object" ? feature.properties : {};
        // The class: QuPath's classification, else the object's own name.
        let presetId = "";
        const cls = props.classification;
        const name = typeof cls?.name === "string" && cls.name ? cls.name : typeof props.name === "string" ? props.name : "";
        if (name) {
            presetId = name.slice(0, 256);
            if (!presets.has(presetId)) {
                presets.set(presetId, builtin.get(presetId) ?? {
                    presetID: presetId, color: hexOf(cls?.color) ?? "#808080", factoryID: "polygon",
                    meta: {category: {name: "Category", value: presetId}},
                });
            }
        }
        const own = hexOf(props.color);
        const hinted = KINDS.get(props.isEllipse === true ? Shape.ELLIPSE : props.isRectangle === true ? Shape.RECT : -1);
        for (let shape of shapes(feature?.geometry)) {
            if (!shape) { result.skipped++; continue; }
            if (hinted && shape.type === Shape.POLYGON) shape = shapeFromOutline(hinted, shape.rings) ?? shape;
            const rec: AnnotationRecord = {...shape, presetId};
            if (props.isLocked === true) rec.locked = true;
            const z = zRangeOfPlane(feature?.geometry?.plane ?? feature?.plane ?? props.plane);
            if (z) rec.zRange = z;
            result.objects.push(rec);
            if (presetId && own && !result.colorHints[presetId]) result.colorHints[presetId] = own;
        }
    }
    result.presets = Array.from(presets.values());
    return result;
}

/** Confidence that the parsed JSON is a QuPath export (0..1). */
export function sniffQuPath(json: unknown): number {
    if (!json || typeof json !== "object") return 0;
    const j: any = json;
    const features: any[] | null = Array.isArray(j) ? j : j.type === "FeatureCollection" ? (j.features || []) : j.type === "Feature" ? [j] : null;
    if (!features || !features.length) return 0;
    if (features.slice(0, 20).some(f => f?.properties?.objectType)) return 0.9;
    // A bare list of features is something only this format reads.
    return Array.isArray(j) && features[0]?.type === "Feature" ? 0.5 : 0.1;
}
