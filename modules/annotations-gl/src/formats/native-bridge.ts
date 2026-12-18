/**
 * Bridge for formats written against the fabric `annotations` module.
 *
 * Such a codec converts between its wire form and that module's native model:
 * `{objects, presets}` of fabric-shaped objects (`factoryID`, `points`,
 * `left`/`top`, …). This module reads and writes that very model
 * (`formats/native.ts`), so the codec can serve it unchanged: on the way out
 * the GL model is turned into the native one before the codec sees it, on the
 * way in the codec's native result is decoded like a native file.
 *
 * Some codecs also ask the annotations module for an object factory — to turn
 * an object into points, or points into an object. `factoryShim` answers those
 * calls from this module's own geometry code, so a codec needs no fabric
 * canvas behind it.
 *
 * Pure apart from the codec it wraps: no DOM, no globals.
 */
import {decodeFabricGeometry, encodeFabricGeometry} from "../fabric-compat";
import {KINDS} from "../kinds";
import {boundsOfRings, rectFromCorners} from "../geometry";
import type {AnnotationRecord, GLAnnotationModel} from "../types";
import {Shape} from "../types";
import {decodeNative, decodeNativeItem, encodeNativeObject, nativeModelOf} from "./native";
import type {EncodeContext} from "./native";

/** A format whose `encode`/`decode` speak the native (fabric-shaped) model. Same fields as an `IOFormat`. */
export interface NativeFormat {
    id: string;
    title: string | (() => string);
    description?: string | (() => string);
    extensions: string[];
    contentType?: string;
    binary?: boolean;
    lossy?: string | (() => string);
    options?: Record<string, unknown>;
    traits?: Record<string, unknown>;
    encode?(model: any, fctx: any): unknown;
    decode?(data: any, fctx: any): unknown;
    encodeItem?(item: any, fctx: any): unknown;
    decodeItem?(raw: any, fctx: any): unknown;
    sniff?(data: any, hint: any): number;
}

type PointConverter = (x: number, y: number) => unknown;
const asObject: PointConverter = (x, y) => ({x, y});

/** Points of the first ring of a native object (every ring for a multipolygon), through `convert`. */
function pointsOf(obj: any, convert: PointConverter): unknown[] | undefined {
    const g = decodeFabricGeometry(obj);
    if (!g) return undefined;
    const ring = (r: ArrayLike<number>) => {
        const out: unknown[] = [];
        for (let i = 0; i + 1 < r.length; i += 2) out.push(convert(r[i], r[i + 1]));
        return out;
    };
    if (g.type === Shape.MULTIPOLYGON) return g.rings.map(ring);
    if (g.rings[0]?.length) return ring(g.rings[0]);
    const p: any = g.params;
    return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? [convert(p.x, p.y)] : [];
}

const xy = (p: any): [number, number] | null => {
    const x = Array.isArray(p) ? p[0] : p?.x, y = Array.isArray(p) ? p[1] : p?.y;
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
};

/** A native object of the given kind from what a codec hands a factory: points, `[x1, y1, x2, y2]`, or `{x, y, text}`. */
function createNative(kindId: string, parameters: any, options: any): Record<string, unknown> | null {
    const kind = KINDS.byId(kindId);
    if (!kind) return null;
    let rings: number[][] = [], params: any;
    if (Array.isArray(parameters) && parameters.length && parameters.every(v => typeof v === "number")) {
        // Flat numbers: a line's `[x1, y1, x2, y2]`.
        rings = [parameters.slice()];
    } else if (Array.isArray(parameters) && Array.isArray(parameters[0]) && xy(parameters[0][0])) {
        // Rings of points: a multipolygon.
        rings = parameters.map((ring: unknown[]) => ring.flatMap(p => xy(p) ?? []));
    } else if (Array.isArray(parameters)) {
        rings = [parameters.flatMap(p => xy(p) ?? [])];
    } else if (parameters && typeof parameters === "object") {
        const p = xy(parameters) ?? xy({x: parameters.left, y: parameters.top});
        if (!p) return null;
        rings = [[p[0], p[1]]];
        params = {x: p[0], y: p[1]};
        if (kind.base === "text") {
            params.text = String(parameters.text ?? "");
            params.fontSize = Number.isFinite(parameters.fontSize) ? parameters.fontSize : 16;
            rings = [];
        }
    } else {
        return null;
    }
    if (kind.base === "marker" && !params && rings[0]?.length >= 2) params = {x: rings[0][0], y: rings[0][1]};
    // Shapes kept as parameters are rebuilt from the outline a codec hands over.
    if (!params && rings[0]?.length >= 6 && (kind.id === "rect" || kind.id === "ellipse")) {
        if (kind.id === "rect") {
            params = rectFromCorners(rings[0]);
        } else {
            const b = boundsOfRings(rings);
            params = {cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, rx: (b.maxX - b.minX) / 2, ry: (b.maxY - b.minY) / 2, angle: 0};
        }
    }
    return {...(options && typeof options === "object" ? options : {}), ...encodeFabricGeometry(kind.code, rings, params), factoryID: kind.id};
}

/**
 * Stand-in for the part of the annotations module a codec reaches through
 * `fctx.context.module`: object factories by id and the default class.
 */
export function factoryShim(defaultPresetId: () => string): Record<string, unknown> {
    const defaults = () => ({presetID: defaultPresetId()});
    const factory = (id: string) => {
        if (!KINDS.byId(id)) return undefined;
        return {
            factoryID: id,
            toPointArray: (obj: any, convert: PointConverter = asObject) => pointsOf(obj, convert),
            fromPointArray: (points: unknown[], deconvert: (p: any) => unknown = p => p) => points.map(deconvert),
            create: (parameters: unknown, options: unknown) => createNative(id, parameters, options),
            getDescription: () => id,
        };
    };
    return {
        getAnnotationObjectFactory: factory,
        get polygonFactory() { return factory("polygon"); },
        presets: {
            get: defaults,
            getCommonProperties: (preset?: {presetID?: string}) => ({presetID: preset?.presetID ?? defaultPresetId()}),
            randomColorHexString: () => "#808080",
        },
    };
}

export interface BridgeDeps {
    version: string;
    /** The class objects get when a file names none. */
    defaultPresetId(): string;
    /** The viewer a conversion is for, when the pipeline knows one. */
    viewerFor?(fctx: any): unknown;
}

/** The `IOFormat` to register under this module's domain for a native-model codec. */
export function bridgeNativeFormat(domain: string, format: NativeFormat, deps: BridgeDeps): Record<string, unknown> {
    const shim = factoryShim(deps.defaultPresetId);
    // The codec asks `fctx.context.module` for factories; it gets the shim, never the fabric module.
    const withContext = (fctx: any) => ({
        ...(fctx || {}),
        options: fctx?.options ?? {},
        context: {...(fctx?.context || {}), module: shim, viewer: fctx?.context?.viewer ?? deps.viewerFor?.(fctx)},
    });
    const itemContext = (model?: GLAnnotationModel): EncodeContext => ({
        presetColor: id => model?.presets.find(p => p.presetID === id)?.color,
        layer: id => model?.layers.find(l => l.id === id),
    });
    const out: Record<string, unknown> = {
        domain, id: format.id, title: format.title, description: format.description, extensions: format.extensions,
        contentType: format.contentType, binary: format.binary, lossy: format.lossy, options: format.options, traits: format.traits,
    };
    if (format.encode) {
        out.encode = (model: GLAnnotationModel, fctx: any) =>
            format.encode!(nativeModelOf(model, deps.version, fctx?.options?.exportsPresets !== false), withContext(fctx));
    }
    if (format.decode) {
        out.decode = async (data: unknown, fctx: any) => {
            const native: any = await format.decode!(data, withContext(fctx));
            const model: any = decodeNative(native);
            // Column batches are already this engine's shape (no fabric objects to
            // convert); `addColumns` validates each one when it is ingested.
            if (Array.isArray(native?.columns)) model.columns = native.columns;
            return model;
        };
    }
    if (format.encodeItem) {
        out.encodeItem = (rec: AnnotationRecord, fctx: any) => format.encodeItem!(encodeNativeObject(rec, itemContext()), withContext(fctx));
    }
    if (format.decodeItem) {
        out.decodeItem = (raw: unknown, fctx: any) => {
            const native = format.decodeItem!(raw, withContext(fctx));
            return native ? decodeNativeItem(native) : undefined;
        };
    }
    if (format.sniff) out.sniff = (data: unknown, hint: unknown) => format.sniff!(data, hint);
    return out;
}
