/**
 * Object factories of the fabric engine, over the WebGL engine's kinds.
 *
 * A factory made annotations (`create`), converted them to points and back and
 * measured them. Here every built-in factory id maps to the engine kind of the
 * same id; creation produces a *detached* annotation object holding the
 * fabric-shaped data, which becomes a real annotation once it is added to a
 * canvas. Interactive creation (`initCreate` & co.) belongs to the engine's
 * tools now: those calls switch to the tool of the factory.
 */
import {gl, glStatics} from "./env";
import {LOG} from "./log";
import {LegacyAnnotation, makeProxy, unwrap} from "./objects";

export const BUILTIN_FACTORY_IDS = ["rect", "ellipse", "text", "point", "line", "polygon", "polyline",
    "group", "multipolygon", "angle", "arrow"] as const;

/** fabric type of each built-in factory (what `object.type` said). */
export const FABRIC_TYPE: Record<string, string> = {
    rect: "rect", ellipse: "ellipse", text: "i-text", point: "ellipse", line: "line", polygon: "polygon",
    polyline: "polyline", group: "group", multipolygon: "path", angle: "polyline", arrow: "group",
};

/** A factory's `fabricStructure()` → the kind base a custom factory is drawn with. */
function baseOfStructure(structure: unknown): "area" | "path" | "marker" {
    const s = Array.isArray(structure) ? structure[0] : structure;
    if (s === "polyline" || s === "line" || s === "path") return "path";
    if (s === "point" || s === "circle") return "marker";
    return "area";
}

export type PointConverter = (x: number, y: number) => unknown;

const CLOSED = new Set(["rect", "ellipse", "polygon", "multipolygon"]);

/** The fabric-shaped data of an object handed in: one of ours, or a plain serialized object. */
export function nativeOf(obj: any): Record<string, any> {
    const legacy = unwrap(obj);
    if (legacy) return legacy.native();
    return obj && typeof obj === "object" ? obj : {};
}

/** Rings of an object, image px. */
export function ringsOf(obj: any): number[][] {
    const legacy = unwrap(obj);
    const host = legacy?.boundHost;
    if (legacy && host && legacy.boundId !== undefined && !legacy.tombstone) {
        const r = host.layer.ringsOf?.(legacy.boundId);
        if (r) return r;
    }
    const g = glStatics().fabric?.decodeFabricGeometry?.(nativeOf(obj));
    return g?.rings ?? [];
}

function shim(): any {
    const F = glStatics().fabric;
    return F?.factoryShim?.(() => gl()?.activePresetId?.() ?? "") ?? null;
}

export class AnnotationObjectFactory {
    static withObjectPoint = (x: number, y: number) => ({x, y});
    static withArrayPoint = (x: number, y: number) => [x, y];
    static fromObjectPoint = (p: any) => p;
    static fromArrayPoint = (p: any) => ({x: p[0], y: p[1]});
    static LABEL_SOURCE_META_KEY = "labelSource";
    static copiedProperties = ["left", "top", "width", "height", "fill", "isLeftClick", "opacity", "strokeWidth",
        "stroke", "scaleX", "scaleY", "color", "zoomAtCreation", "originalStrokeWidth", "type", "factoryID",
        "hasRotatingPoint", "borderColor", "cornerColor", "borderScaleFactor", "hasControls", "hasBorders",
        "padding", "lockMovementX", "lockMovementY", "meta", "sessionID", "presetID", "layerID", "id", "author",
        "created", "private", "comments", "label", "locked", "readOnly"];
    static necessaryProperties = ["factoryID", "type", "sessionID", "zoomAtCreation", "meta", "presetID", "layerID",
        "layer", "color", "author", "created", "id", "private", "comments", "label", "locked", "readOnly"];
    static geometryProps = ["left", "top", "originX", "originY", "angle", "flipX", "flipY", "scaleX", "scaleY",
        "skewX", "skewY", "width", "height", "strokeWidth", "radius", "rx", "ry", "x1", "y1", "x2", "y2", "points", "path"];

    static parseColor(color: unknown): {r: number; g: number; b: number; a: number} | null {
        if (typeof color !== "string") return null;
        const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color.trim());
        if (!m) return null;
        const n = parseInt(m[1], 16);
        return {r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: m[2] ? parseInt(m[2], 16) / 255 : 1};
    }

    factoryID: string;
    type: string;
    protected _context: any;
    protected _presets: any;

    constructor(context: any, presetManager: any, identifier: string, objectType: string) {
        this._context = context;
        this._presets = presetManager;
        this.factoryID = identifier;
        this.type = objectType;
    }

    title(): string {
        return gl()?.kindTitle?.(this.factoryID) ?? this.factoryID;
    }
    fabricStructure(): string | string[] { return this.type; }
    getIcon(): string { return gl()?.kind?.(this.factoryID)?.icon ?? "ph-shapes"; }
    isEditable(): boolean { return true; }
    isImplicit(): boolean { return false; }
    supportsBrush(): boolean { return this.factoryID === "polygon" || this.factoryID === "multipolygon"; }
    supportsFixedArea(): boolean { return this.factoryID === "rect" || this.factoryID === "ellipse"; }
    supportsMeasurements(): boolean { return this.factoryID !== "arrow" && this.factoryID !== "text"; }
    exports(): boolean { return true; }
    exportsGeometry(): string[] { return AnnotationObjectFactory.geometryProps; }
    hitTolerancePx(): number { return gl()?.settings?.hitTolerancePx ?? 5; }
    minCreateExtentPx(): number { return 4; }
    configure(object: any, _options?: any) { return object; }
    initializeBeforeImport(_object: any) { /* the engine reads fabric data as it is */ }

    getDescription(ofObject?: any): string {
        const legacy = unwrap(ofObject);
        if (legacy?.boundHost && legacy.boundId !== undefined) return legacy.boundHost.layer.describe?.(legacy.boundId) ?? this.title();
        return this.title();
    }

    /** A new, detached annotation object; add it to a canvas to make it an annotation. */
    create(parameters: unknown, options?: unknown): any {
        const p: any = parameters;
        // fabric's rect / ellipse factories take fabric properties, not points.
        if ((this.factoryID === "rect" || this.factoryID === "ellipse") && p && typeof p === "object" && !Array.isArray(p)
            && Number.isFinite(p.left) && Number.isFinite(p.top)) {
            const native = {
                ...(options && typeof options === "object" ? options : {}),
                originX: "left", originY: "top", angle: 0, scaleX: 1, scaleY: 1, strokeWidth: 0,
                ...p, type: FABRIC_TYPE[this.factoryID], factoryID: this.factoryID,
            };
            if (glStatics().fabric?.decodeFabricGeometry?.(native)) return makeProxy(new LegacyAnnotation(null, undefined, native));
        }
        const native = shim()?.getAnnotationObjectFactory?.(this.factoryID)?.create?.(parameters, options);
        if (!native) {
            LOG.unsupported(`${this.factoryID}.create()`, "the parameters do not describe this shape.");
            return null;
        }
        return makeProxy(new LegacyAnnotation(null, undefined, {...native, factoryID: this.factoryID}));
    }

    copy(ofObject: any, parameters?: unknown): any {
        const n = {...nativeOf(ofObject)};
        delete n.id;
        delete n.incrementId;
        if (parameters !== undefined) {
            const made = shim()?.getAnnotationObjectFactory?.(this.factoryID)?.create?.(parameters, n);
            if (made) return makeProxy(new LegacyAnnotation(null, undefined, {...made, factoryID: this.factoryID}));
        }
        return makeProxy(new LegacyAnnotation(null, undefined, n));
    }

    copyProperties(ofObject: any, withAdditional: string[] = []): Record<string, unknown> {
        return pick(nativeOf(ofObject), [...AnnotationObjectFactory.copiedProperties, ...withAdditional]);
    }
    copyNecessaryProperties(ofObject: any, withAdditional: string[] = []): Record<string, unknown> {
        return pick(nativeOf(ofObject), [...AnnotationObjectFactory.necessaryProperties, ...withAdditional]);
    }
    copyInnerProperties(ofObject: any): Record<string, unknown> {
        return pick(nativeOf(ofObject), AnnotationObjectFactory.geometryProps);
    }

    toPointArray(obj: any, converter: PointConverter = AnnotationObjectFactory.withObjectPoint): any[] | undefined {
        const f = shim()?.getAnnotationObjectFactory?.(this.factoryID);
        return f?.toPointArray?.(nativeOf(obj), converter);
    }
    fromPointArray(points: unknown[], deconvertor: (p: any) => unknown = p => p): unknown[] {
        return Array.isArray(points) ? points.map(deconvertor) : [];
    }

    iterate(o: any, transformer: (p: any) => any = x => x): any[] {
        return (this.toPointArray(o) || []).map(transformer);
    }

    getSnapVertices(obj: any): {x: number; y: number}[] {
        const out: {x: number; y: number}[] = [];
        for (const r of ringsOf(obj)) for (let i = 0; i < r.length; i += 2) out.push({x: r[i], y: r[i + 1]});
        return out;
    }

    getArea(obj: any): number | undefined {
        const m = metricsOf(obj);
        if (m?.areaPx !== undefined) return m.areaPx;
        if (!CLOSED.has(this.factoryID)) return undefined;
        const rings = ringsOf(obj);
        return rings.length ? glStatics().geometry?.areaEvenOdd?.(rings) : undefined;
    }

    getLength(obj: any): number | undefined {
        const m = metricsOf(obj);
        if (m?.lengthPx !== undefined) return m.lengthPx;
        if (m?.perimeterPx !== undefined) return m.perimeterPx;
        const geo = glStatics().geometry;
        const [r] = ringsOf(obj);
        return r && geo?.ringLength ? geo.ringLength(r, CLOSED.has(this.factoryID)) : undefined;
    }

    // ---- interactive creation: the engine's tools draw now

    initCreate(_x?: number, _y?: number, _isLeftClick = true) {
        LOG.deprecated(`${this.factoryID}.initCreate()`, `the engine's "${this.factoryID}" tool (singletonModule(...).setTool / armTool)`);
        gl()?.setTool?.(this.factoryID);
    }
    instantCreate(_screenPoint?: unknown, isLeftClick = true) { this.initCreate(undefined, undefined, isLeftClick); }
    updateCreate(_x?: number, _y?: number) { /* the tool follows the pointer */ }
    finishDirect() { /* the tool finishes */ }
    finishIndirect() { /* the tool finishes */ }
    discardCreate() { gl()?.activeLayer?.()?.tool?.cancel?.(); }
    getCurrentObject(): null { return null; }
    canUndoCreate(): boolean { return false; }
    canRedoCreate(): boolean { return false; }
    undoCreate(): boolean { return false; }
    redoCreate(): boolean { return false; }
    getCreationRequiredMouseDragDurationMS(): number { return 0; }

    renderIcon(): null { LOG.unsupported(`${this.factoryID}.renderIcon()`); return null; }
    renderAllControls(o?: any) { return o; }
    canvasOf(): null { LOG.unsupported(`${this.factoryID}.canvasOf()`, "there is no fabric canvas."); return null; }
}

function pick(src: Record<string, any>, keys: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
    return out;
}

function metricsOf(obj: any): any {
    const legacy = unwrap(obj);
    const host = legacy?.boundHost;
    return host && legacy!.boundId !== undefined && !legacy!.tombstone ? host.layer.metrics?.(legacy!.boundId) : null;
}

/** The built-in factories, by id. */
export class BuiltinFactory extends AnnotationObjectFactory {
    constructor(context: any, presets: any, id: string) {
        super(context, presets, id, FABRIC_TYPE[id] ?? id);
    }
    fabricStructure(): string | string[] {
        return this.factoryID === "arrow" ? ["line", "triangle"] : this.factoryID === "group" ? ["group"] : this.type;
    }
}

/**
 * A factory class an external element registers: its kind becomes a WebGL kind
 * with the base its `fabricStructure()` names, drawn by the generic tools of
 * that base. Its own fabric rendering does not run.
 */
export function registerCustomFactory(Class: any, context: any, presets: any): AnnotationObjectFactory | null {
    let instance: AnnotationObjectFactory;
    try {
        instance = new Class(context, presets);
    } catch (e) {
        LOG.unsupported("registerAnnotationFactory", `the factory could not be constructed: ${String((e as any)?.message ?? e)}`);
        return null;
    }
    const id = instance?.factoryID;
    if (typeof id !== "string" || !id) return null;
    const engine = gl();
    if (!engine?.kind?.(id) && typeof engine?.registerKind === "function") {
        try {
            engine.registerKind({id, base: baseOfStructure(instance.fabricStructure?.()), icon: instance.getIcon?.()});
        } catch (e) {
            LOG.unsupported(`registerAnnotationFactory(${id})`, String((e as any)?.message ?? e));
        }
    }
    LOG.unsupported(`custom factory '${id}' rendering`, "it is drawn as a generic shape of its base; register a kind with the WebGL engine (registerKind) for full control.");
    return instance;
}
