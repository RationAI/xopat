/**
 * Fabric-shaped annotation objects over WebGL records.
 *
 * The WebGL engine keeps annotations as columns, not objects; old-API code
 * expects a fabric object per annotation. A `LegacyAnnotation` is a lightweight
 * stand-in made only when old code asks for one: it reads the record (and its
 * fabric-shaped serialization, computed lazily) and routes known writes to the
 * engine's record API. Nothing is created per annotation otherwise.
 *
 * States: `detached` (made by a factory, not on a canvas yet — reads its own
 * data), `live` (bound to an id), `tombstone` (deleted — reads its last state,
 * writes are ignored). A bound object whose change history has not applied yet
 * reads its own data until the record appears.
 */
import {glStatics} from "./env";
import {LOG} from "./log";

export interface ObjectHost {
    /** The WebGL layer of the viewer. */
    readonly layer: any;
    /** The WebGL module. */
    readonly engine: any;
    /** Bumped whenever cached records may be stale. */
    readonly epoch: number;
    /** Names registered with `registerPersistedProperties`. */
    persisted(): ReadonlySet<string>;
    proxyFor(id: number): LegacyAnnotation;
    /** Called when a detached object got bound. */
    bound(obj: LegacyAnnotation): void;
}

/** Fabric object methods that have no meaning over the WebGL engine. */
const UNSUPPORTED_METHODS = new Set([
    "clone", "animate", "render", "_render", "drawObject", "intersectsWithObject", "isContainedWithinObject",
    "toCanvasElement", "toDataURL", "setGradient", "setPatternFill", "setShadow", "rotate", "straighten",
    "fxStraighten", "bringToFront", "sendToBack", "moveTo", "_set", "calcTransformMatrix", "calcOwnMatrix",
]);

/** Fabric geometry fields: a write re-derives the record's geometry. */
const GEOMETRY_KEYS = new Set([
    "left", "top", "width", "height", "scaleX", "scaleY", "angle", "points", "x1", "y1", "x2", "y2",
    "rx", "ry", "radius", "text", "fontSize", "skewX", "skewY", "flipX", "flipY", "originX", "originY", "path", "objects",
]);
/** Appearance fields: applied as a transient style. */
const STYLE_KEYS = new Set(["fill", "stroke", "opacity", "strokeWidth", "strokeDashArray"]);

let styleCount = 0;
const internedStyles = new Map<string, string>();
const STYLE_CAP = 200;

function internStyle(engine: any, spec: Record<string, unknown>): string | null {
    const key = JSON.stringify(spec);
    let id = internedStyles.get(key);
    if (id) return id;
    if (styleCount >= STYLE_CAP || typeof engine?.defineStyle !== "function") {
        LOG.perf("object.style", `more than ${STYLE_CAP} distinct appearance overrides; further ones keep the class look.`);
        return null;
    }
    id = `annotations-legacy:${++styleCount}`;
    try {
        engine.defineStyle(id, spec);
    } catch {
        return null;
    }
    internedStyles.set(key, id);
    return id;
}

export class LegacyAnnotation {
    private _host: ObjectHost | null;
    private _id: number | undefined;
    /** Own data: the native object of a detached annotation, or the last known record of a bound one. */
    private _native: Record<string, any> | null;
    private _rec: any = null;
    private _recEpoch = -1;
    private _nativeEpoch = -1;
    private _nativeOfRec: Record<string, any> | null = null;
    private _dead = false;
    private _pending: Record<string, any> | null = null;
    private _expando: Record<string, unknown> = Object.create(null);
    /** The proxy returned to callers (identity). */
    proxy!: any;

    constructor(host: ObjectHost | null, id: number | undefined, native: Record<string, any> | null) {
        this._host = host;
        this._id = id;
        this._native = native;
    }

    // ------------------------------------------------------------------ state

    get detached(): boolean { return this._host === null || this._id === undefined; }
    get tombstone(): boolean { return this._dead; }
    get boundHost(): ObjectHost | null { return this._host; }
    get boundId(): number | undefined { return this._id; }

    /** Bind a detached object to the annotation `id` of `host` (it was just added). */
    bind(host: ObjectHost, id: number) {
        this._host = host;
        this._id = id;
        this._recEpoch = -1;
        host.bound(this);
    }

    /** The annotation is gone; keep what it was. */
    kill(lastRecord: any) {
        if (lastRecord) { this._rec = lastRecord; this._nativeOfRec = null; }
        this._dead = true;
    }

    /** The current record, or the last known one. */
    record(): any {
        const h = this._host;
        if (!h || this._id === undefined) return null;
        if (this._dead) return this._rec;
        if (this._recEpoch !== h.epoch || !this._rec) {
            const r = h.layer.get(this._id);
            if (r) {
                this._rec = r;
                this._recEpoch = h.epoch;
                this._nativeOfRec = null;
            } else if (!this._rec && this._native) {
                return null;
            }
        }
        return this._rec;
    }

    /** The fabric-shaped serialization (cached per record state). */
    native(): Record<string, any> {
        const rec = this.record();
        if (!rec) return this._native ?? {};
        if (this._nativeOfRec && this._nativeEpoch === this._recEpoch) return this._nativeOfRec;
        const h = this._host!;
        const engine = h.engine;
        const F = glStatics().fabric;
        const out = F?.encodeNativeObject ? F.encodeNativeObject(rec, {
            presetColor: (id: string) => engine?.presets?.byId?.(id)?.color,
            layer: (id: string | undefined) => (id ? h.layer.layers?.byId?.(id) : undefined),
        }) : {};
        this._nativeOfRec = out;
        this._nativeEpoch = this._recEpoch;
        return out;
    }

    // ------------------------------------------------------------------ reads

    read(key: string): unknown {
        if (key in this._expando) return this._expando[key];
        const h = this._host;
        const rec = this.record();
        if (!rec) {
            const n = this._native;
            if (!n) return undefined;
            if (key === "incrementId") return this._id;
            return n[key];
        }
        switch (key) {
            case "incrementId": return this._id;
            case "presetID": return rec.presetId;
            case "layerID": return rec.layerId;
            case "id": return this._ensureUid(rec);
            case "meta": return rec.meta;
            case "comments": return rec.comments;
            case "label": return rec.label;
            case "author": return rec.author;
            case "created": return rec.created;
            case "sessionID": return rec.sessionID;
            case "private": return !!rec.private;
            case "locked": return !!rec.locked;
            case "readOnly": return !!rec.readOnly;
            case "visible": return this._dead ? false : !h!.layer.isHidden(this._id);
            case "selectable":
            case "evented": return !this._dead && h!.layer.lockStateOf?.(this._id)?.mutable !== false;
            case "color":
            case "stroke": return h!.engine?.presets?.byId?.(rec.presetId)?.color;
            case "fill": return h!.engine?.presets?.byId?.(rec.presetId)?.color;
            case "opacity": return h!.engine?.settings?.fillOpacity;
            case "strokeWidth":
            case "originalStrokeWidth": return h!.engine?.settings?.strokePx;
            case "padding": return h!.engine?.settings?.hitTolerancePx;
            case "hasControls": return false;
            case "zoomAtCreation": return 1;
            case "displayValue": return h!.layer.labelOf?.(this._id)?.text;
        }
        if (h!.persisted().has(key)) return rec.props?.[key] ?? rec.carry?.[key];
        return this.native()[key];
    }

    private _ensureUid(rec: any): unknown {
        if (rec.uid !== undefined) return rec.uid;
        if (this._dead || this._id === undefined) return undefined;
        // fabric always gave annotations an id: assign one the same way (bookkeeping, not an edit).
        const uid = `${Date.now() * 100 + (++uidCounter % 100)}`;
        try { this._host!.layer.setUid(this._id, uid); } catch { /* ignore */ }
        this._recEpoch = -1;
        return uid;
    }

    // ------------------------------------------------------------------ writes

    write(key: string, value: unknown) {
        if (this._dead) {
            LOG.unsupported(`write to a deleted annotation (${key})`);
            return;
        }
        const h = this._host;
        if (!h || this._id === undefined) {
            if (this._native) this._native[key] = value;
            return;
        }
        const L = h.layer, id = this._id;
        switch (key) {
            case "presetID": L.update(id, {presetId: String(value ?? "")}); break;
            case "layerID": if (typeof value === "string") L.setLayer?.([id], value); break;
            case "meta": L.update(id, {meta: value}); break;
            case "comments": L.update(id, {comments: value}); break;
            case "label": L.update(id, {label: value}); break;
            case "locked": L.setFlags([id], {locked: !!value}); break;
            case "private": L.setFlags([id], {private: !!value}); break;
            case "readOnly": L.setFlags([id], {readOnly: !!value}, {history: false}); break;
            case "visible": if (value) L.show([id], "annotations-legacy"); else L.hide([id], "annotations-legacy"); break;
            case "id": L.setUid(id, value === undefined || value === null ? null : value as any); break;
            case "displayValue": L.setDisplayValue?.([id], value === undefined ? null : value as any); break;
            case "dirty": case "selectable": case "evented": case "hasControls": case "hasBorders":
            case "lockMovementX": case "lockMovementY": case "hoverCursor": case "objectCaching":
                // fabric rendering bookkeeping: nothing to do on this engine.
                break;
            default:
                if (h.persisted().has(key)) {
                    const rec = this.record();
                    L.update(id, {props: {...(rec?.props || {}), [key]: value}});
                } else if (GEOMETRY_KEYS.has(key)) {
                    (this._pending ??= {})[key] = value;
                    queueMicrotask(() => this.flush());
                } else if (STYLE_KEYS.has(key)) {
                    this._applyStyle(key, value);
                } else {
                    this._expando[key] = value;
                    LOG.unsupported(`annotation.${key} =`, "the value is kept on this object only (not persisted). Declare it with registerPersistedProperties to store it.");
                }
        }
        this._recEpoch = -1;
    }

    private _applyStyle(key: string, value: unknown) {
        const h = this._host!;
        const spec: Record<string, unknown> = {};
        if ((key === "fill" || key === "stroke") && typeof value === "string" && /^#[0-9a-f]{3,8}$/i.test(value)) spec.color = value;
        else if (key === "opacity" && typeof value === "number") spec.fillOpacity = Math.max(0, Math.min(1, value));
        else if (key === "strokeWidth" && typeof value === "number" && value > 0) spec.strokeScale = Math.min(8, value / (h.engine?.settings?.strokePx || 1));
        else if (key === "strokeDashArray" && Array.isArray(value) && value.length >= 2) spec.dash = [Number(value[0]) || 4, Number(value[1]) || 3];
        else return;
        const styleId = internStyle(h.engine, spec);
        if (styleId) h.layer.setStyle?.([this._id], styleId);
    }

    /** Apply buffered geometry writes as one update (fabric's `setCoords()` / a render does this). */
    flush() {
        const patch = this._pending;
        this._pending = null;
        const h = this._host;
        if (!patch || !h || this._id === undefined || this._dead) return;
        const F = glStatics().fabric;
        const g = F?.decodeFabricGeometry?.({...this.native(), ...patch});
        if (!g) {
            LOG.unsupported("geometry write", "the new fabric geometry could not be decoded; the change was dropped.");
            return;
        }
        h.layer.update(this._id, {type: g.type, rings: g.rings, params: g.params});
        this._recEpoch = -1;
    }

    // ------------------------------------------------------------------ fabric object methods

    get(key: string) { return this.read(key); }

    set(key: string | Record<string, unknown>, value?: unknown) {
        if (key && typeof key === "object") for (const [k, v] of Object.entries(key)) this.write(k, v);
        else if (typeof key === "string") this.write(key, value);
        return this.proxy;
    }

    toObject(props?: string[]): Record<string, unknown> {
        const out: Record<string, unknown> = {...this.native()};
        if (this._id !== undefined) out.incrementId = this._id;
        for (const p of props || []) if (!(p in out)) out[p] = this.read(p);
        return out;
    }

    getBoundingRect(): {left: number; top: number; width: number; height: number} {
        const h = this._host;
        const b = h && this._id !== undefined && !this._dead ? h.layer.bbox(this._id) : null;
        if (b) return {left: b.minX, top: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY};
        const F = glStatics().fabric;
        const g = F?.decodeFabricGeometry?.(this.native());
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const r of g?.rings || []) for (let i = 0; i < r.length; i += 2) {
            minX = Math.min(minX, r[i]); maxX = Math.max(maxX, r[i]);
            minY = Math.min(minY, r[i + 1]); maxY = Math.max(maxY, r[i + 1]);
        }
        return Number.isFinite(minX) ? {left: minX, top: minY, width: maxX - minX, height: maxY - minY}
            : {left: 0, top: 0, width: 0, height: 0};
    }

    getCenterPoint(): {x: number; y: number} {
        const b = this.getBoundingRect();
        return {x: b.left + b.width / 2, y: b.top + b.height / 2};
    }

    getCoords(): {x: number; y: number}[] {
        const b = this.getBoundingRect();
        return [{x: b.left, y: b.top}, {x: b.left + b.width, y: b.top},
            {x: b.left + b.width, y: b.top + b.height}, {x: b.left, y: b.top + b.height}];
    }

    setCoords() { this.flush(); return this.proxy; }

    containsPoint(p: {x: number; y: number}): boolean {
        const h = this._host;
        if (!h || this._id === undefined || this._dead || !p) return false;
        return (h.layer.hitTest(p.x, p.y) || []).includes(this._id);
    }

    isOnScreen(): boolean { return !this._dead; }
}

let uidCounter = 0;

const OWN = new Set(Object.getOwnPropertyNames(LegacyAnnotation.prototype));

/** Wrap a LegacyAnnotation in the proxy callers see. */
export function makeProxy(obj: LegacyAnnotation): any {
    const proxy = new Proxy(obj, {
        get(target, key, receiver) {
            if (typeof key === "symbol") return Reflect.get(target, key, receiver);
            if (key === "__legacy") return target;
            if (OWN.has(key)) {
                const v = Reflect.get(target, key, target);
                return typeof v === "function" ? v.bind(target) : v;
            }
            if (UNSUPPORTED_METHODS.has(key)) {
                return (..._args: unknown[]) => {
                    LOG.unsupported(`annotation.${key}()`, "fabric rendering internals do not exist on the WebGL engine.");
                    return key.startsWith("to") ? undefined : proxy;
                };
            }
            return target.read(key);
        },
        set(target, key, value) {
            if (typeof key === "symbol") return Reflect.set(target, key, value);
            if (key === "proxy") { (target as any).proxy = value; return true; }
            target.write(key, value);
            return true;
        },
        has(target, key) {
            if (typeof key === "symbol") return false;
            return OWN.has(key) || target.read(key) !== undefined;
        },
    });
    obj.proxy = proxy;
    return proxy;
}

export function unwrap(o: any): LegacyAnnotation | null {
    const t = o && typeof o === "object" ? o.__legacy : undefined;
    return t instanceof LegacyAnnotation ? t : null;
}

/**
 * One proxy per annotation while someone holds it (`===` identity), WeakRef so
 * an abandoned proxy costs nothing, plus a small strong ring of recent ones.
 */
export class ProxyCache {
    private readonly _refs = new Map<number, WeakRef<LegacyAnnotation>>();
    private readonly _ring: LegacyAnnotation[] = [];
    private _ringAt = 0;
    private readonly _fin: FinalizationRegistry<number> | null;
    created = 0;

    constructor(private readonly ringSize = 512) {
        const FR = (globalThis as any).FinalizationRegistry;
        this._fin = FR ? new FR((id: number) => {
            const ref = this._refs.get(id);
            if (ref && !ref.deref()) this._refs.delete(id);
        }) : null;
    }

    get size(): number { return this._refs.size; }

    peek(id: number): LegacyAnnotation | undefined {
        return this._refs.get(id)?.deref();
    }

    get(id: number, make: () => LegacyAnnotation): LegacyAnnotation {
        const hit = this.peek(id);
        if (hit) return hit;
        const obj = make();
        this.put(id, obj);
        return obj;
    }

    put(id: number, obj: LegacyAnnotation) {
        const WR = (globalThis as any).WeakRef;
        this._refs.set(id, WR ? new WR(obj) : ({deref: () => obj} as any));
        this._fin?.register(obj, id);
        if (this.ringSize > 0) {
            this._ring[this._ringAt] = obj;
            this._ringAt = (this._ringAt + 1) % this.ringSize;
        }
        this.created++;
    }

    forget(id: number) {
        this._refs.delete(id);
    }
}

/**
 * An array-like view of annotations (fabric `canvas.getObjects()` and friends)
 * that never builds one object per annotation up front: `length` is free,
 * an index makes one proxy, full passes stop at `cap` with one log entry.
 */
export function lazyObjectList(ids: () => ArrayLike<number>, toObject: (id: number) => any, cap: number, label: string): any {
    const capped = (n: number) => {
        if (n > cap) LOG.perf(label, `a full pass over ${n} annotations stops at ${cap}; use layer.find / records / idsOf of the WebGL engine instead.`);
        return Math.min(n, cap);
    };
    const each = function* () {
        const a = ids();
        const n = capped(a.length);
        for (let i = 0; i < n; i++) yield toObject(a[i]);
    };
    const idOf = (o: any): number | undefined => unwrap(o)?.boundId;
    const api: Record<string, any> = {
        forEach(fn: any, self?: any) { let i = 0; for (const o of each()) fn.call(self, o, i++, proxy); },
        map(fn: any, self?: any) { const out: any[] = []; let i = 0; for (const o of each()) out.push(fn.call(self, o, i++, proxy)); return out; },
        filter(fn: any, self?: any) { const out: any[] = []; let i = 0; for (const o of each()) if (fn.call(self, o, i++, proxy)) out.push(o); return out; },
        find(fn: any, self?: any) { let i = 0; for (const o of each()) if (fn.call(self, o, i++, proxy)) return o; return undefined; },
        findIndex(fn: any, self?: any) { let i = 0; for (const o of each()) { if (fn.call(self, o, i, proxy)) return i; i++; } return -1; },
        some(fn: any, self?: any) { let i = 0; for (const o of each()) if (fn.call(self, o, i++, proxy)) return true; return false; },
        every(fn: any, self?: any) { let i = 0; for (const o of each()) if (!fn.call(self, o, i++, proxy)) return false; return true; },
        reduce(fn: any, init?: any) {
            let acc = init, i = 0, first = arguments.length < 2;
            for (const o of each()) { if (first) { acc = o; first = false; i++; continue; } acc = fn(acc, o, i++, proxy); }
            return acc;
        },
        includes(o: any) { const id = idOf(o); if (id === undefined) return false; const a = ids(); for (let i = 0; i < a.length; i++) if (a[i] === id) return true; return false; },
        indexOf(o: any) { const id = idOf(o); if (id === undefined) return -1; const a = ids(); for (let i = 0; i < a.length; i++) if (a[i] === id) return i; return -1; },
        slice(start = 0, end?: number) {
            const a = ids();
            const s = start < 0 ? Math.max(0, a.length + start) : start;
            const e = Math.min(end === undefined ? a.length : end < 0 ? a.length + end : end, s + cap);
            const out: any[] = [];
            for (let i = s; i < e; i++) out.push(toObject(a[i]));
            return out;
        },
        toArray(options: {limit?: number} = {}) { return api.slice(0, options.limit ?? cap); },
        concat(...more: any[]) { return [...each()].concat(...more); },
        [Symbol.iterator]: each,
    };
    const proxy: any = new Proxy([] as any[], {
        get(target, key, receiver) {
            if (key === "length") return ids().length;
            if (typeof key === "string" && /^\d+$/.test(key)) {
                const a = ids();
                const i = Number(key);
                return i < a.length ? toObject(a[i]) : undefined;
            }
            if (key in api) return api[key as string];
            return Reflect.get(target, key, receiver);
        },
        set() { LOG.unsupported(`${label}: writing into the list`, "add or remove annotations through the canvas or wrapper."); return true; },
    });
    return proxy;
}
